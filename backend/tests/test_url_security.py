"""Unit tests for SSRF protection: strict global IP validation, DNS pinning, loopback rules, and redirect checks."""

from __future__ import annotations

import socket
from types import SimpleNamespace

import pytest
import requests
from app import config
from app.adapters import compute_profiles as profilestore
from app.db import connect, init_db
from app.errors import AppError
from app.main import app
from app.services import benchmark as benchmod
from app.services import evaluate as evmod
from app.services import inference as infmod
from app.services import model_adapters, paddle_official, url_security
from app.services import users as usersvc
from fastapi.testclient import TestClient
from PIL import Image


def _addrinfo(ip: str, port: int = 443):
    family = socket.AF_INET6 if ":" in ip else socket.AF_INET
    sockaddr = (ip, port, 0, 0) if family == socket.AF_INET6 else (ip, port)
    return [(family, socket.SOCK_STREAM, 6, "", sockaddr)]


# --- Requirement 1: validate_endpoint strict global IP & default allow_local=False -----


@pytest.mark.parametrize(
    "url,ip",
    [
        ("http://127.0.0.1:8888/v1", "127.0.0.1"),
        ("http://localhost:8888/v1", "127.0.0.1"),
        ("https://127.0.0.1:8888/v1", "127.0.0.1"),
        ("https://[::1]:8888/v1", "::1"),
    ],
)
def test_validate_endpoint_rejects_loopback_by_default(monkeypatch, url, ip):
    monkeypatch.setattr(socket, "getaddrinfo", lambda host, port, **kw: _addrinfo(ip, port))
    with pytest.raises(AppError) as exc:
        url_security.validate_endpoint(url)
    assert exc.value.status_code == 400


@pytest.mark.parametrize(
    "ip",
    [
        "100.64.0.1",  # RFC 6598 CGNAT
        "100.127.255.254",  # RFC 6598 CGNAT upper bound
        "224.0.0.1",  # IPv4 multicast
        "ff02::1",  # IPv6 multicast
        "169.254.169.254",  # Cloud metadata / link-local
        "10.0.0.1",  # RFC 1918 private
        "172.16.0.1",  # RFC 1918 private
        "192.168.1.1",  # RFC 1918 private
        "0.0.0.0",  # Unspecified
        "240.0.0.1",  # Reserved
        "::ffff:127.0.0.1",  # IPv4-mapped loopback
        "::ffff:100.64.0.1",  # IPv4-mapped RFC 6598
    ],
)
def test_validate_endpoint_rejects_non_global_and_multicast_ips(monkeypatch, ip):
    monkeypatch.setattr(socket, "getaddrinfo", lambda host, port, **kw: _addrinfo(ip, port))
    with pytest.raises(AppError) as exc:
        url_security.validate_endpoint("https://target.example.com/v1")
    assert exc.value.status_code == 400
    assert exc.value.code == "endpoint_private"


def test_validate_endpoint_rejects_plaintext_http_remote(monkeypatch):
    monkeypatch.setattr(
        socket, "getaddrinfo", lambda host, port, **kw: _addrinfo("93.184.216.34", port)
    )
    with pytest.raises(AppError) as exc:
        url_security.validate_endpoint("http://example.com/v1")
    assert exc.value.status_code == 400
    assert exc.value.code == "remote_needs_https"


def test_validate_endpoint_accepts_public_https_and_returns_pinned_ip(monkeypatch):
    monkeypatch.setattr(
        socket, "getaddrinfo", lambda host, port, **kw: _addrinfo("93.184.216.34", port)
    )
    assert url_security.validate_endpoint("https://example.com/v1/") == "https://example.com/v1"
    resolved = url_security.resolve_endpoint("https://example.com/v1/")
    assert resolved.url == "https://example.com/v1"
    assert resolved.hostname == "example.com"
    assert resolved.port == 443
    assert resolved.pinned_ip == "93.184.216.34"
    assert resolved.is_local is False


def test_validate_endpoint_allows_loopback_only_when_opted_in(monkeypatch):
    monkeypatch.setattr(
        socket, "getaddrinfo", lambda host, port, **kw: _addrinfo("127.0.0.1", port)
    )
    assert (
        url_security.validate_endpoint("http://127.0.0.1:8888/v1/", allow_local=True)
        == "http://127.0.0.1:8888/v1"
    )
    # Even with allow_local=True, non-loopback private/metadata/RFC 6598 IPs remain blocked.
    monkeypatch.setattr(
        socket, "getaddrinfo", lambda host, port, **kw: _addrinfo("100.64.0.1", port)
    )
    with pytest.raises(AppError) as exc:
        url_security.validate_endpoint("https://cgnat.example.com/v1", allow_local=True)
    assert exc.value.status_code == 400


