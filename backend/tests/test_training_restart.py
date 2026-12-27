"""A training run that outlived the backend, or died with it, ends with the truth on disk."""

from __future__ import annotations

import json
import os

import pytest
from app.db import connect, init_db
from app.services import trainer

PROJECT = 8890


@pytest.fixture()
def run():
    """A local run recorded as running by a backend that is gone; `start(pid)` sets its process."""
    init_db()
    run_id = "20260101-000000-restart"
    run_dir = trainer.runs_dir(PROJECT) / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    (run_dir / "train.log").write_text("", encoding="utf-8")
    (run_dir / "run.json").write_text(
        json.dumps({"run_id": run_id, "state": "running"}), encoding="utf-8"
    )

    def start(pid: int) -> str:
        with connect() as conn:
            conn.execute(
                "INSERT OR IGNORE INTO projects (id, name, root_dir) VALUES (?, 'Restart', '/tmp')",
                (PROJECT,),
            )
            conn.execute(
                "INSERT INTO jobs (project_id, kind, provider, state, pid, command_json, log_path) "
                "VALUES (?, 'training', 'local', 'running', ?, ?, ?)",
                (PROJECT, pid, json.dumps({"run_id": run_id}), str(run_dir / "train.log")),
            )
        return run_id

    yield start, run_dir
    with connect() as conn:
        conn.execute("DELETE FROM jobs WHERE project_id=?", (PROJECT,))


def test_a_run_still_alive_is_active_when_asked_for_by_name(run):
    start, _ = run
    run_id = start(os.getpid())
    assert trainer._status(PROJECT, run_id=run_id)["active"] is True  # noqa: SLF001


def test_a_run_that_died_with_the_backend_is_failed_on_disk(run):
    start, run_dir = run
    run_id = start(2**22 + 12345)
    status = trainer._status(PROJECT, run_id=run_id)  # noqa: SLF001
    assert status["active"] is False and status["run"]["state"] == "failed"
    saved = json.loads((run_dir / "run.json").read_text(encoding="utf-8"))
    assert saved["state"] == "failed" and saved["ended_at"] and saved["error"]


def test_stopping_a_run_from_before_the_restart_is_written_to_its_folder(run, monkeypatch):
    start, run_dir = run
    start(os.getpid())
    killed = []
    monkeypatch.setattr(trainer.os, "killpg", lambda group, sig: killed.append(group))
    trainer.stop_run(PROJECT)
    assert killed
    assert json.loads((run_dir / "run.json").read_text(encoding="utf-8"))["state"] == "stopped"
