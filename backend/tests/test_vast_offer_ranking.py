"""The offer list ranks by what a session costs, traffic included, and recommends one."""

from __future__ import annotations

import pytest
from app.main import app
from app.services import cloud_manager, vault
from fastapi.testclient import TestClient

GOOD = {
    "id": 1,
    "gpu_name": "RTX 4060 Ti",
    "gpu_ram": 16380,
    "compute_cap": 890,
    "cuda_max_good": 13.0,
    "cpu_arch": "amd64",
    "dph_total": 0.12,
    "reliability": 0.995,
    "inet_down": 600,
    "inet_down_cost": 0.003,
    "verification": "verified",
}
# Cheaper by the hour, dearer once the model is downloaded (a real RTX 3060, 2026-12-29).
DEAR_TRAFFIC = {**GOOD, "id": 2, "dph_total": 0.11, "inet_down_cost": 0.039}


def _offers(monkeypatch, offers, adapter_id):
    monkeypatch.setattr(cloud_manager, "_vast_call", lambda *_a, **_k: {"offers": offers})
    monkeypatch.setattr(vault, "get", lambda _ref: "key")
    with TestClient(app) as client:
        res = client.post(
            "/api/system/cloud/vast/offers", json={"api_key": "k", "adapter_id": adapter_id}
        )
    assert res.status_code == 200, res.text
    return res.json()


def test_the_traffic_decides_which_offer_is_cheapest(monkeypatch):
    found = _offers(monkeypatch, [DEAR_TRAFFIC, GOOD], "paddleocr-vl")
    assert [o["id"] for o in found["items"]] == [1, 2]
    assert [o["recommended"] for o in found["items"]] == [True, False]
    best = found["items"][0]
    assert best["session_cost"] == pytest.approx(
        found["session_hours"] * 0.12 + found["download_gb"] * 0.003, abs=0.005
    )
    assert best["verified"] is True


@pytest.mark.parametrize(
    "weak",
    [
        {"compute_cap": 750},
        {"reliability": 0.97},
        {"inet_down": 200},
        {"inet_down_cost": None},
        {"reliability": None},
    ],
)
def test_a_cheaper_but_weaker_host_is_listed_and_not_recommended(monkeypatch, weak):
    cheap = {**GOOD, "id": 3, "dph_total": 0.05, **weak}
    found = _offers(monkeypatch, [cheap, GOOD], "paddleocr-vl")
    assert [(o["id"], o["recommended"]) for o in found["items"]] == [(1, True), (3, False)]


def test_no_gpu_is_recommended_for_a_model_that_runs_faster_on_a_cpu(monkeypatch):
    found = _offers(monkeypatch, [GOOD], "indra-ocr")
    assert [o["recommended"] for o in found["items"]] == [False]


def test_a_card_whose_free_memory_the_setup_would_refuse_is_not_offered(monkeypatch):
    """PaddleOCR-VL asks for 8 GB free: an 8 GB card passes Vast's filter and fails the setup."""
    small = {**GOOD, "id": 4, "gpu_name": "RTX 3070", "gpu_ram": 8192, "dph_total": 0.05}
    found = _offers(monkeypatch, [small, GOOD], "paddleocr-vl")
    assert [o["id"] for o in found["items"]] == [1]
