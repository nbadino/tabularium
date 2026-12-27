"""SQLite persistence for per-page revision snapshots (`page_revisions`).

All SQL statements touching `page_revisions` and snapshot capture/restore live here so services
remain free of raw SQL.
"""

from __future__ import annotations

import json
import sqlite3
from typing import Any


def capture_page_snapshot(conn: sqlite3.Connection, page_id: int) -> dict[str, Any]:
    """Read the page's full annotation state (blocks, linked table grids, tags, comments)."""
    block_rows = conn.execute(
        "SELECT * FROM blocks WHERE page_id=? ORDER BY COALESCE(order_idx, 2147483647), id",
        (page_id,),
    ).fetchall()

    table_rows = conn.execute(
        "SELECT t.block_id, t.grid_json FROM tables t "
        "JOIN blocks b ON b.id = t.block_id WHERE b.page_id=?",
        (page_id,),
    ).fetchall()
    grids_by_block: dict[int, dict[str, Any] | None] = {}
    for row in table_rows:
        try:
            parsed = json.loads(row["grid_json"] or "{}")
            grids_by_block[int(row["block_id"])] = parsed if parsed else None
        except (TypeError, ValueError):
            grids_by_block[int(row["block_id"])] = None

    tag_rows = conn.execute(
        "SELECT bt.* FROM block_tags bt JOIN blocks b ON b.id = bt.block_id "
        "WHERE b.page_id=? ORDER BY bt.start_offset, bt.end_offset, bt.id",
        (page_id,),
    ).fetchall()
    tags_by_block: dict[int, list[dict[str, Any]]] = {}
    for row in tag_rows:
        try:
            attrs = json.loads(row["attrs_json"] or "{}")
            if not isinstance(attrs, dict):
                attrs = {}
        except (TypeError, ValueError):
            attrs = {}
        tags_by_block.setdefault(int(row["block_id"]), []).append(
            {
                "tag_type": str(row["tag_type"]),
                "start_offset": int(row["start_offset"]),
                "end_offset": int(row["end_offset"]),
                "attrs": attrs,
                "author": str(row["author"] or "local"),
            }
        )

    comment_rows = conn.execute(
        "SELECT bc.* FROM block_comments bc JOIN blocks b ON b.id = bc.block_id "
        "WHERE b.page_id=? ORDER BY bc.created_at, bc.id",
        (page_id,),
    ).fetchall()
    comments_by_block: dict[int, list[dict[str, Any]]] = {}
    for row in comment_rows:
        comments_by_block.setdefault(int(row["block_id"]), []).append(
            {
                "author": str(row["author"] or "local"),
                "body": str(row["body"]),
                "resolved": bool(row["resolved"]),
                "created_at": str(row["created_at"]),
                "resolved_at": row["resolved_at"],
            }
        )

    blocks: list[dict[str, Any]] = []
    for row in block_rows:
        bid = int(row["id"])
        try:
            points = json.loads(row["points"] or "[]")
        except (TypeError, ValueError):
            points = []
        blocks.append(
            {
                "id": bid,
                "label": str(row["label"]),
                "kind": str(row["kind"] or "rect"),
                "points": [[float(px), float(py)] for px, py in points],
                "content": str(row["content"] or ""),
                "order_idx": row["order_idx"],
                "prefill_source": row["prefill_source"],
                "confirmed": bool(row["confirmed"]),
                "edited": bool(row["edited"]) if "edited" in row.keys() else False,
                "grid": grids_by_block.get(bid),
                "tags": tags_by_block.get(bid, []),
                "comments": comments_by_block.get(bid, []),
            }
        )
    return {"blocks": blocks}


def latest_revisions(
    conn: sqlite3.Connection, page_id: int, limit: int = 2
) -> list[dict[str, Any]]:
    """Return up to `limit` newest revisions for a page (newest first)."""
    rows = conn.execute(
        "SELECT * FROM page_revisions WHERE page_id=? ORDER BY id DESC LIMIT ?",
        (page_id, limit),
    ).fetchall()
    return [dict(r) for r in rows]


def insert_revision(
    conn: sqlite3.Connection,
    *,
    page_id: int,
    revision: int,
    actor_id: int | None,
    actor_name: str,
    trigger: str,
    summary_json: str,
    snapshot_json: str,
    created_at: str | None = None,
) -> int:
    if created_at is not None:
        cur = conn.execute(
            "INSERT INTO page_revisions "
            "(page_id, revision, actor_id, actor_name, trigger, summary_json, snapshot_json, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                page_id,
                revision,
                actor_id,
                actor_name,
                trigger,
                summary_json,
                snapshot_json,
                created_at,
            ),
        )
    else:
        cur = conn.execute(
            "INSERT INTO page_revisions "
            "(page_id, revision, actor_id, actor_name, trigger, summary_json, snapshot_json) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (page_id, revision, actor_id, actor_name, trigger, summary_json, snapshot_json),
        )
    return int(cur.lastrowid or 0)


def update_revision(
    conn: sqlite3.Connection,
    revision_id: int,
    *,
    revision: int,
    summary_json: str,
    snapshot_json: str,
    created_at: str | None = None,
) -> None:
    if created_at is not None:
        conn.execute(
            "UPDATE page_revisions "
            "SET revision=?, summary_json=?, snapshot_json=?, created_at=? "
            "WHERE id=?",
            (revision, summary_json, snapshot_json, created_at, revision_id),
        )
    else:
        conn.execute(
            "UPDATE page_revisions "
            "SET revision=?, summary_json=?, snapshot_json=?, created_at=datetime('now') "
            "WHERE id=?",
            (revision, summary_json, snapshot_json, revision_id),
        )


