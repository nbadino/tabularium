"""Project-level reads that more than one service needs."""
from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from typing import Iterator
from typing import Any

from ..db import connect


def get(project_id: int) -> dict[str, Any] | None:
    with connect() as conn:
        row = conn.execute("SELECT * FROM projects WHERE id=?", (project_id,)).fetchone()
    return dict(row) if row is not None else None


def settings_json(project_id: int) -> dict[str, Any]:
    """The project's `settings_json`, decoded. Empty dict when the project is gone.

    A database that does not exist yet (a utility context, a test that evaluates
    without a project) also yields an empty dict: the caller is asking for project
    preferences, and "none" is a valid answer.
    """
    try:
        with connect() as conn:
            row = conn.execute(
                "SELECT settings_json FROM projects WHERE id=?", (project_id,)
            ).fetchone()
    except sqlite3.OperationalError:
        return {}
    if row is None:
        return {}
    try:
        value = json.loads(row["settings_json"] or "{}")
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def settings_json_or_none(project_id: int) -> dict[str, Any] | None:
    """Like `settings_json`, but `None` when the project does not exist.

    Callers that must answer 404 need the difference; callers that only want the
    preferences should not.
    """
    try:
        with connect() as conn:
            row = conn.execute(
                "SELECT settings_json FROM projects WHERE id=?", (project_id,)
            ).fetchone()
    except sqlite3.OperationalError:
        return None
    if row is None:
        return None
    try:
        value = json.loads(row["settings_json"] or "{}")
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


@contextmanager
def editing_settings(project_id: int) -> Iterator[dict[str, Any] | None]:
    """Read, change and write `settings_json` under SQLite's write lock.

    Every writer replaces the whole JSON, so a read and a write in two separate
    transactions let two saves erase each other. `None` when the project does not
    exist; an exception in the body discards the change.
    """
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT settings_json FROM projects WHERE id=?", (project_id,)).fetchone()
        if row is None:
            yield None
            return
        try:
            settings = json.loads(row["settings_json"] or "{}")
        except (TypeError, ValueError):
            settings = {}
        if not isinstance(settings, dict):
            settings = {}
        yield settings
        conn.execute(
            "UPDATE projects SET settings_json=? WHERE id=?",
            (json.dumps(settings, ensure_ascii=False), project_id),
        )


class MemberWriter:
    """Project membership and ownership: one transaction, statements only."""

    def __init__(self, conn) -> None:
        self.conn = conn

    def members(self, project_id: int, owner_id: int | None) -> list[dict[str, Any]]:
        rows = self.conn.execute(
            """SELECT u.id AS user_id, u.username, u.email, u.active, 'owner' AS role
               FROM users u WHERE u.id=?
               UNION ALL
               SELECT u.id, u.username, u.email, u.active, pm.role
               FROM project_members pm JOIN users u ON u.id=pm.user_id
               WHERE pm.project_id=? AND u.id != COALESCE(?, -1)
               ORDER BY role, username""",
            (owner_id, project_id, owner_id),
        ).fetchall()
        return [dict(row) for row in rows]

    def candidates(self, project_id: int, owner_id: int | None) -> list[dict[str, Any]]:
        rows = self.conn.execute(
            "SELECT id AS user_id, username, email, active, 'viewer' AS role FROM users "
            "WHERE active=1 AND id != ? AND id NOT IN "
            "(SELECT user_id FROM project_members WHERE project_id=?) ORDER BY username",
            (owner_id, project_id),
        ).fetchall()
        return [dict(row) for row in rows]

    def user(self, user_id: int) -> dict[str, Any] | None:
        row = self.conn.execute(
            "SELECT id, username, email, active FROM users WHERE id=?", (user_id,)
        ).fetchone()
        return dict(row) if row is not None else None

    def put_member(self, project_id: int, user_id: int, role: str) -> None:
        self.conn.execute(
            "INSERT INTO project_members(project_id,user_id,role) VALUES(?,?,?) "
            "ON CONFLICT(project_id,user_id) DO UPDATE SET role=excluded.role",
            (project_id, user_id, role),
        )

    def delete_member(self, project_id: int, user_id: int) -> int:
        return self.conn.execute(
            "DELETE FROM project_members WHERE project_id=? AND user_id=?",
            (project_id, user_id),
        ).rowcount

    def set_owner(self, project_id: int, user_id: int) -> None:
        self.conn.execute(
            "UPDATE projects SET owner_id=? WHERE id=?", (user_id, project_id)
        )


