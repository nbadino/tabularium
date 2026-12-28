"""Persistence for recognition sessions: runs, their pages, and the reviewed blocks.

Phase P3b of `docs/architecture/program.md`. `services/recognition.py` decides when a
session starts, which page failed and how the state is derived; this module owns the
tables. The two are separate because the decisions are what the tests reason about, and
the queries are what changes when the schema does.
"""

from __future__ import annotations

import json
import sqlite3
from typing import Any

from ..db import connect


class ModelBusy(RuntimeError):
    """An inference session is already running; the id travels with the error."""

    def __init__(self, run_id: int) -> None:
        super().__init__(f"model run {run_id} is active")
        self.run_id = run_id


class PagesBusy(RuntimeError):
    """One of the requested pages is already in a queued or running session."""

    def __init__(self, run_id: int) -> None:
        super().__init__(f"pages already in run {run_id}")
        self.run_id = run_id


class MissingPages(RuntimeError):
    def __init__(self, ids: list[int]) -> None:
        super().__init__(f"pages not in project: {ids}")
        self.ids = ids


def active_provider() -> str | None:
    """The provider of the active compute profile, when the table is readable."""
    try:
        with connect() as conn:
            row = conn.execute(
                "SELECT provider FROM compute_profiles WHERE active=1 LIMIT 1"
            ).fetchone()
    except sqlite3.Error:
        return None
    return str(row["provider"]) if row is not None else None


def get(run_id: int) -> dict[str, Any] | None:
    with connect() as conn:
        row = conn.execute("SELECT * FROM recognition_runs WHERE id=?", (run_id,)).fetchone()
    return dict(row) if row is not None else None


def list_runs(project_id: int | None, limit: int) -> list[dict[str, Any]]:
    with connect() as conn:
        if project_id is None:
            rows = conn.execute(
                "SELECT * FROM recognition_runs ORDER BY id DESC LIMIT ?", (limit,)
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM recognition_runs WHERE project_id=? ORDER BY id DESC LIMIT ?",
                (project_id, limit),
            ).fetchall()
    return [dict(row) for row in rows]


_ITEM_METADATA_COLUMNS = (
    "i.id, i.run_id, i.page_id, i.state, i.detected, i.inserted, i.error, i.started_at, i.ended_at"
)


def items_for_run(run_id: int, *, results: str | int = "all") -> list[dict[str, Any]]:
    if results == "none":
        result_select = ""
        params: tuple[Any, ...] = (run_id,)
    elif results == "all":
        result_select = ", i.result_json"
        params = (run_id,)
    else:
        result_select = ", CASE WHEN i.page_id = ? THEN i.result_json ELSE NULL END AS result_json"
        params = (int(results), run_id)

    with connect() as conn:
        rows = conn.execute(
            f"""SELECT {_ITEM_METADATA_COLUMNS}{result_select},
                      p.rel_path, p.pdf_page, p.status AS page_status, p.collection_id,
                      (SELECT COUNT(*) FROM blocks b
                        WHERE b.recognition_run_id=i.run_id AND b.page_id=i.page_id) AS blocks,
                      (SELECT COUNT(*) FROM blocks b
                        WHERE b.recognition_run_id=i.run_id AND b.page_id=i.page_id
                          AND b.confirmed=0) AS drafts
                 FROM recognition_run_items i
                 JOIN pages p ON p.id=i.page_id
                WHERE i.run_id=? ORDER BY i.id""",
            params,
        ).fetchall()
    return [dict(row) for row in rows]


def check(project_id: int, page_ids: list[int], *, engine: str) -> None:
    """The conditions that must hold before queueing a session, checked first.

    Split from `create` because the service probes the endpoint between the check and
    the insert: probing before knowing that the model is already busy would report the
    wrong problem.
    """
    placeholders = ",".join("?" for _ in page_ids)
    with connect() as conn:
        if engine == "model":
            active = conn.execute(
                "SELECT id FROM recognition_runs "
                "WHERE engine='model' AND state IN ('queued','running') "
                "ORDER BY id LIMIT 1"
            ).fetchone()
            if active is not None:
                raise ModelBusy(int(active["id"]))
        busy = conn.execute(
            "SELECT r.id FROM recognition_runs r JOIN recognition_run_items i ON i.run_id = r.id "
            f"WHERE r.state IN ('queued','running') AND i.page_id IN ({placeholders}) LIMIT 1",
            page_ids,
        ).fetchone()
        if busy is not None:
            raise PagesBusy(int(busy["id"]))
        rows = conn.execute(
            f"SELECT id FROM pages WHERE project_id=? AND deleted_at IS NULL AND id IN ({placeholders})",
            (project_id, *page_ids),
        ).fetchall()
    found = {int(row["id"]) for row in rows}
    missing = [value for value in page_ids if value not in found]
    if missing:
        raise MissingPages(missing)


