"""Integration tests for structured API error responses `{code, params, detail}`.

Verifies:
- `AppError` responses emit `{code, params, detail}` with `detail` localized via `Accept-Language`
  and defaulting to English when `Accept-Language` is absent.
- `RequestValidationError` (422) emits `{code: "validation_error", params, detail}`.
- Unmatched `/api/...` routes (Starlette 404) emit `{code: "not_found_generic", params, detail}`.
- `raise_mapped_error` logs the full server-side exception while returning a clean domain code
  without leaking raw `str(exc)` text.
- Real endpoints across projects, model settings, and cloud emit structured error payloads.
"""

from __future__ import annotations

import logging

import pytest
from app.errors import AppError, raise_mapped_error
from app.main import app
from fastapi.testclient import TestClient


@pytest.fixture()
def client() -> TestClient:
    return TestClient(app)


def test_app_error_defaults_to_english_and_localizes_by_accept_language(client: TestClient) -> None:
    """Missing project 404 emits `{code, params, detail}` localized per `Accept-Language`."""
    r_default = client.get("/api/projects/999999")
    assert r_default.status_code == 404
    body_default = r_default.json()
    assert body_default["code"] == "project_not_found"
    assert isinstance(body_default["params"], dict)
    assert body_default["detail"] == "project not found"

    r_en = client.get(
        "/api/projects/999999",
        headers={"Accept-Language": "en-US,en;q=0.9"},
    )
    assert r_en.status_code == 404
    assert r_en.json()["detail"] == "project not found"

    r_it = client.get(
        "/api/projects/999999",
        headers={"Accept-Language": "it-IT,it;q=0.9"},
    )
    assert r_it.status_code == 404
    assert r_it.json()["code"] == "project_not_found"
    assert r_it.json()["detail"] == "progetto non trovato"

    r_fr = client.get(
        "/api/projects/999999",
        headers={"Accept-Language": "fr-FR,fr;q=0.9"},
    )
    assert r_fr.status_code == 404
    assert r_fr.json()["code"] == "project_not_found"
    assert r_fr.json()["detail"] == "projet introuvable"


def test_unmatched_api_route_emits_structured_404(client: TestClient) -> None:
    """Starlette 404 on unknown /api/... routes emits `{code, params, detail}`."""
    r = client.get("/api/nonexistent-endpoint-xyz", headers={"Accept-Language": "en"})
    assert r.status_code == 404
    body = r.json()
    assert body["code"] == "not_found_generic"
    assert isinstance(body["params"], dict)
    assert "detail" in body


def test_validation_error_emits_structured_payload(client: TestClient) -> None:
    """FastAPI RequestValidationError (422) emits `{code, params, detail}`."""
    r = client.post(
        "/api/projects",
        json={},
        headers={"Accept-Language": "en"},
    )
    assert r.status_code == 422
    body = r.json()
    assert body["code"] == "validation_error"
    assert isinstance(body["params"], dict)
    assert isinstance(body["detail"], list)


def test_model_settings_endpoint_structured_error(client: TestClient) -> None:
    """Model settings 404 emits structured `{code, params, detail}` localized by Accept-Language."""
    r_en = client.get(
        "/api/system/model-settings/nonexistent-model-xyz",
        headers={"Accept-Language": "en"},
    )
    assert r_en.status_code == 404
    body_en = r_en.json()
    assert body_en["code"] == "model_settings_not_found"
    assert isinstance(body_en["params"], dict)

    r_fr = client.get(
        "/api/system/model-settings/nonexistent-model-xyz",
        headers={"Accept-Language": "fr"},
    )
    assert r_fr.status_code == 404
    body_fr = r_fr.json()
    assert body_fr["code"] == "model_settings_not_found"
    assert body_fr["detail"] != body_en["detail"]


def test_raise_mapped_error_logs_traceback_and_hides_raw_exception(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """raise_mapped_error logs the underlying exception server-side and never leaks str(exc)."""
    logger = logging.getLogger("test.structured_errors")
    secret = "Traceback /etc/shadow secret_token=abc123"
    with caplog.at_level(logging.WARNING, logger="test.structured_errors"):
        with pytest.raises(AppError) as exc_info:
            try:
                raise RuntimeError(secret)
            except RuntimeError as exc:
                raise_mapped_error(502, "cloud_error", exc, logger=logger)

    err = exc_info.value
    assert err.status_code == 502
    assert err.code == "cloud_error"
    assert secret not in str(err.detail)
    assert any("cloud_error" in rec.message for rec in caplog.records)
    assert any(
        rec.exc_info and rec.exc_info[1] and secret in str(rec.exc_info[1])
        for rec in caplog.records
    )


def test_cloud_endpoint_does_not_leak_raw_exception(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Cloud upstream errors return a structured code without leaking internal exception strings."""
    from app.services import cloud_manager

    def boom(*_args, **_kwargs):
        raise RuntimeError("INTERNAL_SECRET_UPSTREAM_FAILURE_999")

    monkeypatch.setattr(cloud_manager, "vast_account", boom)
    r = client.post(
        "/api/system/cloud/vast/account",
        json={"api_key": "fake-key"},
        headers={"Accept-Language": "en"},
    )
    assert r.status_code == 400
    body = r.json()
    assert body["code"] == "cloud_vast_error"
    assert isinstance(body["params"], dict)
    assert "INTERNAL_SECRET_UPSTREAM_FAILURE_999" not in str(body)
