"""Official Paddle export: COCO layout, ERNIEKit VLM and cells for PP-OCR rec.

The recognition dataset is the part that closes the loop: what an annotator corrects inside a
table must be able to come back as a training sample for the local line engine.
"""

from __future__ import annotations

import json
from pathlib import Path

from app.db import connect
from app.main import app
from app.services import paddle_dataset
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw


def _project_with_table(tmp_path: Path, *, verified: bool) -> int:
    archive = tmp_path / "archive"
    archive.mkdir(parents=True)
    for i, name in enumerate(("p01.png", "p02.png")):
        image = Image.new("RGB", (600, 400), (255, 255, 255 - i))
        draw = ImageDraw.Draw(image)
        for y in range(40, 360, 40):
            draw.text((30, y), "Abava (m. tank)   Ru   71", fill=(0, 0, 0))
        image.save(archive / name)
    with TestClient(app) as client:
        pid = client.post("/api/projects", json={"name": "R", "archive_dir": str(archive)}).json()[
            "id"
        ]
        client.post(f"/api/projects/{pid}/scan")
        pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
        for page in pages:
            revision = client.get(f"/api/pages/{page['id']}/annotations").json()[
                "annotation_revision"
            ]
            res = client.put(
                f"/api/pages/{page['id']}/annotations",
                json={
                    "expected_revision": revision,
                    "items": [
                        {
                            "label": "Table",
                            "kind": "rect",
                            "points": [[20, 20], [580, 380]],
                            "content": "",
                            "order_idx": 1,
                            "confirmed": True,
                        }
                    ],
                },
            )
            block_id = res.json()["items"][0]["id"]
            # `approved_only` is the truth of the approved pages (docs/spec/50-datasets.md):
            # without this step the export must be empty, not fall back on unreviewed pages. The
            # `approved` state is protected by the API (it goes through the QA review), so the
            # fixture writes it.
            with connect() as conn:
                conn.execute("UPDATE pages SET status='approved' WHERE id=?", (page["id"],))
            client.put(
                f"/api/blocks/{block_id}/table",
                json={
                    "rows": 2,
                    "cols": 2,
                    "cells": [
                        {
                            "r": 0,
                            "c": 0,
                            "rowspan": 1,
                            "colspan": 1,
                            "text": "Abava",
                            "verified": verified,
                        },
                        {
                            "r": 0,
                            "c": 1,
                            "rowspan": 1,
                            "colspan": 1,
                            "text": "Ru",
                            "verified": verified,
                        },
                        {"r": 1, "c": 0, "rowspan": 1, "colspan": 1, "text": "", "verified": True},
                        {
                            "r": 1,
                            "c": 1,
                            "rowspan": 1,
                            "colspan": 1,
                            "text": "71",
                            "verified": verified,
                        },
                    ],
                    "phantom_cols": [],
                    "vlines": [0.0, 0.5, 1.0],
                    "hlines": [0.0, 0.5, 1.0],
                },
            )
        return pid


def test_cell_dataset_carries_verified_cells(tmp_path: Path):
    pid = _project_with_table(tmp_path / "ok", verified=True)
    report = paddle_dataset.build(pid, approved_only=True)

    out = Path(report["files"]["rec_data_dir"])
    lines = []
    for split in ("train", "val"):
        lines += [
            line.split("\t")
            for line in Path(report["files"][f"rec_{split}"])
            .read_text(encoding="utf-8")
            .splitlines()
        ]
    # Two pages × three cells with text: the empty cell is not a sample.
    assert len(lines) == 6
    assert sorted({text for _, text in lines}) == ["71", "Abava", "Ru"]
    for image, _ in lines:
        assert (out / image).exists(), image
        assert (out / image).stat().st_size > 0
    assert report["counts"]["rec"]["train"] + report["counts"]["rec"]["val"] == 6
    # The character dictionary is the corpus's, not a generic one.
    charset = Path(report["files"]["rec_dict"]).read_text(encoding="utf-8").split("\n")
    assert "A" in charset and "7" in charset