def create(
    project_id: int,
    page_ids: list[int],
    *,
    engine: str,
    mode: str,
    model_mode: str,
    stop_policy: str,
    owner_id: int | None,
    model_name: str,
    adapter_id: str,
    provider: str,
    endpoint: str | None,
    release: dict[str, Any] | None = None,
    profile_id: int | None = None,
) -> int:
    """Insert the job, the session and its pages. Returns the session id.

    `release` is the cloud instance the run uses (`resource_id`, `credential_ref`):
    the end-of-run release must stop that one, whatever the config says by then.
    `profile_id` is the saved model the run reads with instead of the active one
    (kept with the job's command, read back by `run_profile_id`).
    """
    placeholders = ",".join("?" for _ in page_ids)
    with connect() as conn:
        # The busy checks below guard nothing unless no other start can slip in
        # between them and the insert: take the write lock first.
        conn.execute("BEGIN IMMEDIATE")
        # One run at a time on the active model (one served model, one GPU). A saved
        # model is a service of its own, reached with its own key: it does not wait.
        if engine == "model" and profile_id is None:
            active = conn.execute(
                "SELECT r.id FROM recognition_runs r LEFT JOIN jobs j ON j.id = r.job_id "
                "WHERE r.engine='model' AND r.state IN ('queued','running') "
                "AND (j.command_json IS NULL OR json_extract(j.command_json, '$.profile_id') IS NULL) "
                "ORDER BY r.id LIMIT 1"
            ).fetchone()
            if active is not None:
                raise ModelBusy(int(active["id"]))
        # Two sessions on the same page step on each other: each removes drafts at the
        # start and writes its own, so both would survive doubled.
        busy = conn.execute(
            "SELECT r.id FROM recognition_runs r JOIN recognition_run_items i ON i.run_id = r.id "
            f"WHERE r.state IN ('queued','running') AND i.page_id IN ({placeholders}) LIMIT 1",
            page_ids,
        ).fetchone()
        if busy is not None:
            raise PagesBusy(int(busy["id"]))
        rows = conn.execute(
            f"SELECT id FROM pages WHERE project_id=? AND deleted_at IS NULL AND id IN ({placeholders})",
            (project_id, *page_ids),
        ).fetchall()
        found = {int(row["id"]) for row in rows}
        missing = [value for value in page_ids if value not in found]
        if missing:
            raise MissingPages(missing)

        job = conn.execute(
            """INSERT INTO jobs
               (kind, owner_id, project_id, provider, state, heartbeat_at,
                command_json, recovery_strategy)
               VALUES ('recognition',?,?,?,?,?,?,?)""",
            (
                owner_id,
                project_id,
                provider,
                "queued",
                _now(),
                json.dumps(
                    {
                        "page_ids": page_ids,
                        "engine": engine,
                        "release": release or {},
                        "profile_id": profile_id,
                    }
                ),
                "persisted-results-mark-interrupted",
            ),
        )
        run = conn.execute(
            """INSERT INTO recognition_runs
               (project_id, owner_id, job_id, state, engine, mode, model_mode,
                model_name, adapter_id, provider, endpoint, stop_policy, total_pages)
               VALUES (?,?,?,'queued',?,?,?,?,?,?,?,?,?)""",
            (
                project_id,
                owner_id,
                job.lastrowid,
                engine,
                mode,
                model_mode,
                model_name,
                adapter_id,
                provider,
                endpoint,
                stop_policy,
                len(page_ids),
            ),
        )
        run_id = int(run.lastrowid)
        conn.executemany(
            "INSERT INTO recognition_run_items (run_id,page_id,state) VALUES (?,?,'queued')",
            [(run_id, page_id) for page_id in page_ids],
        )
    return run_id


def start(run_id: int, started: str) -> dict[str, Any] | None:
    """Mark the session and its job as running; returns the session row."""
    with connect() as conn:
        row = conn.execute("SELECT * FROM recognition_runs WHERE id=?", (run_id,)).fetchone()
        if row is None:
            return None
        conn.execute(
            "UPDATE recognition_runs SET state='running',started_at=COALESCE(started_at,?),heartbeat_at=? WHERE id=?",
            (started, started, run_id),
        )
        conn.execute(
            "UPDATE jobs SET state='running',heartbeat_at=? WHERE id=?", (started, row["job_id"])
        )
    return dict(row)


def count_items(run_id: int) -> dict[str, int]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT state,COUNT(*) AS n FROM recognition_run_items WHERE run_id=? GROUP BY state",
            (run_id,),
        ).fetchall()
    return {str(row["state"]): int(row["n"]) for row in rows}


