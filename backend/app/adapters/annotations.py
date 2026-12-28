"""Reading and writing the annotation tables (P7 of `docs/architecture/program.md`).

The canvas autosaves on every change and the table grids hang off `blocks.id` with
`ON DELETE CASCADE`, so the order of these statements is part of the product: a block
updated in place keeps its grid, a block deleted takes it. The adapter owns the
statements and the transaction; `services/blocks.py` owns the decisions (which drafts
survive an autosave, when a conflict is a 409).
"""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from ..db import connect
from .pages import grid_hash

_SQL_IN_CHUNK = 500


def _chunked(ids: list[int], size: int = _SQL_IN_CHUNK) -> Iterator[list[int]]:
    for start in range(0, len(ids), size):
        yield ids[start : start + size]


class AnnotationWriter:
    def __init__(self, conn: sqlite3.Connection) -> None:
        self.conn = conn

    # --- reads ---------------------------------------------------------
    def page(self, page_id: int) -> dict[str, Any] | None:
        row = self.conn.execute("SELECT * FROM pages WHERE id=?", (page_id,)).fetchone()
        return dict(row) if row is not None else None

    def blocks(self, page_id: int) -> list[dict[str, Any]]:
        rows = self.conn.execute(
            "SELECT * FROM blocks WHERE page_id=? ORDER BY COALESCE(order_idx, 2147483647), id",
            (page_id,),
        ).fetchall()
        return [dict(row) for row in rows]

    def identities(self, page_id: int) -> list[dict[str, Any]]:
        """Every block id with the two flags the autosave reasons about."""
        rows = self.conn.execute(
            "SELECT id, prefill_source, confirmed FROM blocks WHERE page_id=?", (page_id,)
        ).fetchall()
        return [dict(row) for row in rows]

    def block(self, block_id: int) -> dict[str, Any] | None:
        row = self.conn.execute("SELECT * FROM blocks WHERE id=?", (block_id,)).fetchone()
        return dict(row) if row is not None else None

    def count_blocks(self, page_id: int) -> int:
        row = self.conn.execute(
            "SELECT COUNT(*) FROM blocks WHERE page_id=?", (page_id,)
        ).fetchone()
        return int(row[0]) if row is not None else 0

    def table(self, block_id: int) -> dict[str, Any] | None:
        row = self.conn.execute("SELECT * FROM tables WHERE block_id=?", (block_id,)).fetchone()
        return dict(row) if row is not None else None

    def tables_for_blocks(self, block_ids: list[int]) -> dict[int, dict[str, Any]]:
        """Fetch linked table rows for a batch of block IDs in one query per chunk."""
        if not block_ids:
            return {}
        tables_by_block: dict[int, dict[str, Any]] = {}
        for chunk in _chunked(block_ids):
            placeholders = ",".join("?" for _ in chunk)
            rows = self.conn.execute(
                f"SELECT * FROM tables WHERE block_id IN ({placeholders})", chunk
            ).fetchall()
            for row in rows:
                tables_by_block[int(row["block_id"])] = dict(row)
        return tables_by_block

    def tags_for_block(self, block_id: int) -> list[dict[str, Any]]:
        rows = self.conn.execute(
            "SELECT * FROM block_tags WHERE block_id=? ORDER BY start_offset, end_offset, id",
            (block_id,),
        ).fetchall()
        return [dict(row) for row in rows]

    def tags_for_blocks(self, block_ids: list[int]) -> dict[int, list[dict[str, Any]]]:
        """Fetch standoff tags for a batch of block IDs in one query per chunk."""
        if not block_ids:
            return {}
        grouped: dict[int, list[dict[str, Any]]] = {}
        for chunk in _chunked(block_ids):
            placeholders = ",".join("?" for _ in chunk)
            rows = self.conn.execute(
                f"SELECT * FROM block_tags WHERE block_id IN ({placeholders}) "
                "ORDER BY start_offset, end_offset, id",
                chunk,
            ).fetchall()
            for row in rows:
                grouped.setdefault(int(row["block_id"]), []).append(dict(row))
        return grouped

    def tags_for_page(self, page_id: int) -> dict[int, list[dict[str, Any]]]:
        rows = self.conn.execute(
            "SELECT bt.* FROM block_tags bt JOIN blocks b ON b.id = bt.block_id "
            "WHERE b.page_id=? ORDER BY bt.start_offset, bt.end_offset, bt.id",
            (page_id,),
        ).fetchall()
        grouped: dict[int, list[dict[str, Any]]] = {}
        for row in rows:
            grouped.setdefault(int(row["block_id"]), []).append(dict(row))
        return grouped

    def tag(self, tag_id: int) -> dict[str, Any] | None:
        row = self.conn.execute("SELECT * FROM block_tags WHERE id=?", (tag_id,)).fetchone()
        return dict(row) if row is not None else None

    def comments_for_block(self, block_id: int) -> list[dict[str, Any]]:
        rows = self.conn.execute(
            "SELECT * FROM block_comments WHERE block_id=? ORDER BY created_at, id",
            (block_id,),
        ).fetchall()
        return [dict(row) for row in rows]

    def comments_for_blocks(self, block_ids: list[int]) -> dict[int, list[dict[str, Any]]]:
        """Fetch editorial comments for a batch of block IDs in one query per chunk."""
        if not block_ids:
            return {}
        grouped: dict[int, list[dict[str, Any]]] = {}
        for chunk in _chunked(block_ids):
            placeholders = ",".join("?" for _ in chunk)
            rows = self.conn.execute(
                f"SELECT * FROM block_comments WHERE block_id IN ({placeholders}) "
                "ORDER BY created_at, id",
                chunk,
            ).fetchall()
            for row in rows:
                grouped.setdefault(int(row["block_id"]), []).append(dict(row))
        return grouped

    def comments_for_page(self, page_id: int) -> dict[int, list[dict[str, Any]]]:
        rows = self.conn.execute(
            "SELECT bc.* FROM block_comments bc JOIN blocks b ON b.id = bc.block_id "
            "WHERE b.page_id=? ORDER BY bc.created_at, bc.id",
            (page_id,),
        ).fetchall()
        grouped: dict[int, list[dict[str, Any]]] = {}
        for row in rows:
            grouped.setdefault(int(row["block_id"]), []).append(dict(row))
        return grouped

    def comment(self, comment_id: int) -> dict[str, Any] | None:
        row = self.conn.execute("SELECT * FROM block_comments WHERE id=?", (comment_id,)).fetchone()
        return dict(row) if row is not None else None

    def revision(self, page_id: int) -> int:
        row = self.conn.execute(
            "SELECT annotation_revision FROM pages WHERE id=?", (page_id,)
        ).fetchone()
        return int(row[0]) if row is not None else 0

    # --- writes --------------------------------------------------------
    def bump_revision(self, page_id: int, expected: int | None = None) -> int:
        """Increment the revision, optionally only if it still is `expected`.

        Returns the number of rows changed: 0 means another writer got there first.
        """
        if expected is None:
            self.conn.execute(
                "UPDATE pages SET annotation_revision=annotation_revision+1 WHERE id=?", (page_id,)
            )
            return 1
        return self.conn.execute(
            "UPDATE pages SET annotation_revision=annotation_revision+1 "
            "WHERE id=? AND annotation_revision=?",
            (page_id, expected),
        ).rowcount

    def update_block(
        self,
        block_id: int,
        *,
        label: str,
        kind: str,
        points: list,
        content: str,
        order_idx: int | None,
        confirmed: bool,
    ) -> None:
        self.conn.execute(
            "UPDATE blocks SET label=?, kind=?, points=?, content=?, "
            "order_idx=?, confirmed=?, updated_at=datetime('now') WHERE id=?",
            (label, kind, json.dumps(points), content, order_idx, 1 if confirmed else 0, block_id),
        )

    def update_blocks(self, updates: list[dict[str, Any]]) -> None:
        """Batch-update blocks whose persisted fields (including content) changed."""
        if not updates:
            return
        self.conn.executemany(
            "UPDATE blocks SET label=?, kind=?, points=?, content=?, "
            "order_idx=?, confirmed=?, updated_at=datetime('now') WHERE id=?",
            [
                (
                    u["label"],
                    u["kind"],
                    json.dumps(u["points"]),
                    u["content"],
                    u["order_idx"],
                    1 if u["confirmed"] else 0,
                    u["id"],
                )
                for u in updates
            ],
        )

    def update_blocks_metadata(self, updates: list[dict[str, Any]]) -> None:
        """Batch-update blocks whose non-content fields changed without touching ``content``.

        Omitting ``content`` from the ``SET`` clause avoids firing ``search_block_update``
        (``AFTER UPDATE OF content ON blocks``) for geometry/label/order-only edits.
        """
        if not updates:
            return
        self.conn.executemany(
            "UPDATE blocks SET label=?, kind=?, points=?, "
            "order_idx=?, confirmed=?, updated_at=datetime('now') WHERE id=?",
            [
                (
                    u["label"],
                    u["kind"],
                    json.dumps(u["points"]),
                    u["order_idx"],
                    1 if u["confirmed"] else 0,
                    u["id"],
                )
                for u in updates
            ],
        )

    def insert_block(
        self,
        page_id: int,
        *,
        label: str,
        kind: str,
        points: list,
        content: str,
        order_idx: int | None,
        confirmed: bool,
    ) -> int:
        cursor = self.conn.execute(
            "INSERT INTO blocks (page_id, label, kind, points, content, order_idx, confirmed) "
            "VALUES (?,?,?,?,?,?,?)",
            (page_id, label, kind, json.dumps(points), content, order_idx, 1 if confirmed else 0),
        )
        return int(cursor.lastrowid or 0)

    def mark_edited(self, block_id: int) -> None:
        """A person changed this block: it is no longer a replaceable draft."""
        self.conn.execute("UPDATE blocks SET edited=1 WHERE id=?", (block_id,))

    def mark_edited_blocks(self, block_ids: list[int]) -> None:
        """Batch-mark blocks as edited by a person (no longer replaceable drafts)."""
        if not block_ids:
            return
        for chunk in _chunked(block_ids):
            placeholders = ",".join("?" for _ in chunk)
            self.conn.execute(f"UPDATE blocks SET edited=1 WHERE id IN ({placeholders})", chunk)

    def restore_block(
        self,
        row: dict[str, Any],
        grid_json: str | None,
        tags: list[dict[str, Any]] | None = None,
        comments: list[dict[str, Any]] | None = None,
    ) -> None:
        """Put a deleted row back under its own id (ids are never reused)."""
        columns = ", ".join(row)
        marks = ", ".join("?" for _ in row)
        self.conn.execute(f"INSERT INTO blocks ({columns}) VALUES ({marks})", tuple(row.values()))
        if grid_json is not None:
            self.conn.execute(
                "INSERT INTO tables (block_id, grid_json, grid_hash) VALUES (?, ?, ?)",
                (row["id"], grid_json, grid_hash(grid_json)),
            )
        for tag_row in tags or []:
            tcols = ", ".join(tag_row)
            tmarks = ", ".join("?" for _ in tag_row)
            self.conn.execute(
                f"INSERT INTO block_tags ({tcols}) VALUES ({tmarks})", tuple(tag_row.values())
            )
        for comment_row in comments or []:
            ccols = ", ".join(comment_row)
            cmarks = ", ".join("?" for _ in comment_row)
            self.conn.execute(
                f"INSERT INTO block_comments ({ccols}) VALUES ({cmarks})",
                tuple(comment_row.values()),
            )

    def insert_tag(
        self,
        block_id: int,
        *,
        tag_type: str,
        start_offset: int,
        end_offset: int,
        attrs: dict[str, Any],
        author: str,
    ) -> int:
        cursor = self.conn.execute(
            "INSERT INTO block_tags (block_id, tag_type, start_offset, end_offset, attrs_json, author) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (
                block_id,
                tag_type,
                start_offset,
                end_offset,
                json.dumps(attrs, ensure_ascii=False),
                author,
            ),
        )
        return int(cursor.lastrowid or 0)

    def update_tag(self, tag_id: int, updates: dict[str, Any]) -> None:
        assignments = ", ".join(f"{key}=?" for key in updates)
        self.conn.execute(
            f"UPDATE block_tags SET {assignments} WHERE id=?",
            (*updates.values(), tag_id),
        )

    def delete_tag(self, tag_id: int) -> None:
        self.conn.execute("DELETE FROM block_tags WHERE id=?", (tag_id,))

    def apply_tag_rebase(
        self,
        updated: list[tuple[int, int, int]],
        deleted_ids: list[int],
    ) -> None:
        for tag_id, start_offset, end_offset in updated:
            self.conn.execute(
                "UPDATE block_tags SET start_offset=?, end_offset=? WHERE id=?",
                (start_offset, end_offset, tag_id),
            )
        if deleted_ids:
            placeholders = ",".join("?" for _ in deleted_ids)
            self.conn.execute(f"DELETE FROM block_tags WHERE id IN ({placeholders})", deleted_ids)

    def insert_comment(self, block_id: int, *, author: str, body: str) -> int:
        cursor = self.conn.execute(
            "INSERT INTO block_comments (block_id, author, body) VALUES (?, ?, ?)",
            (block_id, author, body),
        )
        return int(cursor.lastrowid or 0)

    def update_comment(
        self,
        comment_id: int,
        *,
        body: str | None = None,
        resolved: bool | None = None,
    ) -> None:
        parts: list[str] = []
        values: list[Any] = []
        if body is not None:
            parts.append("body=?")
            values.append(body)
        if resolved is not None:
            parts.append("resolved=?")
            values.append(1 if resolved else 0)
            parts.append("resolved_at=datetime('now')" if resolved else "resolved_at=NULL")
        if parts:
            self.conn.execute(
                f"UPDATE block_comments SET {', '.join(parts)} WHERE id=?",
                (*values, comment_id),
            )

    def delete_comment(self, comment_id: int) -> None:
        self.conn.execute("DELETE FROM block_comments WHERE id=?", (comment_id,))

    def delete_blocks(self, ids: list[int]) -> None:
        if not ids:
            return
        for chunk in _chunked(ids):
            placeholders = ",".join("?" for _ in chunk)
            self.conn.execute(f"DELETE FROM blocks WHERE id IN ({placeholders})", chunk)

    def update_fields(self, block_id: int, updates: dict[str, Any]) -> None:
        """Patch the fields the caller already encoded (points as JSON, confirmed as 0/1)."""
        assignments = ", ".join(f"{key}=?" for key in updates)
        self.conn.execute(
            f"UPDATE blocks SET {assignments}, updated_at=datetime('now') WHERE id=?",
            (*updates.values(), block_id),
        )

    def delete_page_blocks(self, page_id: int) -> int:
        """Delete every block of a page (grids follow by cascade); returns how many."""
        count = self.count_blocks(page_id)
        self.conn.execute("DELETE FROM blocks WHERE page_id=?", (page_id,))
        return count

    def upsert_table(self, block_id: int, grid: dict) -> None:
        grid_json = json.dumps(grid)
        self.conn.execute(
            "INSERT INTO tables (block_id, grid_json, grid_hash) VALUES (?, ?, ?) "
            "ON CONFLICT(block_id) DO UPDATE SET "
            "grid_json=excluded.grid_json, grid_hash=excluded.grid_hash, updated_at=datetime('now')",
            (block_id, grid_json, grid_hash(grid_json)),
        )

    def delete_block(self, block_id: int) -> None:
        self.conn.execute("DELETE FROM blocks WHERE id=?", (block_id,))

    def mark_new(self, page_id: int) -> None:
        self.conn.execute("UPDATE pages SET status='new' WHERE id=?", (page_id,))

    def mark_annotated(self, page_id: int) -> None:
        self.conn.execute(
            "UPDATE pages SET status='annotated' WHERE id=? AND status='new'", (page_id,)
        )

    def commit(self) -> None:
        self.conn.commit()


@contextmanager
def writing() -> Iterator[AnnotationWriter]:
    with connect() as conn:
        yield AnnotationWriter(conn)
