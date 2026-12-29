"""The `jobs` table: the record of work that outlives a request (P7.1).

Modal, the serve manager, the cloud manager and recognition each wrote their own four or
five `UPDATE jobs …` with slightly different columns and timestamps. The table has one
owner now; the services keep the decisions (when a job is done, what a failure means).
"""

from __future__ import annotations

import json
import os
import sqlite3
from typing import Any

from ..db import connect


def finish(job_id: int, state: str, exit_code: int | None) -> None:
    """Close a running job. One already stopped (a cancel) keeps its state and reason."""
    with connect() as conn:
        conn.execute(
            "UPDATE jobs SET state=?, ended_at=datetime('now'), exit_code=?, "
            "heartbeat_at=datetime('now') WHERE id=? AND state='running'",
            (state, exit_code, job_id),
        )


def running(kind: str) -> dict[str, Any] | None:
    """The most recent job of a kind still marked running, if the table exists."""
    try:
        with connect() as conn:
            row = conn.execute(
                "SELECT * FROM jobs WHERE kind=? AND state='running' ORDER BY id DESC LIMIT 1",
                (kind,),
            ).fetchone()
    except sqlite3.OperationalError:
        return None
    return dict(row) if row is not None else None


def fail(job_id: int, error: str) -> None:
    with connect() as conn:
        conn.execute(
            "UPDATE jobs SET state='failed', ended_at=datetime('now'), error=?, "
            "heartbeat_at=datetime('now') WHERE id=?",
            (error, job_id),
        )


def recover_running(
    kind: str, dead_error: str
) -> tuple[dict[str, Any], int, dict[str, Any]] | None:
    """Recover the latest running job of `kind` if its PID is still alive.

    Marks the row failed with `dead_error` and returns `None` when the PID is
    missing or no longer alive.
    """
    row = running(kind)
    if row is None:
        return None
    pid = int(row["pid"] or 0)
    try:
        if pid <= 0:
            raise OSError(f"{kind} PID missing")
        os.kill(pid, 0)
    except OSError:
        try:
            fail(row["id"], dead_error)
        except sqlite3.OperationalError:
            pass
        return None
    try:
        command = json.loads(row["command_json"] or "{}")
    except (TypeError, ValueError):
        command = {}
    if not isinstance(command, dict):
        command = {}
    return row, pid, command


def stop(job_id: int, error: str) -> None:
    with connect() as conn:
        conn.execute(
            "UPDATE jobs SET state='stopped', ended_at=datetime('now'), heartbeat_at=datetime('now'), "
            "error=? WHERE id=?",
            (error, job_id),
        )


def start_modal_job(
    *,
    owner_id: int | None,
    pid: int,
    process_group: int,
    command: dict[str, Any],
    log_path: str,
) -> int:
    """Record a launched Modal task; returns the job id."""
    with connect() as conn:
        cursor = conn.execute(
            "INSERT INTO jobs(kind, owner_id, provider, pid, process_group, state, "
            "heartbeat_at, command_json, log_path, recovery_strategy) "
            "VALUES('modal', ?, 'modal', ?, ?, 'running', datetime('now'), ?, ?, 'pid-process-group')",
            (owner_id, pid, process_group, json.dumps(command), log_path),
        )
        return int(cursor.lastrowid or 0)


def start_process_job(
    *,
    kind: str,
    owner_id: int | None,
    provider: str,
    pid: int,
    process_group: int,
    state: str,
    command: dict[str, Any],
    log_path: str,
    recovery_strategy: str = "pid-process-group",
) -> int:
    """Record a process this backend launched (serve, modal, training)."""
    with connect() as conn:
        cursor = conn.execute(
            "INSERT INTO jobs(kind, owner_id, provider, pid, process_group, state, "
            "heartbeat_at, command_json, log_path, recovery_strategy) "
            "VALUES(?,?,?,?,?,?,datetime('now'),?,?,?)",
            (
                kind,
                owner_id,
                provider,
                pid,
                process_group,
                state,
                json.dumps(command),
                log_path,
                recovery_strategy,
            ),
        )
        return int(cursor.lastrowid or 0)


def mark(
    job_id: int, state: str, *, error: str | None = None, exit_code: int | None = None
) -> None:
    with connect() as conn:
        conn.execute(
            "UPDATE jobs SET state=?, ended_at=datetime('now'), exit_code=?, error=?, "
            "heartbeat_at=datetime('now') WHERE id=?",
            (state, exit_code, error, job_id),
        )


def start_training_job(
    *,
    owner_id: int | None,
    project_id: int,
    provider: str,
    pid: int | None,
    remote_job_id: str | None,
    command: dict[str, Any],
    log_path: str,
    recovery_strategy: str,
    heartbeat_at: str,
) -> int:
    with connect() as conn:
        cursor = conn.execute(
            "INSERT INTO jobs(kind, owner_id, project_id, provider, pid, process_group, "
            "remote_job_id, state, heartbeat_at, command_json, log_path, recovery_strategy) "
            "VALUES('training', ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)",
            (
                owner_id,
                project_id,
                provider,
                pid,
                pid,
                remote_job_id,
                heartbeat_at,
                json.dumps(command),
                log_path,
                recovery_strategy,
            ),
        )
        return int(cursor.lastrowid or 0)


