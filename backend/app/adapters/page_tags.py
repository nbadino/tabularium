"""Project-scoped color page tags and page-to-tag assignments.

Kept strictly separate from `block_tags`, which stores inline text-span
annotations on transcription blocks.
"""

from __future__ import annotations

import sqlite3
from typing import Any

from ..db import connect

_SQLITE_BIND_CHUNK = 500


def list_for_project(project_id: int) -> list[dict[str, Any]]:
    """All tags of a project ordered by name, with active non-missing page counts."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT pt.id, pt.project_id, pt.name, pt.color, pt.created_at, pt.updated_at, "
            "COUNT(p.id) AS pages "
            "FROM page_tags pt "
            "LEFT JOIN page_tag_assignments pta ON pta.tag_id = pt.id "
            "LEFT JOIN pages p ON p.id = pta.page_id "
            "AND p.project_id = pt.project_id "
            "AND p.deleted_at IS NULL "
            "AND p.status != 'missing' "
            "WHERE pt.project_id = ? "
            "GROUP BY pt.id "
            "ORDER BY pt.name COLLATE NOCASE, pt.id",
            (project_id,),
        ).fetchall()
    return [dict(row) for row in rows]


def get(
    project_id: int, tag_id: int, conn: sqlite3.Connection | None = None
) -> dict[str, Any] | None:
    """One tag with its active page count, only if it belongs to the project."""
    query = (
        "SELECT pt.id, pt.project_id, pt.name, pt.color, pt.created_at, pt.updated_at, "
        "COUNT(p.id) AS pages "
        "FROM page_tags pt "
        "LEFT JOIN page_tag_assignments pta ON pta.tag_id = pt.id "
        "LEFT JOIN pages p ON p.id = pta.page_id "
        "AND p.project_id = pt.project_id "
        "AND p.deleted_at IS NULL "
        "AND p.status != 'missing' "
        "WHERE pt.id = ? AND pt.project_id = ? "
        "GROUP BY pt.id"
    )
    if conn is not None:
        row = conn.execute(query, (tag_id, project_id)).fetchone()
    else:
        with connect() as own:
            row = own.execute(query, (tag_id, project_id)).fetchone()
    return dict(row) if row is not None else None


def create(project_id: int, name: str, color: str) -> dict[str, Any] | None:
    """Create a project tag; returns `None` when the name is already taken (case-insensitive)."""
    with connect() as conn:
        try:
            cur = conn.execute(
                "INSERT INTO page_tags (project_id, name, color) VALUES (?, ?, ?)",
                (project_id, name, color),
            )
        except sqlite3.IntegrityError:
            return None
        row_id = cur.lastrowid
        return get(project_id, int(row_id), conn) if row_id is not None else None


def update(
    project_id: int,
    tag_id: int,
    *,
    name: str | None = None,
    color: str | None = None,
) -> dict[str, Any] | None:
    """Rename and/or recolor a tag; raises `sqlite3.IntegrityError` on duplicate name."""
    sets: list[str] = []
    params: list[Any] = []
    if name is not None:
        sets.append("name = ?")
        params.append(name)
    if color is not None:
        sets.append("color = ?")
        params.append(color)
    if not sets:
        return get(project_id, tag_id)
    sets.append("updated_at = datetime('now')")
    params.extend([tag_id, project_id])
    with connect() as conn:
        conn.execute(
            f"UPDATE page_tags SET {', '.join(sets)} WHERE id = ? AND project_id = ?",
            params,
        )
        return get(project_id, tag_id, conn)


def delete(project_id: int, tag_id: int) -> bool:
    """Delete a tag (cascade deletes its page assignments). Returns True if a row was removed."""
    with connect() as conn:
        cur = conn.execute(
            "DELETE FROM page_tags WHERE id = ? AND project_id = ?",
            (tag_id, project_id),
        )
        return cur.rowcount > 0


def foreign_pages(project_id: int, page_ids: list[int]) -> list[int]:
    """Page IDs in the list that do not belong to `project_id` (or are soft-deleted)."""
    unique = list(dict.fromkeys(int(pid) for pid in page_ids))
    if not unique:
        return []
    own: set[int] = set()
    with connect() as conn:
        for i in range(0, len(unique), _SQLITE_BIND_CHUNK):
            chunk = unique[i : i + _SQLITE_BIND_CHUNK]
            marks = ",".join("?" for _ in chunk)
            rows = conn.execute(
                f"SELECT id FROM pages WHERE project_id = ? AND deleted_at IS NULL AND id IN ({marks})",
                (project_id, *chunk),
            ).fetchall()
            own.update(int(r["id"]) for r in rows)
    return [pid for pid in unique if pid not in own]


def foreign_tags(project_id: int, tag_ids: list[int]) -> list[int]:
    """Tag IDs in the list that do not belong to `project_id`."""
    unique = list(dict.fromkeys(int(tid) for tid in tag_ids))
    if not unique:
        return []
    own: set[int] = set()
    with connect() as conn:
        for i in range(0, len(unique), _SQLITE_BIND_CHUNK):
            chunk = unique[i : i + _SQLITE_BIND_CHUNK]
            marks = ",".join("?" for _ in chunk)
            rows = conn.execute(
                f"SELECT id FROM page_tags WHERE project_id = ? AND id IN ({marks})",
                (project_id, *chunk),
            ).fetchall()
            own.update(int(r["id"]) for r in rows)
    return [tid for tid in unique if tid not in own]


def bulk_assign(
    project_id: int,
    page_ids: list[int],
    *,
    add_tag_ids: list[int],
    remove_tag_ids: list[int],
) -> dict[str, int]:
    """Add and/or remove tags across pages of `project_id` in a single transaction."""
    unique_pages = list(dict.fromkeys(int(pid) for pid in page_ids))
    remove_set = set(int(tid) for tid in remove_tag_ids)
    unique_remove = list(dict.fromkeys(int(tid) for tid in remove_tag_ids))
    unique_add = [
        tid for tid in dict.fromkeys(int(t) for t in add_tag_ids) if tid not in remove_set
    ]
    added = 0
    removed = 0
    if not unique_pages or (not unique_add and not unique_remove):
        return {"pages": len(unique_pages), "added": 0, "removed": 0}
    with connect() as conn:
        if unique_add:
            for tid in unique_add:
                for i in range(0, len(unique_pages), _SQLITE_BIND_CHUNK):
                    chunk = unique_pages[i : i + _SQLITE_BIND_CHUNK]
                    marks = ",".join("?" for _ in chunk)
                    cur = conn.execute(
                        "INSERT OR IGNORE INTO page_tag_assignments (page_id, tag_id) "
                        "SELECT p.id, pt.id "
                        "FROM pages p JOIN page_tags pt ON pt.project_id = p.project_id "
                        f"WHERE p.project_id = ? AND p.deleted_at IS NULL AND pt.id = ? AND p.id IN ({marks})",
                        (project_id, tid, *chunk),
                    )
                    added += cur.rowcount
        if unique_remove:
            for i in range(0, len(unique_pages), _SQLITE_BIND_CHUNK):
                page_chunk = unique_pages[i : i + _SQLITE_BIND_CHUNK]
                page_marks = ",".join("?" for _ in page_chunk)
                for j in range(0, len(unique_remove), _SQLITE_BIND_CHUNK):
                    tag_chunk = unique_remove[j : j + _SQLITE_BIND_CHUNK]
                    tag_marks = ",".join("?" for _ in tag_chunk)
                    cur = conn.execute(
                        "DELETE FROM page_tag_assignments "
                        f"WHERE page_id IN ({page_marks}) AND tag_id IN ({tag_marks}) "
                        "AND tag_id IN (SELECT id FROM page_tags WHERE project_id = ?)",
                        (*page_chunk, *tag_chunk, project_id),
                    )
                    removed += cur.rowcount
    return {"pages": len(unique_pages), "added": added, "removed": removed}


def tags_by_page_ids(
    project_id: int,
    page_ids: list[int],
    conn: sqlite3.Connection | None = None,
) -> dict[int, list[int]]:
    """Fetch `{page_id: [tag_id, ...]}` ordered by tag name for the given page IDs."""
    unique = list(dict.fromkeys(int(pid) for pid in page_ids))
    if not unique:
        return {}
    out: dict[int, list[int]] = {}

    def _run(c: sqlite3.Connection) -> None:
        cur = c.cursor()
        cur.row_factory = None
        for i in range(0, len(unique), _SQLITE_BIND_CHUNK):
            chunk = unique[i : i + _SQLITE_BIND_CHUNK]
            marks = ",".join("?" for _ in chunk)
            rows = cur.execute(
                "SELECT pta.page_id, pta.tag_id "
                "FROM page_tag_assignments pta "
                "JOIN page_tags pt ON pt.id = pta.tag_id "
                f"WHERE pt.project_id = ? AND pta.page_id IN ({marks}) "
                "ORDER BY pt.name COLLATE NOCASE, pt.id",
                (project_id, *chunk),
            ).fetchall()
            for page_id, tag_id in rows:
                out.setdefault(int(page_id), []).append(int(tag_id))

    if conn is not None:
        _run(conn)
    else:
        with connect() as own:
            _run(own)
    return out
