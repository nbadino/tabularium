"""Regressions for the browser QA of 2026-12-22: work a person typed must not vanish."""

from __future__ import annotations

import time
from pathlib import Path

from app.adapters import blocks as blockstore
from app.main import app
from app.services import run_documents
from fastapi.testclient import TestClient
from PIL import Image

GRID = {
    "rows": 1,
    "cols": 2,
    "cells": [{"r": 0, "c": 0, "text": "Aurora"}, {"r": 0, "c": 1, "text": "412"}],
}


def _page(client: TestClient, root: Path) -> tuple[int, int]:
    archive = root / "archive"
    archive.mkdir(parents=True)
    Image.new("RGB", (200, 300), "white").save(archive / "p.png")
    project = client.post(
        "/api/projects", json={"name": "Loss", "archive_dir": str(archive)}
    ).json()
    client.post(f"/api/projects/{project['id']}/scan")
    page = client.get(f"/api/projects/{project['id']}/pages").json()["items"][0]
    return project["id"], page["id"]


def _item(block_id=None, label="Text", content="typed", points=((1, 1), (50, 50))):
    item = {
        "label": label,
        "kind": "rect",
        "points": [list(p) for p in points],
        "content": content,
        "order_idx": 1,
        "confirmed": False,
    }
    return item if block_id is None else {**item, "id": block_id}


def _save(client, page_id, items, deleted=()):
    revision = client.get(f"/api/pages/{page_id}/annotations").json()["annotation_revision"]
    return client.put(
        f"/api/pages/{page_id}/annotations",
        json={"expected_revision": revision, "items": items, "deleted_ids": list(deleted)},
    )


def _draft(project_id: int, page_id: int, label="Text", content="model text") -> int:
    with blockstore.writing() as writer:
        return writer.insert_block(
            page_id,
            label=label,
            points=[[1, 1], [50, 50]],
            content=content,
            order_idx=1,
            prefill_source="model:x",
        )


def _replace_drafts(page_id: int) -> None:
    with blockstore.writing() as writer:
        writer.replace_blocks(page_id, "replace_drafts")


def test_undo_of_a_delete_restores_the_block_and_its_grid(tmp_path):
    with TestClient(app) as client:
        _, page_id = _page(client, tmp_path)
        block_id = _save(client, page_id, [_item(label="Table", content="")]).json()[
            "assigned_ids"
        ][0]
        assert client.put(f"/api/blocks/{block_id}/table", json=GRID).status_code == 200
        assert _save(client, page_id, [], deleted=[block_id]).status_code == 200

        undone = _save(client, page_id, [_item(block_id, label="Table", content="")])
        assert undone.status_code == 200, undone.text
        assert undone.json()["assigned_ids"] == [block_id]
        grid = client.get(f"/api/blocks/{block_id}/table").json()["grid"]
        assert [c["text"] for c in grid["cells"]] == ["Aurora", "412"]


def test_an_undo_refused_halfway_can_be_tried_again(tmp_path):
    with TestClient(app) as client:
        _, page_id = _page(client, tmp_path)
        block_id = _save(client, page_id, [_item()]).json()["assigned_ids"][0]
        assert _save(client, page_id, [], deleted=[block_id]).status_code == 200

        assert _save(client, page_id, [_item(block_id), _item(999_999)]).status_code == 409
        assert _save(client, page_id, [_item(block_id)]).status_code == 200


def test_a_block_of_another_page_is_still_refused(tmp_path):
    with TestClient(app) as client:
        _, page_id = _page(client, tmp_path)
        assert _save(client, page_id, [_item(999_999)]).status_code == 409


def test_replace_drafts_keeps_a_draft_corrected_by_hand(tmp_path):
    with TestClient(app) as client:
        project_id, page_id = _page(client, tmp_path)
        corrected = _draft(project_id, page_id)
        untouched = _draft(project_id, page_id)
        client.patch(f"/api/blocks/{corrected}", json={"content": "corrected by hand"})
        table = _draft(project_id, page_id, label="Table", content="")
        client.put(f"/api/blocks/{table}/table", json=GRID)

        _replace_drafts(page_id)

        left = {b["id"] for b in client.get(f"/api/pages/{page_id}/annotations").json()["items"]}
        assert corrected in left and table in left and untouched not in left


def test_autosave_of_an_untouched_table_draft_does_not_protect_it(tmp_path):
    with TestClient(app) as client:
        project_id, page_id = _page(client, tmp_path)
        table = _draft(project_id, page_id, label="Table", content="")
        # The canvas sends the box back after scaling it: rounding is not an edit.
        _save(
            client,
            page_id,
            [_item(table, label="Table", content="", points=((1.01, 1), (50, 49.99)))],
        )
        _replace_drafts(page_id)
        assert client.get(f"/api/pages/{page_id}/annotations").json()["items"] == []


def test_the_grid_of_a_raw_output_block_is_its_table():
    block = {"label": "Table", "content": "", "grid": GRID}
    assert run_documents.block_table(block, None).rows == [["Aurora", "412"]]


def test_a_selection_without_samples_does_not_wipe_the_built_dataset(tmp_path):
    with TestClient(app) as client:
        project_id, page_id = _page(client, tmp_path)
        _save(client, page_id, [_item()])
        url = f"/api/projects/{project_id}/datasets/build"
        assert client.post(url, json={}).status_code == 200
        built = client.get(f"/api/projects/{project_id}/datasets").json()["report"]["snapshot_id"]
        _save(client, page_id, [])

        refused = client.post(url, json={})
        assert refused.status_code == 400, refused.text
        assert (
            client.get(f"/api/projects/{project_id}/datasets").json()["report"]["snapshot_id"]
            == built
        )


def test_remote_cleanup_refuses_when_the_weights_were_never_downloaded(tmp_path):
    from app.services import trainer

    with TestClient(app) as client:
        project_id, _ = _page(client, tmp_path)
        (trainer.runs_dir(project_id) / "run_1").mkdir(parents=True)
        refused = client.post(
            f"/api/projects/{project_id}/training/cleanup", json={"run_id": "run_1"}
        )
        assert refused.status_code == 400 and "only weights" in refused.text


def test_reviewed_json_export_carries_the_table(tmp_path, monkeypatch):
    from app.services import recognition

    class FakeOcr:
        available, name = True, "fake-ocr"

        def detect(self, _image):
            return []

    monkeypatch.setattr(recognition.ocrmod, "OcrEngine", FakeOcr)
    with TestClient(app) as client:
        project_id, page_id = _page(client, tmp_path)
        url = f"/api/projects/{project_id}/recognition-runs"
        run_id = client.post(
            url, json={"page_ids": [page_id], "engine": "ocr", "stop_policy": "none"}
        ).json()["id"]
        for _ in range(100):
            if client.get(f"{url}/{run_id}").json()["state"] not in {"queued", "running"}:
                break
            time.sleep(0.05)
        table = _save(client, page_id, [_item(label="Table", content="")]).json()["assigned_ids"][0]
        client.put(f"/api/blocks/{table}/table", json=GRID)

        exported = client.get(f"{url}/{run_id}/export?format=json&scope=reviewed").json()
        grid = exported["pages"][0]["blocks"][0]["grid"]
        assert [c["text"] for c in grid["cells"]] == ["Aurora", "412"]