# --- Requirement 2: DNS rebinding prevention via pinned IP transport -------------------


def test_safe_request_pins_resolved_ip_preventing_dns_rebinding(monkeypatch):
    """If DNS flips from a global IP to a metadata IP after validation, the transport still connects to the pinned global IP."""
    lookups = iter(
        [
            _addrinfo("93.184.216.34", 443),
            _addrinfo("169.254.169.254", 443),
        ]
    )
    getaddrinfo_calls: list[tuple[str, int]] = []

    def fake_getaddrinfo(host, port, **kw):
        getaddrinfo_calls.append((host, port))
        return next(lookups)

    connected_addresses: list[tuple[str, int]] = []

    def fake_create_connection(address, *args, **kwargs):
        connected_addresses.append(address)
        raise OSError("stop-after-connect-capture")

    monkeypatch.setattr(socket, "getaddrinfo", fake_getaddrinfo)
    monkeypatch.setattr(
        url_security.urllib3_connection, "create_connection", fake_create_connection
    )

    with pytest.raises(requests.exceptions.ConnectionError):
        url_security.safe_request("GET", "https://rebind.example.com/v1/models", timeout=2)

    assert getaddrinfo_calls == [("rebind.example.com", 443)]
    assert connected_addresses == [("93.184.216.34", 443)]


# --- Requirement 3: Non-admin benchmark & evaluate routes reject loopback/private ------


def _setup_auth_editor(monkeypatch, tmp_path) -> tuple[TestClient, int]:
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "url_security.db")
    monkeypatch.setattr(config, "DATA_DIR", tmp_path / "data")
    init_db()
    with connect() as conn:
        admin = usersvc.create_user(conn, "admin_ssrf", "password123", role="admin")
        editor = usersvc.create_user(conn, "editor_ssrf", "password123", role="editor")
        pid = conn.execute(
            "INSERT INTO projects(name, root_dir, owner_id) VALUES ('SSRF Proj', ?, ?)",
            (str(tmp_path / "ssrf"), admin["id"]),
        ).lastrowid
        conn.execute(
            "INSERT INTO project_members(project_id, user_id, role) VALUES (?, ?, 'editor')",
            (pid, editor["id"]),
        )
    client = TestClient(app)
    res = client.post(
        "/api/auth/login", json={"username": "editor_ssrf", "password": "password123"}
    )
    assert res.status_code == 200
    return client, int(pid)


@pytest.mark.parametrize(
    "url,ip",
    [
        ("http://127.0.0.1:8888/v1", "127.0.0.1"),
        ("http://localhost:6379/v1", "127.0.0.1"),
        ("https://169.254.169.254/latest/meta-data", "169.254.169.254"),
        ("https://cgnat.example.com/v1", "100.64.0.1"),
    ],
)
def test_non_admin_benchmark_rejects_loopback_and_private_urls(monkeypatch, tmp_path, url, ip):
    client, pid = _setup_auth_editor(monkeypatch, tmp_path)
    monkeypatch.setattr(socket, "getaddrinfo", lambda host, port, **kw: _addrinfo(ip, port))
    started: list = []
    monkeypatch.setattr(
        benchmod, "start_benchmark", lambda *a, **k: started.append(a) or {"started": True}
    )

    res = client.post(
        f"/api/projects/{pid}/benchmark",
        json={"targets": [{"adapter_id": "monkeyocrv2-parsing", "url": url}]},
    )
    assert res.status_code == 400
    assert started == []


@pytest.mark.parametrize(
    "url,ip",
    [
        ("http://127.0.0.1:8888/v1", "127.0.0.1"),
        ("http://localhost:6379/v1", "127.0.0.1"),
        ("https://169.254.169.254/latest/meta-data", "169.254.169.254"),
        ("https://cgnat.example.com/v1", "100.64.0.1"),
    ],
)
def test_non_admin_evaluate_rejects_loopback_and_private_urls(monkeypatch, tmp_path, url, ip):
    client, pid = _setup_auth_editor(monkeypatch, tmp_path)
    monkeypatch.setattr(socket, "getaddrinfo", lambda host, port, **kw: _addrinfo(ip, port))
    started: list = []
    monkeypatch.setattr(
        evmod, "start_evaluation", lambda *a, **k: started.append(a) or {"started": True}
    )

    for field in ("server_url", "baseline_server_url"):
        res = client.post(f"/api/projects/{pid}/evaluate", json={field: url})
        assert res.status_code == 400
    assert started == []


