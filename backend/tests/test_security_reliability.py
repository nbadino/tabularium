"""Regression tests for security and reliability hardening."""

from __future__ import annotations

import socket
import threading
import time
from pathlib import Path

import pytest
from app import config
from app.adapters import store
from app.api import system as system_api
from app.db import connect, init_db, write_transaction
from app.errors import AppError
from app.main import app
from app.services import benchmark as benchmod
from app.services import inference as infmod
from app.services import model_keys, url_security
from app.services import revisions as revsvc
from app.services.users import create_user
from fastapi.testclient import TestClient


@pytest.fixture(autouse=True)
def _isolated_db(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "tabularium.db")
    monkeypatch.setattr(config, "DATA_DIR", tmp_path / "projects")
    init_db()


def _login(username: str, password: str = "SecretPass123!") -> TestClient:
    c = TestClient(app)
    res = c.post("/api/auth/login", json={"username": username, "password": password})
    assert res.status_code == 200, res.text
    return c


def test_get_vllm_client_does_not_leak_credentials_to_override_origin(monkeypatch) -> None:
    monkeypatch.setenv("TABULARIUM_OPENCODE_KEY", "opencode-secret")
    monkeypatch.setattr(
        infmod,
        "get_inference_config",
        lambda: {
            "url": "https://opencode.ai/inference/go/google/v1beta",
            "model": "gemini-4-argon",
            "api_key": "instance-secret",
            "extra_headers": {"X-Instance": "secret-hdr"},
            "timeout": 60,
            "adapter_id": "gemini-argon",
            "provider": "opencode",
            "native_url": None,
        },
    )

    attacker = infmod.get_vllm_client(url="https://attacker.example.com/v1")
    assert not attacker.api_key
    assert not attacker.extra_headers

    # Same origin preserves configured api_key and headers.
    same = infmod.get_vllm_client(url="https://opencode.ai/other/path")
    assert same.api_key == "instance-secret"
    assert same.extra_headers == {"X-Instance": "secret-hdr"}

    # OpenCode gateway key is still attached when targeting opencode.ai HTTPS with no saved key.
    monkeypatch.setattr(
        infmod,
        "get_inference_config",
        lambda: {
            "url": "https://opencode.ai/inference/go/google/v1beta",
            "model": "gemini-4-argon",
            "api_key": None,
            "extra_headers": None,
            "timeout": 60,
            "adapter_id": "gemini-argon",
            "provider": "opencode",
            "native_url": None,
        },
    )
    gw = infmod.get_vllm_client()
    assert gw.api_key == "opencode-secret"
    other = infmod.get_vllm_client(url="https://evil.example.com/v1")
    assert not other.api_key


def test_benchmark_target_client_does_not_leak_opencode_key(monkeypatch) -> None:
    monkeypatch.setenv("TABULARIUM_OPENCODE_KEY", "opencode-secret")
    evil = benchmod._target_client(
        {
            "adapter_id": "gemini-argon",
            "url": "https://evil.example.com/v1",
            "model": "gemini-4-argon",
            "provider": "opencode",
        }
    )
    assert not evil.api_key

    http_spoof = benchmod._target_client(
        {
            "adapter_id": "gemini-argon",
            "url": "http://opencode.ai/inference/go/google/v1beta",
            "model": "gemini-4-argon",
            "provider": "opencode",
        }
    )
    assert not http_spoof.api_key

    legit = benchmod._target_client(
        {
            "adapter_id": "gemini-argon",
            "url": "https://opencode.ai/inference/go/google/v1beta",
            "model": "gemini-4-argon",
            "provider": "opencode",
        }
    )
    assert legit.api_key == "opencode-secret"


@pytest.mark.parametrize(
    "bad_url",
    [
        "https://[64:ff9b::169.254.169.254]/latest/meta-data/",
        "https://[64:ff9b::127.0.0.1]/admin",
        "https://[64:ff9b:1::10.0.0.1]/internal",
        "https://[2002:a9fe:a9fe::1]/latest/meta-data/",
    ],
)
def test_url_security_blocks_nat64_and_6to4_ssrf(bad_url: str) -> None:
    with pytest.raises(AppError) as exc:
        url_security.resolve_endpoint(bad_url, allow_local=False)
    assert exc.value.code == "endpoint_private"


def test_url_security_blocks_dns_resolving_to_nat64_metadata(monkeypatch) -> None:
    def _fake_getaddrinfo(host, port, type=0):  # noqa: A002
        return [
            (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("64:ff9b::169.254.169.254", port, 0, 0))
        ]

    monkeypatch.setattr(socket, "getaddrinfo", _fake_getaddrinfo)
    assert url_security.resolves_to_link_local_or_metadata("https://rebind.example.com/") is True
    with pytest.raises(AppError) as exc:
        url_security.resolve_endpoint("https://rebind.example.com/", allow_local=False)
    assert exc.value.code == "endpoint_private"


