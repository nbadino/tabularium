"""Consensus runs: several models on the same pages, without touching the annotations.

A model taking part in a comparison is a saved compute profile (endpoint, model, adapter
and its own credential). A run sends every page to every profile, keeps each model's
blocks in `consensus_outputs`, and the Studio reads one page's comparison back.
"""

from __future__ import annotations

import time
from pathlib import Path

import pytest
from app.main import app
from fastapi.testclient import TestClient
from PIL import Image


@pytest.fixture(autouse=True)
def _vault_key(monkeypatch):
    """Saved profiles carry their own credential, encrypted in the vault: the tests
    must not depend on a key happening to be in the developer's environment."""
    monkeypatch.setenv("TABULARIUM_VAULT_KEY", "test-vault-key")


OCRIA = {
    "url": "https://api.cloud.eu.llamaindex.ai",
    "model": "ocria-1",
    "adapter_id": "llamaindex-ocria-1",
    "provider": "llamaindex",
    "api_key": "llx-ocria-secret",
}
ARGON = {
    "url": "https://opencode.ai/inference/go/google/v1beta",
    "model": "gemini-4-argon",
    "adapter_id": "gemini-argon",
    "api_key": "",
}


def _project(client: TestClient, root: Path, pages: int = 2) -> tuple[int, list[int]]:
    archive = root / "archive"
    archive.mkdir(parents=True)
    for index in range(pages):
        Image.new("RGB", (200, 300), (255, 255, 255 - index)).save(archive / f"p{index}.png")
    project_id = client.post(
        "/api/projects", json={"name": "Consensus", "archive_dir": str(archive)}
    ).json()["id"]
    client.post(f"/api/projects/{project_id}/scan")
    pages = client.get(f"/api/projects/{project_id}/pages").json()["items"]
    return project_id, [page["id"] for page in pages]


def _save_profile(client: TestClient, cfg: dict, name: str) -> dict:
    from app.services import inference

    # The first request opens the database (the test client runs the lifespan per call).
    client.get("/api/consensus/profiles")
    inference.save_inference_config(cfg)
    response = client.post("/api/consensus/profiles", json={"name": name})
    assert response.status_code == 201, response.text
    return response.json()


class FakeOcria:
    model = "ocria-1"

    def __init__(self):
        from app.services.model_adapters import LlamaIndexOcriaAdapter

        self.adapter = LlamaIndexOcriaAdapter()

    def llamaindex_native_page(self, image, *, on_delta=None, cancel_event=None):
        return [
            {"bbox": [50, 20, 950, 80], "label": "Title", "content": "Arrivi nel porto"},
            {
                "bbox": [50, 100, 950, 900],
                "label": "Table",
                "content": (
                    "<table><tr><td>Nave</td><td>Da</td></tr>"
                    "<tr><td>Aurora</td><td>Genova</td></tr></table>"
                ),
            },
        ]


class FakeArgon:
    model = "gemini-4-argon"

    def __init__(self):
        from app.services.model_adapters import GeminiArgonAdapter

        self.adapter = GeminiArgonAdapter()

    def end2end(self, image, **_kwargs):
        return [
            {"bbox": [50, 20, 950, 80], "label": "Title", "content": "Arrivi nel porto"},
            {
                "bbox": [50, 100, 950, 900],
                "label": "Table",
                "content": "<fcel>Nave<fcel>Da<nl><fcel>Aurora<fcel>Genovo<nl>",
            },
            {"bbox": [50, 920, 500, 980], "label": "Note", "content": "Fonte: capitaneria"},
        ]


def _fake_clients(monkeypatch):
    from app.services import consensus, opencode_gateway, prefill

    # Local mode: Argon runs on the OpenCode key this machine keeps.
    monkeypatch.setattr(opencode_gateway, "read_api_key", lambda: "opencode-machine-key")

    def client_for_profile(profile, **_kwargs):
        return FakeOcria() if profile["model_adapter_id"] == "llamaindex-ocria-1" else FakeArgon()

    monkeypatch.setattr(consensus.inference, "client_for_profile", client_for_profile)
    monkeypatch.setattr(prefill, "_looks_like_table", lambda *_args: False)


def _wait(client: TestClient, project_id: int, run_id: int) -> dict:
    body: dict = {}
    for _ in range(200):
        body = client.get(f"/api/projects/{project_id}/consensus-runs/{run_id}").json()
        if body["state"] not in {"queued", "running"}:
            return body
        time.sleep(0.02)
    raise AssertionError(f"consensus run still {body.get('state')}")


