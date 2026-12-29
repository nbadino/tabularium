"""SQLite adapter for project entities and explicit mention links."""

from __future__ import annotations

from collections.abc import Mapping
from datetime import UTC, datetime
from typing import Any

from ..db import connect

_ENTITY_COLS = (
    "id, project_id, kind, canonical_name, external_id, authority, notes, created_by, created_at"
)
_MENTION_COLS = (
    "id, project_id, column_name, mention_norm, mention_raw, entity_id, status, "
    "decided_by, decided_at"
)
_UPDATABLE_FIELDS = frozenset({"kind", "canonical_name", "external_id", "authority", "notes"})


def _now_iso() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def list_entities(project_id: int, *, kind: str | None = None) -> list[dict[str, Any]]:
    """Return entities for ``project_id``, optionally filtered by ``kind``."""
    with connect() as conn:
        if kind is not None:
            rows = conn.execute(
                f"SELECT {_ENTITY_COLS} FROM project_entities "
                "WHERE project_id=? AND kind=? "
                "ORDER BY canonical_name COLLATE NOCASE, id",
                (project_id, kind),
            ).fetchall()
        else:
            rows = conn.execute(
                f"SELECT {_ENTITY_COLS} FROM project_entities "
                "WHERE project_id=? "
                "ORDER BY kind, canonical_name COLLATE NOCASE, id",
                (project_id,),
            ).fetchall()
    return [dict(row) for row in rows]


def get_entity(project_id: int, entity_id: int) -> dict[str, Any] | None:
    """Return one entity belonging to ``project_id``, or ``None`` if absent or foreign."""
    with connect() as conn:
        row = conn.execute(
            f"SELECT {_ENTITY_COLS} FROM project_entities WHERE project_id=? AND id=?",
            (project_id, entity_id),
        ).fetchone()
    return dict(row) if row is not None else None


def create_entity(
    project_id: int,
    *,
    kind: str,
    canonical_name: str,
    external_id: str | None = None,
    authority: str | None = None,
    notes: str | None = None,
    created_by: int | None = None,
) -> dict[str, Any]:
    """Insert a new entity row inside ``project_id`` and return it."""
    created_at = _now_iso()
    with connect() as conn:
        cur = conn.execute(
            "INSERT INTO project_entities "
            "(project_id, kind, canonical_name, external_id, authority, notes, created_by, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                project_id,
                kind,
                canonical_name,
                external_id,
                authority,
                notes,
                created_by,
                created_at,
            ),
        )
        row_id = int(cur.lastrowid or 0)
        row = conn.execute(
            f"SELECT {_ENTITY_COLS} FROM project_entities WHERE id=?",
            (row_id,),
        ).fetchone()
    return dict(row)


def update_entity(
    project_id: int,
    entity_id: int,
    fields: Mapping[str, Any],
) -> dict[str, Any] | None:
    """Update allowed fields on an entity in ``project_id``; returns ``None`` if missing."""
    updates = {k: v for k, v in fields.items() if k in _UPDATABLE_FIELDS}
    if not updates:
        return get_entity(project_id, entity_id)
    assignments = ", ".join(f"{col}=?" for col in updates)
    params = [*updates.values(), project_id, entity_id]
    with connect() as conn:
        cursor = conn.execute(
            f"UPDATE project_entities SET {assignments} WHERE project_id=? AND id=?",
            params,
        )
        if cursor.rowcount == 0:
            return None
        row = conn.execute(
            f"SELECT {_ENTITY_COLS} FROM project_entities WHERE project_id=? AND id=?",
            (project_id, entity_id),
        ).fetchone()
    return dict(row) if row is not None else None


def delete_entity(project_id: int, entity_id: int) -> bool:
    """Delete an entity belonging to ``project_id``; SQLite sets linked mention IDs to NULL."""
    with connect() as conn:
        cursor = conn.execute(
            "DELETE FROM project_entities WHERE project_id=? AND id=?",
            (project_id, entity_id),
        )
    return cursor.rowcount > 0


def list_mentions(project_id: int) -> list[dict[str, Any]]:
    """Return all recorded mention decisions for ``project_id``."""
    with connect() as conn:
        rows = conn.execute(
            f"SELECT {_MENTION_COLS} FROM entity_mentions "
            "WHERE project_id=? ORDER BY column_name, mention_norm",
            (project_id,),
        ).fetchall()
    return [dict(row) for row in rows]


def upsert_mention(
    project_id: int,
    *,
    column_name: str,
    mention_norm: str,
    mention_raw: str,
    entity_id: int | None,
    status: str,
    decided_by: int | None = None,
) -> dict[str, Any]:
    """Insert or replace one mention link decision for ``(project_id, column_name, mention_norm)``."""
    decided_at = _now_iso()
    with connect() as conn:
        conn.execute(
            "INSERT INTO entity_mentions "
            "(project_id, column_name, mention_norm, mention_raw, entity_id, status, decided_by, decided_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(project_id, column_name, mention_norm) DO UPDATE SET "
            "mention_raw=excluded.mention_raw, entity_id=excluded.entity_id, "
            "status=excluded.status, decided_by=excluded.decided_by, decided_at=excluded.decided_at",
            (
                project_id,
                column_name,
                mention_norm,
                mention_raw,
                entity_id,
                status,
                decided_by,
                decided_at,
            ),
        )
        row = conn.execute(
            f"SELECT {_MENTION_COLS} FROM entity_mentions "
            "WHERE project_id=? AND column_name=? AND mention_norm=?",
            (project_id, column_name, mention_norm),
        ).fetchone()
    return dict(row)


def delete_mention(project_id: int, *, column_name: str, mention_norm: str) -> bool:
    """Remove a recorded mention decision; returns ``True`` if a row was deleted."""
    with connect() as conn:
        cursor = conn.execute(
            "DELETE FROM entity_mentions WHERE project_id=? AND column_name=? AND mention_norm=?",
            (project_id, column_name, mention_norm),
        )
    return cursor.rowcount > 0