def of_project(project_id: int, kind: str, *, state: str | None = None) -> list[dict[str, Any]]:
    """Every job of a kind for a project, newest first."""
    statement = "SELECT * FROM jobs WHERE project_id=? AND kind=?"
    params: list[Any] = [project_id, kind]
    if state is not None:
        statement += " AND state=?"
        params.append(state)
    statement += " ORDER BY id DESC"
    with connect() as conn:
        rows = conn.execute(statement, params).fetchall()
    return [dict(row) for row in rows]


def latest(project_id: int, kind: str) -> dict[str, Any] | None:
    """The most recent job of a kind for a project, whatever its state.

    Tolerates a database created before the first migration: the caller answers
    "no run yet" instead of failing.
    """
    try:
        with connect() as conn:
            row = conn.execute(
                "SELECT * FROM jobs WHERE project_id=? AND kind=? ORDER BY id DESC LIMIT 1",
                (project_id, kind),
            ).fetchone()
    except sqlite3.OperationalError as exc:
        if "no such table: jobs" not in str(exc):
            raise
        return None
    return dict(row) if row is not None else None


def of_kind_state(kind: str, state: str) -> list[dict[str, Any]]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT id, pid, provider FROM jobs WHERE kind=? AND state=?",
            (kind, state),
        ).fetchall()
    return [dict(row) for row in rows]


def settle(job_id: int, state: str, *, ended: str, exit_code: int | None = None) -> None:
    """Close a job: state, end time, exit code and heartbeat in one statement."""
    with connect() as conn:
        conn.execute(
            "UPDATE jobs SET state=?, ended_at=?, exit_code=?, heartbeat_at=? WHERE id=?",
            (state, ended, exit_code, ended, job_id),
        )


def mark_state(job_id: int, state: str, *, ended: str, error: str | None = None) -> None:
    with connect() as conn:
        conn.execute(
            "UPDATE jobs SET state=?, ended_at=?, error=?, heartbeat_at=? WHERE id=?",
            (state, ended, error, ended, job_id),
        )


def stop_running(kind: str) -> None:
    """Mark every running job of a kind as stopped (a new tunnel replaces the old one)."""
    with connect() as conn:
        conn.execute(
            "UPDATE jobs SET state='stopped', ended_at=datetime('now'), heartbeat_at=datetime('now') "
            "WHERE kind=? AND state='running'",
            (kind,),
        )


def start_tunnel_job(
    *, owner_id: int | None, pid: int, process_group: int, command: dict[str, Any]
) -> int:
    with connect() as conn:
        cursor = conn.execute(
            "INSERT INTO jobs(kind, owner_id, provider, pid, process_group, state, "
            "heartbeat_at, command_json, recovery_strategy) "
            "VALUES('ssh_tunnel', ?, 'ssh', ?, ?, 'running', datetime('now'), ?, 'pid-process-group')",
            (owner_id, pid, process_group, json.dumps(command)),
        )
        return int(cursor.lastrowid or 0)


def touch(job_id: int, state: str, *, error: str | None = None) -> None:
    """Update the state and, for a terminal state, stamp the end; otherwise keep it."""
    with connect() as conn:
        conn.execute(
            "UPDATE jobs SET state=?, heartbeat_at=datetime('now'), "
            "ended_at=CASE WHEN ? IN ('stopped','failed') THEN datetime('now') ELSE ended_at END, "
            "error=? WHERE id=?",
            (state, state, error, job_id),
        )


def latest_running(kind: str, *, columns: str = "*") -> dict[str, Any] | None:
    with connect() as conn:
        row = conn.execute(
            f"SELECT {columns} FROM jobs WHERE kind=? AND state='running' ORDER BY id DESC LIMIT 1",
            (kind,),
        ).fetchone()
    return dict(row) if row is not None else None


def latest_of_kind(kind: str, *, columns: str = "*") -> dict[str, Any] | None:
    with connect() as conn:
        row = conn.execute(
            f"SELECT {columns} FROM jobs WHERE kind=? ORDER BY id DESC LIMIT 1", (kind,)
        ).fetchone()
    return dict(row) if row is not None else None