def test_saving_a_profile_keeps_its_own_key_and_leaves_the_active_model_alone(
    tmp_path, monkeypatch
):
    from app.services import inference, opencode_gateway

    monkeypatch.setattr(opencode_gateway, "read_api_key", lambda: "opencode-machine-key")
    with TestClient(app) as client:
        ocria = _save_profile(client, OCRIA, "OCRia-1 (test)")
        argon = _save_profile(client, ARGON, "Argon (test)")

        assert ocria["model_adapter_id"] == "llamaindex-ocria-1"
        # Local mode has one anonymous user: the key stays on the profile.
        assert (
            ocria["has_key"] is True and ocria["key_required"] is True and ocria["active"] is False
        )
        assert "has_credential" not in ocria
        assert argon["model_adapter_id"] == "gemini-argon" and argon["active"] is False

        # Switching the global model (and its single key) afterwards does not
        # change what the saved profile sends.
        inference.save_inference_config({**ARGON, "api_key": "another-key"})
        listed = {p["id"]: p for p in client.get("/api/consensus/profiles").json()["items"]}
        assert {ocria["id"], argon["id"]} <= set(listed)

        from app.adapters import compute_profiles as profilestore

        # The API never shows the credential reference; the client reads the stored row.
        assert "credential_ref" not in listed[ocria["id"]]
        from app.services import model_keys

        ocria_row = profilestore.get(ocria["id"])
        ocria_client = inference.client_for_profile(
            ocria_row, api_key=model_keys.key_for(ocria_row, None)
        )
        assert ocria_client.adapter.adapter_id == "llamaindex-ocria-1"
        assert ocria_client.api_key == "llx-ocria-secret"
        assert ocria_client.url.startswith("https://api.cloud.eu.llamaindex.ai")

        # Argon was saved without a key: the gateway's key on this machine is used.
        argon_row = profilestore.get(argon["id"])
        assert argon["has_key"] is True and argon["key_required"] is True
        argon_client = inference.client_for_profile(
            argon_row, api_key=model_keys.key_for(argon_row, None)
        )
        assert argon_client.model == "gemini-4-argon"
        assert argon_client.api_key == "opencode-machine-key"

        # Saving profiles never activates one: the configured model is unchanged.
        cfg = inference.get_inference_config()
        assert cfg["adapter_id"] == "gemini-argon"
        assert cfg["source_profile_id"] is None

        duplicate = client.post("/api/consensus/profiles", json={"name": "OCRia-1 (test)"})
        assert duplicate.status_code == 409

        assert client.delete(f"/api/consensus/profiles/{argon['id']}").status_code == 204
        remaining = {p["id"] for p in client.get("/api/consensus/profiles").json()["items"]}
        assert argon["id"] not in remaining
        client.delete(f"/api/consensus/profiles/{ocria['id']}")


def test_consensus_run_stores_each_model_and_never_writes_annotations(tmp_path, monkeypatch):
    from app.adapters import blocks as blockstore
    from app.db import connect

    _fake_clients(monkeypatch)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        with blockstore.writing() as writer:
            mine = writer.insert_block(
                page_ids[0],
                label="Text",
                points=[[1, 1], [50, 50]],
                content="my transcription",
                order_idx=1,
                prefill_source=None,
            )
            writer.commit()
        with connect() as conn:
            revision_before = conn.execute(
                "SELECT annotation_revision FROM pages WHERE id=?", (page_ids[0],)
            ).fetchone()[0]

        ocria = _save_profile(client, OCRIA, "OCRia-1 (run)")
        argon = _save_profile(client, ARGON, "Argon (run)")

        too_few = client.post(
            f"/api/projects/{project_id}/consensus-runs",
            json={"page_ids": page_ids, "profile_ids": [ocria["id"]]},
        )
        assert too_few.status_code == 422

        unknown = client.post(
            f"/api/projects/{project_id}/consensus-runs",
            json={"page_ids": page_ids, "profile_ids": [ocria["id"], 999999]},
        )
        assert unknown.status_code == 404

        created = client.post(
            f"/api/projects/{project_id}/consensus-runs",
            json={"page_ids": page_ids, "profile_ids": [ocria["id"], argon["id"]]},
        )
        assert created.status_code == 202, created.text
        run = _wait(client, project_id, created.json()["id"])
        assert run["state"] == "finished", run
        assert run["total"] == 4 and run["succeeded"] == 4

        # The user's annotations are exactly as they were.
        blocks = client.get(f"/api/pages/{page_ids[0]}/annotations").json()["items"]
        assert [(b["id"], b["content"]) for b in blocks] == [(mine, "my transcription")]
        assert client.get(f"/api/pages/{page_ids[1]}/annotations").json()["items"] == []
        with connect() as conn:
            revision_after = conn.execute(
                "SELECT annotation_revision FROM pages WHERE id=?", (page_ids[0],)
            ).fetchone()[0]
        assert revision_after == revision_before

        page = client.get(f"/api/pages/{page_ids[0]}/consensus").json()
        assert page["run_id"] == run["id"]
        assert [m["profile_id"] for m in page["models"]] == [ocria["id"], argon["id"]]
        assert all(m["state"] == "finished" for m in page["models"])
        keys = [m["key"] for m in page["models"]]
        assert len(page["outputs"][keys[0]]) == 2 and len(page["outputs"][keys[1]]) == 3

        clusters = page["comparison"]["clusters"]
        title = next(c for c in clusters if c["label"] == "Title")
        assert title["score"] == 0.0
        table = next(c for c in clusters if c["label"] == "Table")
        cells = {(c["r"], c["c"]): c for c in table["table"]["cells"]}
        assert cells[(1, 1)]["values"] == {keys[0]: "Genova", keys[1]: "Genovo"}
        assert cells[(1, 1)]["score"] > 0 and cells[(0, 0)]["score"] == 0.0
        footnote = next(c for c in clusters if c["label"] == "Note")
        assert footnote["missing"] == [keys[0]] and footnote["score"] == 1.0
        assert 0.0 < page["comparison"]["agreement"] < 1.0

        listed = client.get(f"/api/projects/{project_id}/consensus-runs").json()["items"]
        assert listed[0]["id"] == run["id"]


