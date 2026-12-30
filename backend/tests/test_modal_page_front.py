"""The one public port of a Modal container whose model has a vendor page service."""

from __future__ import annotations

import importlib.util
import sys
import types
from pathlib import Path

import pytest
from app.services import inference, model_adapters
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

FRONT = Path(__file__).resolve().parents[2] / "scripts" / "cloud" / "modal_page_front.py"
KEY = {"Authorization": "Bearer k"}


def _front(monkeypatch, vllm_url: str):
    gateway = types.ModuleType("fake_gateway")
    gateway.app = FastAPI()
    gateway.app.add_api_route("/parse", lambda: {"blocks": []}, methods=["POST"])
    monkeypatch.setitem(sys.modules, "fake_gateway", gateway)
    monkeypatch.setenv("TABULARIUM_PAGE_GATEWAY", "fake_gateway")
    monkeypatch.setenv("TABULARIUM_PAGE_VLLM_URL", vllm_url)
    monkeypatch.setenv("TABULARIUM_PAGE_MODEL", "StarDoc-AI/TeleOCR")
    monkeypatch.setenv("TABULARIUM_SERVER_API_KEY", "k")
    spec = importlib.util.spec_from_file_location("modal_page_front_under_test", FRONT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_front_forwards_v1_with_the_callers_key_and_keeps_parse(monkeypatch):
    module = _front(monkeypatch, "http://127.0.0.1:8887")
    seen = []

    async def chunks(ok):
        yield b'{"ok": '
        yield b"true}" if ok else b"false}"

    def vllm(request):
        seen.append((request.method, str(request.url), request.content))
        ok = request.headers.get("authorization") == "Bearer k"
        return module.httpx.Response(200 if ok else 401, content=chunks(ok))

    real = module.httpx.AsyncClient
    monkeypatch.setattr(
        module.httpx,
        "AsyncClient",
        lambda **kw: real(transport=module.httpx.MockTransport(vllm), **kw),
    )
    client = TestClient(module.app)
    assert client.post("/parse").json() == {"blocks": []}
    # vLLM decides on the key: the front must neither add one nor hide the refusal.
    assert client.get("/v1/models").status_code == 401
    reply = client.post("/v1/chat/completions", headers=KEY, content=b"{}")
    assert (reply.status_code, reply.json()) == (200, {"ok": True})
    assert seen[-1] == ("POST", "http://127.0.0.1:8887/v1/chat/completions", b"{}")


def test_front_lists_the_model_when_the_gateway_runs_it(monkeypatch):
    client = TestClient(_front(monkeypatch, "").app)
    assert client.get("/v1/models").status_code == 401
    assert (
        client.get("/v1/models", headers={"Authorization": "Bearer é".encode()}).status_code == 401
    )
    assert client.get("/v1/models", headers=KEY).json()["data"] == [{"id": "StarDoc-AI/TeleOCR"}]


class _Reply:
    def __init__(self, status_code=200, location="", body=None):
        self.status_code = status_code
        self.headers = {"Location": location}
        self._body = body

    def raise_for_status(self):
        pass

    def json(self):
        return self._body


def _modal_client():
    url = "https://me--tabularium-mineru-serve.modal.run/v1"
    return inference.VllmClient(
        url=url,
        adapter=model_adapters.get_adapter("mineru2.5"),
        provider="modal",
        api_key="k",
        native_url=inference._native_url("mineru2.5", "modal", url),
    )


def test_a_page_longer_than_modals_request_limit_is_still_read(monkeypatch):
    """Modal answers 303 after 150 s: the result is at the address it gives."""
    calls = []
    replies = [
        _Reply(303, "/parse?__modal_function_call_id=1"),
        _Reply(303, "/parse?__modal_function_call_id=1"),
        _Reply(body={"blocks": []}),
    ]

    def request(method, url, **kwargs):
        calls.append((method, url, kwargs["headers"].get("Authorization"), "data" in kwargs))
        return replies.pop(0)

    monkeypatch.setattr(inference, "safe_request", request)
    assert _modal_client().mineru_native_page(Image.new("RGB", (8, 8))) == []
    base = "https://me--tabularium-mineru-serve.modal.run/parse"
    result = ("GET", f"{base}?__modal_function_call_id=1", "Bearer k", False)
    assert calls == [("POST", base, "Bearer k", True), result, result]


def test_a_redirect_to_another_site_never_gets_the_key(monkeypatch):
    calls = []

    def request(method, url, **kwargs):
        calls.append(url)
        return _Reply(303, "https://elsewhere.example/parse")

    monkeypatch.setattr(inference, "safe_request", request)
    with pytest.raises(RuntimeError, match="unexpected redirect"):
        _modal_client().mineru_native_page(Image.new("RGB", (8, 8)))
    assert len(calls) == 1
