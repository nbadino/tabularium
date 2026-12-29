"""Unit tests for shared job persistence helpers in `app.adapters.jobs`."""

from __future__ import annotations

import json
import sqlite3

import pytest
from app import config, db
from app.adapters import jobs as jobstore


@pytest.fixture
def isolated_db(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "jobs.db")
    db.init_db()
    return tmp_path / "jobs.db"


def _insert_running_job(
    kind: str,
    *,
    pid: int | None,
    command_json: str | None = "{}",
    log_path: str | None = None,
) -> int:
    with db.connect() as conn:
        cur = conn.execute(
            "INSERT INTO jobs(kind, provider, pid, process_group, state, command_json, log_path) "
            "VALUES(?, 'local', ?, ?, 'running', ?, ?)",
            (kind, pid, pid, command_json, log_path),
        )
        return int(cur.lastrowid or 0)


def test_recover_running_returns_none_when_no_running_job(isolated_db):
    assert jobstore.recover_running("serve", "gone") is None


def test_recover_running_returns_row_pid_and_command_for_live_pid(isolated_db, monkeypatch):
    job_id = _insert_running_job(
        "modal",
        pid=4242,
        command_json=json.dumps({"kind": "deploy", "template_id": "monkeyocrv2"}),
        log_path="/tmp/modal.log",
    )
    probed: list[tuple[int, int]] = []
    monkeypatch.setattr(jobstore.os, "kill", lambda pid, sig: probed.append((pid, sig)))

    recovered = jobstore.recover_running("modal", "dead")

    assert recovered is not None
    row, pid, command = recovered
    assert row["id"] == job_id
    assert pid == 4242
    assert command == {"kind": "deploy", "template_id": "monkeyocrv2"}
    assert probed == [(4242, 0)]


@pytest.mark.parametrize("bad_pid", [None, 0, -5])
def test_recover_running_marks_failed_when_pid_missing_or_non_positive(isolated_db, bad_pid):
    job_id = _insert_running_job("serve", pid=bad_pid)

    assert jobstore.recover_running("serve", "server process gone") is None

    with db.connect() as conn:
        row = conn.execute("SELECT state, error FROM jobs WHERE id=?", (job_id,)).fetchone()
    assert row["state"] == "failed"
    assert row["error"] == "server process gone"


def test_recover_running_marks_failed_when_pid_is_dead(isolated_db, monkeypatch):
    job_id = _insert_running_job("serve", pid=98765)

    def _dead(pid: int, sig: int) -> None:
        raise ProcessLookupError("No such process")

    monkeypatch.setattr(jobstore.os, "kill", _dead)

    assert jobstore.recover_running("serve", "server process no longer present") is None

    with db.connect() as conn:
        row = conn.execute("SELECT state, error FROM jobs WHERE id=?", (job_id,)).fetchone()
    assert row["state"] == "failed"
    assert row["error"] == "server process no longer present"


@pytest.mark.parametrize("raw_command", ["not-json{", "", "[]", "123"])
def test_recover_running_falls_back_to_empty_dict_on_invalid_command_json(
    isolated_db, monkeypatch, raw_command
):
    job_id = _insert_running_job("modal", pid=3333, command_json=raw_command)
    monkeypatch.setattr(jobstore.os, "kill", lambda pid, sig: None)

    recovered = jobstore.recover_running("modal", "dead")

    assert recovered is not None
    row, pid, command = recovered
    assert row["id"] == job_id
    assert pid == 3333
    assert command == {}


def test_recover_running_ignores_operational_error_during_fail(isolated_db, monkeypatch):
    _insert_running_job("modal", pid=4444)

    def _dead(pid: int, sig: int) -> None:
        raise OSError("dead")

    def _fail_locked(job_id: int, error: str) -> None:
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(jobstore.os, "kill", _dead)
    monkeypatch.setattr(jobstore, "fail", _fail_locked)

    assert jobstore.recover_running("modal", "dead") is None