def finish(run_id: int, job_id: int | None, *, state: str, job_state: str, ended: str) -> None:
    with connect() as conn:
        conn.execute(
            "UPDATE recognition_runs SET state=?,ended_at=?,heartbeat_at=? WHERE id=?",
            (state, ended, ended, run_id),
        )
        conn.execute(
            "UPDATE jobs SET state=?,ended_at=?,heartbeat_at=? WHERE id=?",
            (job_state, ended, ended, job_id),
        )


def fail(run_id: int, job_id: int | None, *, error: str, ended: str) -> None:
    with connect() as conn:
        conn.execute(
            "UPDATE recognition_runs SET state='failed',error=?,ended_at=?,heartbeat_at=? WHERE id=?",
            (error, ended, ended, run_id),
        )
        conn.execute(
            "UPDATE jobs SET state='failed',error=?,ended_at=?,heartbeat_at=? "
            "WHERE id=COALESCE(?, (SELECT job_id FROM recognition_runs WHERE id=?))",
            (error, ended, ended, job_id, run_id),
        )


def run_profile_id(job_id: int | None) -> int | None:
    """The saved model a run reads with (see `create`); None: the active model."""
    with connect() as conn:
        row = conn.execute("SELECT command_json FROM jobs WHERE id=?", (job_id,)).fetchone()
    try:
        value = json.loads(row["command_json"] or "{}").get("profile_id") if row else None
    except (TypeError, ValueError, AttributeError):
        value = None
    return int(value) if isinstance(value, int) else None


def set_paused(job_id: int | None, paused: bool) -> None:
    """Kept with the job, so a run paused by the user is still paused after a restart."""
    with connect() as conn:
        conn.execute(
            "UPDATE jobs SET command_json=json_set(COALESCE(command_json,'{}'), '$.paused', json(?)) WHERE id=?",
            ("true" if paused else "false", job_id),
        )


def release_target(job_id: int | None) -> dict[str, Any]:
    """The cloud instance recorded when the run was created (see `create`)."""
    with connect() as conn:
        row = conn.execute("SELECT command_json FROM jobs WHERE id=?", (job_id,)).fetchone()
    try:
        release = json.loads(row["command_json"] or "{}").get("release") if row else None
    except (TypeError, ValueError, AttributeError):
        release = None
    return release if isinstance(release, dict) else {}


def set_error(run_id: int, error: str) -> None:
    with connect() as conn:
        conn.execute(
            "UPDATE recognition_runs SET state='finished_with_errors',error=? WHERE id=?",
            (error, run_id),
        )


def mark_item(item_id: int, state: str, **values: Any) -> None:
    fields = {"state": state, **values}
    assignments = ", ".join(f"{key}=?" for key in fields)
    with connect() as conn:
        conn.execute(
            f"UPDATE recognition_run_items SET {assignments} WHERE id=?",
            (*fields.values(), item_id),
        )


def _write_counts(conn, run_id: int, now: str) -> None:
    counts = {
        row["state"]: int(row["n"])
        for row in conn.execute(
            "SELECT state,COUNT(*) AS n FROM recognition_run_items WHERE run_id=? GROUP BY state",
            (run_id,),
        ).fetchall()
    }
    completed = sum(counts.get(key, 0) for key in ("finished", "failed", "cancelled"))
    conn.execute(
        """UPDATE recognition_runs
              SET completed_pages=?, succeeded_pages=?, failed_pages=?, heartbeat_at=?
            WHERE id=?""",
        (completed, counts.get("finished", 0), counts.get("failed", 0), now, run_id),
    )


def refresh_counts(run_id: int) -> None:
    now = _now()
    with connect() as conn:
        _write_counts(conn, run_id, now)
        conn.execute(
            "UPDATE jobs SET heartbeat_at=? WHERE id=(SELECT job_id FROM recognition_runs WHERE id=?)",
            (now, run_id),
        )


def reconcile(active_ids: set[int], *, message: str, ended: str) -> list[tuple[int, bool]]:
    """After a restart: ends the runs that cannot go on and returns the ones that can,
    each with whether the user had paused it.

    A page being read when the backend died is marked failed, never read again on its own: if
    it is what killed the backend, resuming it would do so at every start. The pages still in
    the queue go on, except in a document run, which reads its pages together.
    """
    resumed: list[tuple[int, bool]] = []
    with connect() as conn:
        rows = conn.execute(
            "SELECT id,job_id,model_mode FROM recognition_runs WHERE state IN ('queued','running')"
        ).fetchall()
        for row in rows:
            if int(row["id"]) in active_ids:
                continue
            queued = conn.execute(
                "SELECT COUNT(*) FROM recognition_run_items WHERE run_id=? AND state='queued'",
                (row["id"],),
            ).fetchone()[0]
            if queued and row["model_mode"] != "document":
                conn.execute(
                    "UPDATE recognition_run_items SET state='failed',error=?,ended_at=? "
                    "WHERE run_id=? AND state='running'",
                    (message, ended, row["id"]),
                )
                _write_counts(conn, int(row["id"]), ended)
                paused = conn.execute(
                    "SELECT json_extract(command_json, '$.paused') FROM jobs WHERE id=?",
                    (row["job_id"],),
                ).fetchone()
                resumed.append((int(row["id"]), bool(paused and paused[0])))
                continue
            conn.execute(
                "UPDATE recognition_runs SET state='failed',error=?,ended_at=?,heartbeat_at=? WHERE id=?",
                (message, ended, ended, row["id"]),
            )
            conn.execute(
                "UPDATE recognition_run_items SET state='failed',error=?,ended_at=? "
                "WHERE run_id=? AND state IN ('queued','running')",
                (message, ended, row["id"]),
            )
            _write_counts(conn, int(row["id"]), ended)
            if row["job_id"]:
                conn.execute(
                    "UPDATE jobs SET state='failed',error=?,ended_at=?,heartbeat_at=? WHERE id=?",
                    (message, ended, ended, row["job_id"]),
                )
    return resumed


