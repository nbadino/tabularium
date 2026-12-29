"""Batch page transform endpoints: rotate, auto-deskew, reset, skip/overwrite, cancel, guards."""

from __future__ import annotations

import threading
import time
from pathlib import Path

from app.api import pages as pages_api
from app.db import connect
from app.main import app
from app.services import pages as pagesvc
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw, ImageFont


def _save_rect_image(
    path: Path, size: tuple[int, int] = (400, 300), color: str = "white", seed: int = 0
) -> None:
    img = Image.new("RGB", size, color)
    draw = ImageDraw.Draw(img)
    draw.rectangle((20 + seed, 20, size[0] - 20, size[1] - 20), outline="black", width=4)
    img.save(path, "PNG")


def _save_skewed_image(path: Path, angle: float = 3.5, label: str = "A") -> None:
    img = Image.new("RGB", (900, 1100), "white")
    draw = ImageDraw.Draw(img)
    try:
        font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 38)
    except Exception:
        font = ImageFont.load_default()
    for i, text in enumerate(
        [f"HISTORIC SHIPPING INDEX {label}", "Steam & Sailing Vessels", "Belle of the Seas"]
    ):
        draw.text((120, 140 + i * 140), text, fill="black", font=font)
    if angle:
        img = img.rotate(angle, expand=False, fillcolor="white")
    img.save(path, "PNG")


def _create_project_with_pages(
    client: TestClient, archive: Path, name: str
) -> tuple[int, list[dict]]:
    res = client.post("/api/projects", json={"name": name, "archive_dir": str(archive)})
    assert res.status_code == 201, res.text
    project_id = int(res.json()["id"])
    scan = client.post(f"/api/projects/{project_id}/scan")
    assert scan.status_code == 200, scan.text
    pages = client.get(f"/api/projects/{project_id}/pages").json()["items"]
    return project_id, pages