def test_cell_dataset_refuses_unverified_prefill(tmp_path: Path):
    """The text proposed by the prefill is not gold: it does not enter until it has been seen."""
    pid = _project_with_table(tmp_path / "raw", verified=False)
    report = paddle_dataset.build(pid, approved_only=True)
    assert report["counts"]["rec"] == {"train": 0, "val": 0}
    assert report["cells"]["unverified_skipped"] == 6
    assert any("nobody verified it" in w for w in report["warnings"])

    # Without the filter the export serves to measure, and the cells are all there.
    loose = paddle_dataset.build(pid, approved_only=False)
    assert loose["counts"]["rec"]["train"] + loose["counts"]["rec"]["val"] == 6


def test_cell_crop_follows_the_grid_geometry(tmp_path: Path):
    """The cell's crop is the one the recogniser sees in service."""
    samples = paddle_dataset._cell_samples(
        {
            "rows": 2,
            "cols": 2,
            "vlines": [0.0, 0.5, 1.0],
            "hlines": [0.0, 0.5, 1.0],
            "cells": [
                {"r": 0, "c": 0, "rowspan": 1, "colspan": 2, "text": "testata"},
                {"r": 1, "c": 1, "rowspan": 1, "colspan": 1, "text": "x"},
            ],
        },
        (100, 200, 300, 400),
    )
    by_cell = {(s["r"], s["c"]): s["bbox"] for s in samples}
    # The merged cell covers both columns, not only its own track.
    left, top, right, bottom = by_cell[(0, 0)]
    assert left == 100 and right == 300
    assert top == 200 and bottom > 300
    # The bottom right cell starts from half the crop, with the same breathing space.
    left, top, right, bottom = by_cell[(1, 1)]
    assert left < 200 and right == 300 and bottom == 400


def test_layout_images_live_inside_the_dataset_folder(tmp_path: Path):
    """PaddleX reads file_name relative to dataset_dir: absolute source paths broke
    the folder as soon as it was copied to the training machine."""

    pid = _project_with_table(tmp_path / "rel", verified=True)
    report = paddle_dataset.build(pid, approved_only=True)
    out = Path(report["files"]["layout_dataset_dir"])
    names = [
        image["file_name"]
        for split in ("train", "val")
        for image in json.loads(
            (out / "annotations" / f"instance_{split}.json").read_text(encoding="utf-8")
        )["images"]
    ]
    assert names
    for name in names:
        assert not Path(name).is_absolute(), name
        # PaddleX resolves `file_name` against `images/` (layout_analysis check_dataset.py).
        assert (out / "images" / name).exists(), name
        assert (out / "images_mask" / name).exists(), name


def test_layout_coco_is_paddlex_layout_analysis_format():
    """COCOInstSegDataset + read_order with PP-DocLayoutV3's 25 categories (PaddleX 3.7)."""
    from app.models import pp_doclayoutv3 as detector

    coco, unmapped = paddle_dataset.layout_coco(
        [
            {
                "id": 7,
                "file_name": "page_7.tif",
                "width": 1000,
                "height": 2000,
                "boxes": [
                    ("Title", [10, 20, 110, 70]),
                    ("Mystery", [0, 0, 5, 5]),
                    ("Table", [5, 100, 995, 1900]),
                ],
            }
        ]
    )
    assert unmapped == ["Mystery"]
    assert [c["name"] for c in coco["categories"]] == list(detector.CATEGORIES)
    assert [c["id"] for c in coco["categories"]] == list(range(25))
    title, table = coco["annotations"]
    assert title["category_id"] == detector.CATEGORIES.index("doc_title") == 6
    assert table["category_id"] == 21
    assert title["bbox"] == [10, 20, 100, 50]
    assert title["segmentation"] == [[10, 20, 110, 20, 110, 70, 10, 70]]
    # Consecutive from 0 even when a block is left out.
    assert [a["read_order"] for a in coco["annotations"]] == [0, 1]
    assert {a["image_id"] for a in coco["annotations"]} == {7}


