"""M4 tests: dataset builder (ms-swift JSONL, per-page split, 0-1000 coordinates)."""

from __future__ import annotations

import json
from pathlib import Path

from app.main import app
from app.services import dataset_builder as builder
from fastapi.testclient import TestClient
from PIL import Image


def _make_archive(tmp_path: Path, n: int = 2) -> Path:
    archive = tmp_path / "archive"
    archive.mkdir(parents=True)
    for i in range(n):
        Image.new("RGB", (1000, 1400), (210, 210, 210 - i)).save(archive / f"{i:03}.png")
    return archive


def _setup(tmp_path: Path) -> tuple[int, int]:
    """Project with 2 pages, returns (project_id, [page_ids])."""
    archive = _make_archive(tmp_path)
    with TestClient(app) as client:
        pid = client.post("/api/projects", json={"name": "D", "archive_dir": str(archive)}).json()[
            "id"
        ]
        client.post(f"/api/projects/{pid}/scan")
        pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
        return pid, [p["id"] for p in pages]


def _annotate(client, page_id: int, items: list[dict]) -> None:
    client.put(f"/api/pages/{page_id}/annotations", json={"items": items})


def test_build_datasets(tmp_path: Path):
    pid, (p1, p2) = _setup(tmp_path / "ds")

    with TestClient(app) as client:
        # page 1: Title (masthead, with content) + Text (content)
        _annotate(
            client,
            p1,
            [
                {
                    "label": "Title",
                    "kind": "rect",
                    "points": [[10, 20], [900, 120]],
                    "content": "HISTORIC SHIPPING INDEX",
                    "order_idx": 1,
                },
                {
                    "label": "Text",
                    "kind": "rect",
                    "points": [[10, 130], [900, 900]],
                    "content": "Maritime intelligence report.",
                    "order_idx": 2,
                },
            ],
        )
        # page 2: Text (content) + Table (grid)
        _annotate(
            client,
            p2,
            [
                {
                    "label": "Text",
                    "kind": "rect",
                    "points": [[10, 10], [500, 300]],
                    "content": "Ship arrivals.",
                    "order_idx": 1,
                },
                {
                    "label": "Table",
                    "kind": "rect",
                    "points": [[10, 320], [900, 1200]],
                    "content": "",
                    "order_idx": 2,
                },
            ],
        )
        blk_table = None
        for item in client.get(f"/api/pages/{p2}/annotations").json()["items"]:
            if item["label"] == "Table":
                blk_table = item
        assert blk_table is not None
        client.put(
            f"/api/blocks/{blk_table['id']}/table",
            json={
                "rows": 2,
                "cols": 3,
                "phantom_cols": [],
                "cells": [
                    {"r": 0, "c": 0, "rowspan": 1, "colspan": 3, "text": "Vessel"},
                    {"r": 1, "c": 0, "rowspan": 1, "colspan": 1, "text": "Belle of the Seas"},
                    {"r": 1, "c": 1, "rowspan": 1, "colspan": 2, "text": "From Calcutta"},
                ],
            },
        )

        # build with 2 pages -> 1 train, 1 val
        r = client.post(
            f"/api/projects/{pid}/datasets/build",
            json={"split_ratio": 0.5, "seed": 42},
        )
        assert r.status_code == 200, r.text
        report = r.json()
        assert report["pages"]["train"] == 1
        assert report["pages"]["val"] == 1

        counts = report["counts"]
        assert counts["layout"]["train"] == 1 and counts["layout"]["val"] == 1
        assert counts["text_rec"]["train"] + counts["text_rec"]["val"] == 3
        assert counts["table"]["train"] + counts["table"]["val"] == 1
        assert report["crops_generated"] >= 3

        # consistent JSONL files (one per family and per split)
        base = Path(report["dataset_dir"])
        assert (base / "layout_train.jsonl").exists()
        assert (base / "layout_val.jsonl").exists()
        assert (base / "text_rec_train.jsonl").exists()
        assert (base / "table_train.jsonl").exists()

        layout_lines = [
            json.loads(line)
            for f in ("layout_train.jsonl", "layout_val.jsonl")
            for line in (base / f).read_text().splitlines()
        ]
        text_lines = [
            json.loads(line)
            for f in ("text_rec_train.jsonl", "text_rec_val.jsonl")
            for line in (base / f).read_text().splitlines()
        ]
        table_lines = [
            json.loads(line)
            for f in ("table_train.jsonl", "table_val.jsonl")
            for line in (base / f).read_text().splitlines()
        ]

        # formato ms-swift + immagini assolute esistenti
        for line in layout_lines + text_lines + table_lines:
            assert line["messages"][0]["content"].startswith("<image>")
            img = Path(line["images"][0])
            assert img.is_absolute() and img.exists(), img

        # layout: bbox 0..1000 and reading order
        layout = layout_lines[0]
        content = json.loads(layout["messages"][1]["content"])
        assert len(content) >= 2
        for item in content:
            assert all(0 <= v <= 1000 for v in item["bbox"])
            assert item["bbox"][0] < item["bbox"][2]
            assert item["bbox"][1] < item["bbox"][3]
        # page with Title: first Title then Text (reading order)
        if content[0]["label"] == "Title":
            assert [c["label"] for c in content] == ["Title", "Text"]

        # table: OTSL content with fcel
        assert all("<fcel>" in t["messages"][1]["content"] for t in table_lines)

        # text_rec: the expected contents are present
        texts = [t["messages"][1]["content"] for t in text_lines]
        assert "HISTORIC SHIPPING INDEX" in texts
        assert "Maritime intelligence report." in texts

        # GET datasets returns the persisted report
        got = client.get(f"/api/projects/{pid}/datasets").json()
        assert got["built"] is True
        assert (
            got["report"]["counts"]["table"]["train"] + got["report"]["counts"]["table"]["val"] == 1
        )

        # An end2end-only adapter must not make the build fail: its per-task prompts come from
        # the recipe (canonical ones), not from `adapter.prompt_for`, which for
        # Unlimited-OCR-2/dots.mocr does not exist.
        e2e = client.post(
            f"/api/projects/{pid}/datasets/build",
            json={"split_ratio": 0.5, "seed": 42, "approved_only": False, "adapter_id": "dots-ocr"},
        )
        assert e2e.status_code == 200, e2e.text
        e2e_table = [
            json.loads(line)
            # Which split gets the table depends on the page ids, so on the tests run before.
            for split in ("train", "val")
            for line in (Path(e2e.json()["dataset_dir"]) / f"table_{split}.jsonl")
            .read_text()
            .splitlines()
            if line.strip()
        ]
        assert e2e_table
        assert e2e_table[0]["messages"][0]["content"].startswith("<image>Please extract the table")

        # GLM-OCR: the training prompt is the vendor's official one, not the adapter's generic
        # one.
        glm = client.post(
            f"/api/projects/{pid}/datasets/build",
            json={"split_ratio": 0.5, "seed": 42, "approved_only": False, "adapter_id": "glm-ocr"},
        )
        assert glm.status_code == 200, glm.text
        glm_root = Path(glm.json()["dataset_dir"])
        text_row = json.loads((glm_root / "text_rec_train.jsonl").read_text().splitlines()[0])
        assert text_row["messages"][0]["content"] == "<image>Text Recognition:"

        # Paddle view: same gold, per-page split, ERNIEKit + COCO.
        paddle = client.post(
            f"/api/projects/{pid}/datasets/build-paddle",
            json={"split_ratio": 0.5, "seed": 42, "approved_only": False},
        )
        assert paddle.status_code == 200, paddle.text
        paddle_manifest = paddle.json()
        paddle_root = Path(paddle_manifest["files"]["layout_dataset_dir"])
        assert paddle_manifest["format"] == "paddlex-layout-ppocr-rec-v2"
        assert (paddle_root / "annotations/instance_train.json").exists()
        assert (paddle_root / "rec_train.txt").exists()
        # The PaddleOCR-VL VLM no longer goes through here: PaddleFormers consumes the run's
        # `messages` view (see training_views.py).
        assert "vlm" not in paddle_manifest["counts"]

        # The saved pilot sample can produce an isolated snapshot, without including the
        # project's other annotated pages.
        saved = client.post(f"/api/projects/{pid}/pilot-sample/save", json=[p1]).json()
        assert saved["pilot_pages"] == [p1]
        pilot = client.post(
            f"/api/projects/{pid}/datasets/build",
            json={"split_ratio": 0.5, "seed": 42, "pilot_only": True},
        )
        assert pilot.status_code == 200, pilot.text
        pilot_report = pilot.json()
        assert pilot_report["pilot_only"] is True
        assert pilot_report["pilot_pages"] == 1
        assert pilot_report["pages"]["with_blocks"] == 1