def _poll_job(client: TestClient, project_id: int, job_id: str, timeout: float = 10.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        res = client.get(f"/api/projects/{project_id}/pages/transform/{job_id}")
        assert res.status_code == 200, res.text
        data = res.json()
        if data["status"] != "running":
            return data
        time.sleep(0.05)
    raise AssertionError(f"Batch transform job {job_id} did not finish within {timeout}s")


def _add_block(client: TestClient, page_id: int) -> None:
    res = client.put(
        f"/api/pages/{page_id}/annotations",
        json={
            "items": [
                {
                    "label": "Text",
                    "kind": "rect",
                    "points": [[10, 10], [100, 50]],
                    "content": "sample text",
                    "order_idx": 1,
                }
            ]
        },
    )
    assert res.status_code == 200, res.text


def test_batch_rotate_swaps_dimensions_preserves_originals_and_invalidates_cache(tmp_path: Path):
    archive = tmp_path / "rotate_batch"
    archive.mkdir(parents=True)
    orig_paths = [archive / f"scan_{i}.png" for i in range(3)]
    for idx, path in enumerate(orig_paths):
        _save_rect_image(path, size=(400, 260), seed=idx)
    orig_bytes = [p.read_bytes() for p in orig_paths]

    with TestClient(app) as client:
        project_id, pages = _create_project_with_pages(client, archive, "BatchRotate")
        page_ids = [int(p["id"]) for p in pages]
        assert len(page_ids) == 3

        # Warm thumbnails so we can verify cache invalidation.
        for pid in page_ids:
            assert client.get(f"/api/pages/{pid}/thumbnail").status_code == 200
            assert pagesvc.thumb_path(pid).exists()

        start = client.post(
            f"/api/projects/{project_id}/pages/transform",
            json={"page_ids": page_ids, "operation": "rotate", "angle": 90},
        )
        assert start.status_code == 200, start.text
        job = _poll_job(client, project_id, start.json()["job_id"])
        assert job["status"] == "done"
        assert job["current"] == 3
        assert job["total"] == 3
        assert job["transformed_ids"] == page_ids
        assert job["skipped_ids"] == []
        assert job["noop_ids"] == []
        assert job["failed"] == []

        # Original files on disk remain completely untouched.
        for path, before in zip(orig_paths, orig_bytes, strict=True):
            assert path.read_bytes() == before

        # Dimensions swapped (400x260 -> 260x400), cache invalidated, transform metadata persisted.
        updated = client.get(f"/api/projects/{project_id}/pages").json()["items"]
        for page in updated:
            pid = int(page["id"])
            assert (page["width"], page["height"]) == (260, 400)
            assert not pagesvc.thumb_path(pid).exists()
            meta = pagesvc.read_transform_meta(pid)
            assert meta is not None
            assert meta["actual_engine"] == "rotate"
            assert meta["angle"] == 90

        # Reset transform restores original dimensions.
        reset_start = client.post(
            f"/api/projects/{project_id}/pages/transform",
            json={"page_ids": page_ids, "operation": "reset"},
        )
        assert reset_start.status_code == 200, reset_start.text
        reset_job = _poll_job(client, project_id, reset_start.json()["job_id"])
        assert reset_job["status"] == "done"
        assert reset_job["transformed_ids"] == page_ids

        restored = client.get(f"/api/projects/{project_id}/pages").json()["items"]
        for page in restored:
            assert (page["width"], page["height"]) == (400, 260)
            assert pagesvc.read_transform_meta(int(page["id"])) is None

        # Second reset is a noop.
        noop_start = client.post(
            f"/api/projects/{project_id}/pages/transform",
            json={"page_ids": page_ids, "operation": "reset"},
        )
        noop_job = _poll_job(client, project_id, noop_start.json()["job_id"])
        assert noop_job["status"] == "done"
        assert noop_job["transformed_ids"] == []
        assert noop_job["noop_ids"] == page_ids


def test_batch_deskew_skips_annotated_by_default_and_overwrites_when_confirmed(tmp_path: Path):
    archive = tmp_path / "deskew_mixed"
    archive.mkdir(parents=True)
    _save_skewed_image(archive / "01_annotated.png", angle=3.5, label="A")
    _save_skewed_image(archive / "02_unannotated.png", angle=3.5, label="B")
    _save_skewed_image(archive / "03_straight.png", angle=0.0, label="C")

    with TestClient(app) as client:
        project_id, pages = _create_project_with_pages(client, archive, "BatchDeskewMixed")
        by_name = {Path(p["rel_path"]).name: int(p["id"]) for p in pages}
        annotated_id = by_name["01_annotated.png"]
        unannotated_id = by_name["02_unannotated.png"]
        straight_id = by_name["03_straight.png"]

        _add_block(client, annotated_id)

        # Default policy is skip: annotated page keeps its blocks untouched.
        start = client.post(
            f"/api/projects/{project_id}/pages/transform",
            json={
                "page_ids": [annotated_id, unannotated_id, straight_id],
                "operation": "deskew",
            },
        )
        assert start.status_code == 200, start.text
        job = _poll_job(client, project_id, start.json()["job_id"])
        assert job["status"] == "done"
        assert job["skipped_ids"] == [annotated_id]
        assert job["transformed_ids"] == [unannotated_id]
        assert job["noop_ids"] == [straight_id]
        assert job["failed"] == []

        blocks_after_skip = client.get(f"/api/pages/{annotated_id}/annotations").json()["items"]
        assert len(blocks_after_skip) == 1
        assert pagesvc.read_transform_meta(annotated_id) is None

        # Explicit overwrite deletes blocks on annotated page and deskews it.
        overwrite = client.post(
            f"/api/projects/{project_id}/pages/transform",
            json={
                "page_ids": [annotated_id],
                "operation": "deskew",
                "on_annotated": "overwrite",
            },
        )
        assert overwrite.status_code == 200, overwrite.text
        ov_job = _poll_job(client, project_id, overwrite.json()["job_id"])
        assert ov_job["status"] == "done"
        assert ov_job["transformed_ids"] == [annotated_id]
        assert ov_job["skipped_ids"] == []
        blocks_after_overwrite = client.get(f"/api/pages/{annotated_id}/annotations").json()[
            "items"
        ]
        assert blocks_after_overwrite == []
        assert pagesvc.read_transform_meta(annotated_id) is not None


def test_batch_transform_cancel_stops_before_next_page(tmp_path: Path, monkeypatch):
    archive = tmp_path / "cancel_batch"
    archive.mkdir(parents=True)
    for i in range(4):
        _save_rect_image(archive / f"p{i}.png", size=(300, 200), seed=i)

    first_started = threading.Event()
    allow_continue = threading.Event()
    orig_rotate = pagesvc.rotate_page_master
    calls: list[int] = []

    def slow_rotate(page, angle):
        calls.append(int(page["id"]))
        res = orig_rotate(page, angle)
        if len(calls) == 1:
            first_started.set()
            allow_continue.wait(timeout=5.0)
        return res

    monkeypatch.setattr(pagesvc, "rotate_page_master", slow_rotate)

    with TestClient(app) as client:
        project_id, pages = _create_project_with_pages(client, archive, "BatchCancel")
        page_ids = [int(p["id"]) for p in pages]

        start = client.post(
            f"/api/projects/{project_id}/pages/transform",
            json={"page_ids": page_ids, "operation": "rotate", "angle": 90},
        )
        assert start.status_code == 200, start.text
        job_id = start.json()["job_id"]

        assert first_started.wait(timeout=5.0)
        cancel_res = client.post(f"/api/projects/{project_id}/pages/transform/{job_id}/cancel")
        assert cancel_res.status_code == 200, cancel_res.text
        assert cancel_res.json() == {"cancelling": True}
        allow_continue.set()

        job = _poll_job(client, project_id, job_id)
        assert job["status"] == "cancelled"
        assert job["cancelled"] is True
        assert job["current"] == 1
        assert job["total"] == 4
        assert job["transformed_ids"] == [page_ids[0]]
        assert job["skipped_ids"] == []
        assert job["failed"] == []

        # Completed page is rotated; remaining 3 pages are untouched.
        refreshed = {
            int(p["id"]): (p["width"], p["height"])
            for p in client.get(f"/api/projects/{project_id}/pages").json()["items"]
        }
        assert refreshed[page_ids[0]] == (200, 300)
        for untouched in page_ids[1:]:
            assert refreshed[untouched] == (300, 200)


def test_batch_transform_guards_cross_project_locked_and_invalid_payload(
    tmp_path: Path, monkeypatch
):
    from app.services import recognition

    archive_a = tmp_path / "proj_a"
    archive_b = tmp_path / "proj_b"
    archive_a.mkdir(parents=True)
    archive_b.mkdir(parents=True)
    _save_rect_image(archive_a / "a1.png")
    _save_rect_image(archive_b / "b1.png")

    with TestClient(app) as client:
        project_a, pages_a = _create_project_with_pages(client, archive_a, "GuardA")
        project_b, pages_b = _create_project_with_pages(client, archive_b, "GuardB")
        page_a = int(pages_a[0]["id"])
        page_b = int(pages_b[0]["id"])

        # Missing angle for rotate -> 422
        bad = client.post(
            f"/api/projects/{project_a}/pages/transform",
            json={"page_ids": [page_a], "operation": "rotate"},
        )
        assert bad.status_code == 422

        # Angle provided for deskew -> 422
        bad2 = client.post(
            f"/api/projects/{project_a}/pages/transform",
            json={"page_ids": [page_a], "operation": "deskew", "angle": 90},
        )
        assert bad2.status_code == 422

        # Cross-project page rejected with 404
        cross = client.post(
            f"/api/projects/{project_a}/pages/transform",
            json={"page_ids": [page_a, page_b], "operation": "rotate", "angle": 90},
        )
        assert cross.status_code == 404
        assert cross.json()["code"] == "page_not_in_project"

        # Unknown job returns 404 transform_job_not_found
        missing_job = client.get(f"/api/projects/{project_a}/pages/transform/nonexistent")
        assert missing_job.status_code == 404
        assert missing_job.json()["code"] == "transform_job_not_found"

        # Job created in project A cannot be polled from project B
        job_id = pages_api._transform_registry.create(project_a, total=1)  # noqa: SLF001
        try:
            wrong_proj = client.get(f"/api/projects/{project_b}/pages/transform/{job_id}")
            assert wrong_proj.status_code == 404
            assert wrong_proj.json()["code"] == "transform_job_not_found"
        finally:
            pages_api._transform_registry.remove(job_id)  # noqa: SLF001

        # Page locked by an active recognition run is rejected with 409
        monkeypatch.setattr(recognition, "reconcile_runs", lambda: None)
        with connect() as conn:
            cur = conn.execute(
                "INSERT INTO recognition_runs(project_id, engine, mode, state, total_pages) "
                "VALUES(?, 'ocr', 'empty', 'running', 1)",
                (project_a,),
            )
            run_id = int(cur.lastrowid or 0)
            conn.execute(
                "INSERT INTO recognition_run_items(run_id, page_id, state) VALUES(?, ?, 'running')",
                (run_id, page_a),
            )
        locked = client.post(
            f"/api/projects/{project_a}/pages/transform",
            json={"page_ids": [page_a], "operation": "rotate", "angle": 90},
        )
        assert locked.status_code == 409
        assert locked.json()["code"] == "collection_pages_busy"
