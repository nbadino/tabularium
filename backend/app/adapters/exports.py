"""Reading the annotated corpus for export: pages, their blocks, their grids.

Phase P3b of `docs/architecture/program.md`. The builder decides which pages belong to
which family, how the split is made and what a report says; this module answers "what is
annotated". The difference matters because the second is what changes when the schema
does, and because a dataset built from a wrong read is wrong in a way nobody notices
until a model has learned it.
"""

from __future__ import annotations

import json
from typing import Any

from ..db import connect


def pages_with_blocks(
    project_id: int,
    *,
    approved_only: bool = False,
    collection_id: int | str | None = None,
) -> dict[int, dict[str, Any]]:
    """Pages with at least one block: {page_id: {"page", "blocks", "tables", "tags", "comments"}}.

    `tables` is `{block_id: grid}` as stored; the caller decides what provenance to
    stamp on the cells. Optional `approved_only` and `collection_id` (`"none"` for
    unassigned pages, or a numeric collection id) push filtering into SQL.
    """
    page_clauses = ["p.project_id = ?", "p.deleted_at IS NULL", "p.status != 'missing'"]
    params: list[Any] = [project_id]
    if approved_only:
        page_clauses.append("p.status IN ('approved', 'exported')")
    if collection_id == "none":
        page_clauses.append("p.collection_id IS NULL")
    elif collection_id is not None:
        page_clauses.append("p.collection_id = ?")
        params.append(int(collection_id))

    page_where = " AND ".join(page_clauses)
    # On an approved page the truth is what a person approved: a model draft
    # that arrived later (a recognition re-run) is not confirmed and is not
    # part of it. Otherwise evaluation and the dataset would take it for gold,
    # and the model would be measured and trained on its own output.
    block_filter = (
        "NOT (p.status IN ('approved', 'exported') "
        "AND b.prefill_source IS NOT NULL AND b.confirmed = 0)"
    )
    joined_where = f"{page_where} AND {block_filter}"
    query_params = tuple(params)

    with connect() as conn:
        pages = conn.execute(
            f"SELECT p.* FROM pages p WHERE {page_where} "
            "ORDER BY COALESCE(p.sort_order, 2147483647), p.rel_path, p.pdf_page, p.id",
            query_params,
        ).fetchall()
        if not pages:
            return {}

        blocks_by_page: dict[int, list[dict[str, Any]]] = {}
        for row in conn.execute(
            "SELECT b.* FROM blocks b "
            "JOIN pages p ON p.id = b.page_id "
            f"WHERE {joined_where} "
            "ORDER BY b.page_id, COALESCE(b.order_idx, 2147483647), b.id",
            query_params,
        ).fetchall():
            blocks_by_page.setdefault(int(row["page_id"]), []).append(dict(row))
        if not blocks_by_page:
            return {}

        tables_by_page: dict[int, dict[int, dict[str, Any]]] = {}
        for row in conn.execute(
            "SELECT t.block_id, t.grid_json, b.page_id FROM tables t "
            "JOIN blocks b ON b.id = t.block_id "
            "JOIN pages p ON p.id = b.page_id "
            f"WHERE {joined_where}",
            query_params,
        ).fetchall():
            try:
                grid = json.loads(row["grid_json"] or "{}")
            except (TypeError, ValueError):
                grid = {}
            tables_by_page.setdefault(int(row["page_id"]), {})[int(row["block_id"])] = grid

        tags_by_page: dict[int, dict[int, list[dict[str, Any]]]] = {}
        for row in conn.execute(
            "SELECT bt.id, bt.block_id, bt.tag_type, bt.start_offset, bt.end_offset, "
            "bt.attrs_json, bt.author, bt.created_at, b.page_id "
            "FROM block_tags bt "
            "JOIN blocks b ON b.id = bt.block_id "
            "JOIN pages p ON p.id = b.page_id "
            f"WHERE {joined_where} "
            "ORDER BY bt.start_offset, bt.end_offset, bt.id",
            query_params,
        ).fetchall():
            try:
                attrs = json.loads(row["attrs_json"] or "{}")
                if not isinstance(attrs, dict):
                    attrs = {}
            except (TypeError, ValueError):
                attrs = {}
            tags_by_page.setdefault(int(row["page_id"]), {}).setdefault(
                int(row["block_id"]), []
            ).append(
                {
                    "id": int(row["id"]),
                    "tag_type": str(row["tag_type"]),
                    "start_offset": int(row["start_offset"]),
                    "end_offset": int(row["end_offset"]),
                    "attrs": attrs,
                    "author": str(row["author"] or "local"),
                    "created_at": str(row["created_at"]),
                }
            )

        comments_by_page: dict[int, dict[int, list[dict[str, Any]]]] = {}
        for row in conn.execute(
            "SELECT bc.id, bc.block_id, bc.author, bc.body, bc.resolved, "
            "bc.created_at, bc.resolved_at, b.page_id "
            "FROM block_comments bc "
            "JOIN blocks b ON b.id = bc.block_id "
            "JOIN pages p ON p.id = b.page_id "
            f"WHERE {joined_where} "
            "ORDER BY bc.created_at, bc.id",
            query_params,
        ).fetchall():
            comments_by_page.setdefault(int(row["page_id"]), {}).setdefault(
                int(row["block_id"]), []
            ).append(
                {
                    "id": int(row["id"]),
                    "author": str(row["author"] or "local"),
                    "body": str(row["body"]),
                    "resolved": bool(row["resolved"]),
                    "created_at": str(row["created_at"]),
                    "resolved_at": row["resolved_at"],
                }
            )

    page_data: dict[int, dict[str, Any]] = {}
    for page in pages:
        pid = int(page["id"])
        page_blocks = blocks_by_page.get(pid)
        if not page_blocks:
            continue
        page_data[pid] = {
            "page": dict(page),
            "blocks": page_blocks,
            "tables": tables_by_page.get(pid, {}),
            "tags": tags_by_page.get(pid, {}),
            "comments": comments_by_page.get(pid, {}),
        }
    return page_data