def test_a_page_without_consensus_says_so(tmp_path):
    with TestClient(app) as client:
        _project_id, page_ids = _project(client, tmp_path)
        body = client.get(f"/api/pages/{page_ids[0]}/consensus").json()
        assert body == {
            "run_id": None,
            "models": [],
            "outputs": {},
            "comparison": None,
            "resolved": [],
        }


def test_one_model_failing_does_not_stop_the_others(tmp_path, monkeypatch):
    from app.services import consensus

    _fake_clients(monkeypatch)

    class BrokenArgon(FakeArgon):
        def end2end(self, image, **_kwargs):
            raise RuntimeError("gateway down")

    monkeypatch.setattr(
        consensus.inference,
        "client_for_profile",
        lambda profile, **_k: (
            FakeOcria() if profile["model_adapter_id"] == "llamaindex-ocria-1" else BrokenArgon()
        ),
    )
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        ocria = _save_profile(client, OCRIA, "OCRia-1 (fail)")
        argon = _save_profile(client, ARGON, "Argon (fail)")
        created = client.post(
            f"/api/projects/{project_id}/consensus-runs",
            json={"page_ids": page_ids[:1], "profile_ids": [ocria["id"], argon["id"]]},
        )
        run = _wait(client, project_id, created.json()["id"])
        assert run["state"] == "finished_with_errors"
        assert run["succeeded"] == 1 and run["failed"] == 1

        page = client.get(f"/api/pages/{page_ids[0]}/consensus").json()
        states = {m["profile_id"]: m for m in page["models"]}
        assert states[ocria["id"]]["state"] == "finished"
        assert states[argon["id"]]["state"] == "failed"
        assert "gateway down" in states[argon["id"]]["error"]
        # With one model the page cannot be compared: say so instead of inventing agreement.
        assert page["comparison"] is None


def test_a_model_failing_the_same_way_again_and_again_is_stopped(tmp_path, monkeypatch):
    """Out of credits, every page fails with the same answer: after a few in a row the
    model stops, says why, and the other model's readings are all kept."""
    from app.services import consensus

    _fake_clients(monkeypatch)
    # One worker: which page is the first to be refused depends on the order pages end.
    monkeypatch.setattr(consensus, "PAGES_IN_PARALLEL", 1)
    calls = {"argon": 0}

    class BrokeArgon(FakeArgon):
        def end2end(self, image, **_kwargs):
            calls["argon"] += 1
            raise RuntimeError(f"402 insufficient credits (request {calls['argon']})")

    monkeypatch.setattr(
        consensus.inference,
        "client_for_profile",
        lambda profile, **_k: (
            FakeOcria() if profile["model_adapter_id"] == "llamaindex-ocria-1" else BrokeArgon()
        ),
    )
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path, pages=5)
        ocria = _save_profile(client, OCRIA, "OCRia-1 (credits)")
        argon = _save_profile(client, ARGON, "Argon (credits)")
        created = client.post(
            f"/api/projects/{project_id}/consensus-runs",
            json={"page_ids": page_ids, "profile_ids": [ocria["id"], argon["id"]]},
        )
        run = _wait(client, project_id, created.json()["id"])
        assert run["state"] == "finished_with_errors"
        assert calls["argon"] == consensus.STOP_AFTER_SAME_ERRORS
        assert run["succeeded"] == 5 and run["failed"] == 5

        pages = client.get(
            f"/api/projects/{project_id}/consensus-runs/{run['id']}/pages",
            headers={"Accept-Language": "en"},
        ).json()["items"]
        argon_key = f"p{argon['id']}"
        errors = [page["errors"][argon_key] for page in pages]
        assert all("insufficient credits" in error for error in errors)
        assert "stopped" in errors[-1] and "stopped" not in errors[0]


def test_different_errors_do_not_stop_a_model(tmp_path, monkeypatch):
    from app.services import consensus

    _fake_clients(monkeypatch)
    calls = {"argon": 0}

    class UnluckyArgon(FakeArgon):
        def end2end(self, image, **kwargs):
            calls["argon"] += 1
            if calls["argon"] % 2:
                raise RuntimeError("timeout" if calls["argon"] % 4 == 1 else "bad gateway")
            return super().end2end(image, **kwargs)

    monkeypatch.setattr(
        consensus.inference,
        "client_for_profile",
        lambda profile, **_k: (
            FakeOcria() if profile["model_adapter_id"] == "llamaindex-ocria-1" else UnluckyArgon()
        ),
    )
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path, pages=5)
        ocria = _save_profile(client, OCRIA, "OCRia-1 (flaky)")
        argon = _save_profile(client, ARGON, "Argon (flaky)")
        created = client.post(
            f"/api/projects/{project_id}/consensus-runs",
            json={"page_ids": page_ids, "profile_ids": [ocria["id"], argon["id"]]},
        )
        run = _wait(client, project_id, created.json()["id"])
        assert calls["argon"] == 5  # every page was tried
        assert run["failed"] == 3


