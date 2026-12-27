"""Regressions for the security and training-control findings of the 2026-12-22 QA."""

from __future__ import annotations

import os
import subprocess
import time

import pytest
from app import config
from app.api import live as liveapi
from app.db import connect, init_db
from app.main import app
from app.services import backup, modal_manager, trainer
from app.services import users as usersvc
from fastapi.testclient import TestClient

PASSWORD = "password123"


@pytest.fixture(autouse=True)
def _clean(monkeypatch):
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    init_db()
    with connect() as conn:
        for table in ("sessions", "project_members", "projects", "users", "auth_rate_limits"):
            if conn.execute("SELECT 1 FROM sqlite_master WHERE name=?", (table,)).fetchone():
                conn.execute(f"DELETE FROM {table}")


def _user(name: str, role: str = "editor") -> int:
    with connect() as conn:
        return usersvc.create_user(conn, name, PASSWORD, role=role)["id"]


def _admin_client() -> tuple[TestClient, int]:
    admin_id = _user("boss", "admin")
    client = TestClient(app)
    assert (
        client.post("/api/auth/login", json={"username": "boss", "password": PASSWORD}).status_code
        == 200
    )
    return client, admin_id


def _invite(user_id: int) -> str:
    with connect() as conn:
        return usersvc.generate_invite(conn, user_id)[0]


def _accept(token: str) -> int:
    return (
        TestClient(app)
        .post("/api/auth/invite/accept", json={"token": token, "password": "chosen-by-link"})
        .status_code
    )


def test_deactivation_revokes_a_pending_invite():
    client, _ = _admin_client()
    user_id = _user("mallory")
    token = _invite(user_id)
    assert client.patch(f"/api/users/{user_id}", json={"active": False}).status_code == 200
    assert _accept(token) == 400


def test_password_reset_revokes_a_pending_invite():
    client, _ = _admin_client()
    user_id = _user("mallory")
    token = _invite(user_id)
    reset = client.post(f"/api/users/{user_id}/reset-password", json={"password": "temporary-1"})
    assert reset.status_code == 200
    assert _accept(token) == 400


def test_admin_cannot_invite_themselves():
    client, admin_id = _admin_client()
    assert client.post(f"/api/users/{admin_id}/invite").status_code == 400


def test_restore_revives_neither_sessions_nor_invites():
    _user("dora")
    token = _invite(_user("erik"))
    client = TestClient(app)
    client.post("/api/auth/login", json={"username": "dora", "password": PASSWORD})
    name = backup.create_backup()["name"]
    client.post("/api/auth/logout")

    backup.restore(name)

    with connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0] == 0
    assert _accept(token) == 400


@pytest.mark.parametrize("deploy", ["template", "checkpoint"])
def test_modal_never_deploys_a_keyless_endpoint(monkeypatch, deploy):
    started = []
    monkeypatch.setattr(modal_manager, "_start", lambda *a, **k: started.append(a))
    monkeypatch.delenv("TABULARIUM_VLLM_API_KEY", raising=False)
    with pytest.raises(ValueError, match="Bearer key"):
        if deploy == "template":
            modal_manager.start_deploy("teleocr")
        else:
            modal_manager.start_checkpoint_deploy("any-model")
    assert started == []


def test_benchmark_refuses_credentials_in_the_endpoint_url(monkeypatch):
    monkeypatch.setattr(config, "AUTH_MODE", "off")
    client = TestClient(app)
    project = client.post("/api/projects", json={"name": "bench"}).json()
    response = client.post(
        f"/api/projects/{project['id']}/benchmark",
        json={"targets": [{"adapter_id": "x", "url": "http://user:secret@127.0.0.1:1/v1"}]},
    )
    assert response.status_code == 400
    assert "secret" not in response.text


@pytest.mark.parametrize(
    "headers,allowed",
    [
        ({"host": "ocr.example.org"}, True),  # not a browser: no Origin
        ({"origin": "https://ocr.example.org", "host": "ocr.example.org"}, True),
        ({"origin": "http://localhost:5173", "host": "127.0.0.1:8787"}, True),  # Vite proxy
        ({"origin": "https://public.example.org", "host": "backend:8787"}, True),  # PUBLIC_URL
        ({"origin": "https://evil.example.org", "host": "ocr.example.org"}, False),
        ({"origin": "null", "host": "ocr.example.org"}, False),
    ],
)
def test_live_socket_checks_the_origin(monkeypatch, headers, allowed):
    monkeypatch.setenv("TABULARIUM_PUBLIC_URL", "https://public.example.org")
    assert liveapi.origin_allowed(headers) is allowed


def test_stop_kills_the_whole_local_training(tmp_path, monkeypatch):
    pid_file = tmp_path / "child.pid"
    proc = subprocess.Popen(
        ["bash", "-c", f"sleep 60 & echo $! > '{pid_file}'; wait"], start_new_session=True
    )
    while not pid_file.exists() or not pid_file.read_text().strip():
        time.sleep(0.05)
    child = int(pid_file.read_text())
    monkeypatch.setattr(trainer, "_status", lambda _project_id: {})
    monkeypatch.setitem(trainer._ACTIVE, 999, {"proc": proc, "run_dir": tmp_path})

    trainer.stop_run(999)

    with pytest.raises(ProcessLookupError):
        for _ in range(100):
            os.kill(child, 0)
            time.sleep(0.05)


def test_a_second_training_is_refused_while_one_runs(monkeypatch):
    proc = subprocess.Popen(["sleep", "30"])
    monkeypatch.setitem(trainer._ACTIVE, 999, {"proc": proc})
    try:
        with pytest.raises(ValueError, match="already running"):
            trainer.start_run(999, {})
    finally:
        proc.kill()
        proc.wait()