def cloud_upsert(
    *,
    owner_id: int | None,
    provider: str,
    remote_id: str,
    state: str,
    cost: dict[str, Any],
    terminal: bool,
    create: bool = True,
) -> None:
    """Record a provider-side resource, or refresh the row that already tracks it.

    With `create=False` only an existing row is refreshed: a resource seen for the
    first time is not recorded.
    """
    with connect() as conn:
        row = conn.execute(
            "SELECT id, ended_at, cost_json, "
            "(julianday('now') - julianday(started_at)) * 24.0 AS open_hours "
            "FROM jobs WHERE kind='cloud_resource' AND provider=? AND remote_job_id=? "
            "ORDER BY id DESC LIMIT 1",
            (provider, remote_id),
        ).fetchone()
        if row is None:
            if not create:
                return
            conn.execute(
                "INSERT INTO jobs(kind, owner_id, provider, remote_job_id, state, heartbeat_at, "
                "cost_json, recovery_strategy, ended_at) "
                "VALUES('cloud_resource', ?, ?, ?, ?, datetime('now'), ?, 'provider-api', "
                "CASE WHEN ? THEN datetime('now') ELSE NULL END)",
                (owner_id, provider, remote_id, state, json.dumps(cost), terminal),
            )
            return
        # A stop/resume cycle keeps one row: the hours of each closed running interval
        # are banked in `billed_hours`, and a resume restarts the clock, so the paused
        # time is never billed.
        billed = _billed_hours(row["cost_json"])
        running = row["ended_at"] is None
        if terminal and running:
            billed = (billed or 0.0) + max(0.0, float(row["open_hours"] or 0.0))
        resumed = not terminal and not running
        conn.execute(
            "UPDATE jobs SET state=?, heartbeat_at=datetime('now'), cost_json=?, "
            "ended_at=CASE WHEN ? THEN COALESCE(ended_at, datetime('now')) ELSE NULL END, "
            "started_at=CASE WHEN ? THEN datetime('now') ELSE started_at END "
            "WHERE id=?",
            (
                state,
                json.dumps({**cost, **({"billed_hours": billed} if billed is not None else {})}),
                terminal,
                resumed,
                row["id"],
            ),
        )


def cloud_open_ids(provider: str) -> set[str]:
    """Remote ids of the provider's resources whose row is still open (no `ended_at`)."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT remote_job_id FROM jobs WHERE kind='cloud_resource' AND provider=? "
            "AND ended_at IS NULL",
            (provider,),
        ).fetchall()
    return {str(row["remote_job_id"]) for row in rows}


def cloud_close_missing(provider: str, present: set[str], *, reason: str) -> list[str]:
    """Close every open row of `provider` whose remote id is not in `present`.

    The caller passes the provider's complete inventory: a resource it does not list
    no longer exists. The end time is the last heartbeat (the last time Tabularium
    saw the resource), not now, so the cost estimate does not grow with the time the
    row stayed stale; `closed_reason` records why the row was closed.
    """
    closed: list[str] = []
    with connect() as conn:
        rows = conn.execute(
            "SELECT id, remote_job_id, cost_json, "
            "(julianday(COALESCE(heartbeat_at, started_at)) - julianday(started_at)) * 24.0 "
            "AS seen_hours "
            "FROM jobs WHERE kind='cloud_resource' AND provider=? AND ended_at IS NULL",
            (provider,),
        ).fetchall()
        for row in rows:
            if str(row["remote_job_id"]) in present:
                continue
            try:
                cost = json.loads(row["cost_json"] or "{}")
            except ValueError:
                cost = {}
            if not isinstance(cost, dict):
                cost = {}
            billed = _billed_hours(row["cost_json"])
            if billed is not None:
                cost["billed_hours"] = billed + max(0.0, float(row["seen_hours"] or 0.0))
            cost["closed_reason"] = reason
            conn.execute(
                "UPDATE jobs SET state='deleted', cost_json=?, "
                "ended_at=COALESCE(heartbeat_at, started_at, datetime('now')) WHERE id=?",
                (json.dumps(cost), row["id"]),
            )
            closed.append(str(row["remote_job_id"]))
    return closed


def _billed_hours(cost_json: str | None) -> float | None:
    try:
        value = json.loads(cost_json or "{}").get("billed_hours")
        return None if value is None else float(value)
    except (TypeError, ValueError, AttributeError):
        return None


def cloud_usage(provider: str, remote_id: str) -> tuple[float, float] | None:
    """`(hours, hourly_rate)` for the provider's resource.

    None when there is no row, no hourly rate, or the jobs table does not exist yet —
    a cost that cannot be estimated is not zero.
    """
    statement = (
        "SELECT started_at, ended_at, cost_json, "
        "(julianday(COALESCE(ended_at, datetime('now'))) - julianday(started_at)) * 24.0 AS hours, "
        "(julianday('now') - julianday(started_at)) * 24.0 AS open_hours "
        "FROM jobs WHERE kind='cloud_resource' AND provider=? AND remote_job_id=? "
        "ORDER BY id DESC LIMIT 1"
    )
    try:
        with connect() as conn:
            row = conn.execute(statement, (provider, str(remote_id).strip())).fetchone()
    except sqlite3.OperationalError:
        return None
    if row is None:
        return None
    try:
        rate = float(json.loads(row["cost_json"] or "{}").get("hourly_rate"))
    except (TypeError, ValueError, KeyError):
        return None
    billed = _billed_hours(row["cost_json"])
    if billed is None:  # never stopped since it was recorded: one interval
        return max(0.0, float(row["hours"] or 0.0)), rate
    current = 0.0 if row["ended_at"] else max(0.0, float(row["open_hours"] or 0.0))
    return billed + current, rate