def test_retrying_a_run_reruns_only_the_failed_outputs(tmp_path, monkeypatch):
    from app.services import consensus

    _fake_clients(monkeypatch)
    calls = {"argon": 0}

    class FlakyArgon(FakeArgon):
        def end2end(self, image, **kwargs):
            calls["argon"] += 1
            if calls["argon"] == 1:
                raise RuntimeError("gateway down")
            return super().end2end(image, **kwargs)

    ocria_calls = {"n": 0}

    class CountingOcria(FakeOcria):
        def llamaindex_native_page(self, image, **kwargs):
            ocria_calls["n"] += 1
            return super().llamaindex_native_page(image, **kwargs)

    flaky = FlakyArgon()
    monkeypatch.setattr(
        consensus.inference,
        "client_for_profile",
        lambda profile, **_k: (
            CountingOcria() if profile["model_adapter_id"] == "llamaindex-ocria-1" else flaky
        ),
    )
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        ocria = _save_profile(client, OCRIA, "OCRia-1 (retry)")
        argon = _save_profile(client, ARGON, "Argon (retry)")
        created = client.post(
            f"/api/projects/{project_id}/consensus-runs",
            json={"page_ids": page_ids[:1], "profile_ids": [ocria["id"], argon["id"]]},
        )
        run = _wait(client, project_id, created.json()["id"])
        assert run["state"] == "finished_with_errors"

        retried = client.post(f"/api/projects/{project_id}/consensus-runs/{run['id']}/retry")
        assert retried.status_code == 202, retried.text
        run = _wait(client, project_id, run["id"])
        assert run["state"] == "finished" and run["failed"] == 0 and run["succeeded"] == 2
        assert ocria_calls["n"] == 1  # the finished output was not sent again
        page = client.get(f"/api/pages/{page_ids[0]}/consensus").json()
        assert page["comparison"] is not None

        again = client.post(f"/api/projects/{project_id}/consensus-runs/{run['id']}/retry")
        assert again.status_code == 409


def test_the_table_editor_gets_the_models_readings_for_my_grid(tmp_path, monkeypatch):
    from app.adapters import blocks as blockstore

    _fake_clients(monkeypatch)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        with blockstore.writing() as writer:
            table = writer.insert_block(
                page_ids[0],
                label="Table",
                points=[[10, 30], [190, 270]],
                content="",
                order_idx=1,
                prefill_source=None,
            )
            other = writer.insert_block(
                page_ids[1],
                label="Table",
                points=[[10, 30], [190, 270]],
                content="",
                order_idx=1,
                prefill_source=None,
            )
            writer.commit()
        mine = {
            "rows": 2,
            "cols": 2,
            "cells": [
                {"r": 0, "c": 0, "rowspan": 1, "colspan": 1, "text": "Nave"},
                {"r": 0, "c": 1, "rowspan": 1, "colspan": 1, "text": "Da"},
                {"r": 1, "c": 0, "rowspan": 1, "colspan": 1, "text": "Aurora"},
                {"r": 1, "c": 1, "rowspan": 1, "colspan": 1, "text": "Genoa"},
            ],
        }
        empty = client.post(f"/api/blocks/{table}/consensus", json=mine).json()
        assert empty["run_id"] is None and empty["cells"] == []

        ocria = _save_profile(client, OCRIA, "OCRia-1 (editor)")
        argon = _save_profile(client, ARGON, "Argon (editor)")
        created = client.post(
            f"/api/projects/{project_id}/consensus-runs",
            json={"page_ids": page_ids[:1], "profile_ids": [ocria["id"], argon["id"]]},
        )
        run = _wait(client, project_id, created.json()["id"])

        out = client.post(f"/api/blocks/{table}/consensus", json=mine).json()
        assert out["run_id"] == run["id"]
        assert [m["name"] for m in out["models"]] == ["OCRia-1 (editor)", "Argon (editor)"]
        keys = [m["key"] for m in out["models"]]
        cells = {(c["r"], c["c"]): c for c in out["cells"]}
        assert cells[(1, 1)]["values"] == {keys[0]: "Genova", keys[1]: "Genovo"}
        assert cells[(1, 1)]["score"] > 0
        assert cells[(0, 0)]["score"] == 0.0

        # A page the run did not cover has nothing to show.
        assert client.post(f"/api/blocks/{other}/consensus", json=mine).json()["cells"] == []


