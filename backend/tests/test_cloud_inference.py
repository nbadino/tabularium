"""Tests for remote/cloud inference, configuration persistence and system endpoints."""

from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
import time
from pathlib import Path

import pytest
from app.db import connect, init_db
from app.main import app
from app.services import cloud_manager, process_probe, vault
from app.services import inference as infmod
from fastapi.testclient import TestClient


def test_vllm_client_headers_and_cloud_detection():
    # Local client
    local_client = infmod.VllmClient(url="http://127.0.0.1:8888/v1", api_key="")
    assert not local_client.is_cloud
    assert local_client._headers() == {"Content-Type": "application/json"}

    # Cloud client with API key and custom headers
    cloud_client = infmod.VllmClient(
        url="https://mypod-8888.proxy.runpod.net/v1",
        api_key="secret-token-123",
        extra_headers={"ngrok-skip-browser-warning": "1"},
    )
    assert cloud_client.is_cloud
    headers = cloud_client._headers()
    assert headers["Authorization"] == "Bearer secret-token-123"
    assert headers["ngrok-skip-browser-warning"] == "1"
    assert headers["Content-Type"] == "application/json"

    modal_client = infmod.VllmClient(url="https://workspace--app.modal.run/v1")
    assert modal_client.is_modal
    assert not local_client.is_modal


def test_teleocr_sampling_reaches_vllm_openai_request(monkeypatch):
    from PIL import Image

    adapter = infmod.get_adapter("teleocr")
    captured = {}

    class StreamResponse:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def raise_for_status(self):
            pass

        def iter_lines(self, decode_unicode=True):
            yield 'data: {"choices":[{"delta":{"content":"<fcel>x</fcel>"}}]}'
            yield "data: [DONE]"

    def post(_url, **kwargs):
        captured.update(kwargs["json"])
        return StreamResponse()

    monkeypatch.setattr(infmod.requests, "post", post)
    client = infmod.VllmClient(
        url="http://127.0.0.1:8888/v1",
        model="StarDoc-AI/TeleOCR",
        adapter=adapter,
        max_retries=0,
    )
    output = client._chat(
        Image.new("RGB", (8, 8), "white"),
        adapter.prompt_for("table"),
        max_tokens=4096,
        sampling=client._sampling_for("table"),
        task="table",
    )
    assert output == "<fcel>x</fcel>"
    assert captured["temperature"] == 0.0
    assert captured["top_p"] == 0.01
    assert captured["top_k"] == 1
    assert captured["presence_penalty"] == 1.0
    assert captured["frequency_penalty"] == 0.005
    assert captured["vllm_xargs"]["no_repeat_ngram_size"] == 100
    assert "extra_args" not in captured


def _stub_public_dns(monkeypatch):
    """The contract's fake hosts must not depend on external DNS."""
    import socket

    original = socket.getaddrinfo

    def resolve(host, port, *args, **kwargs):
        if host in {"custom-gpu.vast.ai", "fast-cloud-node.vast.ai"}:
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]
        return original(host, port, *args, **kwargs)

    monkeypatch.setattr(socket, "getaddrinfo", resolve)


@pytest.mark.skipif(vault.Fernet is None, reason="cryptography not installed in the virtualenv")
def test_inference_config_persistence_and_api(monkeypatch):
    _stub_public_dns(monkeypatch)
    # The test exercises the encryption of the persisted credentials: the key must be explicit
    # and uses an ephemeral value, never a secret of the repository.
    monkeypatch.setenv("TABULARIUM_VAULT_KEY", vault.Fernet.generate_key().decode("ascii"))
    with TestClient(app) as client:
        # 1. Recupero config iniziale
        res = client.get("/api/system/inference")
        assert res.status_code == 200
        data = res.json()
        assert "url" in data
        assert "model" in data
        assert "is_cloud" in data

        # 2. Aggiornamento config (es. puntamento a Vast.ai / RunPod)
        update_payload = {
            "url": "https://custom-gpu.vast.ai:34567/v1",
            "model": "MonkeyOCRv2-B-Parsing",
            "api_key": "my-vast-key",
            "extra_headers": {"X-Custom-Header": "value"},
            "timeout": 120,
        }
        res_put = client.put("/api/system/inference", json=update_payload)
        assert res_put.status_code == 200
        put_data = res_put.json()
        assert put_data["url"] == "https://custom-gpu.vast.ai:34567/v1"
        assert put_data["model"] == "MonkeyOCRv2-B-Parsing"
        assert put_data["has_api_key"] is True
        assert put_data["is_cloud"] is True
        # The headers can contain tokens and are server-only in the response.
        assert put_data["extra_headers"] == {}
        assert put_data["timeout"] == 120

        # 3. Verifica persistenza tramite get_inference_config
        saved_cfg = infmod.get_inference_config()
        assert saved_cfg["url"] == "https://custom-gpu.vast.ai:34567/v1"
        assert saved_cfg["api_key"] == "my-vast-key"
        assert saved_cfg["model"] == "MonkeyOCRv2-B-Parsing"

        # 4. Restore the local default so as not to pollute other tests
        client.put(
            "/api/system/inference",
            json={"url": "http://127.0.0.1:8888/v1", "api_key": "", "model": "MonkeyOCRv2"},
        )


def test_inference_test_endpoint_mocked(monkeypatch):
    _stub_public_dns(monkeypatch)

    class MockResponse:
        def raise_for_status(self):
            pass

        def json(self):
            return {"data": [{"id": "MonkeyOCRv2"}, {"id": "MonkeyOCRv2-B-Parsing"}]}

    import requests

    def mock_get(url, *args, **kwargs):
        if url.endswith("/models"):
            return MockResponse()
        raise ValueError(f"Unexpected url: {url}")

    monkeypatch.setattr(requests, "get", mock_get)

    with TestClient(app) as client:
        res = client.post(
            "/api/system/inference/test",
            json={
                "url": "https://fast-cloud-node.vast.ai:8000/v1",
                "model": "MonkeyOCRv2",
                "api_key": "vast-token",
            },
        )
        assert res.status_code == 200
        data = res.json()
        assert data["ok"] is True
        assert data["is_cloud"] is True
        assert "MonkeyOCRv2" in data["models_available"]
        assert data["latency_ms"] is not None


def test_connection_rejects_unserved_model(monkeypatch):
    class MockResponse:
        def raise_for_status(self):
            pass

        def json(self):
            return {"data": [{"id": "served-model"}]}

    monkeypatch.setattr(infmod.requests, "get", lambda *args, **kwargs: MockResponse())
    result = infmod.VllmClient(
        url="https://workspace--app.modal.run/v1", model="wrong-model"
    ).test_connection(timeout=1)
    assert result["ok"] is False
    assert result["models_available"] == ["served-model"]


def test_vast_search_uses_current_endpoint_and_payload(monkeypatch):
    """The query goes under `q`: at the first level the API answers bad_request."""
    calls: list = []
    _fake_vast_client(
        monkeypatch,
        {
            ("PUT", "/search/asks/"): {
                "success": True,
                "offers": [{"id": 7, "gpu_name": "RTX 4090"}],
            }
        },
        calls,
    )
    result = cloud_manager.search_vast_offers("token", instance_type="on-demand", disk_gb=40)
    assert result[0]["id"] == 7
    assert calls[0]["path"] == "/search/asks/"
    body = calls[0]["json"]
    # `select_cols: ["*"]` no longer passes the validation of the column names.
    assert set(body) == {"q"}
    assert body["q"]["type"] == "on-demand"
    assert body["q"]["order"] == [["dph_total", "asc"]]
    assert body["q"]["allocated_storage"] == 40.0
    assert body["q"]["rentable"] == {"eq": True}


def test_vast_search_maps_interruptible_to_bid(monkeypatch):
    calls: list = []
    _fake_vast_client(monkeypatch, {("PUT", "/search/asks/"): {"offers": []}}, calls)
    cloud_manager.search_vast_offers("token", instance_type="interruptible")
    assert calls[0]["json"]["q"]["type"] == "bid"


def test_vast_prepare_requires_pinned_ref_and_quotes_onstart(monkeypatch):
    with pytest.raises(ValueError, match="monkeyocr_ref"):
        cloud_manager.rent_vast_instance("token", 7, prepare_server=True)
    with pytest.raises(ValueError, match="tabularium_ref"):
        cloud_manager.rent_vast_instance("token", 7, prepare_server=True, monkeyocr_ref="v1.2.3")

    calls: list = []
    _fake_vast_client(monkeypatch, {("PUT", "/asks/7/"): {"new_contract": 12}}, calls)
    result = cloud_manager.rent_vast_instance(
        "token",
        7,
        prepare_server=True,
        monkeyocr_ref="v1.2.3",
        tabularium_ref="2026-08-31",
        api_key_for_server="server-secret",
    )
    assert result["contract_id"] == 12
    body = calls[0]["json"]
    assert "--ref v1.2.3" in body["onstart"]
    assert "raw.githubusercontent.com/nbadino/tabularium/2026-08-31/" in body["onstart"]
    assert "server-secret" not in body["onstart"]
    assert "TABULARIUM_SERVER_API_KEY" in body["env"]


def test_vast_prepare_training_provisions_the_ms_swift_env(monkeypatch):
    """`prepare_training` puts the training script (not the serving one) in the onstart and does
    not open the HTTP port: training only needs SSH."""
    with pytest.raises(ValueError, match="tabularium_ref"):
        cloud_manager.rent_vast_instance("token", 7, prepare_training=True)

    calls: list = []
    _fake_vast_client(monkeypatch, {("PUT", "/asks/7/"): {"new_contract": 9}}, calls)
    result = cloud_manager.rent_vast_instance(
        "token", 7, prepare_training=True, tabularium_ref="2026-08-31"
    )
    assert result["contract_id"] == 9
    body = calls[0]["json"]
    assert "setup_cloud_train.sh" in body["onstart"]
    assert "setup_cloud_vllm.sh" not in body["onstart"]
    assert "raw.githubusercontent.com/nbadino/tabularium/2026-08-31/" in body["onstart"]
    assert body["env"] == "-p 22:22/tcp"


def test_vast_prepare_server_and_training_are_mutually_exclusive(monkeypatch):
    with pytest.raises(ValueError, match="is not supported"):
        cloud_manager.rent_vast_instance(
            "token",
            7,
            prepare_server=True,
            prepare_training=True,
            monkeyocr_ref="v1",
            tabularium_ref="2026-08-31",
        )


def test_provider_refresh_persists_rate_and_live_state(monkeypatch):
    init_db()
    resource_id = 987654
    with connect() as conn:
        conn.execute(
            "DELETE FROM jobs WHERE kind='cloud_resource' AND remote_job_id=?", (str(resource_id),)
        )

    calls: list = []
    _fake_vast_client(
        monkeypatch,
        {
            ("GET", "/instances/"): {
                "instances": [
                    {
                        "id": resource_id,
                        "actual_status": "running",
                        "gpu_name": "RTX 4090",
                        "num_gpus": 1,
                        "dph_total": 0.42,
                    }
                ]
            }
        },
        calls,
    )
    items = cloud_manager.list_vast_instances("token", adopt=True)  # the cloud panel
    assert items[0]["is_running"] is True
    assert items[0]["cost_estimate"]["hourly_rate"] == 0.42
    with connect() as conn:
        row = conn.execute(
            "SELECT provider, state FROM jobs WHERE kind='cloud_resource' AND remote_job_id=?",
            (str(resource_id),),
        ).fetchone()
        conn.execute(
            "DELETE FROM jobs WHERE kind='cloud_resource' AND remote_job_id=?", (str(resource_id),)
        )
    assert row["provider"] == "vast"
    assert row["state"] == "running"