def prune_autosaves(conn: sqlite3.Connection, page_id: int, limit: int) -> int:
    """Keep at most `limit` newest autosave rows per page; never delete milestones."""
    if limit < 0:
        return 0
    cur = conn.execute(
        "DELETE FROM page_revisions "
        "WHERE page_id=? AND trigger='autosave' AND id NOT IN ("
        "  SELECT id FROM page_revisions "
        "  WHERE page_id=? AND trigger='autosave' "
        "  ORDER BY id DESC LIMIT ?"
        ")",
        (page_id, page_id, limit),
    )
    return int(cur.rowcount or 0)


def list_revisions(
    conn: sqlite3.Connection,
    page_id: int,
    *,
    limit: int = 200,
    offset: int = 0,
) -> list[dict[str, Any]]:
    """List revision metadata newest first without loading snapshot_json."""
    rows = conn.execute(
        "SELECT pr.id, pr.page_id, pr.revision, pr.actor_id, "
        "COALESCE(u.username, pr.actor_name) AS actor_name, "
        "pr.trigger, pr.summary_json, pr.created_at "
        "FROM page_revisions pr "
        "LEFT JOIN users u ON u.id = pr.actor_id "
        "WHERE pr.page_id=? "
        "ORDER BY pr.id DESC LIMIT ? OFFSET ?",
        (page_id, limit, offset),
    ).fetchall()
    return [dict(r) for r in rows]


def get_revision(
    conn: sqlite3.Connection,
    page_id: int,
    revision_id: int,
) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT pr.id, pr.page_id, pr.revision, pr.actor_id, "
        "COALESCE(u.username, pr.actor_name) AS actor_name, "
        "pr.trigger, pr.summary_json, pr.snapshot_json, pr.created_at "
        "FROM page_revisions pr "
        "LEFT JOIN users u ON u.id = pr.actor_id "
        "WHERE pr.page_id=? AND pr.id=?",
        (page_id, revision_id),
    ).fetchone()
    return dict(row) if row is not None else None


def page_current_revision(conn: sqlite3.Connection, page_id: int) -> int | None:
    row = conn.execute(
        "SELECT annotation_revision FROM pages WHERE id=?",
        (page_id,),
    ).fetchone()
    return int(row["annotation_revision"]) if row is not None else None


def apply_snapshot(
    conn: sqlite3.Connection,
    page_id: int,
    snapshot: dict[str, Any],
) -> None:
    """Replace the page's blocks, linked table grids, tags, and comments with `snapshot`."""
    conn.execute("DELETE FROM blocks WHERE page_id=?", (page_id,))
    blocks = snapshot.get("blocks") or []
    for item in blocks:
        desired_id = item.get("id")
        points_json = json.dumps(item.get("points") or [])
        label = str(item.get("label") or "Text")
        kind = str(item.get("kind") or "rect")
        content = str(item.get("content") or "")
        order_idx = item.get("order_idx")
        prefill_source = item.get("prefill_source")
        confirmed = 1 if item.get("confirmed") else 0
        edited = 1 if item.get("edited") else 0

        use_id: int | None = None
        if isinstance(desired_id, int) and desired_id > 0:
            taken = conn.execute("SELECT 1 FROM blocks WHERE id=?", (desired_id,)).fetchone()
            if taken is None:
                use_id = desired_id

        if use_id is not None:
            conn.execute(
                "INSERT INTO blocks "
                "(id, page_id, label, kind, points, content, order_idx, prefill_source, confirmed, edited) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    use_id,
                    page_id,
                    label,
                    kind,
                    points_json,
                    content,
                    order_idx,
                    prefill_source,
                    confirmed,
                    edited,
                ),
            )
            block_id = use_id
        else:
            cur = conn.execute(
                "INSERT INTO blocks "
                "(page_id, label, kind, points, content, order_idx, prefill_source, confirmed, edited) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    page_id,
                    label,
                    kind,
                    points_json,
                    content,
                    order_idx,
                    prefill_source,
                    confirmed,
                    edited,
                ),
            )
            block_id = int(cur.lastrowid or 0)

        grid = item.get("grid")
        if isinstance(grid, dict) and grid:
            conn.execute(
                "INSERT INTO tables (block_id, grid_json) VALUES (?, ?)",
                (block_id, json.dumps(grid, ensure_ascii=False)),
            )

        for tag in item.get("tags") or []:
            attrs = tag.get("attrs") if isinstance(tag.get("attrs"), dict) else {}
            conn.execute(
                "INSERT INTO block_tags (block_id, tag_type, start_offset, end_offset, attrs_json, author) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (
                    block_id,
                    str(tag.get("tag_type") or "unclear"),
                    int(tag.get("start_offset") or 0),
                    int(tag.get("end_offset") or 0),
                    json.dumps(attrs, ensure_ascii=False),
                    str(tag.get("author") or "local"),
                ),
            )

        for comment in item.get("comments") or []:
            body = str(comment.get("body") or "").strip()
            if not body:
                continue
            conn.execute(
                "INSERT INTO block_comments (block_id, author, body, resolved, created_at, resolved_at) "
                "VALUES (?, ?, ?, ?, COALESCE(?, datetime('now')), ?)",
                (
                    block_id,
                    str(comment.get("author") or "local"),
                    body,
                    1 if comment.get("resolved") else 0,
                    comment.get("created_at"),
                    comment.get("resolved_at"),
                ),
            )

    if blocks:
        conn.execute("UPDATE pages SET status='annotated' WHERE id=? AND status='new'", (page_id,))
    else:
        conn.execute("UPDATE pages SET status='new' WHERE id=?", (page_id,))