def test_build_unannotated_project(tmp_path: Path):
    pid, _pages = _setup(tmp_path / "empty")
    with TestClient(app) as client:
        r = client.post(f"/api/projects/{pid}/datasets/build", json={})
        assert r.status_code == 200
        report = r.json()
        assert report["pages"]["with_blocks"] == 0
        # invalid split_ratio -> 422 (Pydantic constraint on the bounds)
        assert (
            client.post(
                f"/api/projects/{pid}/datasets/build", json={"split_ratio": 1.3}
            ).status_code
            == 422
        )


def test_gold_pages_cannot_enter_saved_pilot(tmp_path: Path):
    pid, (p1, p2) = _setup(tmp_path / "gold-pilot")
    with TestClient(app) as client:
        saved = client.post(f"/api/projects/{pid}/pilot-sample/save", json=[p1, p2])
        assert saved.json()["pilot_pages"] == [p1, p2]

        protected = client.post(f"/api/projects/{pid}/gold-set", json=[p1])
        assert protected.json()["gold_pages"] == [p1]
        assert protected.json()["pilot_pages"] == [p2]

        saved_again = client.post(f"/api/projects/{pid}/pilot-sample/save", json=[p1, p2])
        assert saved_again.json()["pilot_pages"] == [p2]
        assert saved_again.json()["gold_excluded"] == 1