def page_count(project_id: int) -> int:
    with connect() as conn:
        row = conn.execute(
            "SELECT COUNT(*) AS n FROM pages WHERE project_id=? AND deleted_at IS NULL AND status != 'missing'",
            (project_id,),
        ).fetchone()
    return int(row["n"]) if row is not None else 0


def eligible_page_status(project_id: int) -> dict[int, str]:
    """{page_id: status} of the pages `pages_with_blocks` would return, cheaply.

    Same rule: not missing, at least one block, and on an approved page an
    unconfirmed model draft does not count.
    """
    with connect() as conn:
        rows = conn.execute(
            "SELECT p.id, p.status FROM pages p WHERE p.project_id=? AND p.deleted_at IS NULL AND p.status != 'missing' "
            "AND EXISTS (SELECT 1 FROM blocks b WHERE b.page_id=p.id AND NOT ("
            "p.status IN ('approved','exported') AND b.prefill_source IS NOT NULL AND b.confirmed=0))",
            (project_id,),
        ).fetchall()
    return {int(row["id"]): str(row["status"]) for row in rows}


def page_changes_since(project_id: int, since: str) -> dict[int, str]:
    """{page_id: latest change} for pages approved, reviewed or edited after `since`.

    `since` and the result are UTC `YYYY-MM-DD HH:MM:SS`, SQLite's `datetime('now')`.
    A change is a block or grid save, a review-workflow step (`page_work`,
    `page_reviews`) or a page-level audit event (a direct approval).
    """
    with connect() as conn:
        rows = conn.execute(
            """
            SELECT page_id, MAX(at) AS at FROM (
                SELECT b.page_id AS page_id, b.updated_at AS at FROM blocks b
                UNION ALL SELECT b.page_id, t.updated_at FROM tables t JOIN blocks b ON b.id=t.block_id
                UNION ALL SELECT b.page_id, bt.created_at FROM block_tags bt JOIN blocks b ON b.id=bt.block_id
                UNION ALL SELECT page_id, updated_at FROM page_work
                UNION ALL SELECT page_id, created_at FROM page_reviews
                UNION ALL SELECT CAST(resource_id AS INTEGER), created_at FROM audit_events
                    WHERE resource_type='page'
            ) changes
            WHERE at > ? AND page_id IN (SELECT id FROM pages WHERE project_id=?)
            GROUP BY page_id
            """,
            (since, project_id),
        ).fetchall()
    return {int(row["page_id"]): str(row["at"]) for row in rows}
