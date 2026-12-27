"""Use case: synchronising a page's annotations.

Extracted from the router (``api/blocks.py``), which stays the HTTP door: here is the logic the
canvas autosave runs at every change, and which must protect the table grids linked to the
blocks.
"""

from __future__ import annotations

import json
from collections import OrderedDict
from typing import TYPE_CHECKING

from ..adapters import annotations as annotationstore
from ..errors import AppError
from . import audit as auditsvc
from . import revisions as revisionsvc
from . import standoff

if TYPE_CHECKING:
    from ..schemas import (
        BlockBulkWrite,
        BlockCommentOut,
        BlockListOut,
        BlockOut,
        BlockTagOut,
    )


def tag_out(row: dict, annotation_revision: int | None = None) -> "BlockTagOut":
    from ..schemas import BlockTagOut  # noqa: PLC0415

    try:
        attrs = json.loads(row.get("attrs_json") or "{}")
        if not isinstance(attrs, dict):
            attrs = {}
    except (TypeError, ValueError):
        attrs = {}
    return BlockTagOut(
        id=int(row["id"]),
        block_id=int(row["block_id"]),
        tag_type=row["tag_type"],
        start_offset=int(row["start_offset"]),
        end_offset=int(row["end_offset"]),
        attrs=attrs,
        author=str(row.get("author") or "local"),
        created_at=str(row["created_at"]),
        annotation_revision=annotation_revision,
    )


def comment_out(row: dict, annotation_revision: int | None = None) -> "BlockCommentOut":
    from ..schemas import BlockCommentOut  # noqa: PLC0415

    return BlockCommentOut(
        id=int(row["id"]),
        block_id=int(row["block_id"]),
        author=str(row.get("author") or "local"),
        body=str(row["body"]),
        resolved=bool(row["resolved"]),
        created_at=str(row["created_at"]),
        resolved_at=row.get("resolved_at"),
        annotation_revision=annotation_revision,
    )


def _block_out(
    row,
    tags: list[dict] | None = None,
    comments: list[dict] | None = None,
) -> "BlockOut":
    from ..schemas import BlockOut  # noqa: PLC0415

    try:
        points = json.loads(row["points"] or "[]")
    except (TypeError, ValueError):
        points = []
    return BlockOut(
        id=row["id"],
        page_id=row["page_id"],
        label=row["label"],
        kind=row["kind"],
        points=[[float(px), float(py)] for px, py in points],
        content=row["content"],
        order_idx=row["order_idx"],
        confirmed=bool(row["confirmed"]),
        prefill_source=row["prefill_source"],
        updated_at=row["updated_at"],
        tags=[tag_out(t) for t in (tags or [])],
        comments=[comment_out(c) for c in (comments or [])],
    )


def block_out_with_children(writer, row) -> "BlockOut":
    block_id = int(row["id"])
    return _block_out(
        row,
        tags=writer.tags_for_block(block_id),
        comments=writer.comments_for_block(block_id),
    )


def rebase_block_tags_if_changed(writer, block_id: int, old_content: str, new_content: str) -> None:
    if old_content == new_content:
        return
    tags = writer.tags_for_block(block_id)
    if not tags:
        return
    updated, deleted_ids = standoff.rebase_tags(old_content, new_content, tags)
    if updated or deleted_ids:
        writer.apply_tag_rebase(updated, deleted_ids)


# Blocks removed by an autosave, so that Undo gets the whole row, its grid, tags and comments back.
# shortcut: in memory, last 500 per process; after a restart an undone delete is refused
# as before. Persist a trash table if that ever bites.
_TRASH: "OrderedDict[int, tuple[dict, str | None, list[dict], list[dict]]]" = OrderedDict()
_TRASH_LIMIT = 500


def _parse_points(raw: str | None) -> list:
    try:
        return json.loads(raw or "[]")
    except (TypeError, ValueError):
        return []