def test_pilot_sample_requires_review_sized_target(tmp_path: Path):
    pid, _pages = _setup(tmp_path / "pilot-size")
    with TestClient(app) as client:
        response = client.get(f"/api/projects/{pid}/pilot-sample?target=29")
        assert response.status_code == 422


def test_table_windows_are_row_aligned_and_do_not_cut_rowspans():
    grid = {
        "rows": 30,
        "cols": 2,
        "cells": [
            {"r": row, "c": col, "rowspan": 1, "colspan": 1, "text": str(row)}
            for row in range(30)
            for col in range(2)
        ],
    }
    # A vertical merge makes boundary 15 unsafe.
    grid["cells"] = [cell for cell in grid["cells"] if not (cell["r"] == 14 and cell["c"] == 0)]
    grid["cells"].append({"r": 14, "c": 0, "rowspan": 2, "colspan": 1, "text": "merged"})
    windows = builder.table_band_windows(grid, rows_per_band=15, overlap=2)
    assert windows
    assert all(start != 15 and end != 15 for start, end in windows)
    assert windows[0][0] == 0 and windows[-1][1] == 30
    assert all(end > start for start, end in windows)


def test_dataset_exports_full_table_and_verified_row_bands(tmp_path: Path):
    pid, (page_id, _other) = _setup(tmp_path / "bands")
    rows, cols = 20, 3
    with TestClient(app) as client:
        _annotate(
            client,
            page_id,
            [
                {
                    "label": "Table",
                    "kind": "rect",
                    "points": [[50, 100], [950, 1300]],
                    "content": "",
                    "order_idx": 1,
                }
            ],
        )
        block = client.get(f"/api/pages/{page_id}/annotations").json()["items"][0]
        grid = {
            "rows": rows,
            "cols": cols,
            "cells": [
                {"r": row, "c": col, "text": f"r{row}c{col}"}
                for row in range(rows)
                for col in range(cols)
            ],
            "vlines": [0.0, 0.33, 0.66, 1.0],
            "hlines": [index / rows for index in range(rows + 1)],
        }
        saved = client.put(f"/api/blocks/{block['id']}/table", json=grid)
        assert saved.status_code == 200, saved.text

        response = client.post(
            f"/api/projects/{pid}/datasets/build",
            json={
                "split_ratio": 0.5,
                "table_band_rows": 8,
                "table_band_overlap": 2,
                "include_full_tables": True,
            },
        )
        assert response.status_code == 200, response.text
        report = response.json()
        assert report["table_variants"]["full"] == 1
        assert report["table_variants"]["bands"] == 3
        assert report["table_variants"]["without_boundaries"] == 0
        assert sum(report["counts"]["table"].values()) == 4
        assert report["table_strategy"]["experimental"] is True

        table_files = [
            Path(json.loads(line)["images"][0])
            for split in ("train", "val")
            for line in (Path(report["dataset_dir"]) / f"table_{split}.jsonl")
            .read_text(encoding="utf-8")
            .splitlines()
        ]
        assert all(path.exists() for path in table_files)
        assert sum("_rows_" in path.name for path in table_files) == 3