def test_non_admin_routes_allow_admin_configured_local_profile(monkeypatch, tmp_path):
    client, pid = _setup_auth_editor(monkeypatch, tmp_path)
    monkeypatch.setattr(
        socket, "getaddrinfo", lambda host, port, **kw: _addrinfo("127.0.0.1", port)
    )
    profilestore.insert(
        {
            "name": "admin-local-vllm",
            "provider": "local",
            "purpose": "inference",
            "model_adapter_id": "monkeyocrv2-parsing",
            "served_model_name": "MonkeyOCRv2",
            "endpoint": "http://127.0.0.1:8888/v1",
            "runtime_recipe_id": "default",
            "generation_profile_id": "default",
            "image_profile_id": "default",
        }
    )
    started_bench: list = []
    started_eval: list = []
    monkeypatch.setattr(
        benchmod, "start_benchmark", lambda *a, **k: started_bench.append(a) or {"started": True}
    )
    monkeypatch.setattr(
        evmod, "start_evaluation", lambda *a, **k: started_eval.append(a) or {"started": True}
    )

    r1 = client.post(
        f"/api/projects/{pid}/benchmark",
        json={
            "targets": [{"adapter_id": "monkeyocrv2-parsing", "url": "http://127.0.0.1:8888/v1"}]
        },
    )
    r2 = client.post(
        f"/api/projects/{pid}/evaluate",
        json={"server_url": "http://127.0.0.1:8888/v1"},
    )
    assert r1.status_code == 200
    assert r2.status_code == 200
    assert len(started_bench) == 1
    assert len(started_eval) == 1

    # A different unconfigured loopback port is still rejected.
    r3 = client.post(
        f"/api/projects/{pid}/evaluate",
        json={"server_url": "http://127.0.0.1:6379/v1"},
    )
    assert r3.status_code == 400


# --- Requirements 5 & 6: Redirect blocking across inference, benchmark, paddle_official -


class _RedirectResponse:
    def __init__(
        self, status_code: int = 302, location: str = "http://169.254.169.254/latest/meta-data"
    ):
        self.status_code = status_code
        self.headers = {"Location": location}
        self.text = ""
        self.closed = False

    def raise_for_status(self):
        return None

    def json(self):
        return {}

    def close(self):
        self.closed = True


def test_inference_ping_and_test_connection_disable_and_reject_redirects_without_creds(monkeypatch):
    seen: list[dict] = []

    def fake_get(url, **kwargs):
        seen.append({"url": url, **kwargs})
        return _RedirectResponse(302)

    monkeypatch.setattr(infmod.requests, "get", fake_get)
    client = infmod.VllmClient(
        url="https://public.example.com/v1", model="m", api_key="", extra_headers={}
    )

    assert client.ping(timeout=1) is False
    res = client.test_connection(timeout=1)
    assert res["ok"] is False
    assert len(seen) == 2
    assert all(call["allow_redirects"] is False for call in seen)


def test_inference_served_context_and_native_and_gateway_callers_disable_redirects(monkeypatch):
    seen_get: list[dict] = []
    seen_post: list[dict] = []

    def fake_get(url, **kwargs):
        seen_get.append({"url": url, **kwargs})
        return _RedirectResponse(302)

    def fake_post(url, **kwargs):
        seen_post.append({"url": url, **kwargs})
        return _RedirectResponse(302)

    monkeypatch.setattr(infmod.requests, "get", fake_get)
    monkeypatch.setattr(infmod.requests, "post", fake_post)

    # served_context_length falls back to adapter default on redirect
    client = infmod.VllmClient(url="https://public.example.com/v1", model="m")
    client.served_context_length()
    assert seen_get[-1]["allow_redirects"] is False

    # _test_native_sidecar fails on redirect
    client.native_url = "https://public.example.com"
    sidecar = client._test_native_sidecar(timeout=1)
    assert sidecar["ok"] is False
    assert seen_get[-1]["allow_redirects"] is False

    # _native_parse_page fails on redirect
    with pytest.raises(RuntimeError):
        client._native_parse_page(Image.new("RGB", (8, 8)), headers={}, vendor="test")
    assert seen_post[-1]["allow_redirects"] is False

    # _test_llamaindex_connection fails on redirect
    llama = infmod.VllmClient(
        url="https://api.cloud.llamaindex.ai",
        model="ocria-1",
        api_key="llx-key",
        adapter=model_adapters.get_adapter("llamaindex-ocria-1"),
    )
    llama_res = llama._test_llamaindex_connection(timeout=1)
    assert llama_res["ok"] is False
    assert seen_get[-1]["allow_redirects"] is False

    # _test_google_connection fails on redirect
    google_res = client._test_google_connection(timeout=1)
    assert google_res["ok"] is False
    assert seen_post[-1]["allow_redirects"] is False


