"""SQLite adapter for manual Value Layer overrides (`cell_values`)."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from ..db import connect

_CHUNK = 500


def _now_iso() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def get_for_blocks(block_ids: list[int]) -> dict[tuple[int, int, int], dict[str, Any]]:
    """Return manual cell overrides keyed by ``(block_id, r, c)`` for the given blocks."""
    if not block_ids:
        return {}
    out: dict[tuple[int, int, int], dict[str, Any]] = {}
    with connect() as conn:
        for start in range(0, len(block_ids), _CHUNK):
            chunk = [int(bid) for bid in block_ids[start : start + _CHUNK]]
            placeholders = ",".join("?" for _ in chunk)
            rows = conn.execute(
                "SELECT block_id, r, c, value, text_at_decision, user_id, decided_at "
                f"FROM cell_values WHERE block_id IN ({placeholders})",
                chunk,
            ).fetchall()
            for row in rows:
                item = dict(row)
                out[(int(item["block_id"]), int(item["r"]), int(item["c"]))] = item
    return out


def get_for_block(block_id: int) -> dict[tuple[int, int], dict[str, Any]]:
    """Return manual cell overrides keyed by ``(r, c)`` for one table block."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT block_id, r, c, value, text_at_decision, user_id, decided_at "
            "FROM cell_values WHERE block_id=?",
            (block_id,),
        ).fetchall()
    return {(int(row["r"]), int(row["c"])): dict(row) for row in rows}


def upsert(
    block_id: int,
    r: int,
    c: int,
    value: str,
    text_at_decision: str,
    user_id: int | None,
) -> dict[str, Any]:
    """Insert or replace one manual cell override and return the stored row."""
    decided_at = _now_iso()
    with connect() as conn:
        conn.execute(
            "INSERT INTO cell_values (block_id, r, c, value, text_at_decision, user_id, decided_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(block_id, r, c) DO UPDATE SET "
            "value=excluded.value, text_at_decision=excluded.text_at_decision, "
            "user_id=excluded.user_id, decided_at=excluded.decided_at",
            (block_id, r, c, value, text_at_decision, user_id, decided_at),
        )
    return {
        "block_id": block_id,
        "r": r,
        "c": c,
        "value": value,
        "text_at_decision": text_at_decision,
        "user_id": user_id,
        "decided_at": decided_at,
    }


def delete(block_id: int, r: int, c: int) -> bool:
    """Delete one manual cell override; returns True if a row was removed."""
    with connect() as conn:
        cursor = conn.execute(
            "DELETE FROM cell_values WHERE block_id=? AND r=? AND c=?",
            (block_id, r, c),
        )
    return cursor.rowcount > 0