def test_label_map_is_the_inverse_of_the_xiaomi_reading():
    """Where the detector has a class for a label, training and inference agree."""
    from app.models import pp_doclayoutv3 as detector
    from app.models.xiaomi_ocr import XIAOMI_LABELS

    lossy = {"Issue-date", "Advertisement", "Byline", "Column", "Note", "Headline"}
    for label, category in detector.CATEGORY_FOR_LABEL.items():
        assert category in detector.CATEGORIES, category
        if label not in lossy:
            assert XIAOMI_LABELS[category] == label, (label, category)


def test_paddle_build_replays_persisted_manual_split_and_explicit_override(tmp_path: Path):
    archive = tmp_path / "archive"
    archive.mkdir(parents=True)
    for i, name in enumerate(("p01.png", "p02.png", "p03.png")):
        image = Image.new("RGB", (600, 400), (255, 255, 255 - i))
        image.save(archive / name)

    with TestClient(app) as client:
        pid = client.post(
            "/api/projects", json={"name": "PaddleManual", "archive_dir": str(archive)}
        ).json()["id"]
        client.post(f"/api/projects/{pid}/scan")
        pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
        page_ids = [p["id"] for p in pages]
        for page_id in page_ids:
            revision = client.get(f"/api/pages/{page_id}/annotations").json()["annotation_revision"]
            client.put(
                f"/api/pages/{page_id}/annotations",
                json={
                    "expected_revision": revision,
                    "items": [
                        {
                            "label": "Title",
                            "kind": "rect",
                            "points": [[20, 20], [580, 120]],
                            "content": f"Title {page_id}",
                            "order_idx": 1,
                            "confirmed": True,
                        }
                    ],
                },
            )
            with connect() as conn:
                conn.execute("UPDATE pages SET status='approved' WHERE id=?", (page_id,))

        # Canonical dataset build with manual validation = [page_ids[1]]
        ds_res = client.post(
            f"/api/projects/{pid}/datasets/build",
            json={
                "split_mode": "manual",
                "approved_only": True,
                "validation_page_ids": [page_ids[1]],
            },
        )
        assert ds_res.status_code == 200, ds_res.text

        # Paddle build with default request replays persisted manual split from report.json
        p_res = client.post(
            f"/api/projects/{pid}/datasets/build-paddle",
            json={"approved_only": True},
        )
        assert p_res.status_code == 200, p_res.text
        manifest = p_res.json()
        val_coco = json.loads(Path(manifest["files"]["layout_val"]).read_text(encoding="utf-8"))
        train_coco = json.loads(Path(manifest["files"]["layout_train"]).read_text(encoding="utf-8"))
        assert [img["id"] for img in val_coco["images"]] == [page_ids[1]]
        assert sorted(img["id"] for img in train_coco["images"]) == sorted(
            [page_ids[0], page_ids[2]]
        )

        # A page that is no longer approved stays out, even though the saved split lists it.
        with connect() as conn:
            conn.execute("UPDATE pages SET status='annotated' WHERE id=?", (page_ids[2],))
        p_filtered = client.post(
            f"/api/projects/{pid}/datasets/build-paddle", json={"approved_only": True}
        )
        assert p_filtered.status_code == 200, p_filtered.text
        filtered = {
            split: json.loads(
                Path(p_filtered.json()["files"][f"layout_{split}"]).read_text(encoding="utf-8")
            )
            for split in ("train", "val")
        }
        assert [img["id"] for img in filtered["train"]["images"]] == [page_ids[0]]
        assert [img["id"] for img in filtered["val"]["images"]] == [page_ids[1]]
        with connect() as conn:
            conn.execute("UPDATE pages SET status='approved' WHERE id=?", (page_ids[2],))

        # Explicit manual override on build-paddle
        p_override = client.post(
            f"/api/projects/{pid}/datasets/build-paddle",
            json={
                "approved_only": True,
                "split_mode": "manual",
                "validation_page_ids": [page_ids[0]],
            },
        )
        assert p_override.status_code == 200, p_override.text
        override_val = json.loads(
            Path(p_override.json()["files"]["layout_val"]).read_text(encoding="utf-8")
        )
        assert [img["id"] for img in override_val["images"]] == [page_ids[0]]