def _trash(writer, block_ids: list[int], rows_by_id: dict[int, dict]) -> None:
    present_ids = [block_id for block_id in block_ids if block_id in rows_by_id]
    if not present_ids:
        return
    tables_by_block = writer.tables_for_blocks(present_ids)
    tags_by_block = writer.tags_for_blocks(present_ids)
    comments_by_block = writer.comments_for_blocks(present_ids)
    for block_id in present_ids:
        row = rows_by_id[block_id]
        table = tables_by_block.get(block_id)
        tags = tags_by_block.get(block_id, [])
        comments = comments_by_block.get(block_id, [])
        _TRASH[block_id] = (row, table["grid_json"] if table else None, tags, comments)
        while len(_TRASH) > _TRASH_LIMIT:
            _TRASH.popitem(last=False)


def _changed(row: dict, item, before_points: list | None = None) -> bool:
    """Whether the person changed the block; canvas rounding does not count."""
    before = _parse_points(row["points"]) if before_points is None else before_points
    moved = len(before) != len(item.points) or any(
        abs(a - b) > 1 for old, new in zip(before, item.points) for a, b in zip(old, new)
    )
    return moved or row["label"] != item.label or row["content"] != item.content


def _persisted_diff(row: dict, item, before_points: list) -> tuple[bool, bool]:
    """Compare persisted block fields against an incoming item.

    Returns ``(any_changed, content_changed)``.
    """
    content_changed = row["content"] != item.content
    if content_changed:
        return True, True
    non_content_changed = (
        row["label"] != item.label
        or row["kind"] != item.kind
        or before_points != item.points
        or row["order_idx"] != item.order_idx
        or bool(row["confirmed"]) != bool(item.confirmed)
    )
    return non_content_changed, False


def _get_page_or_404(writer, page_id: int):
    row = writer.page(page_id)
    if row is None:
        raise AppError(404, "page_not_found")
    return row


def list_page_blocks(page_id: int) -> "BlockListOut":
    from ..schemas import BlockListOut  # noqa: PLC0415

    with annotationstore.writing() as writer:
        page = _get_page_or_404(writer, page_id)
        tags_by_block = writer.tags_for_page(page_id)
        comments_by_block = writer.comments_for_page(page_id)
        return BlockListOut(
            items=[
                _block_out(
                    row,
                    tags=tags_by_block.get(int(row["id"])),
                    comments=comments_by_block.get(int(row["id"])),
                )
                for row in writer.blocks(page_id)
            ],
            annotation_revision=page["annotation_revision"],
        )


