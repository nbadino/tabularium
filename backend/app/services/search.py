"""Full-text search in a project: index what changed, look up, cut the passages to show."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from ..adapters import annotations as annotationstore
from ..adapters import revisions as revstore
from ..adapters import search as index
from ..domain import search_text
from ..errors import AppError
from . import audit as auditsvc
from . import blocks as blockssvc
from . import live as livesvc
from . import pages as pagessvc
from . import revisions as revisionssvc

if TYPE_CHECKING:
    from ..schemas import SearchReplaceIn

# Maximum number of blocks modified in a single bulk replace transaction so SQLite write locks
# stay short even on large projects.
MAX_REPLACE_BLOCKS = 500


def _bbox(points: list | str | None) -> list[float] | None:
    if isinstance(points, str):
        points = json.loads(points or "[]")
    if not points:
        return None
    xs, ys = [float(p[0]) for p in points], [float(p[1]) for p in points]
    return [min(xs), min(ys), max(xs), max(ys)]


def search(
    project_id: int,
    query: str,
    *,
    fuzzy: bool,
    limit: int,
    offset: int,
    collection_id: int | str | None = None,
    status: str = "all",
    label: str | None = None,
    content_type: str = "all",
) -> dict[str, Any]:
    index.refresh()
    terms = search_text.parse_query(query, index.similar_words if fuzzy else None)
    if not terms:
        return {"items": [], "blocks": 0, "pages": 0}
    rows, blocks, pages = index.find(
        project_id,
        search_text.expression(terms),
        limit=limit,
        offset=offset,
        collection_id=collection_id,
        status=status,
        label=label,
        content_type=content_type,
    )
    items = []
    for row in rows:
        grid = row.pop("grid")
        found, count = search_text.passages(row.pop("content"), grid, terms)
        box = _bbox(row.pop("points"))
        items.append(
            {
                **row,
                "draft": bool(row.pop("prefill_source")) and not row["confirmed"],
                "passages": [
                    {**p, "box": search_text.row_box(box, grid, p["row"]) if box else None}
                    for p in found
                ],
                "passage_count": count,
            }
        )
    return {"items": items, "blocks": blocks, "pages": pages}


def _replace_item(
    row: dict[str, Any],
    *,
    grid: dict | None,
    passages: list[dict],
    passage_count: int,
    replacement_count: int,
    annotation_revision: int,
) -> dict[str, Any]:
    box = _bbox(row["points"])
    return {
        "block_id": int(row["block_id"]),
        "page_id": int(row["page_id"]),
        "annotation_revision": int(annotation_revision),
        "label": str(row["label"]),
        "confirmed": bool(row["confirmed"]),
        "draft": bool(row["prefill_source"]) and not bool(row["confirmed"]),
        "is_table": grid is not None,
        "rel_path": str(row["rel_path"]),
        "pdf_page": row["pdf_page"],
        "page_no": row["page_no"],
        "status": str(row["status"]),
        "width": int(row["width"]),
        "height": int(row["height"]),
        "replacement_count": int(replacement_count),
        "passages": [
            {**p, "box": search_text.row_box(box, grid, p["row"]) if box else None}
            for p in passages
        ],
        "passage_count": int(passage_count),
    }


def _page_label(row: dict[str, Any]) -> str:
    """Readable page label matching frontend `pageLabel()`."""
    clean = pagessvc._clean_rel_path(str(row.get("rel_path") or ""))
    pdf_page = row.get("pdf_page")
    if pdf_page is not None:
        return f"{clean} · p. {int(pdf_page) + 1}"
    page_no = row.get("page_no")
    if page_no:
        return f"{clean} · {page_no}"
    return clean or f"page {row['page_id']}"


def _notify_live(page_id: int, revision: int, actor: dict | None) -> None:
    try:
        livesvc.hub.publish(
            int(page_id),
            {
                "type": "annotations_changed",
                "page_id": int(page_id),
                "revision": int(revision),
                "action": "bulk_replace",
                "author": {
                    "id": (actor or {}).get("id"),
                    "username": (actor or {}).get("username"),
                },
            },
        )
    except Exception:  # noqa: BLE001
        pass


def replace(
    project_id: int,
    payload: SearchReplaceIn,
    *,
    actor: dict | None = None,
) -> dict[str, Any]:
    """Preview (`dry_run=True`) or apply (`dry_run=False`) project-wide literal replacements."""
    if not payload.find:
        raise AppError(400, "search_replace_empty_find")

    pattern = search_text.compile_replace_pattern(
        payload.find,
        case_sensitive=payload.case_sensitive,
        whole_word=payload.whole_word,
    )
    use_trigram = (
        payload.block_ids is None and len(payload.find) >= 3 and "\x00" not in payload.find
    )

    if payload.dry_run:
        if use_trigram:
            index.refresh()
        items: list[dict[str, Any]] = []
        matched_pages: set[int] = set()
        total_blocks = 0
        total_replacements = 0
        truncated = False
        with index.iter_candidates_for_replace(
            project_id,
            collection_id=payload.collection_id,
            status=payload.status,
            include_tables=payload.include_tables,
            block_ids=payload.block_ids,
            find=payload.find,
        ) as rows:
            for row in rows:
                grid = row["grid"]
                found, pcount, rcount = search_text.replace_passages(
                    str(row["content"] or ""),
                    grid,
                    payload.find,
                    payload.replace,
                    case_sensitive=payload.case_sensitive,
                    whole_word=payload.whole_word,
                    include_tables=payload.include_tables,
                    pattern=pattern,
                )
                if rcount == 0:
                    continue
                total_blocks += 1
                total_replacements += rcount
                matched_pages.add(int(row["page_id"]))
                if len(items) < MAX_REPLACE_BLOCKS:
                    items.append(
                        _replace_item(
                            row,
                            grid=grid,
                            passages=found,
                            passage_count=pcount,
                            replacement_count=rcount,
                            annotation_revision=int(row["annotation_revision"]),
                        )
                    )
                else:
                    truncated = True
        return {
            "dry_run": True,
            "blocks": total_blocks,
            "pages": len(matched_pages),
            "replacements": total_replacements,
            "truncated": truncated,
            "items": items,
        }

    # --- Prefilter before opening the write connection on unfiltered apply ---
    target_block_ids = payload.block_ids
    if target_block_ids is None:
        if use_trigram:
            index.refresh()
        matched_block_ids: list[int] = []
        with index.iter_candidates_for_replace(
            project_id,
            collection_id=payload.collection_id,
            status=payload.status,
            include_tables=payload.include_tables,
            find=payload.find,
        ) as rows:
            for row in rows:
                if search_text.has_replace_change(
                    str(row["content"] or ""),
                    row["grid"],
                    payload.find,
                    payload.replace,
                    case_sensitive=payload.case_sensitive,
                    whole_word=payload.whole_word,
                    include_tables=payload.include_tables,
                    pattern=pattern,
                ):
                    matched_block_ids.append(int(row["block_id"]))
                    if len(matched_block_ids) > MAX_REPLACE_BLOCKS:
                        raise AppError(
                            400,
                            "search_replace_too_many",
                            params={"limit": MAX_REPLACE_BLOCKS},
                        )
        if not matched_block_ids:
            return {
                "dry_run": False,
                "blocks": 0,
                "pages": 0,
                "replacements": 0,
                "truncated": False,
                "items": [],
            }
        target_block_ids = matched_block_ids

    # --- Transactional apply -------------------------------------------------
    updated_revisions: dict[int, int] = {}
    with annotationstore.writing() as writer:
        candidate_rows = index.candidates_for_replace(
            project_id,
            collection_id=payload.collection_id,
            status=payload.status,
            include_tables=payload.include_tables,
            block_ids=target_block_ids,
            conn=writer.conn,
        )
        pending: list[
            tuple[dict[str, Any], dict | None, str | None, dict | None, list[dict], int, int]
        ] = []
        for row in candidate_rows:
            grid = row["grid"]
            content = str(row["content"] or "")
            if grid is not None:
                if not payload.include_tables:
                    continue
                new_grid, found, pcount, rcount = search_text.apply_replace_grid_with_passages(
                    grid,
                    payload.find,
                    payload.replace,
                    case_sensitive=payload.case_sensitive,
                    whole_word=payload.whole_word,
                    pattern=pattern,
                )
                if rcount == 0 or new_grid == grid:
                    continue
                pending.append((row, grid, None, new_grid, found, pcount, rcount))
            else:
                new_content, spans = search_text.apply_replace_text(
                    content,
                    payload.find,
                    payload.replace,
                    case_sensitive=payload.case_sensitive,
                    whole_word=payload.whole_word,
                    pattern=pattern,
                )
                if not spans or new_content == content:
                    continue
                found, pcount = search_text.text_replace_passages(content, spans, payload.replace)
                pending.append((row, None, new_content, None, found, pcount, len(spans)))

        if len(pending) > MAX_REPLACE_BLOCKS:
            raise AppError(
                400,
                "search_replace_too_many",
                params={"limit": MAX_REPLACE_BLOCKS},
            )

        if not pending:
            return {
                "dry_run": False,
                "blocks": 0,
                "pages": 0,
                "replacements": 0,
                "truncated": False,
                "items": [],
            }

        expected_map = payload.expected_revisions or {}
        page_rows: dict[int, dict[str, Any]] = {}
        for row, *_ in pending:
            pid = int(row["page_id"])
            if pid not in page_rows:
                page_rows[pid] = row
        affected_pages = sorted(page_rows)

        # Check optimistic locks for all affected pages before mutating any state so every
        # conflicting page is reported at once and no orphan snapshots or writes are created.
        pre_revisions: dict[int, int] = {}
        conflicting_pages: list[dict[str, Any]] = []
        for page_id in affected_pages:
            current_rev = writer.revision(page_id)
            pre_revisions[page_id] = current_rev
            expected = expected_map.get(page_id)
            if expected is not None and current_rev != expected:
                conflicting_pages.append(
                    {
                        "page_id": page_id,
                        "label": _page_label(page_rows[page_id]),
                        "expected_revision": expected,
                        "current_revision": current_rev,
                    }
                )
        if conflicting_pages:
            raise AppError(
                409,
                "search_replace_conflict",
                extra={"conflicting_pages": conflicting_pages},
            )

        # Ensure every affected page has a restorable pre-replace snapshot before mutating blocks.
        for page_id in affected_pages:
            pre_rev = pre_revisions[page_id]
            recent = revstore.latest_revisions(writer.conn, page_id, limit=1)
            if not recent or int(recent[0]["revision"]) != pre_rev:
                revisionssvc.record_snapshot(
                    writer.conn,
                    page_id,
                    revision=pre_rev,
                    actor=actor,
                    trigger="autosave",
                )

        for page_id in affected_pages:
            expected = expected_map.get(page_id)
            changed = writer.bump_revision(page_id, expected)
            if expected is not None and changed != 1:
                raise AppError(
                    409,
                    "search_replace_conflict",
                    extra={
                        "conflicting_pages": [
                            {
                                "page_id": page_id,
                                "label": _page_label(page_rows[page_id]),
                                "expected_revision": expected,
                                "current_revision": writer.revision(page_id),
                            }
                        ]
                    },
                )

        total_replacements = 0
        for row, _grid, updated_content, updated_grid, _, _, rcount in pending:
            block_id = int(row["block_id"])
            if updated_grid is not None:
                writer.upsert_table(block_id, updated_grid)
            elif updated_content is not None:
                blockssvc.rebase_block_tags_if_changed(
                    writer, block_id, str(row["content"] or ""), updated_content
                )
                writer.update_fields(block_id, {"content": updated_content})
            writer.mark_edited(block_id)
            total_replacements += rcount

        for page_id in affected_pages:
            new_rev = writer.revision(page_id)
            updated_revisions[page_id] = new_rev
            revisionssvc.record_snapshot(
                writer.conn,
                page_id,
                revision=new_rev,
                actor=actor,
                trigger="bulk_replace",
            )

        auditsvc.record(
            writer.conn,
            actor,
            "search.bulk_replace",
            resource_type="project",
            resource_id=project_id,
            payload={
                "find": payload.find,
                "replace": payload.replace,
                "case_sensitive": payload.case_sensitive,
                "whole_word": payload.whole_word,
                "include_tables": payload.include_tables,
                "collection_id": payload.collection_id,
                "status": payload.status,
                "blocks": len(pending),
                "pages": len(affected_pages),
                "replacements": total_replacements,
            },
        )

        items = [
            _replace_item(
                row,
                grid=grid,
                passages=found,
                passage_count=pcount,
                replacement_count=rcount,
                annotation_revision=updated_revisions[int(row["page_id"])],
            )
            for row, grid, _, _, found, pcount, rcount in pending
        ]

    # Triggers on `blocks` and `tables` marked every changed block in `search_dirty`.
    index.refresh()
    for page_id, new_rev in updated_revisions.items():
        _notify_live(page_id, new_rev, actor)

    return {
        "dry_run": False,
        "blocks": len(items),
        "pages": len(updated_revisions),
        "replacements": sum(item["replacement_count"] for item in items),
        "truncated": False,
        "items": items,
    }