def test_adopting_a_model_writes_its_reading_as_drafts_and_spares_human_work(tmp_path, monkeypatch):
    from app.adapters import blocks as blockstore
    from app.db import connect

    _fake_clients(monkeypatch)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        with blockstore.writing() as writer:
            mine = writer.insert_block(
                page_ids[0],
                label="Text",
                points=[[1, 1], [50, 50]],
                content="my transcription",
                order_idx=1,
                prefill_source=None,
            )
            writer.insert_block(
                page_ids[1],
                label="Text",
                points=[[1, 1], [50, 50]],
                content="old draft",
                order_idx=1,
                prefill_source="ocr:rapidocr",
            )
            writer.commit()
        ocria = _save_profile(client, OCRIA, "OCRia-1 (adopt)")
        argon = _save_profile(client, ARGON, "Argon (adopt)")
        created = client.post(
            f"/api/projects/{project_id}/consensus-runs",
            json={"page_ids": page_ids, "profile_ids": [ocria["id"], argon["id"]]},
        ).json()
        run = _wait(client, project_id, created["id"])
        argon_key = next(m["key"] for m in run["models"] if m["profile_id"] == argon["id"])
        url = f"/api/projects/{project_id}/consensus-runs/{run['id']}/adopt"

        assert client.post(url, json={"model_key": "nobody"}).status_code == 404

        with connect() as conn:
            before = conn.execute(
                "SELECT annotation_revision FROM pages WHERE id=?", (page_ids[1],)
            ).fetchone()[0]
        out = client.post(url, json={"model_key": argon_key})
        assert out.status_code == 200, out.text
        body = out.json()
        assert [w["page_id"] for w in body["written"]] == [page_ids[1]]
        assert body["skipped"] == [{"page_id": page_ids[0], "reason": "human_work", "blocks": 1}]

        # The old draft is gone; Argon's three blocks are drafts, the table with its grid.
        blocks = client.get(f"/api/pages/{page_ids[1]}/annotations").json()["items"]
        assert [(b["label"], b["confirmed"]) for b in blocks] == [
            ("Title", False),
            ("Table", False),
            ("Note", False),
        ]
        assert all(b["prefill_source"].startswith("model:gemini-4-argon") for b in blocks)
        table = client.get(f"/api/blocks/{blocks[1]['id']}/table").json()
        assert any(cell["text"] == "Genovo" for cell in table["grid"]["cells"])
        with connect() as conn:
            after = conn.execute(
                "SELECT annotation_revision FROM pages WHERE id=?", (page_ids[1],)
            ).fetchone()[0]
        assert after > before

        # The page with human work is untouched until the user says to replace it.
        assert [
            b["id"] for b in client.get(f"/api/pages/{page_ids[0]}/annotations").json()["items"]
        ] == [mine]
        forced = client.post(
            url, json={"model_key": argon_key, "page_ids": [page_ids[0]], "replace_human": True}
        ).json()
        assert [w["page_id"] for w in forced["written"]] == [page_ids[0]]
        contents = [
            b["content"]
            for b in client.get(f"/api/pages/{page_ids[0]}/annotations").json()["items"]
        ]
        assert "my transcription" not in contents and len(contents) == 3

        missing = client.post(url, json={"model_key": argon_key, "page_ids": [999999]}).json()
        assert missing["written"] == [] and missing["skipped"][0]["reason"] == "no_result"


def test_adding_one_table_of_a_model_keeps_the_users_blocks(tmp_path, monkeypatch):
    """A table only the models read becomes a draft the table editor can open.

    Lloyd's p. 13: the user drew the headers, the table is only in the models.
    Adopting the whole reading would skip the page (human work); one block does not.
    """
    from app.adapters import blocks as blockstore

    _fake_clients(monkeypatch)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        with blockstore.writing() as writer:
            mine = writer.insert_block(
                page_ids[0],
                label="Page-header",
                points=[[1, 1], [50, 10]],
                content="LLOYD'S DAILY INDEX",
                order_idx=1,
                prefill_source=None,
            )
            writer.commit()
        ocria = _save_profile(client, OCRIA, "OCRia-1 (block)")
        argon = _save_profile(client, ARGON, "Argon (block)")
        created = client.post(
            f"/api/projects/{project_id}/consensus-runs",
            json={"page_ids": page_ids[:1], "profile_ids": [ocria["id"], argon["id"]]},
        ).json()
        run = _wait(client, project_id, created["id"])
        argon_key = next(m["key"] for m in run["models"] if m["profile_id"] == argon["id"])
        outputs = client.get(f"/api/pages/{page_ids[0]}/consensus").json()["outputs"][argon_key]
        index = next(i for i, b in enumerate(outputs) if b["label"] == "Table")
        url = f"/api/projects/{project_id}/consensus-runs/{run['id']}/adopt-block"

        assert (
            client.post(
                url, json={"model_key": argon_key, "page_id": page_ids[0], "index": 99}
            ).status_code
            == 404
        )
        out = client.post(
            url, json={"model_key": argon_key, "page_id": page_ids[0], "index": index}
        )
        assert out.status_code == 200, out.text

        blocks = client.get(f"/api/pages/{page_ids[0]}/annotations").json()["items"]
        assert [b["id"] for b in blocks if b["prefill_source"] is None] == [mine]
        (table,) = [b for b in blocks if b["label"] == "Table"]
        assert table["id"] == out.json()["block_id"] and not table["confirmed"]
        assert table["prefill_source"].startswith("model:")
        grid = client.get(f"/api/blocks/{table['id']}/table").json()["grid"]
        assert any(cell["text"] == "Genovo" for cell in grid["cells"])