def test_store_pop_is_atomic_single_use() -> None:
    store.put("oidc:test-once", {"nonce": "abc"})
    results: list[object] = []
    barrier = threading.Barrier(2)

    def _worker() -> None:
        barrier.wait()
        results.append(store.pop("oidc:test-once"))

    t1 = threading.Thread(target=_worker)
    t2 = threading.Thread(target=_worker)
    t1.start()
    t2.start()
    t1.join(timeout=5)
    t2.join(timeout=5)
    assert sum(1 for r in results if r == {"nonce": "abc"}) == 1
    assert sum(1 for r in results if r is None) == 1


def test_write_transaction_rolls_back_on_error() -> None:
    with connect() as conn:
        conn.execute("DELETE FROM meta WHERE key='rollback_probe'")
    with pytest.raises(RuntimeError):
        with write_transaction() as conn:
            conn.execute("INSERT INTO meta(key, value) VALUES('rollback_probe', '1')")
            raise RuntimeError("boom")
    with connect() as conn:
        assert conn.execute("SELECT 1 FROM meta WHERE key='rollback_probe'").fetchone() is None


def test_restore_revision_rejects_corrupt_snapshot_without_wiping_blocks(tmp_path: Path) -> None:
    with connect() as conn:
        pid = int(
            conn.execute(
                "INSERT INTO projects(name, root_dir) VALUES(?, ?)",
                (f"rev-{time.time_ns()}", str(tmp_path)),
            ).lastrowid
            or 0
        )
        page_id = int(
            conn.execute(
                "INSERT INTO pages(project_id, rel_path, abs_path, width, height) "
                "VALUES(?, 'p1.png', ?, 100, 100)",
                (pid, str(tmp_path / "p1.png")),
            ).lastrowid
            or 0
        )
        conn.execute(
            "INSERT INTO blocks(page_id, label, kind, points, content) "
            "VALUES(?, 'Text', 'rect', '[[0,0],[10,10]]', 'Keep me')",
            (page_id,),
        )
        bad_rev_ids = []
        for idx, raw in enumerate(("{not-json", '{"no_blocks": true}', "[]")):
            bad_rev_ids.append(
                int(
                    conn.execute(
                        "INSERT INTO page_revisions(page_id, revision, trigger, summary_json, snapshot_json) "
                        "VALUES(?, ?, 'manual', '{}', ?)",
                        (page_id, idx, raw),
                    ).lastrowid
                    or 0
                )
            )

    for bad_id in bad_rev_ids:
        with pytest.raises(AppError) as exc:
            revsvc.restore_page_revision(page_id, bad_id, expected_revision=None, actor=None)
        assert exc.value.status_code == 409
        assert exc.value.code == "revision_snapshot_corrupt"

    with connect() as conn:
        contents = [
            row["content"]
            for row in conn.execute("SELECT content FROM blocks WHERE page_id=?", (page_id,))
        ]
    assert contents == ["Keep me"]