@contextmanager
def writing() -> Iterator[MemberWriter]:
    with connect() as conn:
        yield MemberWriter(conn)


def list_for_user(user_id: int | None, *, privileged: bool) -> list[dict[str, Any]]:
    """Every project the caller may see, newest first.

    `privileged` covers the local and admin modes, which see everything. The
    membership rule is the same as before: owner or listed member.
    """
    with connect() as conn:
        if privileged:
            rows = conn.execute(
                "SELECT * FROM projects ORDER BY created_at DESC"
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT DISTINCT p.* FROM projects p "
                "LEFT JOIN project_members pm ON pm.project_id = p.id "
                "WHERE p.owner_id = ? OR pm.user_id = ? "
                "ORDER BY p.created_at DESC",
                (user_id, user_id),
            ).fetchall()
    return [dict(row) for row in rows]


def create(
    name: str, *, root_dir: str, archive_dir: str | None, owner_id: int | None
) -> int:
    with connect() as conn:
        cursor = conn.execute(
            "INSERT INTO projects (name, root_dir, archive_dir, settings_json, owner_id) "
            "VALUES (?, ?, ?, '{}', ?)",
            (name, root_dir, archive_dir, owner_id),
        )
        return int(cursor.lastrowid or 0)


def _summaries_sql(project_ids: list[int]) -> str:
    placeholders = ",".join("?" for _ in project_ids)
    return f"""WITH new_with_blocks AS (
                    SELECT g.project_id, COUNT(DISTINCT g.id) AS n
                      FROM pages g
                      CROSS JOIN blocks b ON b.page_id = g.id
                     WHERE g.project_id IN ({placeholders}) AND g.status = 'new'
                     GROUP BY g.project_id
                ),
                page_edits AS (
                    SELECT g.project_id, MAX(a.created_at) AS edited_at
                      FROM pages g
                      CROSS JOIN audit_events a
                        ON a.resource_type = 'page' AND a.resource_id = g.id
                     WHERE g.project_id IN ({placeholders})
                     GROUP BY g.project_id
                ),
                work AS (
                    SELECT g.project_id,
                           SUM(g.status != 'missing') AS pages_count,
                           SUM(g.status IN ('approved','exported')) AS approved_pages,
                           SUM(g.status NOT IN ('missing','approved','exported','new'))
                             AS touched_pages,
                           MIN(CASE WHEN g.status != 'missing' THEN g.id END) AS cover_page_id,
                           MAX(g.created_at) AS added_at
                      FROM pages g WHERE g.project_id IN ({placeholders})
                     GROUP BY g.project_id
                )
                SELECT p.id, work.pages_count, work.approved_pages,
                       CASE WHEN work.project_id IS NULL THEN NULL
                            ELSE work.touched_pages + COALESCE(nwb.n, 0) END
                         AS to_check_pages,
                       work.cover_page_id,
                       MAX(p.created_at, COALESCE(work.added_at, ''), COALESCE(page_edits.edited_at, ''),
                           COALESCE((SELECT MAX(created_at) FROM recognition_runs
                                      WHERE project_id=p.id), ''),
                           COALESCE((SELECT MAX(created_at) FROM audit_events
                                      WHERE resource_type='project' AND resource_id=p.id), ''))
                         AS last_activity_at,
                       (SELECT COUNT(*) FROM users
                         WHERE active=1 AND (id=p.owner_id OR id IN
                           (SELECT user_id FROM project_members WHERE project_id=p.id)))
                         AS members_count,
                       (SELECT username FROM users WHERE id=p.owner_id) AS owner_name,
                       (SELECT role FROM project_members
                         WHERE project_id=p.id AND user_id=?) AS role
                  FROM projects p
                  LEFT JOIN work ON work.project_id=p.id
                  LEFT JOIN new_with_blocks nwb ON nwb.project_id=p.id
                  LEFT JOIN page_edits ON page_edits.project_id=p.id
                 WHERE p.id IN ({placeholders})"""


def summaries(project_ids: list[int], user_id: int | None) -> dict[int, dict[str, Any]]:
    """Progress, activity and role for a page of projects, in one statement instead of four each.

    `to_check_pages` counts what a person still has to look at: a page touched but not approved,
    or one a model has read (`new` with blocks). The rest of `pages_count` has not been read.

    The list used to run four queries per project (pages, membership, owner, active
    members): a screen with thirty projects meant a hundred and twenty round trips.
    """
    if not project_ids:
        return {}
    with connect() as conn:
        rows = conn.execute(
            _summaries_sql(project_ids),
            (*project_ids, *project_ids, *project_ids, user_id, *project_ids),
        ).fetchall()
    return {int(row["id"]): dict(row) for row in rows}