def test_approved_only_drops_tables_with_unverified_cells(tmp_path: Path):
    """The target of an "approved only" build cannot be a prefill."""
    from app.db import connect

    pid, (_p1, p2) = _setup(tmp_path / "unverified")
    with TestClient(app) as client:
        _annotate(
            client,
            p2,
            [
                {
                    "label": "Table",
                    "kind": "rect",
                    "points": [[10, 10], [900, 1200]],
                    "content": "",
                    "order_idx": 1,
                },
            ],
        )
        block = client.get(f"/api/pages/{p2}/annotations").json()["items"][0]
        client.put(
            f"/api/blocks/{block['id']}/table",
            json={
                "rows": 1,
                "cols": 2,
                "phantom_cols": [],
                "cells": [
                    {
                        "r": 0,
                        "c": 0,
                        "rowspan": 1,
                        "colspan": 1,
                        "text": "model guess",
                        "verified": False,
                    },
                    {"r": 0, "c": 1, "rowspan": 1, "colspan": 1, "text": "human", "verified": True},
                ],
            },
        )
        with connect() as conn:
            conn.execute("UPDATE pages SET status='approved' WHERE id=?", (p2,))
        report = client.post(
            f"/api/projects/{pid}/datasets/build",
            json={"split_ratio": 0.5, "seed": 42, "approved_only": True},
        )
        assert report.status_code == 200, report.text
        body = report.json()
        assert body["counts"]["table"]["train"] + body["counts"]["table"]["val"] == 0
        assert any(
            "prefill non verificato" in warning or "unverified" in warning
            for warning in body["warnings"]
        )


def test_delete_dataset_removes_generated_folder(tmp_path: Path):
    pid, (_p1, p2) = _setup(tmp_path / "del")
    with TestClient(app) as client:
        _annotate(
            client,
            p2,
            [
                {
                    "label": "Text",
                    "kind": "rect",
                    "points": [[10, 10], [400, 200]],
                    "content": "ok",
                    "order_idx": 1,
                }
            ],
        )
        res = client.post(
            f"/api/projects/{pid}/datasets/build", json={"split_ratio": 0.5, "approved_only": False}
        )
        assert res.status_code == 200
        assert client.get(f"/api/projects/{pid}/datasets").json()["built"] is True
        del_res = client.delete(f"/api/projects/{pid}/datasets")
        assert del_res.status_code == 200
        assert del_res.json() == {"deleted": True}
        assert client.get(f"/api/projects/{pid}/datasets").json() == {
            "built": False,
            "report": None,
        }


def _setup_n(tmp_path: Path, n: int = 4) -> tuple[int, list[int]]:
    archive = _make_archive(tmp_path, n=n)
    with TestClient(app) as client:
        pid = client.post(
            "/api/projects", json={"name": f"Manual-{n}", "archive_dir": str(archive)}
        ).json()["id"]
        client.post(f"/api/projects/{pid}/scan")
        pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
        return pid, [p["id"] for p in pages]


def test_manual_validation_split_and_report_persistence(tmp_path: Path):
    pid, (p1, p2, p3, p4) = _setup_n(tmp_path / "manual_split", n=4)
    with TestClient(app) as client:
        for idx, page_id in enumerate((p1, p2, p3, p4), start=1):
            _annotate(
                client,
                page_id,
                [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 10], [400, 200]],
                        "content": f"page-text-{idx}",
                        "order_idx": 1,
                    }
                ],
            )

        # Automatic split records mode="auto" and persisted page IDs
        auto_res = client.post(
            f"/api/projects/{pid}/datasets/build",
            json={"split_ratio": 0.5, "seed": 42, "approved_only": False},
        )
        assert auto_res.status_code == 200, auto_res.text
        auto_rep = auto_res.json()
        assert auto_rep["split"]["mode"] == "auto"
        assert auto_rep["split"]["validation_scope"] is None
        assert sorted(auto_rep["pages"]["train_ids"] + auto_rep["pages"]["val_ids"]) == sorted(
            [p1, p2, p3, p4]
        )

        # Manual split places exact validation_page_ids in validation JSONL
        man_res = client.post(
            f"/api/projects/{pid}/datasets/build",
            json={
                "split_mode": "manual",
                "validation_page_ids": [p2, p4],
                "approved_only": False,
            },
        )
        assert man_res.status_code == 200, man_res.text
        man_rep = man_res.json()
        assert man_rep["split"]["mode"] == "manual"
        assert man_rep["pages"]["train_ids"] == sorted([p1, p3])
        assert man_rep["pages"]["val_ids"] == sorted([p2, p4])
        assert man_rep["pages"]["train"] == 2
        assert man_rep["pages"]["val"] == 2

        base = Path(man_rep["dataset_dir"])
        val_texts = [
            json.loads(line)["messages"][1]["content"]
            for line in (base / "text_rec_val.jsonl").read_text(encoding="utf-8").splitlines()
        ]
        train_texts = [
            json.loads(line)["messages"][1]["content"]
            for line in (base / "text_rec_train.jsonl").read_text(encoding="utf-8").splitlines()
        ]
        assert sorted(val_texts) == ["page-text-2", "page-text-4"]
        assert sorted(train_texts) == ["page-text-1", "page-text-3"]