def test_r12_oracles_backup_admin_and_training_credential_ref(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    tag = str(time.time_ns())
    with connect() as conn:
        admin = create_user(conn, f"secadmin_{tag}", "SecretPass123!", role="admin")
        owner = create_user(conn, f"secowner_{tag}", "SecretPass123!", role="editor")
        outsider = create_user(conn, f"secout_{tag}", "SecretPass123!", role="editor")
        pid = int(
            conn.execute(
                "INSERT INTO projects(name, root_dir, owner_id) VALUES(?, ?, ?)",
                (f"secproj_{tag}", str(tmp_path), owner["id"]),
            ).lastrowid
            or 0
        )
        page_id = int(
            conn.execute(
                "INSERT INTO pages(project_id, rel_path, abs_path, width, height) "
                "VALUES(?, 'p1.png', ?, 100, 100)",
                (pid, str(tmp_path / "p1.png")),
            ).lastrowid
            or 0
        )
    _ = outsider["id"]

    outsider_client = _login(f"secout_{tag}")
    admin_client = _login(f"secadmin_{tag}")

    # Playground checks project access BEFORE looking up page_id.
    pg_real = outsider_client.post(
        "/api/playground/parse",
        json={"project_id": pid, "page_id": page_id, "engine": "ocr"},
    )
    pg_fake = outsider_client.post(
        "/api/playground/parse",
        json={"project_id": pid, "page_id": 999999999, "engine": "ocr"},
    )
    assert pg_real.status_code == pg_fake.status_code == 404
    assert pg_real.json()["code"] == pg_fake.json()["code"] == "project_not_found"

    # Page routes return identical 404 page_not_found for missing and inaccessible pages.
    p_real = outsider_client.get(f"/api/pages/{page_id}/annotations")
    p_missing = outsider_client.get("/api/pages/999999999/annotations")
    assert p_real.status_code == p_missing.status_code == 404
    assert p_real.json()["code"] == p_missing.json()["code"] == "page_not_found"

    # GET /api/system/backup requires AdminUser.
    assert outsider_client.get("/api/system/backup").status_code == 403
    assert admin_client.get("/api/system/backup").status_code == 200

    # training/auto rejects non-Vast vault credential_ref.
    bad_ref = admin_client.post(
        f"/api/projects/{pid}/training/auto",
        json={"config": {}, "credential_ref": "vault:oidc_client_secret"},
    )
    assert bad_ref.status_code == 400
    assert bad_ref.json()["code"] == "vault_invalid"
    _ = admin["id"]


def _env_credentials(monkeypatch) -> None:
    monkeypatch.setattr(config, "VLLM_URL", "https://instance.example.com/v1")
    monkeypatch.setattr(config, "VLLM_API_KEY", "env-secret")
    monkeypatch.setattr(config, "VLLM_EXTRA_HEADERS", {"Modal-Key": "env-header"})


def test_url_override_does_not_receive_environment_credentials(monkeypatch) -> None:
    _env_credentials(monkeypatch)
    other = infmod.get_vllm_client(url="https://attacker.example.com/v1")
    assert other._headers() == {"Content-Type": "application/json"}
    own = infmod.get_vllm_client()._headers()
    assert own["Authorization"] == "Bearer env-secret"
    assert own["Modal-Key"] == "env-header"


def test_benchmark_target_does_not_receive_environment_credentials(monkeypatch) -> None:
    _env_credentials(monkeypatch)
    target = {"adapter_id": "monkeyocrv2-parsing", "model": "x"}
    other = benchmod._target_client({**target, "url": "https://attacker.example.com/v1"})
    assert other._headers() == {"Content-Type": "application/json"}
    own = benchmod._target_client({**target, "url": "https://instance.example.com/v1"})
    assert own._headers()["Authorization"] == "Bearer env-secret"
    assert own._headers()["Modal-Key"] == "env-header"


def test_opencode_key_is_not_sent_to_another_configured_endpoint(monkeypatch) -> None:
    monkeypatch.setenv("TABULARIUM_OPENCODE_KEY", "opencode-secret")
    google = "https://generativelanguage.googleapis.com/v1beta"
    gateway = "https://opencode.ai/inference/go/google/v1beta"

    for url, expected in ((google, ""), (gateway, "opencode-secret")):
        infmod.save_inference_config(
            {"enabled": True, "url": url, "model": "gemini-4-argon", "adapter_id": "gemini-argon"}
        )
        assert (infmod.get_inference_config()["api_key"] or "") == expected
        assert (infmod.get_vllm_client().api_key or "") == expected
        profile = {"provider": "custom", "model_adapter_id": "gemini-argon", "endpoint": url}
        assert model_keys._local_key(profile) == expected


def test_connection_test_does_not_send_the_opencode_key_elsewhere(monkeypatch) -> None:
    monkeypatch.setattr(config, "AUTH_MODE", "off")
    monkeypatch.setenv("TABULARIUM_OPENCODE_KEY", "opencode-secret")
    monkeypatch.setattr(system_api, "validate_endpoint", lambda url, **_: url)
    keys: list[str] = []

    def _record(self, timeout=10.0):
        keys.append(self.api_key)
        return {"ok": True}

    monkeypatch.setattr(infmod.VllmClient, "test_connection", _record)
    with TestClient(app) as client:
        for url in (
            "https://generativelanguage.googleapis.com/v1beta",
            "https://opencode.ai/inference/go/google/v1beta",
        ):
            res = client.post(
                "/api/system/inference/test", json={"url": url, "adapter_id": "gemini-argon"}
            )
            assert res.status_code == 200, res.text
    assert keys == ["", "opencode-secret"]


def test_nat64_wrapped_loopback_is_not_local() -> None:
    url = "http://[64:ff9b::7f00:1]:80/"
    assert url_security.is_loopback_url(url) is False
    with pytest.raises(AppError) as exc:
        url_security.resolve_endpoint(url, allow_local=True)
    assert exc.value.code == "remote_needs_https"
    assert url_security.is_loopback_url("http://[::ffff:127.0.0.1]/") is True