def workflow_stats(project_id: int) -> tuple[dict[str, int], dict[str, Any] | None]:
    """Status counts and the next page to work on, as the workflow screen shows them."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT status, COUNT(*) AS n FROM pages "
            "WHERE project_id=? AND status != 'missing' GROUP BY status",
            (project_id,),
        ).fetchall()
        next_page = conn.execute(
            "SELECT p.id, p.rel_path, p.status, p.issue_date, p.issue_no, p.page_no, "
            "COUNT(b.id) AS blocks FROM pages p LEFT JOIN blocks b ON b.page_id=p.id "
            "WHERE p.project_id=? AND p.status != 'missing' GROUP BY p.id "
            "ORDER BY CASE p.status WHEN 'new' THEN 0 WHEN 'annotated' THEN 1 "
            "WHEN 'qa' THEN 2 WHEN 'review' THEN 3 ELSE 4 END, p.rel_path LIMIT 1",
            (project_id,),
        ).fetchone()
    return (
        {str(row["status"]): int(row["n"]) for row in rows},
        dict(next_page) if next_page is not None else None,
    )


def activity(project_id: int, limit: int) -> list[dict[str, Any]]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT a.id, a.action, a.resource_type, a.resource_id, a.payload_json, "
            "a.created_at, COALESCE(u.username, json_extract(a.payload_json, '$.actor_name')) AS username "
            "FROM audit_events a "
            "LEFT JOIN users u ON u.id=a.actor_id "
            "WHERE (a.resource_type='project' AND a.resource_id=?) OR "
            "(a.resource_type='page' AND a.resource_id IN "
            "(SELECT id FROM pages WHERE project_id=?)) "
            "ORDER BY a.id DESC LIMIT ?",
            (project_id, project_id, limit),
        ).fetchall()
    return [dict(row) for row in rows]


def annotation_queue(project_id: int, limit: int) -> list[dict[str, Any]]:
    """Pages in working order, with their block and unconfirmed counts."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT p.id, p.rel_path, p.status, p.issue_date, p.issue_no, p.page_no, "
            "COUNT(b.id) AS blocks, SUM(CASE WHEN b.confirmed=0 THEN 1 ELSE 0 END) AS unconfirmed "
            # A page whose file is gone cannot be worked on: never the "next page".
            "FROM pages p LEFT JOIN blocks b ON b.page_id=p.id "
            "WHERE p.project_id=? AND p.status != 'missing' "
            "GROUP BY p.id ORDER BY CASE p.status WHEN 'new' THEN 0 WHEN 'annotated' THEN 1 "
            "WHEN 'qa' THEN 2 WHEN 'review' THEN 3 ELSE 4 END, unconfirmed DESC, "
            "p.rel_path LIMIT ?",
            (project_id, limit),
        ).fetchall()
    return [dict(row) for row in rows]


def prefill_sources(page_id: int) -> list[str]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT prefill_source FROM blocks WHERE page_id=?", (page_id,)
        ).fetchall()
    return [str(row["prefill_source"] or "") for row in rows]


def valid_page_ids(project_id: int, page_ids: list[int]) -> list[int]:
    """The requested ids that really belong to the project, sorted."""
    placeholders = ",".join("?" for _ in page_ids) or "NULL"
    with connect() as conn:
        rows = conn.execute(
            f"SELECT id FROM pages WHERE project_id=? AND id IN ({placeholders})",
            [project_id, *page_ids],
        ).fetchall()
    return sorted({int(row["id"]) for row in rows})


def page_ids(project_id: int) -> list[int]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT id FROM pages WHERE project_id=?", (project_id,)
        ).fetchall()
    return [int(row["id"]) for row in rows]


def delete(project_id: int) -> None:
    """Delete a project (its pages, blocks and grids follow by cascade)."""
    with connect() as conn:
        conn.execute("DELETE FROM projects WHERE id=?", (project_id,))


def review_inputs(project_id: int) -> list[dict[str, Any]]:
    """`(status, errors_json)` for every review of the project's pages."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT status, errors_json FROM page_reviews r JOIN pages p ON p.id=r.page_id "
            "WHERE p.project_id=?",
            (project_id,),
        ).fetchall()
    return [dict(row) for row in rows]

