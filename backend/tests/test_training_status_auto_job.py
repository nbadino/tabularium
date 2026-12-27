"""Tests for server-backed active auto_job discovery in /training/status."""

from __future__ import annotations

import json
import time

import pytest
from app.services import auto_training
from fastapi.testclient import TestClient


@pytest.fixture()
def client():
    from app.db import init_db
    from app.main import app

    init_db()
    with TestClient(app) as c:
        yield c


def _write_auto_job(job_id: str, project_id: int, state: str, **extra) -> dict:
    job = {
        "id": job_id,
        "project_id": project_id,
        "adapter_id": "monkeyocrv2-parsing",
        "profile": "monkeyocrv2",
        "state": state,
        "phase": "rent",
        "message": "Searching for GPU",
        "error": None,
        "log": "",
        "offer": {"id": 101, "gpu_name": "RTX 4090", "dph_total": 0.68},
        "instance_id": 29019412,
        "host": None,
        "port": None,
        "run_id": None,
        "instance_destroyed": False,
        "created_at": "2026-12-26T15:00:00+00:00",
        "updated_at": "2026-12-26T15:01:00+00:00",
        **extra,
    }
    path = auto_training._job_dir() / f"{job_id}.json"  # noqa: SLF001
    path.write_text(json.dumps(job), encoding="utf-8")
    return job


def test_training_status_returns_null_auto_job_when_idle(client, tmp_path):
    archive = tmp_path / "archive_idle"
    archive.mkdir()
    project = client.post(
        "/api/projects",
        json={"name": f"AutoIdle{time.time_ns()}", "archive_dir": str(archive)},
    ).json()
    pid = int(project["id"])

    res = client.get(f"/api/projects/{pid}/training/status")
    assert res.status_code == 200, res.text
    body = res.json()
    assert "auto_job" in body
    assert body["auto_job"] is None


def test_training_status_returns_active_auto_job_for_project(client, tmp_path):
    archive_a = tmp_path / "archive_a"
    archive_a.mkdir()
    archive_b = tmp_path / "archive_b"
    archive_b.mkdir()
    proj_a = client.post(
        "/api/projects",
        json={"name": f"AutoA{time.time_ns()}", "archive_dir": str(archive_a)},
    ).json()
    proj_b = client.post(
        "/api/projects",
        json={"name": f"AutoB{time.time_ns()}", "archive_dir": str(archive_b)},
    ).json()
    pid_a = int(proj_a["id"])
    pid_b = int(proj_b["id"])

    active_id = f"auto_active_{time.time_ns()}"
    finished_id = f"auto_done_{time.time_ns()}"
    active_job = _write_auto_job(active_id, pid_a, "renting")
    _write_auto_job(finished_id, pid_b, "finished", phase="done")

    try:
        res_a = client.get(f"/api/projects/{pid_a}/training/status")
        assert res_a.status_code == 200, res_a.text
        body_a = res_a.json()
        assert body_a["auto_job"] is not None
        assert body_a["auto_job"]["id"] == active_job["id"]
        assert body_a["auto_job"]["state"] == "renting"
        assert body_a["auto_job"]["instance_id"] == 29019412

        res_b = client.get(f"/api/projects/{pid_b}/training/status")
        assert res_b.status_code == 200, res_b.text
        assert res_b.json()["auto_job"] is None
    finally:
        for jid in (active_id, finished_id):
            p = auto_training._job_dir() / f"{jid}.json"  # noqa: SLF001
            if p.exists():
                p.unlink()