def test_manual_validation_gold_and_filter_guardrails(tmp_path: Path):
    from app.db import connect

    pid, (p1, p2, p3, p4) = _setup_n(tmp_path / "manual_guard", n=4)
    with TestClient(app) as client:
        for idx, page_id in enumerate((p1, p2, p3, p4), start=1):
            _annotate(
                client,
                page_id,
                [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 10], [400, 200]],
                        "content": f"guard-text-{idx}",
                        "order_idx": 1,
                    }
                ],
            )
        # p1 is protected gold, p2 & p3 are approved, p4 stays unapproved
        with connect() as conn:
            conn.execute(
                "UPDATE pages SET status='approved' WHERE id IN (?, ?, ?)",
                (p1, p2, p3),
            )
            conn.execute(
                "UPDATE projects SET settings_json=? WHERE id=?",
                (json.dumps({"study_protocol": {"gold_pages": [p1]}}), pid),
            )

        res = client.post(
            f"/api/projects/{pid}/datasets/build",
            headers={"Accept-Language": "en"},
            json={
                "split_mode": "manual",
                "approved_only": True,
                "validation_page_ids": [p1, p3, p4],
            },
        )
        assert res.status_code == 200, res.text
        rep = res.json()
        assert rep["pages"]["val_ids"] == [p3]
        assert rep["pages"]["train_ids"] == [p2]
        assert p1 not in rep["pages"]["train_ids"] and p1 not in rep["pages"]["val_ids"]
        assert any("gold" in w.lower() for w in rep["warnings"])
        assert any("active filters" in w.lower() for w in rep["warnings"])

        # Empty validation after filtering (only gold requested) -> 400
        empty_val = client.post(
            f"/api/projects/{pid}/datasets/build",
            json={
                "split_mode": "manual",
                "approved_only": True,
                "validation_page_ids": [p1],
            },
        )
        assert empty_val.status_code == 400
        assert empty_val.json()["code"] == "manual_split_empty_val"

        # Empty training after filtering (all eligible pages in val) -> 400
        empty_train = client.post(
            f"/api/projects/{pid}/datasets/build",
            json={
                "split_mode": "manual",
                "approved_only": True,
                "validation_page_ids": [p2, p3],
            },
        )
        assert empty_train.status_code == 400
        assert empty_train.json()["code"] == "manual_split_empty_train"


def test_manual_validation_scope_collection_assignment(tmp_path: Path):
    pid, (p1, p2, p3, p4) = _setup_n(tmp_path / "manual_col", n=4)
    with TestClient(app) as client:
        for idx, page_id in enumerate((p1, p2, p3, p4), start=1):
            _annotate(
                client,
                page_id,
                [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 10], [400, 200]],
                        "content": f"col-text-{idx}",
                        "order_idx": 1,
                    }
                ],
            )
        col_a = client.post(f"/api/projects/{pid}/collections", json={"name": "Vol 1"}).json()["id"]
        col_b = client.post(f"/api/projects/{pid}/collections", json={"name": "Vol 2"}).json()["id"]
        assert (
            client.post(
                f"/api/projects/{pid}/pages/collection",
                json={"page_ids": [p1, p2], "collection_id": col_a},
            ).status_code
            == 200
        )
        assert (
            client.post(
                f"/api/projects/{pid}/pages/collection",
                json={"page_ids": [p3, p4], "collection_id": col_b},
            ).status_code
            == 200
        )

        res = client.post(
            f"/api/projects/{pid}/datasets/build",
            json={
                "split_mode": "manual",
                "approved_only": False,
                "validation_scope": {
                    "kind": "collections",
                    "collection_ids": [col_b],
                    "include_unassigned": False,
                },
            },
        )
        assert res.status_code == 200, res.text
        rep = res.json()
        assert rep["split"]["mode"] == "manual"
        assert rep["split"]["validation_scope"]["kind"] == "collections"
        assert rep["pages"]["val_ids"] == sorted([p3, p4])
        assert rep["pages"]["train_ids"] == sorted([p1, p2])