def test_runpod_create_uses_persistent_pod_schema(monkeypatch):
    captured = {}

    class Response:
        status_code = 200
        content = b'{"id":"pod-1"}'
        text = ""

        def json(self):
            return {"id": "pod-1"}

    class Client:
        def __init__(self, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def post(self, url, **kwargs):
            captured.update(url=url, **kwargs)
            return Response()

    monkeypatch.setattr(cloud_manager.httpx, "Client", Client)
    result = cloud_manager.create_runpod_pod(
        "token",
        gpu_type_ids=["NVIDIA RTX A5000"],
        volume_gb=50,
        env={"TABULARIUM_REF": "run-1"},
        interruptible=True,
    )
    assert result["pod"]["id"] == "pod-1"
    assert captured["url"].endswith("/pods")
    assert captured["json"]["imageName"].startswith("runpod/")
    assert captured["json"]["ports"] == ["8888/http", "22/tcp"]
    assert captured["json"]["env"]["TABULARIUM_REF"] == "run-1"


def test_ssh_tunnel_status_recovers_persisted_job(monkeypatch):
    init_db()
    with connect() as conn:
        conn.execute("DELETE FROM jobs WHERE kind='ssh_tunnel'")
        cur = conn.execute(
            "INSERT INTO jobs(kind, provider, pid, process_group, state, command_json) "
            "VALUES('ssh_tunnel', 'ssh', 4242, 4242, 'running', ?)",
            (
                '{"host":"gpu.example","port":2222,"user":"root","local_port":8888,"remote_port":8888}',
            ),
        )
        job_id = cur.lastrowid
    monkeypatch.setattr(cloud_manager, "_pid_alive", lambda pid: pid == 4242)
    monkeypatch.setattr(cloud_manager, "_ACTIVE_TUNNEL_PROC", None)
    monkeypatch.setattr(cloud_manager, "_ACTIVE_TUNNEL_INFO", {})
    monkeypatch.setattr(cloud_manager, "_ACTIVE_TUNNEL_JOB_ID", None)

    status = cloud_manager.get_tunnel_status()

    assert status.running is True
    assert status.host == "gpu.example"
    assert status.port == 2222
    assert status.pid == 4242
    with connect() as conn:
        assert (
            conn.execute("SELECT state FROM jobs WHERE id=?", (job_id,)).fetchone()[0] == "running"
        )
        conn.execute("DELETE FROM jobs WHERE id=?", (job_id,))
    cloud_manager._ACTIVE_TUNNEL_JOB_ID = None


def test_reconcile_tunnel_reopens_tunnel_dead_after_restart(monkeypatch):
    """Restart of the app with the tunnel job still 'running': the way must be reopened."""
    init_db()
    with connect() as conn:
        conn.execute("DELETE FROM jobs WHERE kind='ssh_tunnel'")
        conn.execute(
            "INSERT INTO jobs(kind, provider, pid, process_group, state, command_json) "
            "VALUES('ssh_tunnel', 'ssh', 4242, 4242, 'running', ?)",
            (
                '{"host":"gpu.example","port":2222,"user":"root","local_port":8888,'
                '"remote_port":8888,"key_path":"/tmp/chiave","owner_id":7}',
            ),
        )
    # No live SSH
    monkeypatch.setattr(cloud_manager, "_pid_alive", lambda pid: False)

    started = {}

    def fake_start(
        host, port, *, user="root", key_path=None, local_port=8888, remote_port=8888, owner_id=None
    ):
        started.update(
            host=host,
            port=port,
            user=user,
            key_path=key_path,
            local_port=local_port,
            remote_port=remote_port,
            owner_id=owner_id,
        )
        return cloud_manager.TunnelStatus(running=True, host=host, port=port)

    monkeypatch.setattr(cloud_manager, "start_ssh_tunnel", fake_start)
    cloud_manager.reconcile_tunnel()

    assert started == {
        "host": "gpu.example",
        "port": 2222,
        "user": "root",
        "key_path": "/tmp/chiave",
        "local_port": 8888,
        "remote_port": 8888,
        "owner_id": 7,
    }
    with connect() as conn:
        conn.execute("DELETE FROM jobs WHERE kind='ssh_tunnel'")


def test_reconcile_tunnel_skips_when_ssh_survived(monkeypatch):
    """When the SSH is alive the restart must not kill it and recreate it."""
    init_db()
    with connect() as conn:
        conn.execute("DELETE FROM jobs WHERE kind='ssh_tunnel'")
        conn.execute(
            "INSERT INTO jobs(kind, provider, pid, process_group, state, command_json) "
            "VALUES('ssh_tunnel', 'ssh', 4242, 4242, 'running', ?)",
            (
                '{"host":"gpu.example","port":2222,"user":"root","local_port":8888,'
                '"remote_port":8888}',
            ),
        )
    monkeypatch.setattr(cloud_manager, "_pid_alive", lambda pid: True)
    monkeypatch.setattr(cloud_manager, "_is_ssh_process", lambda pid: True)

    def unexpected_start(*args, **kwargs):
        raise AssertionError("start_ssh_tunnel should not be called")

    monkeypatch.setattr(cloud_manager, "start_ssh_tunnel", unexpected_start)
    cloud_manager.reconcile_tunnel()
    with connect() as conn:
        conn.execute("DELETE FROM jobs WHERE kind='ssh_tunnel'")


def test_reconcile_tunnel_does_not_resume_explicit_stop(monkeypatch):
    """A tunnel stopped by the user ('stopped') must not start again on restart."""
    init_db()
    with connect() as conn:
        conn.execute("DELETE FROM jobs WHERE kind='ssh_tunnel'")
        conn.execute(
            "INSERT INTO jobs(kind, provider, pid, process_group, state, command_json) "
            "VALUES('ssh_tunnel', 'ssh', 4242, 4242, 'stopped', ?)",
            ('{"host":"gpu.example","port":2222,"user":"root"}',),
        )

    def unexpected_start(*args, **kwargs):
        raise AssertionError("start_ssh_tunnel should not be called")

    monkeypatch.setattr(cloud_manager, "start_ssh_tunnel", unexpected_start)
    cloud_manager.reconcile_tunnel()
    with connect() as conn:
        conn.execute("DELETE FROM jobs WHERE kind='ssh_tunnel'")


@pytest.mark.parametrize(
    "error",
    [
        "SSH tunnel start failed: connection refused",
        "SSH process no longer present",
        # Stored in Italian by earlier versions.
        "Avvio tunnel SSH fallito: connection refused",
        "processo SSH non più presente",
    ],
)
def test_reconcile_tunnel_retries_a_failure_nobody_asked_for(monkeypatch, error):
    init_db()
    with connect() as conn:
        conn.execute("DELETE FROM jobs WHERE kind='ssh_tunnel'")
        conn.execute(
            "INSERT INTO jobs(kind, provider, pid, process_group, state, error, command_json) "
            "VALUES('ssh_tunnel', 'ssh', 4242, 4242, 'failed', ?, ?)",
            (error, '{"host":"gpu.example","port":2222,"user":"root"}'),
        )
    monkeypatch.setattr(cloud_manager, "_pid_alive", lambda pid: False)
    started = []

    def fake_start(host, port, **kwargs):
        started.append(host)
        return cloud_manager.TunnelStatus(running=True, host=host, port=port)

    monkeypatch.setattr(cloud_manager, "start_ssh_tunnel", fake_start)
    cloud_manager.reconcile_tunnel()
    assert started == ["gpu.example"]
    with connect() as conn:
        conn.execute("DELETE FROM jobs WHERE kind='ssh_tunnel'")


def test_tunnel_without_key_uses_dedicated_app_key(monkeypatch, tmp_path):
    """The tunnel opened by the UI does not send key_path: the app's dedicated key must be used,
    not hope for the user's personal keys."""
    chiave = tmp_path / "tabularium_vast_ed25519"
    chiave.write_text("chiave-finta")
    monkeypatch.setattr(cloud_manager, "ssh_key_path", lambda: chiave)

    cmd_catturato = {}

    class Proc:
        def poll(self):
            return None

        pid = 4242

    def fake_popen(cmd, **kwargs):
        cmd_catturato.update(cmd=cmd)
        return Proc()

    monkeypatch.setattr(cloud_manager.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(cloud_manager.time, "sleep", lambda s: None)
    monkeypatch.setattr(cloud_manager, "_persist_tunnel_job", lambda info, pid: 1)

    cloud_manager.start_ssh_tunnel("gpu.example", 2222)

    assert "-i" in cmd_catturato["cmd"]
    assert cmd_catturato["cmd"][cmd_catturato["cmd"].index("-i") + 1] == str(chiave)


def test_tunnel_can_choose_a_free_local_port(monkeypatch, tmp_path):
    chiave = tmp_path / "tabularium_vast_ed25519"
    chiave.write_text("chiave-finta")
    monkeypatch.setattr(cloud_manager, "ssh_key_path", lambda: chiave)
    captured = {}

    class Proc:
        pid = 4243

        def poll(self):
            return None

    def fake_popen(cmd, **kwargs):
        captured["cmd"] = cmd
        return Proc()

    monkeypatch.setattr(cloud_manager.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(cloud_manager.time, "sleep", lambda _seconds: None)
    monkeypatch.setattr(cloud_manager, "_persist_tunnel_job", lambda info, pid: 2)

    class FakeSocket:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

        def bind(self, _address):
            return None

        def getsockname(self):
            return ("127.0.0.1", 43123)

    monkeypatch.setattr(cloud_manager.socket, "socket", lambda *_args: FakeSocket())

    status = cloud_manager.start_ssh_tunnel("gpu.example", 2222, local_port=0)
    assert status.local_port == 43123
    forward = captured["cmd"][captured["cmd"].index("-L") + 1]
    assert forward == f"{status.local_port}:127.0.0.1:8888"


def test_tunnel_can_forward_the_model_native_sidecar(monkeypatch, tmp_path):
    chiave = tmp_path / "tabularium_vast_ed25519"
    chiave.write_text("chiave-finta")
    monkeypatch.setattr(cloud_manager, "ssh_key_path", lambda: chiave)
    captured = {}

    class Proc:
        pid = 4244

        def poll(self):
            return None

    def fake_popen(cmd, **kwargs):
        captured["cmd"] = cmd
        return Proc()

    class FakeSocket:
        next_port = 43000

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

        def bind(self, _address):
            return None

        def getsockname(self):
            port = FakeSocket.next_port
            FakeSocket.next_port += 1
            return ("127.0.0.1", port)

    monkeypatch.setattr(cloud_manager.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(cloud_manager.time, "sleep", lambda _seconds: None)
    monkeypatch.setattr(cloud_manager, "_persist_tunnel_job", lambda info, pid: 3)
    monkeypatch.setattr(cloud_manager.socket, "socket", lambda *_args: FakeSocket())
    status = cloud_manager.start_ssh_tunnel(
        "gpu.example",
        2222,
        local_port=0,
        native_remote_port=8889,
    )
    forwards = [
        captured["cmd"][i + 1] for i, token in enumerate(captured["cmd"][:-1]) if token == "-L"
    ]
    assert status.native_local_port == 43001
    assert forwards == [
        "43000:127.0.0.1:8888",
        "43001:127.0.0.1:8889",
    ]


def test_cloud_resource_cost_is_persisted_and_closed():
    init_db()
    resource_id = "test-resource-cost"
    with connect() as conn:
        conn.execute(
            "DELETE FROM jobs WHERE kind='cloud_resource' AND remote_job_id=?",
            (resource_id,),
        )
    cloud_manager.track_cloud_resource("vast", resource_id, hourly_rate=0.25, state="running")
    with connect() as conn:
        conn.execute(
            "UPDATE jobs SET started_at=datetime('now', '-2 hours') "
            "WHERE kind='cloud_resource' AND remote_job_id=?",
            (resource_id,),
        )
    estimate = cloud_manager.cloud_resource_cost("vast", resource_id)
    assert estimate is not None
    assert estimate["hourly_rate"] == 0.25
    assert 0.49 <= estimate["estimated_usd"] <= 0.51

    cloud_manager.track_cloud_resource("vast", resource_id, state="stopped")
    with connect() as conn:
        row = conn.execute(
            "SELECT state, ended_at FROM jobs WHERE kind='cloud_resource' AND remote_job_id=?",
            (resource_id,),
        ).fetchone()
        conn.execute(
            "DELETE FROM jobs WHERE kind='cloud_resource' AND remote_job_id=?", (resource_id,)
        )
    assert row["state"] == "stopped"
    assert row["ended_at"] is not None


class _VastResponse:
    """Minimal response compatible with the httpx client cloud_manager uses."""

    def __init__(self, payload, status_code=200):
        self._payload = payload
        self.status_code = status_code
        self.content = b"{}"
        self.text = ""

    def json(self):
        return self._payload


def _fake_vast_client(monkeypatch, routes: dict, calls: list):
    """Route (method, path) → payload recording every call."""

    class Client:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def request(self, method, url, **kwargs):
            path = url.replace(cloud_manager.VAST_API_V1, "").replace(
                cloud_manager.VAST_API_BASE, ""
            )
            calls.append(
                {
                    "method": method,
                    "path": path,
                    "url": url,
                    "json": kwargs.get("json"),
                    "params": kwargs.get("params"),
                }
            )
            if (method, path) not in routes:
                raise AssertionError(f"rotta non attesa: {method} {path}")
            return _VastResponse(routes[(method, path)])

    monkeypatch.setattr(cloud_manager.httpx, "Client", Client)


def test_vast_account_preflight_reports_balance(monkeypatch):
    calls: list = []
    _fake_vast_client(
        monkeypatch,
        {("GET", "/users/current/"): {"id": 42, "email": "a@b.c", "balance": "3.5"}},
        calls,
    )
    account = cloud_manager.vast_account("token")
    assert account == {"id": 42, "email": "a@b.c", "balance": 3.5, "balance_ok": True}
    assert calls[0]["path"] == "/users/current/"


def test_vast_account_rejects_bad_key(monkeypatch):
    class Client:
        def __init__(self, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def request(self, method, url, **kwargs):
            return _VastResponse({"success": False}, status_code=401)

    monkeypatch.setattr(cloud_manager.httpx, "Client", Client)
    with pytest.raises(RuntimeError, match="401"):
        cloud_manager.vast_account("wrong")


def test_ensure_vast_ssh_key_registers_once(monkeypatch):
    public_key = "ssh-ed25519 AAAAC3NzaC1lZDI1 tabularium-vast"
    monkeypatch.setattr(
        cloud_manager,
        "local_ssh_key",
        lambda create=False: {
            "exists": True,
            "key_path": "/tmp/k",
            "public_key": public_key,
            "fingerprint": "SHA256:xyz",
        },
    )

    # Account without keys: it is registered.
    calls: list = []
    _fake_vast_client(
        monkeypatch, {("GET", "/ssh/"): [], ("POST", "/ssh/"): {"success": True}}, calls
    )
    result = cloud_manager.ensure_vast_ssh_key("token")
    assert result["already_registered"] is False
    assert calls[-1]["method"] == "POST" and calls[-1]["path"] == "/ssh/"
    assert calls[-1]["json"] == {"ssh_key": public_key}

    # Same key already present (different comment): no duplicate.
    calls.clear()
    _fake_vast_client(
        monkeypatch,
        {
            ("GET", "/ssh/"): [
                {"id": 1, "public_key": "ssh-ed25519 AAAAC3NzaC1lZDI1 altro-commento"}
            ]
        },
        calls,
    )
    result = cloud_manager.ensure_vast_ssh_key("token")
    assert result["already_registered"] is True
    assert [c["method"] for c in calls] == ["GET"]


def test_get_vast_instance_flags_ssh_readiness(monkeypatch):
    init_db()
    calls: list = []
    _fake_vast_client(
        monkeypatch,
        {
            ("GET", "/instances/99/"): {
                "instances": {
                    "id": 99,
                    "actual_status": "running",
                    "gpu_name": "RTX 4090",
                    "ssh_host": "ssh5.vast.ai",
                    "ssh_port": 34567,
                    "dph_total": 0.21,
                }
            }
        },
        calls,
    )
    item = cloud_manager.get_vast_instance("token", 99)
    assert item["ssh_ready"] is True
    assert item["ssh_host"] == "ssh5.vast.ai"

    calls.clear()
    _fake_vast_client(
        monkeypatch,
        {("GET", "/instances/99/"): {"instances": {"id": 99, "actual_status": "loading"}}},
        calls,
    )
    assert cloud_manager.get_vast_instance("token", 99)["ssh_ready"] is False


def test_vast_instance_uses_official_ports_fallback(monkeypatch):
    """v1 can omit ssh_host/ssh_port and use the form the official CLI consumes: public_ipaddr +
    ports['22/tcp'][0].HostPort."""
    init_db()
    calls: list = []
    _fake_vast_client(
        monkeypatch,
        {
            ("GET", "/instances/99/"): {
                "instances": {
                    "id": 99,
                    "actual_status": "running",
                    "public_ipaddr": "203.0.113.42",
                    "ports": {"22/tcp": [{"HostPort": "34567"}]},
                }
            }
        },
        calls,
    )
    item = cloud_manager.get_vast_instance("token", 99)
    assert item["ssh_ready"] is True
    assert item["ssh_host"] == "203.0.113.42"
    assert item["ssh_port"] == 34567


def test_vast_instance_rejects_invalid_ports_fallback():
    host, port = cloud_manager._vast_ssh_endpoint(
        {
            "public_ipaddr": "203.0.113.42",
            "ports": {"22/tcp": [{"HostPort": "not-a-port"}]},
        }
    )
    assert host == "203.0.113.42"
    assert port is None


def test_vast_endpoint_prefers_the_direct_address(monkeypatch):
    """With the public IP we go through the machine, not through the forwarder.

    It is the order of `vastai ssh-url --direct`: the ssh*.vast.ai proxies accept only the keys
    propagated from the account and may refuse ours on an instance already on, while the direct
    port answers.
    """
    host, port = cloud_manager._vast_ssh_endpoint(
        {
            "ssh_host": "ssh7.vast.ai",
            "ssh_port": 34880,
            "public_ipaddr": "173.239.92.155",
            "ports": {"22/tcp": [{"HostIp": "0.0.0.0", "HostPort": "41934"}]},
        }
    )
    assert (host, port) == ("173.239.92.155", 41934)


def test_vast_endpoint_falls_back_to_the_proxy_without_public_ip(monkeypatch):
    """Real case (instance 50434880): Vast.ai does not publish `public_ipaddr`.

    Port 22 is mapped to a direct port, but without an address no endpoint can be composed: we
    stay on the proxy — and the user will have to give the IP, from the only place where it is
    written (the console's "Direct SSH Connect" row).
    """
    inst = {
        "id": 50434880,
        "actual_status": "running",
        "ssh_host": "ssh7.vast.ai",
        "ssh_port": 34880,
        "public_ipaddr": None,
        "ports": {"22/tcp": [{"HostIp": "0.0.0.0", "HostPort": "41934"}]},
    }
    assert cloud_manager._vast_ssh_endpoint(inst) == ("ssh7.vast.ai", 34880)
    endpoints = cloud_manager.vast_ssh_endpoints(inst)
    # The direct port stays exposed: it serves to prefill the UI's override, where the user is
    # only missing the host.
    assert endpoints["direct"] == (None, 41934)
    assert endpoints["proxy"] == ("ssh7.vast.ai", 34880)

    init_db()
    calls: list = []
    _fake_vast_client(monkeypatch, {("GET", "/instances/50434880/"): {"instances": inst}}, calls)
    item = cloud_manager.get_vast_instance("token", 50434880)
    assert item["ssh_via"] == "proxy"
    assert item["ssh_direct_port"] == 41934
    assert item["ssh_direct_host"] is None


def test_vast_endpoint_never_mixes_the_two_routes():
    """The proxy's host + the direct port = an endpoint that does not exist."""
    host, port = cloud_manager._vast_ssh_endpoint(
        {
            "ssh_host": "ssh7.vast.ai",
            "ports": {"22/tcp": [{"HostPort": "41934"}]},
        }
    )
    assert (host, port) == ("ssh7.vast.ai", None)


def test_ssh_preflight_names_a_refused_key(monkeypatch, tmp_path):
    """The case that cost a rental to be diagnosed."""
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")
    monkeypatch.setattr(cloud_manager.time, "sleep", lambda _seconds: None)

    class Result:
        returncode = 255
        stdout = ""
        stderr = "root@ssh7.vast.ai: Permission denied (publickey).\n"

    monkeypatch.setattr(cloud_manager.subprocess, "run", lambda *a, **k: Result())
    access = cloud_manager.check_ssh_access("ssh7.vast.ai", 34880)
    assert access["ok"] is False
    assert access["reason"] == "auth"
    assert "Direct SSH Connect" in access["message"]


def test_ssh_preflight_separates_the_host_key_from_the_credentials(monkeypatch, tmp_path):
    """A changed host key and a refused key ask for two different actions."""
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")
    monkeypatch.setattr(cloud_manager.time, "sleep", lambda _seconds: None)
    attempts = []

    class Result:
        returncode = 255
        stdout = ""
        stderr = "Host key verification failed.\n"

    def fake_run(*_a, **_k):
        attempts.append(1)
        return Result()

    monkeypatch.setattr(cloud_manager.subprocess, "run", fake_run)
    access = cloud_manager.check_ssh_access("ssh7.vast.ai", 34880, attempts=3)
    assert access["reason"] == "hostkey"
    # A wrong host key does not change by retrying: a single attempt.
    assert len(attempts) == 1


def test_provision_stops_on_a_refused_key_without_sending_the_script(monkeypatch, tmp_path):
    """The refused key must not disguise itself as a provisioning error."""
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")
    monkeypatch.setattr(cloud_manager.time, "sleep", lambda _seconds: None)
    sent = []

    class Result:
        returncode = 255
        stdout = ""
        stderr = "Permission denied (publickey).\n"

    def fake_run(cmd, stdin=None, **_kwargs):
        if stdin is not None:
            sent.append(cmd)
        return Result()

    monkeypatch.setattr(cloud_manager.subprocess, "run", fake_run)
    with pytest.raises(cloud_manager.VastSshError) as err:
        cloud_manager.provision_vast_server("ssh7.vast.ai", 34880, monkeyocr_ref="abc123")
    assert err.value.reason == "auth"
    assert sent == []


def test_provision_ssh_refusal_answers_409_not_502(monkeypatch, tmp_path):
    """In the UI a generic 502 could not be told apart from a setup gone wrong."""
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")
    monkeypatch.setattr(cloud_manager.time, "sleep", lambda _seconds: None)

    class Result:
        returncode = 255
        stdout = ""
        stderr = "Permission denied (publickey).\n"

    monkeypatch.setattr(cloud_manager.subprocess, "run", lambda *a, **k: Result())
    with TestClient(app) as client:
        res = client.post(
            "/api/system/cloud/vast/provision",
            json={"host": "ssh7.vast.ai", "port": 34880, "monkeyocr_ref": "abc123"},
        )
    assert res.status_code == 409
    assert "SSH key" in res.json()["detail"]


def test_ssh_check_route_reports_the_cause(monkeypatch, tmp_path):
    """The preflight can be queried on its own: the override is tried without rentals."""
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")

    class Result:
        returncode = 0
        stdout = ""
        stderr = ""

    monkeypatch.setattr(cloud_manager.subprocess, "run", lambda *a, **k: Result())
    with TestClient(app) as client:
        res = client.post(
            "/api/system/cloud/vast/ssh-check",
            json={"host": "173.239.92.155", "port": 41934},
        )
    assert res.status_code == 200
    assert res.json()["ok"] is True


def test_pin_ssh_host_key_writes_known_hosts(monkeypatch, tmp_path):
    known_hosts = tmp_path / "known_hosts"
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", known_hosts)
    executed: list = []

    class Result:
        returncode = 0
        stdout = "[ssh5.vast.ai]:34567 ssh-ed25519 AAAAC3Nza\n"
        stderr = ""

    def fake_run(cmd, **kwargs):
        executed.append(cmd)
        return Result()

    monkeypatch.setattr(cloud_manager, "_run", fake_run)
    result = cloud_manager.pin_ssh_host_key("ssh5.vast.ai", 34567)
    assert result["key_types"] == ["ssh-ed25519"]
    assert "[ssh5.vast.ai]:34567 ssh-ed25519" in known_hosts.read_text()
    assert ["ssh-keyscan", "-T", "10", "-p", "34567", "ssh5.vast.ai"] in executed
    # The host comes from the provider's API but is still external input: no shell.
    with pytest.raises(ValueError):
        cloud_manager.pin_ssh_host_key("ssh5.vast.ai; rm -rf /", 34567)


def test_pin_ssh_host_key_fails_when_ssh_not_up(monkeypatch, tmp_path):
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")

    class Result:
        returncode = 1
        stdout = ""
        stderr = "connection refused"

    monkeypatch.setattr(cloud_manager, "_run", lambda cmd, **kwargs: Result())
    with pytest.raises(RuntimeError, match="Host key not obtainable"):
        cloud_manager.pin_ssh_host_key("ssh5.vast.ai", 34567)


def test_provision_sends_local_script_over_ssh(monkeypatch, tmp_path):
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")
    captured: dict = {}

    class Result:
        returncode = 0
        stdout = "tabularium-provision-started\n"
        stderr = ""

    def fake_run(cmd, stdin=None, **kwargs):
        captured["cmd"] = cmd
        captured["script"] = stdin.read().decode("utf-8") if stdin is not None else ""
        return Result()

    monkeypatch.setattr(cloud_manager.subprocess, "run", fake_run)
    result = cloud_manager.provision_vast_server(
        "ssh5.vast.ai",
        34567,
        monkeyocr_ref="e4491a26",
        server_api_key="server-secret",
    )
    assert result["monkeyocr_ref"] == "e4491a26"
    # The script travels on stdin from the local checkout: no download from GitHub.
    assert "Tabularium — Cloud GPU Inference Setup" in captured["script"]
    remote = captured["cmd"][-1]
    assert "raw.githubusercontent.com" not in remote
    # The transfer must conclude before the start: only the launch is in the background,
    # otherwise the SSH session closes on a truncated script.
    assert "cat > /root/tabularium_setup_cloud_vllm.sh;" in remote
    assert remote.index("cat >") < remote.index("nohup")
    assert "if [ ! -s /root/tabularium_setup_cloud_vllm.sh ]" in remote
    assert "--ref e4491a26" in remote
    assert "TABULARIUM_SERVER_API_KEY=server-secret" in remote
    # The host key verification stays active in the provisioning too.
    assert "StrictHostKeyChecking=yes" in captured["cmd"]
    # The path is quoted for ssh's parser, which would otherwise read the value as a list of
    # files separated by spaces: so we check that after the split that single file remains, not
    # the exact string.
    khs = [a for a in captured["cmd"] if a.startswith("UserKnownHostsFile=")]
    assert len(khs) == 1
    assert shlex.split(khs[0].split("=", 1)[1]) == [str(tmp_path / "known_hosts")]


def test_provision_retries_transient_ssh_authentication(monkeypatch, tmp_path):
    """After `attach ssh` the key takes a few seconds to propagate.

    The preflight absorbs that wait: the first refusals must not become an error shown to the
    user.
    """
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")
    attempts = []

    class Result:
        def __init__(self, returncode):
            self.returncode = returncode
            self.stderr = "Permission denied (publickey)." if returncode else ""
            self.stdout = "" if returncode else "tabularium-provision-started\n"

    def fake_run(cmd, stdin=None, **kwargs):
        attempts.append(cmd[-1])
        if stdin is not None:
            stdin.read()
        return Result(255 if len(attempts) < 3 else 0)

    monkeypatch.setattr(cloud_manager.subprocess, "run", fake_run)
    monkeypatch.setattr(cloud_manager.time, "sleep", lambda _seconds: None)
    result = cloud_manager.provision_vast_server(
        "ssh5.vast.ai",
        34567,
        monkeyocr_ref="abc123",
    )
    assert result["ok"] is True
    # Two refusals absorbed by the preflight, then the connection passes: from then on it goes
    # ahead without further authentication attempts.
    assert attempts[:3] == ["true", "true", "true"]


def test_provision_rejects_injection_in_ref_and_host(monkeypatch, tmp_path):
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")
    monkeypatch.setattr(
        cloud_manager.subprocess, "run", lambda *a, **k: pytest.fail("ssh must not start")
    )
    with pytest.raises(ValueError, match="monkeyocr_ref"):
        cloud_manager.provision_vast_server("ssh5.vast.ai", 34567, monkeyocr_ref="abc; rm -rf /")
    with pytest.raises(ValueError, match="host"):
        cloud_manager.provision_vast_server("ssh5.vast.ai && curl evil", 34567, monkeyocr_ref="abc")
    with pytest.raises(ValueError, match="SSH user"):
        cloud_manager.provision_vast_server(
            "ssh5.vast.ai", 34567, user="root; id", monkeyocr_ref="abc"
        )


def test_provision_log_reports_readiness(monkeypatch, tmp_path):
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")

    class Result:
        returncode = 0
        stdout = ">> downloading weights\nINFO: Application startup complete.\n"
        stderr = ""

    monkeypatch.setattr(cloud_manager.subprocess, "run", lambda *a, **k: Result())
    out = cloud_manager.provision_log("ssh5.vast.ai", 34567)
    assert out["ready"] is True
    assert out["lines"][0] == ">> downloading weights"


def test_resolve_monkeyocr_ref_falls_back_to_head(monkeypatch):
    class Response:
        def __init__(self, payload, status_code=200):
            self._payload = payload
            self.status_code = status_code

        def json(self):
            return self._payload

    class Client:
        def __init__(self, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def get(self, url, **kwargs):
            if url.endswith("/tags"):
                return Response([])
            return Response({"sha": "e4491a261b420090b58cee293a975141d7f1e8d4"})

    monkeypatch.setattr(cloud_manager.httpx, "Client", Client)
    ref = cloud_manager.resolve_monkeyocr_ref()
    assert ref["kind"] == "commit"
    assert ref["ref"].startswith("e4491a26")


def test_vast_account_reads_credit_field(monkeypatch):
    """The balance is in `credit`: reading only `balance` showed $0 with full credit."""
    calls: list = []
    _fake_vast_client(
        monkeypatch,
        {("GET", "/users/current/"): {"id": 1, "email": "a@b.c", "credit": 9.87, "balance": 0}},
        calls,
    )
    account = cloud_manager.vast_account("token")
    assert account["balance"] == 9.87
    assert account["balance_ok"] is True


def test_list_vast_instances_uses_v1_endpoint(monkeypatch):
    """The v0 collection has answered 410 deprecated_endpoint since September 2026."""
    init_db()
    calls: list = []
    _fake_vast_client(
        monkeypatch,
        {
            ("GET", "/instances/"): {
                "instances": [
                    {
                        "id": 7,
                        "actual_status": "running",
                        "gpu_name": "RTX 4090",
                        "dph_total": 0.3,
                        "ssh_host": "ssh5.vast.ai",
                        "ssh_port": 34567,
                    }
                ]
            }
        },
        calls,
    )
    items = cloud_manager.list_vast_instances("token")
    assert items[0]["id"] == 7
    assert calls[0]["url"].startswith(cloud_manager.VAST_API_V1)
    # vast-cli `show_instances`: ordered by id so `after_token` pages are stable.
    assert calls[0]["params"] == {"order_by": '[{"col": "id", "dir": "asc"}]', "limit": 25}


def test_get_vast_instance_falls_back_to_v1_list(monkeypatch):
    """When the v0 detail disappears too, the instance is found in the v1 list."""
    init_db()

    class Client:
        def __init__(self, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def request(self, method, url, **kwargs):
            if url.startswith(cloud_manager.VAST_API_BASE):
                return _VastResponse({}, status_code=410)
            return _VastResponse(
                {
                    "instances": [
                        {
                            "id": 7,
                            "actual_status": "running",
                            "ssh_host": "ssh5.vast.ai",
                            "ssh_port": 34567,
                            "dph_total": 0.3,
                        }
                    ]
                }
            )

    monkeypatch.setattr(cloud_manager.httpx, "Client", Client)
    item = cloud_manager.get_vast_instance("token", 7)
    assert item["ssh_ready"] is True
    assert item["ssh_host"] == "ssh5.vast.ai"


def test_deprecated_endpoint_raises_dedicated_error(monkeypatch):
    class Client:
        def __init__(self, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def request(self, method, url, **kwargs):
            return _VastResponse({}, status_code=410)

    monkeypatch.setattr(cloud_manager.httpx, "Client", Client)
    with pytest.raises(cloud_manager.VastDeprecatedEndpoint):
        cloud_manager.list_vast_instances("token")


def test_vast_search_translates_hardware_filters(monkeypatch):
    """VRAM in GB to `gpu_ram` in MB, plus disk, bandwidth, CUDA and verified ones."""
    calls: list = []
    _fake_vast_client(monkeypatch, {("PUT", "/search/asks/"): {"offers": []}}, calls)
    cloud_manager.search_vast_offers(
        "token",
        gpu_name="RTX 4090",
        max_dph=0.5,
        disk_gb=60,
        min_gpu_ram_gb=24,
        min_cpu_ram_gb=32,
        min_compute_capability=7.5,
        min_inet_down=200,
        min_cuda=12.4,
        verified_only=True,
    )
    q = calls[0]["json"]["q"]
    assert q["gpu_ram"] == {"gte": 24_000.0}  # vast-cli `offers_mult`: GB × 1000
    assert q["cpu_ram"] == {"gte": 32_000.0}
    assert q["compute_cap"] == {"gte": 750}
    assert q["disk_space"] == {"gte": 60.0}
    assert q["allocated_storage"] == 60.0
    assert q["inet_down"] == {"gte": 200.0}
    assert q["cuda_max_good"] == {"gte": 12.4}
    assert q["verified"] == {"eq": True}
    assert q["dph_total"] == {"lte": 0.5}
    assert q["gpu_name"] == {"eq": "RTX 4090"}


def test_vast_search_omits_unset_filters(monkeypatch):
    calls: list = []
    _fake_vast_client(monkeypatch, {("PUT", "/search/asks/"): {"offers": []}}, calls)
    cloud_manager.search_vast_offers("token")
    q = calls[0]["json"]["q"]
    for absent in (
        "gpu_ram",
        "cpu_ram",
        "compute_cap",
        "inet_down",
        "cuda_max_good",
        "verified",
        "gpu_name",
        "dph_total",
    ):
        assert absent not in q, absent


def test_vast_search_applies_per_architecture_cuda_floor(monkeypatch):
    calls: list = []
    _fake_vast_client(
        monkeypatch,
        {
            ("PUT", "/search/asks/"): {
                "offers": [
                    {"id": 1, "compute_cap": 1200, "cuda_max_good": 12.8},
                    {"id": 2, "compute_cap": 1200, "cuda_max_good": 12.9},
                    {"id": 3, "compute_cap": 750, "cuda_max_good": 12.8},
                    {"id": 4, "compute_cap": 700, "cuda_max_good": 13.0},
                ]
            }
        },
        calls,
    )
    result = cloud_manager.search_vast_offers(
        "token",
        min_compute_capability=7.5,
        min_cuda=12.8,
    )
    assert [item["id"] for item in result] == [2, 3]


def test_provision_rejects_a_truncated_transfer(monkeypatch, tmp_path):
    """Script arrived empty: an error is better than a log silent for hours."""
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")

    class Result:
        def __init__(self, returncode, stdout=""):
            self.returncode = returncode
            self.stdout = stdout
            self.stderr = ""

    def fake_run(cmd, stdin=None, **kwargs):
        if stdin is not None:
            stdin.read()
        # The preflight passes (the access is there): what fails is the delivery.
        if cmd[-1] == "true":
            return Result(0)
        return Result(1, "tabularium-provision-empty\n")

    monkeypatch.setattr(cloud_manager.subprocess, "run", fake_run)
    with pytest.raises(RuntimeError, match="empty"):
        cloud_manager.provision_vast_server("ssh5.vast.ai", 34567, monkeyocr_ref="abc")


def test_provision_log_phase_survives_a_flooded_tail(monkeypatch, tmp_path):
    """vLLM prints hundreds of lines: the phase must not go backwards because of it."""
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")

    class Result:
        returncode = 0
        stderr = ""
        stdout = "\n".join(
            [
                cloud_manager._ALIVE_MARKER,
                cloud_manager._PHASE_SECTION,
                ">> Installing system dependencies...",
                ">> Cloning the MonkeyOCRv2 repository into /root/MonkeyOCRv2...",
                ">> Installing Python dependencies (vLLM, PyTorch, Transformers)...",
                ">> Downloading model weights zenosai/MonkeyOCRv2-B-Parsing to /root/w...",
                ">> [Tabularium Cloud Server] Starting vLLM on 0.0.0.0:8888...",
                cloud_manager._TAIL_SECTION,
                "(EngineCore) INFO kv_cache_utils.py:1869 GPU KV cache size: 91,632 tokens",
                "(EngineCore) INFO autotuner.py:829 Autotuning process starts ...",
            ]
        )

    monkeypatch.setattr(cloud_manager.subprocess, "run", lambda *a, **k: Result())
    out = cloud_manager.provision_log("ssh5.vast.ai", 34567)
    assert out["phase"] == "serving"
    assert out["ready"] is False
    # The panel shows the real tail, not the markers used for the phase.
    assert out["lines"][0].startswith("(EngineCore)")
    assert cloud_manager._PHASE_SECTION not in out["lines"]


def test_provision_log_names_the_model_being_prepared(monkeypatch, tmp_path):
    """The log is one per instance: it says which model it is about, or the UI attributes one
    model's state (and failure) to another."""
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")

    class Result:
        returncode = 0
        stderr = ""
        stdout = "\n".join(
            [
                cloud_manager._DEAD_MARKER,
                cloud_manager._PHASE_SECTION,
                ">> Official recipe: qwen3-vl-8b · vLLM 0.11.0 · vllm",
                ">> [Tabularium Cloud Server] Starting vLLM on 0.0.0.0:8888...",
                cloud_manager._TAIL_SECTION,
                "RuntimeError: Engine core initialization failed.",
            ]
        )

    monkeypatch.setattr(cloud_manager.subprocess, "run", lambda *a, **k: Result())
    out = cloud_manager.provision_log("ssh5.vast.ai", 34567)
    assert out["adapter_id"] == "qwen3-vl-8b"
    assert out["failed"] is True


def test_provision_log_still_reads_the_italian_log_of_an_older_setup(monkeypatch, tmp_path):
    """An instance prepared when the script wrote in Italian keeps that log: phase, model and
    controlled replacement must still be recognised."""
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")
    commands: list[str] = []

    class Result:
        returncode = 0
        stderr = ""
        stdout = "\n".join(
            [
                cloud_manager._ALIVE_MARKER,
                cloud_manager._PHASE_SECTION,
                "(APIServer pid=5390) RuntimeError: EngineDeadError from the previous model",
                ">> Ricetta ufficiale: qwen3-vl-8b · vLLM 0.11.0 · vllm",
                ">> Arresto controllato del server Tabularium sulla porta 8888 prima del preflight VRAM...",
                ">> Preflight VRAM: 15 GB liberi; budget ricetta 9 GB — OK.",
                ">> Download pesi modello Qwen/Qwen3-VL-8B-Instruct in /root/w...",
                cloud_manager._TAIL_SECTION,
                "Downloading model.safetensors: 42%",
            ]
        )

    def run(cmd, *args, **kwargs):
        commands.append(cmd[-1])
        return Result()

    monkeypatch.setattr(cloud_manager.subprocess, "run", run)
    out = cloud_manager.provision_log("ssh5.vast.ai", 34567)
    assert (out["phase"], out["adapter_id"], out["failed"]) == ("weights", "qwen3-vl-8b", False)
    # The remote grep must let those lines through, or there is nothing to translate.
    assert "Download pesi modello" in commands[-1] and "Downloading model weights" in commands[-1]


def test_every_provision_marker_is_written_by_the_setup_script():
    """The phases are read from the script's own words: a reworded message must fail here, not
    leave the UI stuck on "starting"."""
    script = (cloud_manager.config.RESOURCE_DIR / cloud_manager.SETUP_SCRIPT).read_text(
        encoding="utf-8"
    )
    markers = [marker for marker, _ in cloud_manager._PROVISION_PHASES if marker != "setup started"]
    for marker in (
        *markers,
        cloud_manager._RECIPE_MARKER,
        cloud_manager._REPLACEMENT_STOP,
        cloud_manager._VRAM_PREFLIGHT,
    ):
        assert marker in script, marker


def test_provision_log_reports_ready_from_the_whole_file(monkeypatch, tmp_path):
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")

    class Result:
        returncode = 0
        stderr = ""
        stdout = "\n".join(
            [
                cloud_manager._ALIVE_MARKER,
                cloud_manager._PHASE_SECTION,
                ">> [Tabularium Cloud Server] Starting vLLM on 0.0.0.0:8888...",
                "INFO:     Application startup complete.",
                cloud_manager._TAIL_SECTION,
                "INFO 09-02 routine log line",
            ]
        )

    monkeypatch.setattr(cloud_manager.subprocess, "run", lambda *a, **k: Result())
    out = cloud_manager.provision_log("ssh5.vast.ai", 34567)
    assert out["ready"] is True and out["phase"] == "ready"


def test_provision_log_marks_an_unprepared_instance(monkeypatch, tmp_path):
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")

    class Result:
        returncode = 0
        stderr = ""
        stdout = "tabularium-log-missing\n"

    monkeypatch.setattr(cloud_manager.subprocess, "run", lambda *a, **k: Result())
    out = cloud_manager.provision_log("ssh5.vast.ai", 34567)
    assert out["present"] is False and out["phase"] == "absent"


def test_vast_rent_defaults_to_a_cuda_image_recent_enough(monkeypatch):
    """sm_120 requires CUDA >= 12.9: an older default breaks the new GPUs."""
    calls: list = []
    _fake_vast_client(monkeypatch, {("PUT", "/asks/7/"): {"new_contract": 12}}, calls)
    cloud_manager.rent_vast_instance("token", 7)
    image = calls[0]["json"]["image"]
    version = image.rsplit("cuda-", 1)[1].split("-")[0]
    major, minor = (int(part) for part in version.split(".")[:2])
    assert (major, minor) >= (12, 9), image


def test_provision_log_calls_a_dead_process_failed(monkeypatch, tmp_path):
    """`serve.py` dies with a traceback, not with the script's "!!" diagnostics: without the
    liveness probe the UI would stay on "being prepared"."""
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")

    class Result:
        returncode = 0
        stderr = ""
        stdout = "\n".join(
            [
                cloud_manager._DEAD_MARKER,
                cloud_manager._PHASE_SECTION,
                ">> [Tabularium Cloud Server] Starting vLLM on 0.0.0.0:8888...",
                cloud_manager._TAIL_SECTION,
                "(APIServer pid=4148) RuntimeError: Engine core initialization failed.",
            ]
        )

    monkeypatch.setattr(cloud_manager.subprocess, "run", lambda *a, **k: Result())
    out = cloud_manager.provision_log("ssh5.vast.ai", 34567)
    assert out["alive"] is False
    assert out["failed"] is True
    assert out["phase"] == "failed"
    assert "Engine core initialization failed" in out["error"]


@pytest.mark.parametrize(
    ("marker", "last_line", "ready", "phase", "error"),
    [
        ("_ALIVE_MARKER", "", True, "ready", ""),
        # A paused and resumed instance: the log is still there, the server is not.
        ("_DEAD_MARKER", "", False, "failed", "no longer running"),
        ("_DEAD_MARKER", "!! The system killed the model server", False, "failed", "killed"),
    ],
)
def test_provision_log_does_not_call_a_stopped_server_ready(
    monkeypatch, tmp_path, marker, last_line, ready, phase, error
):
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")

    class Result:
        returncode = 0
        stderr = ""
        stdout = "\n".join(
            [
                getattr(cloud_manager, marker),
                cloud_manager._PHASE_SECTION,
                "INFO:     Application startup complete.",
                last_line,
                cloud_manager._TAIL_SECTION,
                'INFO: "GET /v1/models HTTP/1.1" 200 OK',
            ]
        )

    monkeypatch.setattr(cloud_manager.subprocess, "run", lambda *a, **k: Result())
    out = cloud_manager.provision_log("ssh5.vast.ai", 34567)
    assert (out["ready"], out["phase"], out["failed"]) == (ready, phase, not ready)
    assert error in out["error"]


@pytest.mark.parametrize(
    "command",
    [
        "bash /root/tabularium_setup_cloud_vllm.sh --port 8888",
        "/root/env/bin/python /root/MonkeyOCRv2/parsing/serve.py --port 8888",
        "/root/env/bin/python -m vllm.entrypoints.cli.main serve /root/models/x",
        "/root/env/bin/python -m sglang.launch_server --model-path /root/models/x",
        "/root/env/bin/python /root/env/indra_native_gateway.py --model-dir /root/models/x",
    ],
)
def test_every_vast_server_process_counts_as_alive(command):
    """One the pattern misses would look stopped while it runs, as Indra OCR did."""
    assert re.search(cloud_manager._SERVER_PROCESSES, command)


def test_provision_log_keeps_a_live_setup_in_progress(monkeypatch, tmp_path):
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")

    class Result:
        returncode = 0
        stderr = ""
        stdout = "\n".join(
            [
                cloud_manager._ALIVE_MARKER,
                cloud_manager._PHASE_SECTION,
                ">> Downloading model weights zenosai/MonkeyOCRv2-B-Parsing to /root/w...",
                cloud_manager._TAIL_SECTION,
                "Downloading model.safetensors: 42%",
            ]
        )

    monkeypatch.setattr(cloud_manager.subprocess, "run", lambda *a, **k: Result())
    out = cloud_manager.provision_log("ssh5.vast.ai", 34567)
    assert out["failed"] is False and out["phase"] == "weights"


def test_provision_log_ignores_old_engine_failure_after_controlled_replacement(
    monkeypatch, tmp_path
):
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")

    class Result:
        returncode = 0
        stderr = ""
        stdout = "\n".join(
            [
                cloud_manager._ALIVE_MARKER,
                cloud_manager._PHASE_SECTION,
                "(APIServer pid=5390) RuntimeError: EngineDeadError from the previous model",
                ">> Controlled stop of the Tabularium server on port 8888 before the VRAM preflight...",
                ">> VRAM preflight: 15 GB free; recipe budget 9 GB — OK.",
                ">> [Tabularium Cloud Server] Starting vLLM on 0.0.0.0:8888...",
                cloud_manager._TAIL_SECTION,
                "(EngineCore pid=7090) Initializing a V1 LLM engine",
            ]
        )

    monkeypatch.setattr(cloud_manager.subprocess, "run", lambda *a, **k: Result())
    out = cloud_manager.provision_log("ssh5.vast.ai", 34567)
    assert out["failed"] is False
    assert out["alive"] is True
    assert out["phase"] == "serving"


def test_liveness_probe_cannot_match_itself(monkeypatch, tmp_path):
    """`pgrep -f` matches the command lines: without the square brackets the probe would find
    itself and every process would look alive."""
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")
    captured: dict = {}

    class Result:
        returncode = 0
        stdout = cloud_manager._DEAD_MARKER
        stderr = ""

    def fake_run(cmd, **kwargs):
        captured["cmd"] = cmd
        return Result()

    monkeypatch.setattr(cloud_manager.subprocess, "run", fake_run)
    cloud_manager.provision_log("ssh5.vast.ai", 34567)
    probe = captured["cmd"][-1]
    assert "[t]abularium_setup_cloud_vllm.sh" in probe
    assert "[s]erve[.]py" in probe


def test_vast_image_follows_the_offer_cuda():
    """`cuda_max_good` is known before the rental: the image is chosen from there."""
    assert cloud_manager.vast_image_for(13.0).endswith("cuda-13.0.3-auto")
    assert cloud_manager.vast_image_for(12.9).endswith("cuda-12.9.2-auto")
    # Without information we stay on the minimum that makes the new GPUs work.
    assert cloud_manager.vast_image_for(None).endswith("cuda-12.9.2-auto")
    assert cloud_manager.vast_image_for("non-numerico").endswith("cuda-12.9.2-auto")
    # Host that does not reach the minimum: its own maximum is taken, the script's preflight
    # will say that GPU cannot be served.
    assert cloud_manager.vast_image_for(12.4).endswith("cuda-12.4.1-auto")


def test_vast_rent_picks_the_image_from_the_offer(monkeypatch):
    calls: list = []
    _fake_vast_client(monkeypatch, {("PUT", "/asks/7/"): {"new_contract": 12}}, calls)
    cloud_manager.rent_vast_instance("token", 7, cuda_max_good=13.0)
    assert calls[0]["json"]["image"].endswith("cuda-13.0.3-auto")

    calls.clear()
    _fake_vast_client(monkeypatch, {("PUT", "/asks/7/"): {"new_contract": 12}}, calls)
    cloud_manager.rent_vast_instance("token", 7, image="utente/immagine:custom")
    assert calls[0]["json"]["image"] == "utente/immagine:custom"


def test_is_ssh_process_reads_a_nul_separated_cmdline(monkeypatch, tmp_path):
    """`/proc/<pid>/cmdline` separates with NUL: replacing the literal string "\\x00" recognised
    no process and blocked the tunnel's stop."""
    proc_dir = tmp_path / "12345"
    proc_dir.mkdir()
    (proc_dir / "cmdline").write_bytes(
        b"ssh\x00-N\x00-L\x008888:127.0.0.1:8888\x00root@ssh3.vast.ai\x00"
    )

    real_path = process_probe.Path

    class FakePath(type(real_path())):
        def __new__(cls, value):
            text = str(value)
            if text.startswith("/proc/"):
                return real_path(str(tmp_path / text.split("/proc/")[1]))
            return real_path(text)

    monkeypatch.setattr(process_probe.sys, "platform", "linux")
    monkeypatch.setattr(process_probe, "Path", FakePath)
    assert cloud_manager._is_ssh_process(12345) is True


def test_pid_alive_rejects_zombie_process(monkeypatch, tmp_path):
    proc_dir = tmp_path / "33338"
    proc_dir.mkdir()
    (proc_dir / "stat").write_text("33338 (ssh) Z 1 2 3\n", encoding="utf-8")
    real_path = process_probe.Path

    class FakePath(type(real_path())):
        def __new__(cls, value):
            text = str(value)
            if text.startswith("/proc/"):
                return real_path(str(tmp_path / text.split("/proc/")[1]))
            return real_path(text)

    monkeypatch.setattr(process_probe.sys, "platform", "linux")
    monkeypatch.setattr(process_probe, "Path", FakePath)
    monkeypatch.setattr(cloud_manager.os, "kill", lambda _pid, _sig: None)
    assert cloud_manager._pid_alive(33338) is False


def test_macos_falls_back_to_ps_instead_of_proc(monkeypatch):
    """`/proc` does not exist on macOS: without the `ps` fallback, `process_cmdline` always
    returned None and every process could not be attributed — the tunnel became impossible to
    stop and therefore to reopen."""
    calls: list[list[str]] = []

    class Done:
        returncode = 0
        stdout = "ssh -N -L 8888:127.0.0.1:8888 root@ssh3.vast.ai\n"

    def fake_run(argv, **_kwargs):
        calls.append(argv)
        return Done()

    monkeypatch.setattr(process_probe.sys, "platform", "darwin")
    monkeypatch.setattr(process_probe.subprocess, "run", fake_run)

    assert cloud_manager._is_ssh_process(12345) is True
    # `-ww` avoids truncation at the terminal's width: without it, long command lines would
    # arrive cut precisely where the attribution is.
    assert "-ww" in calls[0]


def test_macos_zombie_is_detected_through_ps(monkeypatch):
    """`ps` reports the state with positional flags (`Z`, `S+`): the first letter counts,
    otherwise a zombie passes for alive and the job stays hanging."""

    class Done:
        returncode = 0
        stdout = "Z+\n"

    monkeypatch.setattr(process_probe.sys, "platform", "darwin")
    monkeypatch.setattr(process_probe.subprocess, "run", lambda *_a, **_k: Done())
    monkeypatch.setattr(cloud_manager.os, "kill", lambda _pid, _sig: None)

    assert process_probe.is_zombie(33338) is True
    assert cloud_manager._pid_alive(33338) is False


def test_serve_recipes_match_the_verified_modal_templates():
    """The Modal templates are the source already verified against the official READMEs: if the
    two lists diverge, a model would be served with the wrong flags on one path and the right
    ones on the other — and the difference would only show in the quality of the output."""
    from pathlib import Path

    from app.services import serve_recipes

    templates = {
        "mineru2.5": "modal_mineru.py",
        "dots-ocr": "modal_dots_ocr.py",
        "glm-ocr": "modal_glm_ocr.py",
        "deepseek-ocr": "modal_deepseek_ocr.py",
        "paddleocr-vl": "modal_paddleocr_vl.py",
        "qwen3-vl-8b": "modal_qwen3_vl.py",
        "teleocr": "modal_teleocr.py",
    }
    root = Path(__file__).resolve().parents[2] / "scripts" / "cloud"
    for adapter_id, filename in templates.items():
        source = (root / filename).read_text(encoding="utf-8")
        recipe = serve_recipes.recipe_for(adapter_id)
        assert recipe.hf_repo in source, adapter_id
        assert f'"{recipe.served_model_name}"' in source, adapter_id
        assert f'VLLM_VERSION", "{recipe.vllm_version}"' in source, adapter_id
        if recipe.runtime == "teleocr-native":
            continue  # the vendor's client runs the model: there is no `vllm serve` argv
        # Every flag of the recipe appears in the template's argv.
        for token in recipe.serve_args:
            if token.startswith("--"):
                assert f'"{token}"' in source, f"{adapter_id}: {token} missing from the template"


def test_vast_server_key_stays_out_of_the_command_line():
    """As an argument, a key starting with a dash stopped vLLM, and `ps` and the logs showed it."""
    from app.services import cloud_manager as cm
    from app.services import serve_recipes

    seen = set()
    for model in serve_recipes.remote_models():
        recipe = cm.build_provision_recipe(str(model["adapter_id"]), server_api_key="-s3cret")
        with_key = [value for value in recipe["argv"] if "s3cret" in value]
        # SGLang reads no variable: one token, which its parser cannot take for an option.
        assert with_key == (["--api-key=-s3cret"] if recipe["runtime"] == "sglang" else [])
        seen.add(recipe["runtime"])
    assert {"sglang", "vllm", "monkeyocr", "indra-native"} <= seen

    script = (Path(__file__).resolve().parents[2] / cm.SETUP_SCRIPT).read_text(encoding="utf-8")
    export = script.index('export TABULARIUM_SERVER_API_KEY="$API_KEY" VLLM_API_KEY="$API_KEY"')
    assert export < script.index('"$PY_BIN" "${SERVE_ARGV[@]}"')
    assert export < script.index('"$PY_BIN" -m uvicorn')
    assert "--api-key=<redacted>" in script


@pytest.mark.skipif(
    subprocess.run(["bash", "-c", "((BASH_VERSINFO[0] >= 5))"], check=False).returncode != 0,
    reason="`wait -n` needs a bash newer than the one of macOS",
)
def test_vast_setup_ends_at_once_when_the_model_server_is_killed(tmp_path):
    """The gateway waits up to 30 minutes for vLLM: a killed vLLM kept a paid GPU idle as long."""
    from app.services import cloud_manager as cm

    script = (Path(__file__).resolve().parents[2] / cm.SETUP_SCRIPT).read_text(encoding="utf-8")
    fake_python = tmp_path / "python"
    fake_python.write_text(
        "#!/bin/bash\n"
        'if [ "$2" = uvicorn ]; then trap "" TERM; for _ in {1..60}; do sleep 1; done; fi\n'
        "kill -KILL $$\n"
    )
    fake_python.chmod(0o755)
    tail = tmp_path / "tail.sh"
    tail.write_text(
        "set -euo pipefail\nSERVE_ARGV=(-m vllm)\n"
        + script[script.index("# 6. Prepare serving flags") :]
    )
    started = time.monotonic()
    result = subprocess.run(
        ["bash", str(tail)],
        env={
            "PATH": os.environ["PATH"],
            "HOME": str(tmp_path),
            "API_KEY": "",
            "HOST": "127.0.0.1",
            "PORT": "8888",
            "PY_BIN": str(fake_python),
            "VENV_DIR": str(tmp_path),
            "REMOTE_LOG_PATH": str(tmp_path / "log"),
            "RECIPE_RUNTIME": "vllm",
            "RECIPE_ADAPTER": "glm-ocr",
            "RECIPE_NATIVE_GATEWAY_B64": "eA==",
            "RECIPE_NATIVE_REMOTE_PORT": "8890",
        },
        capture_output=True,
        text=True,
        timeout=90,
        check=False,
    )
    assert "!! The system killed the model server (exit code 137)" in result.stderr
    assert result.returncode == 137
    assert time.monotonic() - started < 20


@pytest.mark.parametrize(
    ("files", "expected"),
    [
        (
            {
                "memory.max": "15032385536",
                "memory.current": "6442450944",
                "memory.stat": "anon 1\ninactive_file 1073741824\nactive_file 1073741824\n",
            },
            str(10 * 1024 * 1024),
        ),
        ({"memory.max": "max", "memory.current": "5", "memory.stat": ""}, ""),
        (
            {
                "memory/memory.limit_in_bytes": "15032385536",
                "memory/memory.usage_in_bytes": "6442450944",
                "memory/memory.stat": "inactive_file 7\ntotal_inactive_file 2147483648\n",
            },
            str(10 * 1024 * 1024),
        ),
        ({}, ""),
    ],
)
def test_vast_ram_check_reads_the_container_limit(tmp_path, files, expected):
    """The host's RAM passed the check on a container of 14 GB, where vLLM was then killed."""
    from app.services import cloud_manager as cm

    script = (Path(__file__).resolve().parents[2] / cm.SETUP_SCRIPT).read_text(encoding="utf-8")
    start = script.index("container_free_kb() {")
    function = script[start : script.index("\n}\n", start) + 3]
    (tmp_path / "memory").mkdir()
    for name, content in files.items():
        (tmp_path / name).write_text(content)
    result = subprocess.run(
        ["bash", "-euo", "pipefail", "-c", function + 'container_free_kb "$1"', "_", str(tmp_path)],
        capture_output=True,
        text=True,
        check=True,
    )
    assert result.stdout.strip() == expected


def test_glm_ocr_recipe_fits_the_vendor_requests_on_a_small_gpu():
    """The model's own 131072 tokens did not start on 12 GB; an image and its answer need 14336."""
    from app.services import serve_recipes

    args = serve_recipes.recipe_for("glm-ocr").serve_args
    assert 6144 + 8192 < int(args[args.index("--max-model-len") + 1]) <= 32768


def test_glm_ocr_recipe_keeps_the_dummy_video_small():
    """vLLM's own dummy video takes 17 GB of RAM at start-up, also with a limit of 0 videos."""
    from app.services import serve_recipes

    args = serve_recipes.recipe_for("glm-ocr").serve_args
    video = json.loads(args[args.index("--limit-mm-per-prompt") + 1])["video"]
    assert video["count"] == 0
    assert video["num_frames"] * video["width"] * video["height"] * 3 < 1_000_000


def test_provision_recipe_carries_the_official_flags():
    from app.services import cloud_manager as cm

    recipe = cm.build_provision_recipe("deepseek-ocr")
    assert recipe["vllm_version"] == "0.16.0"
    assert "--logits-processors" in recipe["argv"]
    assert "--no-enable-prefix-caching" in recipe["argv"]
    assert recipe["argv"][:3] == ["-m", "vllm.entrypoints.cli.main", "serve"]
    assert recipe["served_model_name"] == "deepseek-ocr-2"
    assert recipe["min_free_disk_gb"] == 27
    assert recipe["min_free_vram_gb"] == 12


def test_existing_shared_vllm_environment_uses_model_only_disk_headroom():
    from app.services import cloud_manager as cm

    recipe = cm.build_provision_recipe("dots-ocr")
    assert recipe["min_free_disk_gb"] == 28
    assert recipe["min_free_disk_gb_reuse"] == 12
    assert recipe["min_free_disk_gb_cached"] == 4
    assert recipe["argv"][recipe["argv"].index("--gpu-memory-utilization") + 1] == "0.9"


def test_vast_configuration_signature_changes_when_serving_settings_change(tmp_path, monkeypatch):
    from app import config
    from app.db import init_db
    from app.services import cloud_manager as cm
    from app.services import model_settings

    monkeypatch.setattr(config, "DB_PATH", tmp_path / "dots-recipe.db")
    init_db()
    default = cm.build_provision_recipe("dots-ocr")
    model_settings.save_settings(
        "dots-ocr",
        {
            "serving": {
                "gpu_memory_utilization": 0.8,
                "dtype": "half",
            }
        },
    )
    tuned = cm.build_provision_recipe("dots-ocr")

    assert default["configuration_signature"] != tuned["configuration_signature"]
    assert tuned["argv"][tuned["argv"].index("--gpu-memory-utilization") + 1] == "0.8"
    assert tuned["argv"][tuned["argv"].index("--dtype") + 1] == "half"
    assert tuned["serving_overrides"]["dtype"] == "half"


def test_teleocr_cloud_provision_installs_official_architecture_plugin():
    from app.services import cloud_manager as cm

    recipe = cm.build_provision_recipe("teleocr")
    assert recipe["hf_repo"] == "StarDoc-AI/TeleOCR"
    assert recipe["runtime"] == "teleocr-native"
    assert recipe["settings"]["serving"]["max_model_len"] == 16384
    assert recipe["vllm_version"] == "0.11.0"
    assert recipe["transformers_version"] == "4.57.1"
    assert recipe["pip_extra"] == [
        "git+https://github.com/caipeng328/TeleOCR.git@main",
    ]
    # TeleOCR is launched by its native async-engine gateway, not `vllm serve`.
    assert recipe["argv"] == []
    assert recipe["served_model_name"] == "StarDoc-AI/TeleOCR"
    assert recipe["native_remote_port"] == 8889
    assert recipe["native_gateway_b64"]
    import base64

    assert b"aio_batch_two_step_extract" in base64.b64decode(recipe["native_gateway_b64"])
    assert b"vllm-async-engine" in base64.b64decode(recipe["native_gateway_b64"])

    glm = cm.build_provision_recipe("glm-ocr")
    assert glm["vllm_version"] == "0.19.0"
    assert glm["transformers_version"] == "5.4.0"
    assert "glmocr[selfhosted]==0.1.5" in glm["pip_extra"]
    assert glm["native_remote_port"] == 8890
    assert glm["native_gateway_b64"]
    assert b"from glmocr import GlmOcr" in base64.b64decode(glm["native_gateway_b64"])

    monkey = cm.build_provision_recipe("monkeyocrv2-parsing")
    assert monkey["runtime"] == "monkeyocr" and monkey["needs_monkeyocr_repo"] is True
    assert monkey["argv"][0] == "serve.py"
    assert monkey["draft_hf_repo"] == "zenosai/MonkeyOCRv2-B-Parsing-DFlash"
    assert monkey["draft_model_dir"].endswith("/MonkeyOCRv2-B-Parsing-DFlash")
    assert monkey["argv"][monkey["argv"].index("-d") + 1] == monkey["draft_model_dir"]

    mineru = cm.build_provision_recipe("mineru2.5")
    assert mineru["pip_extra"] == ["mineru-vl-utils[vllm]==2.0.8"]
    assert mineru["runtime"] == "mineru-native"
    assert mineru["native_remote_port"] == 8891
    assert b"MinerUClient" in base64.b64decode(mineru["native_gateway_b64"])


def test_monkey_dflash_is_skipped_for_custom_or_lora_checkpoints_when_disabled(
    tmp_path, monkeypatch
):
    from app import config
    from app.db import init_db
    from app.services import cloud_manager as cm
    from app.services import model_settings

    monkeypatch.setattr(config, "DB_PATH", tmp_path / "dflash-cloud.db")
    init_db()
    with pytest.raises(ValueError, match="compatible only with MonkeyOCRv2-B-Parsing"):
        cm.build_provision_recipe("monkeyocrv2-parsing", model="org/custom-parser")
    with pytest.raises(ValueError, match="is not enabled for a LoRA checkpoint"):
        cm.build_provision_recipe(
            "monkeyocrv2-parsing",
            lora_path="/models/fine-tuned-adapter",
        )
    with pytest.raises(ValueError, match="turn it off in Settings if you give a weights path"):
        cm.build_provision_recipe(
            "monkeyocrv2-parsing",
            model_dir="/models/fine-tuned-full-checkpoint",
        )

    model_settings.save_settings(
        "monkeyocrv2-parsing",
        {
            "workflow": {"dflash_enabled": False},
        },
    )
    custom = cm.build_provision_recipe("monkeyocrv2-parsing", model="org/custom-parser")
    assert custom["draft_hf_repo"] == ""
    assert "-d" not in custom["argv"]


def test_docker_only_model_rents_its_own_image():
    """On Vast.ai the image is chosen at the rental: a model that lives in a dedicated image can
    be served, provided the instance is born with it and nobody tries to reinstall vLLM on
    top."""
    from app.services import cloud_manager as cm

    recipe = cm.build_provision_recipe("surya-ocr-2.5")
    assert recipe["docker_image"] == "vllm/vllm-openai:v0.25.1"
    assert recipe["install_vllm"] is False
    assert recipe["argv"][:3] == ["-m", "vllm.entrypoints.cli.main", "serve"]


def test_rent_uses_the_image_the_model_requires(monkeypatch):
    from app.services import cloud_manager as cm

    calls: list = []
    _fake_vast_client(monkeypatch, {("PUT", "/asks/7/"): {"new_contract": 12}}, calls)
    cm.rent_vast_instance("token", 7, adapter_id="surya-ocr-2.5", cuda_max_good=13.0)
    assert calls[0]["json"]["image"] == "vllm/vllm-openai:v0.25.1"

    # A model without an image of its own stays on the CUDA-driven choice.
    calls.clear()
    _fake_vast_client(monkeypatch, {("PUT", "/asks/7/"): {"new_contract": 12}}, calls)
    cm.rent_vast_instance("token", 7, adapter_id="paddleocr-vl", cuda_max_good=13.0)
    assert calls[0]["json"]["image"].endswith("cuda-13.0.3-auto")


def test_provision_sends_the_recipe_to_the_instance(monkeypatch, tmp_path):
    import base64
    import json as jsonlib

    from app.services import cloud_manager as cm

    monkeypatch.setattr(cm.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")
    captured: dict = {}

    class Result:
        returncode = 0
        stdout = "tabularium-provision-started\n"
        stderr = ""

    def fake_run(cmd, stdin=None, **kwargs):
        captured["cmd"] = cmd
        if stdin is not None:
            stdin.read()
        return Result()

    monkeypatch.setattr(cm.subprocess, "run", fake_run)
    result = cm.provision_vast_server(
        "ssh5.vast.ai",
        34567,
        monkeyocr_ref="abc123",
        adapter_id="paddleocr-vl",
    )
    assert result["served_model_name"] == "PaddleOCR-VL-1.8"
    remote = captured["cmd"][-1]
    payload = remote.split("RECIPE_B64=")[1].split(" ")[0].strip("'")
    recipe = jsonlib.loads(base64.b64decode(payload))
    assert recipe["adapter_id"] == "paddleocr-vl"
    assert "--no-enable-prefix-caching" in recipe["argv"]


@pytest.mark.parametrize("server_key", ['s3 cret"\\\\', "another-key", ""])
def test_changing_model_replaces_a_server_protected_by_a_key(monkeypatch, tmp_path, server_key):
    """The probe sent no key, read the 401 as "no server", and the new model found the port
    taken after its whole installation (RTX A4000, 2026-12-29)."""
    import http.server
    import threading

    from app.services import cloud_manager as cm

    asked = []

    class Server(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            asked.append(self.headers.get("Authorization"))
            ok = not server_key or asked[-1] == f"Bearer {server_key}"
            self.send_response(200 if ok else 401)
            self.end_headers()
            if ok:
                self.wfile.write(b'{"data": [{"id": "indra-ocr"}]}')

        def log_message(self, *_args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Server)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    launched = []
    run = subprocess.run

    def fake_ssh(cmd, stdin=None, **kwargs):
        if cmd[-1].startswith("curl "):
            return run(["sh", "-c", cmd[-1]], **kwargs)
        launched.append(cmd[-1])
        return subprocess.CompletedProcess(cmd, 0, "tabularium-provision-started\n", "")

    monkeypatch.setattr(cm.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")
    monkeypatch.setattr(cm.subprocess, "run", fake_ssh)
    our_key = 's3 cret"\\\\'
    try:
        cm.provision_vast_server(
            "ssh5.vast.ai",
            34567,
            monkeyocr_ref="",
            adapter_id="paddleocr-vl",
            remote_port=server.server_port,
            server_api_key=our_key,
        )
    finally:
        server.shutdown()
        server.server_close()
    assert asked == [f"Bearer {our_key}"]
    assert "--replace-running-server" in launched[-1]


def test_recipes_share_only_compatible_framework_environments():
    """Identical framework pins share disk; plugins and version pins stay isolated."""
    from app.services import cloud_manager as cm

    envs = {
        adapter: cm.build_provision_recipe(adapter)["venv_dir"]
        for adapter in (
            "monkeyocrv2-parsing",
            "deepseek-ocr",
            "mineru2.5",
            "glm-ocr",
            "dots-ocr",
            "paddleocr-vl",
            "qwen3-vl-8b",
        )
    }
    assert len({envs[a] for a in ("dots-ocr", "paddleocr-vl", "qwen3-vl-8b")}) == 1
    assert (
        len({envs[a] for a in ("monkeyocrv2-parsing", "deepseek-ocr", "mineru2.5", "glm-ocr")}) == 4
    )
    assert envs["mineru2.5"] != envs["dots-ocr"]
    assert envs["glm-ocr"] != envs["dots-ocr"]
    # The weights live in a common root: they are files, not environments.
    assert cm.build_provision_recipe("deepseek-ocr")["model_dir"].startswith(cm.REMOTE_MODEL_ROOT)


def test_setup_script_replaces_the_running_server():
    """Replacing a model frees the VRAM before the preflight, but touches only the verified
    server listening on the configured port."""
    script = (
        Path(__file__).resolve().parents[2] / "scripts" / "cloud" / "setup_cloud_vllm.sh"
    ).read_text()
    assert "--replace-running-server" in script
    assert 'ss -H -ltnp "sport = :$PORT"' in script
    assert "kill -TERM" in script
    assert "pkill -f" not in script
    assert script.index("Controlled stop of the Tabularium server") < script.index(
        "VRAM preflight: ${GPU_FREE_VRAM_GB}"
    )
    assert "Environment already present" in script


def test_manifest_does_not_require_a_git_checkout():
    """`git rev-parse` outside a repo exits 128 and with `set -e` kills the setup: the
    non-MonkeyOCR models have no checkout to query."""
    script = (
        Path(__file__).resolve().parents[2] / "scripts" / "cloud" / "setup_cloud_vllm.sh"
    ).read_text()
    assert 'subprocess.check_output(["git", "rev-parse", "HEAD"]' not in script
    assert 'RECIPE_RUNTIME", "monkeyocr") == "monkeyocr"' in script


def test_setup_checks_the_driver_cuda_before_downloading():
    """The compute capability is not enough: the driver's CUDA counts too.

    A 3060 has capability 8.6 and passes the existing check, but with a driver below CUDA 12.8
    it cannot run the PyTorch wheels Blackwell requires — after downloading the wheels and
    spending minutes of paid rental. The check must come *before* the installation.
    """
    script = (
        Path(__file__).resolve().parents[2] / "scripts" / "cloud" / "setup_cloud_vllm.sh"
    ).read_text()

    assert "MIN_CUDA_DRIVER" in script
    # The pinned vLLM wheel uses CUDA 12.9 by default. The cu128 torch index is
    # used only for a targeted Blackwell compatibility reinstall and does not
    # lower the driver floor for the vLLM runtime itself.
    assert 'TORCH_INDEX="${TORCH_INDEX:-https://download.pytorch.org/whl/cu128}"' in script
    assert 'MIN_CUDA_DRIVER="${MIN_CUDA_DRIVER:-12.9}"' in script
    # It must precede the installation, otherwise it saves nothing: the error message appears
    # before the first heavy pip install.
    assert script.index("Max CUDA") < script.index("Installing Python dependencies")


def test_sglang_recipe_is_not_mistaken_for_an_image_with_vllm():
    """SGLang recipes have `install_vllm` false but bring their own runtime.

    The preflight used to read that flag as "vLLM is in the image" and stopped
    Unlimited-OCR-2 on every stock Vast image before installing anything.
    """
    import subprocess

    script = (
        Path(__file__).resolve().parents[2] / "scripts" / "cloud" / "setup_cloud_vllm.sh"
    ).read_text()
    lines = [
        line for line in script.splitlines() if "command -v vllm" in line and line.startswith("if ")
    ]
    assert len(lines) == 1
    condition = lines[0][len("if ") :].split("; then")[0]

    def stops(runtime: str, install_vllm: str) -> bool:
        probe = f"RECIPE_RUNTIME={runtime}; RECIPE_INSTALL_VLLM={install_vllm}; PATH=/nonexistent; if {condition}; then echo stop; fi"
        return (
            subprocess.run(
                ["/bin/bash", "-c", probe], capture_output=True, text=True
            ).stdout.strip()
            == "stop"
        )

    assert not stops("sglang", "0")
    assert stops("docker", "0")
    assert not stops("vllm", "1")


def test_native_gateway_setup_has_a_default_log_path():
    script = (
        Path(__file__).resolve().parents[2] / "scripts" / "cloud" / "setup_cloud_vllm.sh"
    ).read_text()
    assert 'REMOTE_LOG_PATH="${REMOTE_LOG_PATH:-/var/log/tabularium_setup.log}"' in script


def test_setup_preflights_recipe_disk_budget_before_mutating_the_instance():
    """The container's Vast disk is a quota, not the SSD's physical capacity. Stopping before
    apt/pip/weights avoids partial installations and does not remove the user's cache to make
    room behind their back."""
    script = (
        Path(__file__).resolve().parents[2] / "scripts" / "cloud" / "setup_cloud_vllm.sh"
    ).read_text()

    assert "min_free_disk_gb" in script
    assert "min_free_vram_gb" in script
    assert "Disk preflight failed" in script
    assert "VRAM preflight failed" in script
    assert "RAM preflight failed" in script
    assert "Network preflight failed" in script
    assert "Python 3.10 or later" in script
    assert "nvidia-smi not found" in script
    assert "No package or weights were downloaded" in script
    assert script.index("Disk preflight failed") < script.index("Installing system dependencies")
    assert script.index("Disk preflight failed") < script.index("Installing Python dependencies")
    assert script.index("Disk preflight failed") < script.index("Test egress before large installs")
    assert "pip cache purge" not in script
    assert 'rm -rf "$HOME/.cache/pip"' not in script


def test_driver_cuda_is_read_from_the_nvidia_smi_header():
    """`nvidia-smi` does not expose the driver's CUDA among the `--query-gpu` fields: it must be
    read from the header, which reports `CUDA Version: 12.2`."""
    import re
    import subprocess

    script = (
        Path(__file__).resolve().parents[2] / "scripts" / "cloud" / "setup_cloud_vllm.sh"
    ).read_text()
    match = re.search(r"DRIVER_CUDA=\$\(nvidia-smi[^\n]*\)", script)
    assert match, "the driver's CUDA is never read"

    # The same sed line as the real machine, against the real header.
    header = (
        "| NVIDIA-SMI 535.161.07             Driver Version: 535.161.07   "
        "CUDA Version: 12.2        |"
    )
    got = subprocess.run(
        ["sed", "-n", r"s/.*CUDA Version: *\([0-9][0-9.]*\).*/\1/p"],
        input=header,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    assert got == "12.2"


def _teleocr_vast_tunnel(monkeypatch, health_status: str):
    """A Vast tunnel whose remote 8888 is dead and whose sidecar answers /health."""
    monkeypatch.setattr(
        cloud_manager,
        "get_tunnel_status",
        lambda: cloud_manager.TunnelStatus(
            running=True,
            local_port=9101,
            remote_port=8888,
            native_local_port=9102,
            native_remote_port=8889,
        ),
    )
    seen: list[str] = []

    class Health:
        def raise_for_status(self):
            pass

        def json(self):
            return {"status": health_status}

    def fake_get(url, *args, **kwargs):
        seen.append(url)
        if url == "http://127.0.0.1:9102/health":
            return Health()
        # Nothing listens on remote 8888 for the native-only TeleOCR recipe.
        raise infmod.requests.ConnectionError(f"connection refused: {url}")

    monkeypatch.setattr(infmod.requests, "get", fake_get)
    return seen


@pytest.mark.parametrize("health_status,expected", [("ready", True), ("starting", False)])
def test_teleocr_vast_test_checks_native_sidecar_health(monkeypatch, health_status, expected):
    seen = _teleocr_vast_tunnel(monkeypatch, health_status)
    with TestClient(app) as client:
        res = client.post(
            "/api/system/inference/test",
            json={
                "url": "http://127.0.0.1:9101/v1",
                "model": "StarDoc-AI/TeleOCR",
                "adapter_id": "teleocr",
                "provider": "vast",
            },
        )
    assert res.status_code == 200
    data = res.json()
    assert data["ok"] is expected
    assert "http://127.0.0.1:9102/health" in seen
    assert not any(url.endswith("/models") for url in seen)
    if not expected:
        assert health_status in (data["error"] or "")


def test_vllm_sidecar_adapters_still_probe_openai_models(monkeypatch):
    # MinerU and GLM-OCR keep vLLM on 8888 next to their sidecar: their test
    # must still prove that `/v1/models` serves the selected model.
    seen = _teleocr_vast_tunnel(monkeypatch, "ready")
    with TestClient(app) as client:
        res = client.post(
            "/api/system/inference/test",
            json={
                "url": "http://127.0.0.1:9101/v1",
                "model": "zai-org/GLM-OCR",
                "adapter_id": "glm-ocr",
                "provider": "vast",
            },
        )
    assert res.json()["ok"] is False
    assert seen == ["http://127.0.0.1:9101/v1/models"]


def test_provision_log_pins_a_new_instance_first(monkeypatch, tmp_path):
    """A setup followed from a remembered job skips the UI's pinning step: the
    log read pins an endpoint with no known key instead of failing forever."""
    known = tmp_path / "known_hosts"
    known.write_text("")
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", known)
    calls = []

    class Result:
        def __init__(self, returncode=0, stdout=""):
            self.returncode, self.stdout, self.stderr = returncode, stdout, ""

    def run(cmd, **_k):
        calls.append(cmd[0] if cmd[0] != "ssh-keygen" else f"ssh-keygen {cmd[1]}")
        if cmd[:2] == ["ssh-keygen", "-F"]:
            return Result(1, "")  # not known yet
        return Result(0, "tabularium-log-missing\n")

    monkeypatch.setattr(cloud_manager.subprocess, "run", run)
    pinned = []
    monkeypatch.setattr(cloud_manager, "pin_ssh_host_key", lambda h, p: pinned.append((h, p)))
    out = cloud_manager.provision_log("111.104.43.22", 11061)
    assert pinned == [("111.104.43.22", 11061)]
    assert out["present"] is False


def test_provision_log_does_not_repin_a_known_instance(monkeypatch, tmp_path):
    known = tmp_path / "known_hosts"
    known.write_text("[111.104.43.22]:11061 ssh-ed25519 AAAA\n")
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", known)

    class Result:
        returncode, stdout, stderr = (
            0,
            "# Host [111.104.43.22]:11061 found\ntabularium-log-missing\n",
            "",
        )

    monkeypatch.setattr(cloud_manager.subprocess, "run", lambda *a, **k: Result())
    monkeypatch.setattr(
        cloud_manager, "pin_ssh_host_key", lambda *a: pytest.fail("re-pinned a known key")
    )
    cloud_manager.provision_log("111.104.43.22", 11061)


def test_provision_log_failure_is_not_a_502(monkeypatch):
    from app.main import app
    from fastapi.testclient import TestClient

    def boom(*_a, **_k):
        raise RuntimeError("Remote log not readable: Host key verification failed.")

    monkeypatch.setattr(cloud_manager, "provision_log", boom)
    with TestClient(app) as client:
        res = client.post(
            "/api/system/cloud/vast/provision/log", json={"host": "1.2.3.4", "port": 22}
        )
    assert res.status_code == 424
    body = res.json()
    assert body["code"] == "cloud_provision_error"
    assert "Host key verification failed" not in body["detail"]


def test_rent_refuses_a_gpu_below_the_models_requirements(monkeypatch):
    """A Quadro RTX 6000 (sm_7.5) was rented for Unlimited-OCR 2 (sm_8.0, CUDA 13)
    from an offer list searched before the requirements had loaded."""
    calls = []
    monkeypatch.setattr(
        cloud_manager, "_vast_call", lambda *a, **k: calls.append(a) or {"new_contract": 1}
    )
    with pytest.raises(ValueError, match="compute capability 7.5.*at least 8.0"):
        cloud_manager.rent_vast_instance(
            "key", 123, adapter_id="unlimited-ocr-2", compute_cap=750, cuda_max_good=13.0
        )
    with pytest.raises(ValueError, match="CUDA 12.8.*CUDA 13"):
        cloud_manager.rent_vast_instance(
            "key", 123, adapter_id="unlimited-ocr-2", compute_cap=860, cuda_max_good=12.8
        )
    assert calls == []  # nothing was rented


def test_offer_check_lets_a_fitting_or_unknown_gpu_through():
    assert cloud_manager.offer_unfit_reason("unlimited-ocr-2", 860, 13.2) is None
    assert cloud_manager.offer_unfit_reason("unlimited-ocr-2", None, None) is None  # cannot tell
    assert cloud_manager.offer_unfit_reason("", 500, 10.0) is None
    assert cloud_manager.offer_unfit_reason("teleocr", 750, 12.9) is None  # sm_7.0 is enough there


def test_host_key_falls_back_to_a_real_handshake_when_keyscan_is_refused(monkeypatch, tmp_path):
    """A Vast host (RTX 4090, 46.224.213.21:40870) closed every `ssh-keyscan`
    while a real ssh client got through: the key is taken from the handshake."""
    known = tmp_path / "known_hosts"
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", known)

    class Result:
        def __init__(self, returncode=0, stdout="", stderr=""):
            self.returncode, self.stdout, self.stderr = returncode, stdout, stderr

    def run(cmd, **_k):
        if cmd[0] == "ssh-keyscan":
            return Result(0, "", "46.224.213.21: Connection closed by remote host")
        if cmd[0] == "ssh":
            scratch = next(
                arg.split("=", 1)[1] for arg in cmd if arg.startswith("UserKnownHostsFile=")
            )
            Path(scratch).write_text("[46.224.213.21]:40870 ssh-ed25519 AAAAC3Nza\n")
            return Result(255, "", "Permission denied (publickey).")
        return Result(0)

    monkeypatch.setattr(cloud_manager.subprocess, "run", run)
    out = cloud_manager.pin_ssh_host_key("46.224.213.21", 40870)
    assert out["key_types"] == ["ssh-ed25519"]
    assert "[46.224.213.21]:40870 ssh-ed25519 AAAAC3Nza" in known.read_text()


def test_host_key_failure_is_not_a_502(monkeypatch):
    from app.main import app
    from fastapi.testclient import TestClient

    def boom(*_a, **_k):
        raise RuntimeError("Host key not obtainable from 1.2.3.4:22")

    monkeypatch.setattr(cloud_manager, "pin_ssh_host_key", boom)
    with TestClient(app) as client:
        res = client.post("/api/system/cloud/vast/hostkey", json={"host": "1.2.3.4", "port": 22})
    assert res.status_code == 424


def test_mainland_china_hosts_are_not_offered_nor_rented(monkeypatch):
    """An RTX 4090 in "Zhejiang, CN" could not reach huggingface.co (DNS answered
    unrelated addresses): no recipe can download its weights there."""
    offers = [
        {
            "id": 1,
            "gpu_name": "RTX 4090",
            "compute_cap": 890,
            "cuda_max_good": 13.0,
            "geolocation": "Zhejiang, CN",
        },
        {
            "id": 2,
            "gpu_name": "RTX 4090",
            "compute_cap": 890,
            "cuda_max_good": 13.0,
            "geolocation": "Taiwan, TW",
        },
        {
            "id": 3,
            "gpu_name": "RTX 4090",
            "compute_cap": 890,
            "cuda_max_good": 13.0,
            "geolocation": "Hong Kong, HK",
        },
    ]
    monkeypatch.setattr(cloud_manager, "_vast_call", lambda *a, **k: {"offers": offers})
    found = cloud_manager.search_vast_offers("key", min_compute_capability=8.0, min_cuda=13.0)
    assert [o["id"] for o in found] == [2, 3]
    assert "China" in cloud_manager.offer_unfit_reason("unlimited-ocr-2", 890, 13.0, "Zhejiang, CN")
    assert cloud_manager.offer_unfit_reason("unlimited-ocr-2", 890, 13.0, "Taiwan, TW") is None


def test_sglang_recipe_does_not_require_a_preinstalled_vllm():
    """The preflight demanded `vllm` for Unlimited-OCR-2, which runs on SGLang."""
    script = (
        Path(__file__).resolve().parents[2] / "scripts" / "cloud" / "setup_cloud_vllm.sh"
    ).read_text()
    check = next(
        line
        for line in script.splitlines()
        if "command -v vllm" in line and "RECIPE_INSTALL_VLLM" in line
    )
    assert '"$RECIPE_RUNTIME" = "docker"' in check


def test_liveness_probe_sees_an_sglang_server(monkeypatch):
    captured = {}

    class Result:
        returncode, stdout, stderr = 0, cloud_manager._DEAD_MARKER, ""

    monkeypatch.setattr(
        cloud_manager.subprocess,
        "run",
        lambda cmd, **k: captured.setdefault("cmd", cmd) and Result(),
    )
    monkeypatch.setattr(cloud_manager, "_host_key_known", lambda *a: True)
    cloud_manager.provision_log("ssh5.vast.ai", 34567)
    assert "[s]glang[.]launch_server" in captured["cmd"][-1]


# The offer a one-click PaddleOCR-VL training rented on 2026-11-16 (instance
# 60902644): an NVIDIA DGX Spark, ARM Grace CPU with unified memory, sm_12.1.
GB10_OFFER = {
    "id": 60902644,
    "gpu_name": "GB10",
    "cpu_arch": "arm64",
    "gpu_ram": 0,
    "compute_cap": 1210,
    "cuda_max_good": 13.0,
    "geolocation": "Oregon, US",
}
X86_OFFER = {
    "id": 2,
    "gpu_name": "A100 SXM4",
    "cpu_arch": "amd64",
    "gpu_ram": 81_920,
    "compute_cap": 800,
    "cuda_max_good": 12.8,
    "geolocation": "Oregon, US",
}


def test_vast_search_asks_for_x86_hosts_only(monkeypatch):
    calls: list = []
    _fake_vast_client(monkeypatch, {("PUT", "/search/asks/"): {"offers": []}}, calls)
    cloud_manager.search_vast_offers("token")
    assert calls[0]["json"]["q"]["cpu_arch"] == {"eq": "amd64"}


def test_vast_search_drops_an_arm_host_the_provider_still_returns(monkeypatch):
    """Defence in depth: the query filter is not trusted alone."""
    no_arch = {**GB10_OFFER, "id": 3, "cpu_arch": None, "gpu_name": "GH200 SXM", "gpu_ram": 97_871}
    monkeypatch.setattr(
        cloud_manager,
        "_vast_call",
        lambda *a, **k: {"offers": [GB10_OFFER, X86_OFFER, no_arch]},
    )
    found = cloud_manager.search_vast_offers("key", min_compute_capability=8.0, min_cuda=12.6)
    assert [o["id"] for o in found] == [2]
    assert found[0]["cpu_arch"] == "amd64"


def test_vast_search_never_lets_unknown_vram_meet_a_minimum(monkeypatch):
    offers = [
        {**X86_OFFER, "id": 1, "gpu_ram": 0},
        {**X86_OFFER, "id": 2, "gpu_ram": None},
        {**X86_OFFER, "id": 3, "gpu_ram": 24_000},
        {**X86_OFFER, "id": 4, "gpu_ram": 49_140},
    ]
    monkeypatch.setattr(cloud_manager, "_vast_call", lambda *a, **k: {"offers": offers})
    assert [o["id"] for o in cloud_manager.search_vast_offers("key", min_gpu_ram_gb=40)] == [4]
    assert [o["id"] for o in cloud_manager.search_vast_offers("key", min_gpu_ram_gb=24)] == [3, 4]
    assert [o["id"] for o in cloud_manager.search_vast_offers("key")] == [1, 2, 3, 4]


def test_vast_search_can_exclude_blackwell(monkeypatch):
    calls: list = []
    offers = [
        {**X86_OFFER, "id": 1, "compute_cap": 1200, "cuda_max_good": 13.0},
        {**X86_OFFER, "id": 2, "compute_cap": 1000, "cuda_max_good": 13.0},
        {**X86_OFFER, "id": 3, "compute_cap": 900},
    ]
    _fake_vast_client(monkeypatch, {("PUT", "/search/asks/"): {"offers": offers}}, calls)
    found = cloud_manager.search_vast_offers(
        "token", min_compute_capability=8.0, blackwell_ready=False
    )
    assert calls[0]["json"]["q"]["compute_cap"] == {"gte": 800, "lt": 1000}
    assert [o["id"] for o in found] == [3]
    assert len(cloud_manager.search_vast_offers("token", min_compute_capability=8.0)) == 3


def test_rent_refuses_an_arm_host_with_a_localised_reason(monkeypatch):
    from app.services import i18n

    calls = []
    monkeypatch.setattr(
        cloud_manager, "_vast_call", lambda *a, **k: calls.append(a) or {"new_contract": 1}
    )
    with pytest.raises(ValueError, match="GB10.*arm64.*x86_64") as err:
        cloud_manager.rent_vast_instance(
            "key",
            GB10_OFFER["id"],
            image="ghcr.io/nbadino/tabularium-train-paddle:paddle-v1",
            cpu_arch="arm64",
            gpu_name="GB10",
            cuda_max_good=13.0,
            disk_gb=120,
        )
    assert calls == []  # nothing was rented
    assert "amd64 only" in i18n.localize_detail(str(err.value), "en")
    assert "uniquement amd64" in i18n.localize_detail(str(err.value), "fr")
    # Without `cpu_arch` a Grace superchip is still recognised by its name.
    assert cloud_manager.offer_unfit_reason("", None, None, gpu_name="GH200 SXM")
    assert (
        cloud_manager.offer_unfit_reason("", 800, 12.8, cpu_arch="amd64", gpu_name="A100") is None
    )
    assert cloud_manager.offer_unfit_reason("", 890, 13.0, gpu_name="RTX 4090") is None


# The offer a one-click Xiaomi-OCR-0 training rented on 2026-11-16 (instance
# 60981030, job auto_1794867410853): an NVIDIA CMP 170HX mining card. It met
# every numeric filter (sm_8.0, x86, CUDA 13.3, 64 GB reported) and was the
# cheapest, so it was ranked first.
CMP_OFFER = {
    "id": 52617886,
    "gpu_name": "CMP 170HX",
    "cpu_arch": "amd64",
    "gpu_ram": 65_536,
    "compute_cap": 800,
    "cuda_max_good": 13.3,
    "geolocation": "Oregon, US",
    "dph_total": 0.51,
}


def test_vast_search_drops_nvidia_mining_cards(monkeypatch):
    offers = [
        CMP_OFFER,
        {**CMP_OFFER, "id": 7, "gpu_ram": 40_960},
        {**CMP_OFFER, "id": 8, "gpu_name": "CMP 90HX"},
        X86_OFFER,
        {**X86_OFFER, "id": 9, "gpu_name": "RTX A6000"},
    ]
    monkeypatch.setattr(cloud_manager, "_vast_call", lambda *a, **k: {"offers": offers})
    found = cloud_manager.search_vast_offers(
        "key", min_gpu_ram_gb=40, min_compute_capability=8.0, min_cuda=12.6
    )
    assert [o["id"] for o in found] == [2, 9]


def test_rent_refuses_a_mining_card_with_a_localised_reason(monkeypatch):
    from app.services import i18n

    calls = []
    monkeypatch.setattr(
        cloud_manager, "_vast_call", lambda *a, **k: calls.append(a) or {"new_contract": 1}
    )
    with pytest.raises(ValueError, match="CMP 170HX") as err:
        cloud_manager.rent_vast_instance(
            "key",
            CMP_OFFER["id"],
            image="vastai/pytorch:cuda-12.8.1-auto",
            cpu_arch="amd64",
            gpu_name="CMP 170HX",
            compute_cap=800,
            cuda_max_good=13.3,
            disk_gb=100,
        )
    assert calls == []  # nothing was rented
    assert "mining" in i18n.localize_detail(str(err.value), "en")
    assert "minage" in i18n.localize_detail(str(err.value), "fr")
    for name in ("CMP 30HX", "NVIDIA CMP 50HX", "cmp 170hx"):
        assert cloud_manager.offer_unfit_reason("", 800, 13.0, cpu_arch="amd64", gpu_name=name), (
            name
        )
    for name in ("A100 PCIE", "RTX A6000", "L40S", "RTX 4090"):
        assert (
            cloud_manager.offer_unfit_reason("", 800, 13.0, cpu_arch="amd64", gpu_name=name) is None
        ), name


def test_control_runpod_pod_accepts_valid_ids_and_strips_whitespace(monkeypatch):
    calls: list[tuple[str, str, dict]] = []
    tracked: list[tuple[str, str, int | None, str]] = []

    class _Resp:
        status_code = 200
        text = ""

    class _Client:
        def __init__(self, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def post(self, url, **kwargs):
            calls.append(("POST", url, kwargs))
            return _Resp()

        def delete(self, url, **kwargs):
            calls.append(("DELETE", url, kwargs))
            return _Resp()

    monkeypatch.setattr(cloud_manager.httpx, "Client", _Client)
    monkeypatch.setattr(
        cloud_manager,
        "track_cloud_resource",
        lambda provider, rid, *, owner_id=None, state="running", **kw: tracked.append(
            (provider, rid, owner_id, state)
        ),
    )

    max_len_id = "a" * 64
    res_start = cloud_manager.control_runpod_pod("tok", "pod_123-ABC", "start", owner_id=7)
    res_stop = cloud_manager.control_runpod_pod("tok", "  abc123  ", "stop")
    res_del = cloud_manager.control_runpod_pod("tok", max_len_id, "delete")

    assert res_start == {"ok": True, "action": "start", "pod_id": "pod_123-ABC"}
    assert res_stop == {"ok": True, "action": "stop", "pod_id": "abc123"}
    assert res_del == {"ok": True, "action": "delete", "pod_id": max_len_id}
    assert [(m, u) for m, u, _ in calls] == [
        ("POST", f"{cloud_manager.RUNPOD_API_BASE}/pods/pod_123-ABC/start"),
        ("POST", f"{cloud_manager.RUNPOD_API_BASE}/pods/abc123/stop"),
        ("DELETE", f"{cloud_manager.RUNPOD_API_BASE}/pods/{max_len_id}"),
    ]
    assert tracked == [
        ("runpod", "pod_123-ABC", 7, "running"),
        ("runpod", "abc123", None, "stopped"),
        ("runpod", max_len_id, None, "deleted"),
    ]


@pytest.mark.parametrize(
    "bad_pod_id",
    [
        "../templates/canary-id",
        "abc/def",
        "abc?x=1",
        "abc#frag",
        "..",
        ".",
        "abc\\def",
        "abc%2fdef",
        "abc def",
        "a" * 65,
    ],
)
def test_control_runpod_pod_rejects_malformed_ids_before_http_or_tracking(monkeypatch, bad_pod_id):
    class _ForbiddenClient:
        def __init__(self, *args, **kwargs):
            raise AssertionError("httpx.Client must not be called for invalid pod_id")

    def _forbidden_track(*args, **kwargs):
        raise AssertionError("track_cloud_resource must not be called for invalid pod_id")

    monkeypatch.setattr(cloud_manager.httpx, "Client", _ForbiddenClient)
    monkeypatch.setattr(cloud_manager, "track_cloud_resource", _forbidden_track)

    for action in ("start", "stop", "delete"):
        with pytest.raises(ValueError, match="Invalid RunPod Pod ID."):
            cloud_manager.control_runpod_pod("dummy-token", bad_pod_id, action)


def test_control_runpod_endpoint_rejects_path_traversal_with_zero_outbound_requests(monkeypatch):
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    received: list[tuple[str, str, str | None]] = []

    class _Handler(BaseHTTPRequestHandler):
        def _record(self):
            received.append((self.command, self.path, self.headers.get("Authorization")))
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b"{}")

        do_POST = _record
        do_DELETE = _record

        def log_message(self, format, *args):
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    init_db()
    monkeypatch.setenv("TABULARIUM_VAULT_KEY", "test-vault-key")
    vault.put("runpod_api_key", "dummy-runpod-token")
    monkeypatch.setattr(cloud_manager, "RUNPOD_API_BASE", f"http://127.0.0.1:{port}/v1")
    monkeypatch.setattr(cloud_manager, "track_cloud_resource", lambda *a, **k: None)

    try:
        client = TestClient(app)
        for bad_pod_id, action in (
            ("../templates/canary-id", "delete"),
            ("abc/def", "start"),
            ("abc?x=1", "stop"),
            ("abc#frag", "delete"),
        ):
            resp = client.post(
                "/api/system/cloud/runpod/control",
                json={
                    "credential_ref": "vault:runpod_api_key",
                    "pod_id": bad_pod_id,
                    "action": action,
                },
            )
            assert resp.status_code == 400, (bad_pod_id, resp.status_code, resp.text)

        assert received == []

        ok_resp = client.post(
            "/api/system/cloud/runpod/control",
            json={
                "credential_ref": "vault:runpod_api_key",
                "pod_id": "  valid-pod_01  ",
                "action": "stop",
            },
        )
        assert ok_resp.status_code == 200, ok_resp.text
        assert received == [("POST", "/v1/pods/valid-pod_01/stop", "Bearer dummy-runpod-token")]
    finally:
        vault.delete("runpod_api_key")
        server.shutdown()
        server.server_close()


def test_start_ssh_tunnel_rejects_option_injection_and_disallowed_key_path(monkeypatch, tmp_path):
    key_file = tmp_path / "tabularium_vast_ed25519"
    key_file.write_text("fake-key", encoding="utf-8")
    monkeypatch.setattr(cloud_manager, "ssh_key_path", lambda: key_file)
    captured: dict = {}

    class Proc:
        pid = 5150

        def poll(self):
            return None

    def fake_popen(cmd, **kwargs):
        captured["cmd"] = cmd
        return Proc()

    monkeypatch.setattr(cloud_manager.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(cloud_manager.time, "sleep", lambda _s: None)
    monkeypatch.setattr(cloud_manager, "_persist_tunnel_job", lambda info, pid: 10)

    for bad_host in ("-oProxyCommand=id", "gpu.example;id", "gpu example"):
        with pytest.raises(ValueError, match="SSH host"):
            cloud_manager.start_ssh_tunnel(bad_host, 2222)
    for bad_user in ("-oProxyCommand=id", "root;id", "Root"):
        with pytest.raises(ValueError, match="SSH user"):
            cloud_manager.start_ssh_tunnel("gpu.example", 2222, user=bad_user)
    with pytest.raises(ValueError, match="SSH port"):
        cloud_manager.start_ssh_tunnel("gpu.example", 70000)
    for bad_key in ("/etc/passwd", "-oProxyCommand=id", f"{key_file}\nfoo"):
        with pytest.raises(ValueError, match="SSH key path"):
            cloud_manager.start_ssh_tunnel("gpu.example", 2222, key_path=bad_key)

    cloud_manager.start_ssh_tunnel("gpu.example", 2222, user="ubuntu", key_path=str(key_file))
    cmd = captured["cmd"]
    assert cmd[-2:] == ["--", "ubuntu@gpu.example"]


def test_probe_and_provision_reject_control_characters_in_api_key(monkeypatch, tmp_path):
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")
    monkeypatch.setattr(
        cloud_manager.subprocess, "run", lambda *a, **k: pytest.fail("ssh must not start")
    )
    for bad_key in ("secret\nurl = http://evil", "secret\r\nheader = x", "secret\x00tail"):
        with pytest.raises(ValueError, match="control characters"):
            cloud_manager.probe_vast_server("ssh5.vast.ai", 34567, api_key=bad_key)
        with pytest.raises(ValueError, match="control characters"):
            cloud_manager.provision_vast_server(
                "ssh5.vast.ai",
                34567,
                monkeyocr_ref="abc123",
                adapter_id="paddleocr-vl",
                server_api_key=bad_key,
            )


def test_setup_script_recognises_sglang_and_native_gateways_when_replacing():
    script = (
        Path(__file__).resolve().parents[2] / "scripts" / "cloud" / "setup_cloud_vllm.sh"
    ).read_text(encoding="utf-8")
    for token in (
        "sglang.launch_server",
        "tabularium_teleocr_gateway",
        "tabularium_glmocr_gateway",
        "tabularium_mineru_gateway",
    ):
        assert token in script, f"Missing {token!r} in setup_cloud_vllm.sh replace logic"
    # Native gateway ports (e.g. TeleOCR on 8889) must be inspected when replacing.
    assert "8889" in script
    assert "RECIPE_NATIVE_REMOTE_PORT" in script
    replace_block = script[script.index('if [ "$REPLACE_RUNNING_SERVER" = "1" ]') :]
    replace_block = replace_block[: replace_block.index("GPU_FREE_VRAM_MB=")]
    assert "sglang.launch_server" in replace_block
    assert "tabularium_teleocr_gateway" in replace_block
    assert "8889" in replace_block


def test_provision_replaces_running_teleocr_gateway_on_native_port(monkeypatch, tmp_path):
    monkeypatch.setattr(cloud_manager.config, "SSH_KNOWN_HOSTS", tmp_path / "known_hosts")
    launched: list[str] = []

    def fake_ssh(cmd, stdin=None, **kwargs):
        if stdin is not None:
            stdin.read()
        remote = cmd[-1]
        if remote.startswith("curl "):
            return subprocess.CompletedProcess(cmd, 7, "", "")
        launched.append(remote)
        return subprocess.CompletedProcess(cmd, 0, "tabularium-provision-started\n", "")

    monkeypatch.setattr(cloud_manager.subprocess, "run", fake_ssh)
    monkeypatch.setattr(
        cloud_manager,
        "probe_vast_native_gateway",
        lambda host, port, *, user="root", remote_port: remote_port == 8889,
    )
    cloud_manager.provision_vast_server(
        "ssh5.vast.ai",
        34567,
        monkeyocr_ref="",
        adapter_id="paddleocr-vl",
        remote_port=8888,
    )
    assert launched
    assert "--replace-running-server" in launched[-1]