def test_a_run_lists_its_pages_with_states_agreement_and_what_is_left(tmp_path, monkeypatch):
    """The Recognition page says, page by page, whether the comparison worked."""
    _fake_clients(monkeypatch)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        ocria = _save_profile(client, OCRIA, "OCRia-1 (pages)")
        argon = _save_profile(client, ARGON, "Argon (pages)")
        created = client.post(
            f"/api/projects/{project_id}/consensus-runs",
            json={"page_ids": page_ids, "profile_ids": [ocria["id"], argon["id"]]},
        ).json()
        run = _wait(client, project_id, created["id"])
        out = client.get(f"/api/projects/{project_id}/consensus-runs/{run['id']}/pages")
        assert out.status_code == 200, out.text
        items = out.json()["items"]
        assert sorted(item["page_id"] for item in items) == sorted(page_ids)
        for item in items:
            assert set(item["states"].values()) == {"finished"}
            assert 0.0 <= item["agreement"] <= 1.0
            assert set(item["open"]) == {"digits", "text", "missing"}
            assert item["name"]
        # The fake models read "Genova" and "Genovo": something is left to look at.
        assert any(sum(item["open"].values()) > 0 for item in items)
        assert (
            client.get(f"/api/projects/{project_id}/consensus-runs/999999/pages").status_code == 404
        )


def test_a_recognition_can_read_with_a_saved_model_without_activating_it(
    tmp_path, monkeypatch, request
):
    """The Recognition page offered only the active model (off) or the local OCR:
    the saved API models (Gemini, OCRia), each with its own key, were not there.
    A run on one of them writes drafts and leaves the active model as it was."""
    from app.services import inference

    _fake_clients(monkeypatch)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        argon = _save_profile(client, ARGON, "Gemini 4 Argon (recognition)")
        # The test root is shared by the session: put the active model back after.
        enabled = inference.get_inference_config().get("enabled", True)
        request.addfinalizer(lambda: inference.save_inference_config({"enabled": enabled}))
        inference.save_inference_config({"enabled": False})
        before = inference.get_inference_config()

        missing = client.post(
            f"/api/projects/{project_id}/recognition-runs",
            json={
                "page_ids": page_ids[:1],
                "engine": "model",
                "profile_id": 999999,
                "stop_policy": "none",
            },
        )
        assert missing.status_code == 404

        created = client.post(
            f"/api/projects/{project_id}/recognition-runs",
            json={
                "page_ids": page_ids[:1],
                "engine": "model",
                "profile_id": argon["id"],
                "stop_policy": "none",
            },
        )
        assert created.status_code == 202, created.text
        run_id = created.json()["id"]
        body: dict = {}
        for _ in range(200):
            body = client.get(f"/api/projects/{project_id}/recognition-runs/{run_id}").json()
            if body["state"] not in {"queued", "running"}:
                break
            time.sleep(0.02)
        assert body["state"] == "finished", body
        assert body["model_name"] == "Gemini 4 Argon (recognition)"
        blocks = client.get(f"/api/pages/{page_ids[0]}/annotations").json()["items"]
        assert {b["label"] for b in blocks} >= {"Title", "Table"}
        assert inference.get_inference_config()["enabled"] is False
        assert inference.get_inference_config() == before


def test_a_busy_gateway_is_waited_out_instead_of_stopping_the_model(tmp_path, monkeypatch):
    """Gemini behind the OpenCode gateway answers 429 "overloaded" in bursts. Three in a
    row used to count as "out of credits" and fail all the pages left (549 on a Lloyd's
    run); now the same page is sent again after a wait and the run goes on."""
    from app.services import consensus

    _fake_clients(monkeypatch)
    monkeypatch.setattr(consensus, "TRANSIENT_WAITS", (0, 0, 0, 0))
    calls = {"argon": 0}

    class BusyArgon(FakeArgon):
        def end2end(self, image, **kwargs):
            calls["argon"] += 1
            if calls["argon"] <= 3:  # the first page meets three 429s in a row
                raise RuntimeError(
                    "model gateway not reachable: 429 Client Error: Too Many Requests"
                )
            return super().end2end(image, **kwargs)

    monkeypatch.setattr(
        consensus.inference,
        "client_for_profile",
        lambda profile, **_k: (
            FakeOcria() if profile["model_adapter_id"] == "llamaindex-ocria-1" else BusyArgon()
        ),
    )
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path, pages=4)
        ocria = _save_profile(client, OCRIA, "OCRia-1 (busy)")
        argon = _save_profile(client, ARGON, "Argon (busy)")
        created = client.post(
            f"/api/projects/{project_id}/consensus-runs",
            json={"page_ids": page_ids, "profile_ids": [ocria["id"], argon["id"]]},
        )
        run = _wait(client, project_id, created.json()["id"])
        assert run["state"] == "finished", run
        assert run["failed"] == 0 and run["succeeded"] == 8
        assert calls["argon"] == 4 + 3