def pages_imported(project_id: int, adapter_id: str) -> set[int]:
    """Pages an import of this model's results has already written."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT i.page_id FROM recognition_run_items i JOIN recognition_runs r ON r.id = i.run_id "
            "WHERE r.project_id=? AND r.provider='import' AND r.adapter_id=? AND i.state='finished'",
            (project_id, adapter_id),
        ).fetchall()
    return {int(row["page_id"]) for row in rows}


_SQLITE_BIND_CHUNK = 500


def reviewed_blocks(page_id: int) -> list[dict[str, Any]]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT id,label,kind,points,content,order_idx,confirmed,prefill_source "
            "FROM blocks WHERE page_id=? ORDER BY COALESCE(order_idx,999999),id",
            (page_id,),
        ).fetchall()
    return [dict(row) for row in rows]


def reviewed_blocks_by_pages(page_ids: list[int]) -> dict[int, list[dict[str, Any]]]:
    """Reviewed blocks grouped by page id, fetched in bounded chunks on one connection."""
    unique_ids = list(dict.fromkeys(int(pid) for pid in page_ids))
    if not unique_ids:
        return {}
    out: dict[int, list[dict[str, Any]]] = {}
    with connect() as conn:
        for start in range(0, len(unique_ids), _SQLITE_BIND_CHUNK):
            chunk = unique_ids[start : start + _SQLITE_BIND_CHUNK]
            marks = ",".join("?" * len(chunk))
            rows = conn.execute(
                "SELECT page_id,id,label,kind,points,content,order_idx,confirmed,prefill_source "
                f"FROM blocks WHERE page_id IN ({marks}) "
                "ORDER BY page_id,COALESCE(order_idx,999999),id",
                chunk,
            ).fetchall()
            for row in rows:
                block = dict(row)
                page_id = int(block.pop("page_id"))
                out.setdefault(page_id, []).append(block)
    return out


def table_grids(block_ids: list[int]) -> dict[int, dict[str, Any]]:
    """The saved grid of each table block, by block id."""
    unique_ids = list(dict.fromkeys(int(bid) for bid in block_ids))
    if not unique_ids:
        return {}
    out: dict[int, dict[str, Any]] = {}
    with connect() as conn:
        for start in range(0, len(unique_ids), _SQLITE_BIND_CHUNK):
            chunk = unique_ids[start : start + _SQLITE_BIND_CHUNK]
            marks = ",".join("?" * len(chunk))
            rows = conn.execute(
                f"SELECT block_id, grid_json FROM tables WHERE block_id IN ({marks})", chunk
            ).fetchall()
            for row in rows:
                try:
                    grid = json.loads(row["grid_json"] or "{}")
                except ValueError:
                    continue
                if isinstance(grid, dict):
                    out[int(row["block_id"])] = grid
    return out


def block_tags(block_ids: list[int]) -> dict[int, list[dict[str, Any]]]:
    """Standoff inline tags for each block id, ordered by offset."""
    out: dict[int, list[dict[str, Any]]] = {}
    if not block_ids:
        return out
    with connect() as conn:
        for start in range(0, len(block_ids), 500):
            chunk = block_ids[start : start + 500]
            marks = ",".join("?" * len(chunk))
            rows = conn.execute(
                f"SELECT * FROM block_tags WHERE block_id IN ({marks}) "
                "ORDER BY start_offset, end_offset, id",
                chunk,
            ).fetchall()
            for row in rows:
                try:
                    attrs = json.loads(row["attrs_json"] or "{}")
                    if not isinstance(attrs, dict):
                        attrs = {}
                except (TypeError, ValueError):
                    attrs = {}
                out.setdefault(int(row["block_id"]), []).append(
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
    return out


def _now() -> str:
    from datetime import UTC, datetime

    return datetime.now(UTC).isoformat()
