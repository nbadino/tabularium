"""Use case: synchronising a page's annotations.

Extracted from the router (``api/blocks.py``), which stays the HTTP door: here is the logic the
canvas autosave runs at every change, and which must protect the table grids linked to the
blocks.
"""
from __future__ import annotations

import json
from typing import TYPE_CHECKING

from fastapi import HTTPException

from ..adapters import annotations as annotationstore
from . import audit as auditsvc

if TYPE_CHECKING:
    from ..schemas import BlockBulkWrite, BlockListOut, BlockOut


def _block_out(row) -> "BlockOut":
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
    )


def _get_page_or_404(writer, page_id: int):
    row = writer.page(page_id)
    if row is None:
        raise HTTPException(status_code=404, detail="pagina non trovata")
    return row


def list_page_blocks(page_id: int) -> "BlockListOut":
    from ..schemas import BlockListOut  # noqa: PLC0415

    with annotationstore.writing() as writer:
        page = _get_page_or_404(writer, page_id)
        return BlockListOut(
            items=[_block_out(row) for row in writer.blocks(page_id)],
            annotation_revision=page["annotation_revision"],
        )


def sync_annotations(page_id: int, payload: "BlockBulkWrite", actor: dict | None = None) -> "BlockListOut":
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
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "annotation_conflict",
                        "message": "la pagina è stata modificata da un altro utente",
                        "page_id": page_id,
                        "remote": remote.model_dump(),
                    },
                )
        else:
            # Backward-compatible clients still work, but every new client is
            # expected to send expected_revision.
            writer.bump_revision(page_id)
        rows_existing = writer.identities(page_id)
        existing = {int(row["id"]) for row in rows_existing}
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
        for item in payload.items:
            if item.id is not None:
                if item.id not in existing:
                    raise HTTPException(
                        status_code=409,
                        detail=f"blocco {item.id} non appartiene alla pagina {page_id}",
                    )
                writer.update_block(
                    item.id,
                    label=item.label,
                    kind=item.kind,
                    points=item.points,
                    content=item.content,
                    order_idx=item.order_idx,
                    confirmed=item.confirmed,
                )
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
        # A draft is deleted only when the client asks for it by name: it is why `deleted_ids`
        # exists. An id back in `items` (deletion undone before saving) is not deleted, whatever
        # the list says.
        explicit = {int(i) for i in payload.deleted_ids} & existing
        removed = ((existing - kept - drafts) | explicit) - kept
        if removed:
            writer.delete_blocks(sorted(removed))
        writer.mark_annotated(page_id)
        revision = writer.revision(page_id)
        auditsvc.record(
            writer.conn, actor, "page.annotations_saved",
            resource_type="page", resource_id=page_id,
            payload={"revision": revision, "blocks": len(payload.items)},
        )
        return BlockListOut(
            items=[_block_out(row) for row in writer.blocks(page_id)],
            annotation_revision=revision,
            assigned_ids=assigned,
        )