def test_a_gateway_busy_for_too_long_fails_the_page_after_the_waits(tmp_path, monkeypatch):
    from app.services import consensus

    _fake_clients(monkeypatch)
    monkeypatch.setattr(consensus, "TRANSIENT_WAITS", (0, 0))
    calls = {"argon": 0}

    class OverloadedArgon(FakeArgon):
        def end2end(self, image, **_kwargs):
            calls["argon"] += 1
            raise RuntimeError('429 {"status":"RESOURCE_EXHAUSTED","message":"overloaded"}')

    monkeypatch.setattr(
        consensus.inference,
        "client_for_profile",
        lambda profile, **_k: (
            FakeOcria()
            if profile["model_adapter_id"] == "llamaindex-ocria-1"
            else OverloadedArgon()
        ),
    )
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path, pages=1)
        ocria = _save_profile(client, OCRIA, "OCRia-1 (overloaded)")
        argon = _save_profile(client, ARGON, "Argon (overloaded)")
        created = client.post(
            f"/api/projects/{project_id}/consensus-runs",
            json={"page_ids": page_ids, "profile_ids": [ocria["id"], argon["id"]]},
        )
        run = _wait(client, project_id, created.json()["id"])
        assert run["state"] == "finished_with_errors"
        assert calls["argon"] == 1 + 2  # first try, then one per wait
        assert run["failed"] == 1 and run["succeeded"] == 1


def test_errors_that_waiting_does_not_cure_are_not_retried():
    from app.services import consensus

    assert consensus.is_transient("503 Service Unavailable")
    assert consensus.is_transient("The inference service is overloaded. Please try again later.")
    assert not consensus.is_transient("402 insufficient credits")
    assert not consensus.is_transient("401 invalid api key")


def test_a_restart_resumes_the_interrupted_run(tmp_path, monkeypatch):
    """A deploy restarts the backend: the run carries on from where it was, keeping the
    finished outputs, instead of failing every page still in the queue."""
    from app.adapters import consensus as runstore
    from app.services import consensus

    _fake_clients(monkeypatch)
    ocria_calls = {"n": 0}

    class CountingOcria(FakeOcria):
        def llamaindex_native_page(self, image, **kwargs):
            ocria_calls["n"] += 1
            return super().llamaindex_native_page(image, **kwargs)

    monkeypatch.setattr(
        consensus.inference,
        "client_for_profile",
        lambda profile, **_k: (
            CountingOcria() if profile["model_adapter_id"] == "llamaindex-ocria-1" else FakeArgon()
        ),
    )
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path, pages=3)
        ocria = _save_profile(client, OCRIA, "OCRia-1 (restart)")
        argon = _save_profile(client, ARGON, "Argon (restart)")

        # The process dies mid-run: one output finished, one was in flight, the rest queued.
        start = consensus._start
        monkeypatch.setattr(consensus, "_start", lambda *_a, **_k: None)
        run_id = client.post(
            f"/api/projects/{project_id}/consensus-runs",
            json={"page_ids": page_ids, "profile_ids": [ocria["id"], argon["id"]]},
        ).json()["id"]
        monkeypatch.setattr(consensus, "_start", start)
        runstore.set_state(run_id, "running", started="2026-11-16T07:00:00+00:00")
        outputs = runstore.outputs_for_model(run_id, f"p{ocria['id']}")
        runstore.mark_output(outputs[0]["id"], "finished", blocks_json="[]")
        runstore.mark_output(outputs[1]["id"], "running")

        consensus.reconcile_runs()
        run = _wait(client, project_id, run_id)
        assert run["state"] == "finished", run
        assert run["failed"] == 0 and run["succeeded"] == 6
        assert ocria_calls["n"] == 2  # the finished page was not sent again


def test_a_model_reads_several_pages_at_once(tmp_path, monkeypatch):
    """One page at a time left Gemini at a page a minute: 11 hours for 560 pages. Each
    model now keeps `PAGES_IN_PARALLEL` requests in flight, each on its own client."""
    import threading

    from app.services import consensus

    _fake_clients(monkeypatch)
    lock = threading.Lock()
    seen = {"now": 0, "max": 0, "clients": set()}
    gate = threading.Barrier(consensus.PAGES_IN_PARALLEL, timeout=5)

    class SlowArgon(FakeArgon):
        def end2end(self, image, **kwargs):
            with lock:
                seen["now"] += 1
                seen["max"] = max(seen["max"], seen["now"])
                seen["clients"].add(id(self))
            try:
                gate.wait()  # all the workers must be in flight together to pass
            except threading.BrokenBarrierError:
                pass
            with lock:
                seen["now"] -= 1
            return super().end2end(image, **kwargs)

    monkeypatch.setattr(
        consensus.inference,
        "client_for_profile",
        lambda profile, **_k: (
            FakeOcria() if profile["model_adapter_id"] == "llamaindex-ocria-1" else SlowArgon()
        ),
    )
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path, pages=8)
        ocria = _save_profile(client, OCRIA, "OCRia-1 (parallel)")
        argon = _save_profile(client, ARGON, "Argon (parallel)")
        created = client.post(
            f"/api/projects/{project_id}/consensus-runs",
            json={"page_ids": page_ids, "profile_ids": [ocria["id"], argon["id"]]},
        )
        run = _wait(client, project_id, created.json()["id"])
        assert run["state"] == "finished" and run["succeeded"] == 16
        assert seen["max"] == consensus.PAGES_IN_PARALLEL
        assert len(seen["clients"]) == consensus.PAGES_IN_PARALLEL