def test_modal_303_redirect_revalidates_resolved_ip_on_every_hop(monkeypatch):
    """If a Modal 303 hop rebinds DNS to a non-global IP, _post_chat rejects it before connecting."""
    lookups = iter(
        [
            _addrinfo("93.184.216.34", 443),  # initial POST
            _addrinfo("100.64.0.1", 443),  # 303 hop rebinds to RFC 6598
        ]
    )
    monkeypatch.setattr(socket, "getaddrinfo", lambda host, port, **kw: next(lookups))

    def fake_post(url, **kwargs):
        assert kwargs["allow_redirects"] is False
        return _RedirectResponse(303, location="/v1/chat/completions?call=1")

    def fake_get(url, **kwargs):  # pragma: no cover - must not be reached
        raise AssertionError("redirect hop should have been blocked before GET")

    monkeypatch.setattr(infmod.requests, "post", fake_post)
    monkeypatch.setattr(infmod.requests, "get", fake_get)

    client = infmod.VllmClient(url="https://ws--model.modal.run/v1", model="m", api_key="k")
    with pytest.raises(RuntimeError, match="redirect target refused"):
        client._post_chat({"model": "m"}, stream=False)


def test_benchmark_and_paddle_endpoint_alive_reject_redirects(monkeypatch):
    seen: list[dict] = []

    def fake_get(url, **kwargs):
        seen.append({"url": url, **kwargs})
        return _RedirectResponse(302)

    monkeypatch.setattr(requests, "get", fake_get)
    monkeypatch.setattr(paddle_official.requests, "get", fake_get)

    assert benchmod._endpoint_alive("https://public.example.com/v1", timeout=1.0) is False
    assert paddle_official._endpoint_alive("https://public.example.com/v1", timeout=1.0) is False
    assert len(seen) == 2
    assert all(call["allow_redirects"] is False for call in seen)


# --- Requirement 7: Hostname-based local URL detection in benchmark.py -----------------


def test_benchmark_does_not_misclassify_public_url_containing_localhost_or_127_as_local(
    monkeypatch,
):
    assert url_security.is_loopback_url("https://example.com/127.0.0.1/v1") is False
    assert url_security.is_loopback_url("https://example.com/v1?next=localhost") is False
    assert url_security.is_loopback_url("http://127.0.0.1:8888/v1") is True
    assert url_security.is_loopback_url("http://localhost:8888/v1") is True
    assert url_security.is_loopback_url("http://[::1]:8888/v1") is True

    alive_calls: list[str] = []
    start_calls: list[str] = []
    monkeypatch.setattr(
        benchmod, "_endpoint_alive", lambda url, **kw: alive_calls.append(url) or False
    )
    monkeypatch.setattr(
        benchmod, "_start_local", lambda adapter_id, cache: start_calls.append(adapter_id) or None
    )

    class _DummyClient:
        url = "https://example.com/127.0.0.1/v1?host=localhost"
        model = "m"
        adapter = SimpleNamespace(native_prefill_mode="end2end")

        def ping(self):
            return False

    monkeypatch.setattr(benchmod, "_target_client", lambda target: _DummyClient())
    benchmod._evaluate_target(
        1,
        {"adapter_id": "lightonocr-3", "url": "https://example.com/127.0.0.1/v1?host=localhost"},
        {},
        {},
        with_text=False,
        use_cache=False,
        lang="en",
        table_hint="",
    )
    assert alive_calls == []
    assert start_calls == []


def test_resolve_non_metadata_endpoint_allows_private_lan_and_fails_closed(monkeypatch):
    from app.errors import AppError
    from app.services import url_security

    monkeypatch.setattr(
        socket, "getaddrinfo", lambda host, port, **kw: _addrinfo("10.20.30.40", port)
    )
    resolved = url_security.resolve_non_metadata_endpoint("https://idp.internal.local/auth")
    assert resolved.pinned_ip == "10.20.30.40"

    monkeypatch.setattr(
        socket, "getaddrinfo", lambda host, port, **kw: _addrinfo("169.254.169.254", port)
    )
    with pytest.raises(AppError) as exc_info:
        url_security.resolve_non_metadata_endpoint("https://rebind.example.org/token")
    assert exc_info.value.code == "endpoint_link_local"

    def _dns_fail(_host, _port, **_kw):
        raise OSError("temporary DNS failure")

    monkeypatch.setattr(socket, "getaddrinfo", _dns_fail)
    with pytest.raises(AppError) as exc_info:
        url_security.resolve_non_metadata_endpoint("https://unknown.example.org/token")
    assert exc_info.value.code == "endpoint_unresolvable"