def sync_annotations(
    page_id: int, payload: "BlockBulkWrite", actor: dict | None = None
) -> "BlockListOut":
    """Synchronise the page's blocks, preserving the existing IDs.

    Tables are tied to ``blocks.id`` with ``ON DELETE CASCADE``. The previous delete+insert
    therefore erased every grid at the canvas's next autosave, even when the Table block was
    still there.

    For the same reason unverified prefill drafts survive: they are not on the canvas, so their
    absence from the payload is not a deletion the user asked for.
    """
    from ..schemas import BlockListOut  # noqa: PLC0415

    with annotationstore.writing() as writer:
        _get_page_or_404(writer, page_id)
        expected = payload.expected_revision
        if expected is not None:
            changed = writer.bump_revision(page_id, expected)
            if changed != 1:
                remote = list_page_blocks(page_id)
                raise AppError(
                    409,
                    "annotation_conflict",
                    extra={
                        "code": "annotation_conflict",
                        "page_id": page_id,
                        "remote": remote.model_dump(),
                    },
                )
        else:
            # Backward-compatible clients still work, but every new client is
            # expected to send expected_revision.
            writer.bump_revision(page_id)
        rows_existing = writer.blocks(page_id)
        existing_by_id = {int(row["id"]): row for row in rows_existing}
        existing = set(existing_by_id)
        # Unverified prefill drafts are NOT on the canvas (`applyBlocks` filters them on the
        # client): they never arrive in the payload, so inferring their deletion from absence
        # destroyed them — with their grid — at the first autosave after a pseudo-labeling run.
        # They are discarded only by the explicit ``DELETE`` command on /blocks/{id}.
        drafts = {
            int(row["id"])
            for row in rows_existing
            if row["prefill_source"] and not bool(row["confirmed"])
        }
        kept: set[int] = set()
        assigned: list[int] = []
        edited_ids: list[int] = []
        content_updates: list[dict] = []
        metadata_updates: list[dict] = []
        for item in payload.items:
            if item.id is not None and item.id not in existing:
                # Deleted by an earlier autosave and now undone: bring the row back.
                trashed = _TRASH.get(item.id)
                if not trashed or trashed[0]["page_id"] != page_id:
                    raise AppError(
                        409,
                        "block_not_on_page",
                        params={"id": item.id, "page": page_id},
                    )
                # Kept in the trash: a later item can still roll this save back.
                writer.restore_block(*trashed)
                existing.add(item.id)
                existing_by_id[item.id] = trashed[0]
            if item.id is not None:
                row = existing_by_id.get(item.id)
                if row is not None:
                    before_points = _parse_points(row["points"])
                    any_changed, content_changed = _persisted_diff(row, item, before_points)
                    if any_changed:
                        if not bool(row.get("edited")) and _changed(row, item, before_points):
                            edited_ids.append(item.id)
                        if content_changed:
                            rebase_block_tags_if_changed(
                                writer, item.id, str(row["content"] or ""), item.content
                            )
                        update_payload = {
                            "id": item.id,
                            "label": item.label,
                            "kind": item.kind,
                            "points": item.points,
                            "content": item.content,
                            "order_idx": item.order_idx,
                            "confirmed": item.confirmed,
                        }
                        if content_changed:
                            content_updates.append(update_payload)
                        else:
                            metadata_updates.append(update_payload)
                kept.add(item.id)
                assigned.append(item.id)
            else:
                new_id = writer.insert_block(
                    page_id,
                    label=item.label,
                    kind=item.kind,
                    points=item.points,
                    content=item.content,
                    order_idx=item.order_idx,
                    confirmed=item.confirmed,
                )
                kept.add(new_id)
                assigned.append(new_id)
        if edited_ids:
            writer.mark_edited_blocks(edited_ids)
        if content_updates:
            writer.update_blocks(content_updates)
        if metadata_updates:
            writer.update_blocks_metadata(metadata_updates)
        # A draft is deleted only when the client asks for it by name: it is why `deleted_ids`
        # exists. An id back in `items` (deletion undone before saving) is not deleted, whatever
        # the list says.
        explicit = {int(i) for i in payload.deleted_ids} & existing
        removed = ((existing - kept - drafts) | explicit) - kept
        if removed:
            sorted_removed = sorted(removed)
            _trash(writer, sorted_removed, existing_by_id)
            writer.delete_blocks(sorted_removed)
        writer.mark_annotated(page_id)
        revision = writer.revision(page_id)
        revisionsvc.record_snapshot(
            writer.conn,
            page_id,
            revision=revision,
            actor=actor,
            trigger="autosave",
        )
        auditsvc.record(
            writer.conn,
            actor,
            "page.annotations_saved",
            resource_type="page",
            resource_id=page_id,
            payload={"revision": revision, "blocks": len(payload.items)},
        )
        tags_by_block = writer.tags_for_page(page_id)
        comments_by_block = writer.comments_for_page(page_id)
        return BlockListOut(
            items=[
                _block_out(
                    row,
                    tags=tags_by_block.get(int(row["id"])),
                    comments=comments_by_block.get(int(row["id"])),
                )
                for row in writer.blocks(page_id)
            ],
            annotation_revision=revision,
            assigned_ids=assigned,
        )
