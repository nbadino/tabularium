"""Reading and writing the annotation tables, for the prefill generators.

The generators commit after every block on purpose: the event they emit says "what the
UI shows already exists on the server", and an uncommitted row is invisible to the other
connections. That is a transaction decision, so it belongs with the queries, not in the
service that decides which block to keep.

`writing()` is a small unit of work: the caller keeps the scope (one page) and the order
of operations, the adapter owns the SQL.
"""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from ..db import connect
from .pages import grid_hash


class PageWriter:
    """One write scope: a page being prefilled."""

    def __init__(self, conn: sqlite3.Connection) -> None:
        self._conn = conn

    # --- reads ---------------------------------------------------------
    def page(self, page_id: int, project_id: int) -> dict[str, Any] | None:
        row = self._conn.execute(
            "SELECT * FROM pages WHERE id=? AND project_id=?", (page_id, project_id)
        ).fetchone()
        return dict(row) if row is not None else None

    def has_blocks(self, page_id: int) -> bool:
        return (
            self._conn.execute(
                "SELECT 1 FROM blocks WHERE page_id=? LIMIT 1", (page_id,)
            ).fetchone()
            is not None
        )

    def human_blocks(self, page_id: int) -> int:
        """Blocks a person drew or verified: what `replace_drafts` never deletes."""
        row = self._conn.execute(
            "SELECT COUNT(*) FROM blocks WHERE page_id=? AND (prefill_source IS NULL OR confirmed=1 OR edited=1)",
            (page_id,),
        ).fetchone()
        return int(row[0] or 0)

    def next_order_idx(self, page_id: int) -> int:
        """Next reading-order index after any blocks currently on `page_id`."""
        row = self._conn.execute(
            "SELECT COALESCE(MAX(order_idx), -1) FROM blocks WHERE page_id=?",
            (page_id,),
        ).fetchone()
        return int(row[0]) + 1 if row is not None else 0

    # --- writes --------------------------------------------------------
    def replace_blocks(
        self, page_id: int, mode: str, *, clear_consensus: bool = True
    ) -> dict[str, int]:
        """Delete the blocks the chosen mode allows, and say how many went."""
        if mode == "merge":
            return {"blocks": 0, "grids": 0}
        if mode == "replace_drafts":
            # Only prefill drafts: human work (hand-drawn, confirmed or corrected
            # blocks) is never a draft, whatever its source.
            rows = self._conn.execute(
                "SELECT id FROM blocks WHERE page_id=? AND prefill_source IS NOT NULL "
                "AND confirmed=0 AND edited=0",
                (page_id,),
            ).fetchall()
        else:  # replace / replace_all
            # Wiping every block on an approved/exported page invalidates its approval
            # even in solo projects without a `page_work` row. Unless this comes from
            # adopting an active comparison model (`clear_consensus=False`), also mark
            # older consensus comparisons superseded so stale diffs do not reappear.
            if clear_consensus:
                self._conn.execute(
                    "UPDATE pages "
                    "SET status = CASE WHEN status IN ('approved','exported') THEN 'review' ELSE status END, "
                    "    consensus_cleared_through = MAX("
                    "        consensus_cleared_through, "
                    "        COALESCE((SELECT MAX(run_id) FROM consensus_outputs WHERE page_id=?), 0)"
                    "    ) "
                    "WHERE id=?",
                    (page_id, page_id),
                )
            else:
                self._conn.execute(
                    "UPDATE pages SET status='review' WHERE id=? AND status IN ('approved','exported')",
                    (page_id,),
                )
            rows = self._conn.execute(
                "SELECT id FROM blocks WHERE page_id=?", (page_id,)
            ).fetchall()
        ids = [row["id"] for row in rows]
        if not ids:
            return {"blocks": 0, "grids": 0}
        placeholders = ",".join("?" for _ in ids)
        grids = self._conn.execute(
            f"SELECT COUNT(*) AS n FROM tables WHERE block_id IN ({placeholders})", ids
        ).fetchone()["n"]
        self._conn.execute(f"DELETE FROM blocks WHERE id IN ({placeholders})", ids)
        return {"blocks": len(ids), "grids": int(grids or 0)}

    def kept_boxes(self, page_id: int) -> list[tuple[float, float, float, float]]:
        """Boxes of the blocks on the page now: after `replace_blocks`, the ones it kept."""
        rows = self._conn.execute(
            "SELECT points FROM blocks WHERE page_id=?", (page_id,)
        ).fetchall()
        boxes = []
        for row in rows:
            points = json.loads(row["points"] or "[]")
            if points:
                xs, ys = [p[0] for p in points], [p[1] for p in points]
                boxes.append((min(xs), min(ys), max(xs), max(ys)))
        return boxes

    def insert_block(
        self,
        page_id: int,
        *,
        label: str,
        points: list[list[float]],
        content: str,
        order_idx: int,
        prefill_source: str,
        recognition_run_id: int | None = None,
        kind: str = "rect",
    ) -> int:
        cursor = self._conn.execute(
            "INSERT INTO blocks (page_id, label, kind, points, content, order_idx, "
            "prefill_source, confirmed, recognition_run_id) VALUES (?,?,?,?,?,?,?,0,?)",
            (
                page_id,
                label,
                kind,
                json.dumps(points),
                content,
                order_idx,
                prefill_source,
                recognition_run_id,
            ),
        )
        return int(cursor.lastrowid or 0)

    def upsert_grid(self, block_id: int, grid: dict[str, Any]) -> None:
        grid_json = json.dumps(grid)
        self._conn.execute(
            "INSERT INTO tables (block_id, grid_json, grid_hash) VALUES (?, ?, ?) "
            "ON CONFLICT(block_id) DO UPDATE SET grid_json=excluded.grid_json, "
            "grid_hash=excluded.grid_hash, updated_at=datetime('now')",
            (block_id, grid_json, grid_hash(grid_json)),
        )

    def bump_revision(self, page_id: int) -> int:
        """Advance the page revision after a prefill wrote to it, and return it.

        Without this, an approved page kept its approval (the trigger watches the
        revision) and another editor's autosave could overwrite the drafts unawares.
        """
        self._conn.execute(
            "UPDATE pages SET annotation_revision=annotation_revision+1 WHERE id=?", (page_id,)
        )
        row = self._conn.execute(
            "SELECT annotation_revision FROM pages WHERE id=?", (page_id,)
        ).fetchone()
        self._conn.commit()
        return int(row[0]) if row is not None else 0

    def commit(self) -> None:
        """Make the rows so far visible to the other connections."""
        self._conn.commit()


class ReadOnlyPageWriter(PageWriter):
    """The same scope with every write turned into a no-op.

    A consensus run sends the page through the prefill pipeline only to see what a
    model returns. It reads the page like a prefill does, but the annotations, the
    grids and the revision stay untouched; the caller keeps the emitted blocks.
    `has_blocks` answers yes so the pipeline never rotates the page master.
    """

    def __init__(self, conn: sqlite3.Connection) -> None:
        super().__init__(conn)
        self._next_id = 0

    def has_blocks(self, page_id: int) -> bool:
        return True

    def replace_blocks(
        self, page_id: int, mode: str, *, clear_consensus: bool = True
    ) -> dict[str, int]:
        return {"blocks": 0, "grids": 0}

    def insert_block(self, page_id: int, **_fields: Any) -> int:
        self._next_id += 1
        return self._next_id

    def upsert_grid(self, block_id: int, grid: dict[str, Any]) -> None:
        return None

    def bump_revision(self, page_id: int) -> int:
        return 0


@contextmanager
def writing() -> Iterator[PageWriter]:
    with connect() as conn:
        yield PageWriter(conn)


@contextmanager
def reading_only() -> Iterator[PageWriter]:
    with connect() as conn:
        yield ReadOnlyPageWriter(conn)