def test_replace_all_supersedes_older_consensus_without_deleting_history(tmp_path, monkeypatch):
    """Overwriting a page with `mode='replace_all'` clears stale consensus comparisons
    in the Studio and Table Editor while preserving explicit `?run_id=` history and
    allowing a subsequent newer consensus run to appear."""
    _fake_clients(monkeypatch)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path, pages=2)
        ocria = _save_profile(client, OCRIA, "OCRia-1 (supersede)")
        argon = _save_profile(client, ARGON, "Argon (supersede)")

        created1 = client.post(
            f"/api/projects/{project_id}/consensus-runs",
            json={"page_ids": page_ids, "profile_ids": [ocria["id"], argon["id"]]},
        )
        assert created1.status_code == 202, created1.text
        run1 = _wait(client, project_id, created1.json()["id"])

        before = client.get(f"/api/pages/{page_ids[0]}/consensus").json()
        assert before["run_id"] == run1["id"]
        assert before["comparison"] is not None

        # Full-page `replace_all` recognition on page 0 supersedes `run1` there,
        # while leaving page 1 untouched.
        rec = client.post(
            f"/api/projects/{project_id}/recognition-runs",
            json={
                "page_ids": [page_ids[0]],
                "engine": "model",
                "profile_id": argon["id"],
                "mode": "replace_all",
                "confirm": True,
                "stop_policy": "none",
            },
        )
        assert rec.status_code == 202, rec.text
        rec_id = rec.json()["id"]
        rec_body: dict = {}
        for _ in range(200):
            rec_body = client.get(f"/api/projects/{project_id}/recognition-runs/{rec_id}").json()
            if rec_body["state"] not in {"queued", "running"}:
                break
            time.sleep(0.02)
        assert rec_body["state"] == "finished", rec_body

        # Default Studio comparison is now empty for page 0, and Table Editor gets no stale cells.
        after = client.get(f"/api/pages/{page_ids[0]}/consensus").json()
        assert after["run_id"] is None
        assert after["comparison"] is None

        blocks = client.get(f"/api/pages/{page_ids[0]}/annotations").json()["items"]
        (table_block,) = [b for b in blocks if b["label"] == "Table"]
        grid = client.get(f"/api/blocks/{table_block['id']}/table").json()["grid"]
        tbl_cmp = client.post(f"/api/blocks/{table_block['id']}/consensus", json=grid).json()
        assert tbl_cmp["run_id"] is None
        assert tbl_cmp["cells"] == []

        decisions = client.get(f"/api/pages/{page_ids[0]}/consensus/decisions").json()
        assert decisions["items"] == [] and decisions["resolved"] == []

        # Historical comparison remains readable when explicitly requested by run_id (R9/R13).
        hist = client.get(f"/api/pages/{page_ids[0]}/consensus?run_id={run1['id']}").json()
        assert hist["run_id"] == run1["id"]
        assert hist["comparison"] is not None

        # Untouched page 1 still keeps its comparison from run1.
        p1_cmp = client.get(f"/api/pages/{page_ids[1]}/consensus").json()
        assert p1_cmp["run_id"] == run1["id"]
        assert p1_cmp["comparison"] is not None

        # A newer consensus run supersedes the clearance and shows up normally.
        created2 = client.post(
            f"/api/projects/{project_id}/consensus-runs",
            json={"page_ids": [page_ids[0]], "profile_ids": [ocria["id"], argon["id"]]},
        )
        assert created2.status_code == 202, created2.text
        run2 = _wait(client, project_id, created2.json()["id"])
        latest = client.get(f"/api/pages/{page_ids[0]}/consensus").json()
        assert latest["run_id"] == run2["id"]
        assert latest["comparison"] is not None


def test_adopting_consensus_with_replace_human_keeps_comparison_active(tmp_path, monkeypatch):
    """Adopting a model from the active comparison with `replace_human=True` overwrites
    blocks on purpose without hiding the comparison users are still working through."""
    from app.adapters import blocks as blockstore

    _fake_clients(monkeypatch)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path, pages=1)
        with blockstore.writing() as writer:
            writer.insert_block(
                page_ids[0],
                label="Text",
                points=[[1, 1], [50, 50]],
                content="human block",
                order_idx=1,
                prefill_source=None,
            )
            writer.commit()
        ocria = _save_profile(client, OCRIA, "OCRia-1 (keep)")
        argon = _save_profile(client, ARGON, "Argon (keep)")
        created = client.post(
            f"/api/projects/{project_id}/consensus-runs",
            json={"page_ids": page_ids, "profile_ids": [ocria["id"], argon["id"]]},
        )
        run = _wait(client, project_id, created.json()["id"])
        argon_key = next(m["key"] for m in run["models"] if m["profile_id"] == argon["id"])

        adopted = client.post(
            f"/api/projects/{project_id}/consensus-runs/{run['id']}/adopt",
            json={"model_key": argon_key, "page_ids": page_ids, "replace_human": True},
        )
        assert adopted.status_code == 200, adopted.text
        cmp = client.get(f"/api/pages/{page_ids[0]}/consensus").json()
        assert cmp["run_id"] == run["id"]
        assert cmp["comparison"] is not None
