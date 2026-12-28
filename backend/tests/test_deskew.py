"""Deskew tests: endpoint, state and interaction with existing blocks."""

from __future__ import annotations

from pathlib import Path

import pytest
from app.db import connect
from app.main import app
from app.services import dewarp
from app.services import pages as pagesvc
from app.services.images import deskew, mesh_rectify, perspective_rectify
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw, ImageFont


def _make_skewed(archive: Path) -> None:
    img = Image.new("RGB", (1100, 1500), "white")
    d = ImageDraw.Draw(img)
    try:
        f = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 44)
    except Exception:
        f = ImageFont.load_default()
    for i, t in enumerate(
        ["HISTORIC SHIPPING INDEX", "Steam & Sailing Vessels", "Belle of the Seas"]
    ):
        d.text((150, 160 + i * 160), t, fill="black", font=f)
    img = img.rotate(3.5, expand=False, fillcolor="white")
    img.save(archive / "p.png")


def _setup(tmp_path: Path) -> int:
    archive = tmp_path / "archive"
    archive.mkdir(parents=True)
    _make_skewed(archive)
    with TestClient(app) as client:
        pid = client.post("/api/projects", json={"name": "DK", "archive_dir": str(archive)}).json()[
            "id"
        ]
        client.post(f"/api/projects/{pid}/scan")
    return pid


def test_deskew_flow(tmp_path: Path):
    pid = _setup(tmp_path / "dk")
    with TestClient(app) as client:
        page = client.get(f"/api/projects/{pid}/pages").json()["items"][0]
        pid_ = page["id"]

        # page without blocks -> deskew ok
        r = client.post(f"/api/pages/{pid_}/deskew")
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["deskewed"] is True
        assert abs(body["angle"]) > 0.5  # angolo stimato ~ -3.5

        # preview and thumbnail are regenerated from the deskew
        assert client.get(f"/api/pages/{pid_}/preview").status_code == 200

        # with blocks -> 409 without confirmation, ok with ?confirm=true
        client.put(
            f"/api/pages/{pid_}/annotations",
            json={
                "items": [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[0, 0], [100, 50]],
                        "content": "x",
                        "order_idx": 1,
                    }
                ]
            },
        )
        r = client.post(f"/api/pages/{pid_}/deskew")
        assert r.status_code == 409
        r = client.post(f"/api/pages/{pid_}/deskew?confirm=true")
        assert r.status_code == 200
        blocks = client.get(f"/api/pages/{pid_}/annotations").json()["items"]
        assert blocks == []  # blocks deleted by the confirmation

        # rimozione deskew
        r = client.delete(f"/api/pages/{pid_}/deskew")
        assert r.status_code == 200
        assert r.json()["deskewed"] is False


def test_align_levels(tmp_path: Path, monkeypatch):
    # The test checks the HTTP contract, it must not load the preprocessor.
    from app.services import monkey_preprocess

    monkeypatch.setattr(monkey_preprocess, "preprocess", lambda image, timeout=600.0: image)
    pid = _setup(tmp_path / "al")
    with TestClient(app) as client:
        page = client.get(f"/api/projects/{pid}/pages").json()["items"][0]
        pid_ = page["id"]

        # invalid level -> 422
        assert client.post(f"/api/pages/{pid_}/align", json={"level": "max"}).status_code == 422

        # high on an empty page -> applied
        r = client.post(f"/api/pages/{pid_}/align", json={"level": "high", "strength": 1.0})
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["applied"] is True
        assert body["level"] == "high"
        # preview regenerated from the dewarp
        assert client.get(f"/api/pages/{pid_}/preview").status_code == 200

        # basic (rotation only) always applicable
        r = client.post(f"/api/pages/{pid_}/align", json={"level": "basic"})
        assert r.status_code == 200 and r.json()["applied"] is True

        # with blocks -> 409, with confirm -> ok
        client.put(
            f"/api/pages/{pid_}/annotations",
            json={
                "items": [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[0, 0], [100, 50]],
                        "content": "x",
                        "order_idx": 1,
                    }
                ]
            },
        )
        assert client.post(f"/api/pages/{pid_}/align", json={"level": "medium"}).status_code == 409
        assert (
            client.post(
                f"/api/pages/{pid_}/align?confirm=true", json={"level": "medium"}
            ).status_code
            == 200
        )

        # the reset protects annotated work like the other transformations
        client.put(
            f"/api/pages/{pid_}/annotations",
            json={
                "items": [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[0, 0], [100, 50]],
                        "content": "x",
                        "order_idx": 1,
                    }
                ]
            },
        )
        assert client.delete(f"/api/pages/{pid_}/deskew").status_code == 409
        assert client.delete(f"/api/pages/{pid_}/deskew?confirm=true").status_code == 200
        assert client.get(f"/api/pages/{pid_}/annotations").json()["items"] == []


def test_dewarp_levels_never_use_unsafe_fallback(monkeypatch):
    """Without the preprocessor, medium/high must be identical to the deskew."""
    from app.services import monkey_preprocess

    image = Image.new("RGB", (480, 640), "white")
    draw = ImageDraw.Draw(image)
    draw.rectangle((30, 40, 450, 600), outline="black", width=4)
    expected, expected_angle = deskew(image)
    monkeypatch.setattr(monkey_preprocess, "preprocess", lambda image, timeout=600.0: None)

    for level in ("medium", "high"):
        actual, angle = dewarp.align_page(image, level=level)
        assert actual.size == image.size
        assert angle == expected_angle
        assert actual.tobytes() == expected.tobytes()


def test_align_does_not_deskew_around_the_official_preprocessor(monkeypatch):
    """`core_runner.py` passes the original to the `Preprocessor` and the rectification includes
    the rotation: a deskew before or after would be extra geometry."""
    from app.services import monkey_preprocess

    seen: dict = {}
    rectified = Image.new("RGB", (480, 640), "green")

    def fake(image, timeout=600.0):
        seen["input"] = image.tobytes()
        return rectified

    monkeypatch.setattr(monkey_preprocess, "preprocess", fake)
    source = Image.new("RGB", (480, 640), "white")
    ImageDraw.Draw(source).rectangle((30, 40, 450, 600), outline="black", width=4)

    out, angle = dewarp.align_page(source, level="medium")

    assert seen["input"] == source.tobytes()  # original, not the deskew
    assert angle == 0.0
    assert out.tobytes() == rectified.tobytes()


def test_only_the_official_rectifier_is_offered(monkeypatch):
    """The surrogates (UVDoc, DocScanner) are gone: asking for them is an error, not a silent
    fallback to another engine."""
    for engine in ("uvdoc", "docscanner"):
        result = dewarp.run_transform(Image.new("RGB", (200, 300), "white"), engine)
        assert result.actual_engine == "none"
        assert result.error == "transform_engine_invalid"


def test_manual_rectifiers_preserve_canvas_and_validate_geometry():
    image = Image.new("RGB", (400, 600), "white")
    ImageDraw.Draw(image).rectangle((30, 40, 370, 560), outline="black", width=5)
    perspective = perspective_rectify(
        image,
        [[30, 40], [370, 40], [370, 560], [30, 560]],
    )
    assert perspective.size == image.size
    identity = [
        [[0.0, 0.0], [0.5, 0.0], [1.0, 0.0]],
        [[0.0, 0.5], [0.5, 0.5], [1.0, 0.5]],
        [[0.0, 1.0], [0.5, 1.0], [1.0, 1.0]],
    ]
    assert mesh_rectify(image, identity).size == image.size


def test_transform_candidate_accept_is_lossless_and_protected(tmp_path: Path):
    project_id = _setup(tmp_path / "candidate")
    with TestClient(app) as client:
        page = client.get(f"/api/projects/{project_id}/pages").json()["items"][0]
        page_id = page["id"]
        client.put(
            f"/api/pages/{page_id}/annotations",
            json={
                "items": [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[0, 0], [100, 50]],
                        "content": "x",
                        "order_idx": 1,
                    }
                ]
            },
        )
        response = client.post(
            f"/api/pages/{page_id}/transform/candidate",
            json={
                "engine": "perspective",
                "perspective_points": [[20, 20], [1079, 20], [1079, 1479], [20, 1479]],
            },
        )
        assert response.status_code == 200, response.text
        assert response.json()["candidate"]["actual_engine"] == "perspective"
        # The proposal does not touch the annotated work.
        assert len(client.get(f"/api/pages/{page_id}/annotations").json()["items"]) == 1
        assert client.post(f"/api/pages/{page_id}/transform/accept").status_code == 409
        accepted = client.post(f"/api/pages/{page_id}/transform/accept?confirm=true")
        assert accepted.status_code == 200, accepted.text
        assert client.get(f"/api/pages/{page_id}/annotations").json()["items"] == []
        with Image.open(pagesvc.deskew_path(page_id)) as transformed:
            assert transformed.format == "PNG"
            assert transformed.size == (page["width"], page["height"])


def test_prefill_source_reuses_the_accepted_transform(tmp_path: Path):
    project_id = _setup(tmp_path / "prefill-master")
    with TestClient(app) as client:
        page = client.get(f"/api/projects/{project_id}/pages").json()["items"][0]
    active = Image.new("RGB", (page["width"], page["height"]), "red")
    path = pagesvc.deskew_path(page["id"])
    path.parent.mkdir(parents=True, exist_ok=True)
    active.save(path, "PNG")
    pagesvc.mark_transform(page["id"], "mesh", active.size)
    with connect() as conn:
        row = conn.execute("SELECT * FROM pages WHERE id=?", (page["id"],)).fetchone()
    image, angle = pagesvc.maybe_auto_deskew(row)
    assert angle == 0.0
    assert image.getpixel((10, 10)) == (255, 0, 0)


def test_monkeyocr_engine_uses_the_official_preprocessor(monkeypatch):
    """`monkeyocr` is the stage `parsing/core_runner.py` runs before parsing: the page goes to
    the `Preprocessor` as it is, without a deskew of ours."""
    from app.services import monkey_preprocess

    seen: dict = {}
    rectified = Image.new("RGB", (1200, 1600), "green")

    def fake_preprocess(image, timeout=600.0):
        seen["size"] = image.size
        return rectified

    monkeypatch.setattr(monkey_preprocess, "preprocess", fake_preprocess)

    source = Image.new("RGB", (1200, 1600), "white")
    result = dewarp.run_transform(source, "monkeyocr")

    assert seen["size"] == (1200, 1600)  # no rescaling before the model
    assert result.actual_engine == "monkeyocr"
    assert result.error is None
    assert result.image.getpixel((10, 10)) == (0, 128, 0)


def test_monkeyocr_engine_falls_back_to_deskew_when_unavailable(monkeypatch):
    """The preprocessor is optional: when the environment is not there, the page stays usable
    with the deskew alone instead of making the transformation fail."""
    from app.services import monkey_preprocess

    monkeypatch.setattr(monkey_preprocess, "preprocess", lambda image, timeout=600.0: None)
    monkeypatch.setattr(
        monkey_preprocess, "last_error", lambda: "monkeyocr_preprocessor_unavailable"
    )

    result = dewarp.run_transform(Image.new("RGB", (800, 1000), "white"), "monkeyocr")

    assert result.requested_engine == "monkeyocr"
    assert result.actual_engine == "deskew"
    assert result.error == "monkeyocr_preprocessor_unavailable"
    assert "neural_fallback_deskew" in result.warnings


def test_a_missing_source_says_which_file_is_missing(tmp_path: Path):
    """Page paths are absolute in the database: renaming the project's folder invalidates them
    all together. A bare "source file not present" forced people to query the database to
    understand it."""
    from app.services import pages as pagesvc
    from fastapi import HTTPException

    project_id = _setup(tmp_path / "sorgente-mancante")
    with TestClient(app) as client:
        page = client.get(f"/api/projects/{project_id}/pages").json()["items"][0]
    missing = str(tmp_path / "spostato" / "altrove.tif")
    with connect() as conn:
        conn.execute("UPDATE pages SET abs_path=? WHERE id=?", (missing, page["id"]))
        conn.commit()
        row = conn.execute("SELECT * FROM pages WHERE id=?", (page["id"],)).fetchone()

    error = pagesvc.source_missing(row)

    assert isinstance(error, HTTPException)
    assert error.status_code == 404
    assert missing in error.detail

    with pytest.raises(HTTPException) as raised:
        pagesvc.maybe_auto_deskew(row)
    assert missing in raised.value.detail


def test_prefill_does_not_rotate_a_page_under_existing_blocks(tmp_path: Path, monkeypatch):
    # R9: the deskew endpoint asks before rotating under blocks; prefill must not skip that.
    from app.services import ocr as ocrmod

    class _Engine:
        name, available = "rapidocr", True

        def detect(self, image):
            return [{"bbox": [10.0, 20.0, 300.0, 60.0], "text": "x", "score": 0.9}]

    monkeypatch.setattr(ocrmod, "OcrEngine", _Engine)
    pid = _setup(tmp_path / "pf")
    with TestClient(app) as client:
        page = client.get(f"/api/projects/{pid}/pages").json()["items"][0]["id"]
        client.put(
            f"/api/pages/{page}/annotations",
            json={
                "items": [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[0, 0], [100, 50]],
                        "content": "x",
                        "order_idx": 1,
                    }
                ]
            },
        )
        r = client.post(f"/api/projects/{pid}/prelabel", json={"page_ids": [page], "mode": "merge"})
        assert r.status_code == 200, r.text
        assert abs(r.json()["results"][0]["deskew_angle"]) < 0.05
        r = client.post(
            f"/api/projects/{pid}/prelabel",
            json={"page_ids": [page], "mode": "replace_all", "confirm": True},
        )
        assert abs(r.json()["results"][0]["deskew_angle"]) >= 0.05


def test_cpu_transforms_run_concurrently_without_global_lock(monkeypatch):
    """CPU transforms (`mesh`, `perspective`, `deskew`) must not serialize behind a global lock."""
    import threading
    from concurrent.futures import ThreadPoolExecutor

    from app.services import images as imagesvc

    assert not hasattr(dewarp, "_transform_lock")

    barrier = threading.Barrier(2, timeout=5.0)
    real_mesh = imagesvc.mesh_rectify

    def barrier_mesh(image, grid):
        barrier.wait()
        return real_mesh(image, grid)

    monkeypatch.setattr(imagesvc, "mesh_rectify", barrier_mesh)

    identity = [
        [[0.0, 0.0], [0.5, 0.0], [1.0, 0.0]],
        [[0.0, 0.5], [0.5, 0.5], [1.0, 0.5]],
        [[0.0, 1.0], [0.5, 1.0], [1.0, 1.0]],
    ]
    img = Image.new("RGB", (120, 160), "white")

    with ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(dewarp.run_transform, img, "mesh", mesh_grid=identity)
        f2 = pool.submit(dewarp.run_transform, img, "mesh", mesh_grid=identity)
        r1, r2 = f1.result(timeout=5.0), f2.result(timeout=5.0)

    assert r1.actual_engine == "mesh"
    assert r2.actual_engine == "mesh"


def test_manual_transforms_do_not_block_during_slow_neural_run(monkeypatch):
    """A blocked `monkeyocr` subprocess must not stall concurrent `mesh` or `deskew` calls."""
    import threading

    from app.services import monkey_preprocess

    started = threading.Event()
    release = threading.Event()
    neural_done = threading.Event()
    rectified = Image.new("RGB", (120, 160), "green")

    def slow_neural(image, timeout=600.0):
        started.set()
        assert release.wait(timeout=5.0)
        return monkey_preprocess.PreprocessResult(image=rectified, error=None)

    monkeypatch.setattr(monkey_preprocess, "preprocess_with_result", slow_neural)

    source = Image.new("RGB", (120, 160), "white")
    neural_holder: dict = {}

    def run_neural():
        try:
            neural_holder["result"] = dewarp.run_transform(source, "monkeyocr")
        finally:
            neural_done.set()

    worker = threading.Thread(target=run_neural)
    worker.start()
    try:
        assert started.wait(timeout=5.0)

        identity = [
            [[0.0, 0.0], [0.5, 0.0], [1.0, 0.0]],
            [[0.0, 0.5], [0.5, 0.5], [1.0, 0.5]],
            [[0.0, 1.0], [0.5, 1.0], [1.0, 1.0]],
        ]
        mesh_res = dewarp.run_transform(source, "mesh", mesh_grid=identity)
        deskew_res = dewarp.run_transform(source, "deskew")
        basic_res = dewarp.align_page_result(source, level="basic")

        assert not neural_done.is_set()
        assert mesh_res.actual_engine == "mesh"
        assert deskew_res.actual_engine == "deskew"
        assert basic_res.actual_engine == "deskew"
    finally:
        release.set()
        worker.join(timeout=5.0)

    assert neural_holder["result"].actual_engine == "monkeyocr"
    assert neural_holder["result"].image.getpixel((5, 5)) == (0, 128, 0)


def test_concurrent_align_and_transform_isolate_per_request_diagnostics(monkeypatch):
    """Overlapping `align_page_result` and `run_transform` calls never mix outcomes."""
    import threading
    from concurrent.futures import ThreadPoolExecutor

    from app.services import monkey_preprocess

    barrier = threading.Barrier(3, timeout=5.0)

    def fake_preprocess_with_result(image, timeout=600.0):
        tag = image.getpixel((0, 0))[0]
        barrier.wait()
        if tag == 10:
            return monkey_preprocess.PreprocessResult(
                image=Image.new("RGB", image.size, (10, 200, 10)), error=None
            )
        if tag == 20:
            return monkey_preprocess.PreprocessResult(image=None, error="oom_align_medium")
        return monkey_preprocess.PreprocessResult(image=None, error="timeout_transform_neural")

    monkeypatch.setattr(monkey_preprocess, "preprocess_with_result", fake_preprocess_with_result)

    img_ok = Image.new("RGB", (80, 80), (10, 10, 10))
    img_err_align = Image.new("RGB", (80, 80), (20, 20, 20))
    img_err_transform = Image.new("RGB", (80, 80), (30, 30, 30))
    img_invalid = Image.new("RGB", (80, 80), (40, 40, 40))

    with ThreadPoolExecutor(max_workers=4) as pool:
        f_ok = pool.submit(dewarp.align_page_result, img_ok, "high")
        f_align_err = pool.submit(dewarp.align_page_result, img_err_align, "medium")
        f_tr_err = pool.submit(dewarp.run_transform, img_err_transform, "monkeyocr")
        f_invalid = pool.submit(
            dewarp.run_transform, img_invalid, "perspective", perspective_points=[]
        )

        res_ok = f_ok.result(timeout=5.0)
        res_align_err = f_align_err.result(timeout=5.0)
        res_tr_err = f_tr_err.result(timeout=5.0)
        res_invalid = f_invalid.result(timeout=5.0)

    assert res_ok.actual_engine == "monkeyocr"
    assert res_ok.error is None
    assert res_ok.diagnostics["requested_level"] == "high"
    assert "device" in res_ok.diagnostics
    assert "monkeyocr_error" not in res_ok.diagnostics

    assert res_align_err.actual_engine == "deskew"
    assert res_align_err.error == "oom_align_medium"
    assert res_align_err.diagnostics["requested_level"] == "medium"
    assert res_align_err.diagnostics["monkeyocr_error"] == "oom_align_medium"
    assert res_align_err.diagnostics["fallback"] == "deskew"

    assert res_tr_err.actual_engine == "deskew"
    assert res_tr_err.error == "timeout_transform_neural"
    assert res_tr_err.warnings == ["neural_fallback_deskew"]
    assert res_tr_err.diagnostics["requested_engine"] == "monkeyocr"
    assert res_tr_err.diagnostics["monkeyocr_error"] == "timeout_transform_neural"
    assert res_tr_err.diagnostics["fallback"] == "deskew"

    assert res_invalid.actual_engine == "none"
    assert res_invalid.error == "perspective_requires_four_points"
    assert res_invalid.diagnostics["requested_engine"] == "perspective"
    assert res_invalid.diagnostics["perspective_error"] == "perspective_requires_four_points"


def test_monkey_preprocess_bounds_subprocess_concurrency_and_releases_on_error(monkeypatch):
    """The neural semaphore bounds concurrent subprocesses and never leaks permits on failure."""
    import subprocess
    import threading
    import time
    from concurrent.futures import ThreadPoolExecutor

    from app.services import monkey_preprocess

    assert monkey_preprocess._parse_concurrency(None) == 1  # noqa: SLF001
    assert monkey_preprocess._parse_concurrency("") == 1  # noqa: SLF001
    assert monkey_preprocess._parse_concurrency("0") == 1  # noqa: SLF001
    assert monkey_preprocess._parse_concurrency("-3") == 1  # noqa: SLF001
    assert monkey_preprocess._parse_concurrency("invalid") == 1  # noqa: SLF001
    assert monkey_preprocess._parse_concurrency("2") == 2  # noqa: SLF001

    monkeypatch.setattr(monkey_preprocess, "available", lambda: True)
    monkeypatch.setattr(monkey_preprocess, "python_bin", lambda: Path("/usr/bin/python3"))
    monkeypatch.setattr(monkey_preprocess, "_preprocess_semaphore", threading.BoundedSemaphore(1))

    lock = threading.Lock()
    active = 0
    peak_active = 0

    def fake_run(cmd, capture_output, text, timeout):
        nonlocal active, peak_active
        src = Path(cmd[-2])
        dst = Path(cmd[-1])
        with Image.open(src) as loaded:
            tag = loaded.getpixel((0, 0))[0]
        with lock:
            active += 1
            peak_active = max(peak_active, active)
        try:
            time.sleep(0.05)
            if tag == 1:
                raise subprocess.TimeoutExpired(cmd=cmd, timeout=timeout)
            if tag == 2:
                raise RuntimeError("boom")
            Image.new("RGB", (32, 32), (tag, 128, 64)).save(dst, format="PNG")
            return subprocess.CompletedProcess(cmd, 0, stdout="__PREPROCESS_DONE__\n", stderr="")
        finally:
            with lock:
                active -= 1

    monkeypatch.setattr(subprocess, "run", fake_run)

    img_timeout = Image.new("RGB", (32, 32), (1, 0, 0))
    img_boom = Image.new("RGB", (32, 32), (2, 0, 0))
    img_ok = Image.new("RGB", (32, 32), (3, 0, 0))

    with ThreadPoolExecutor(max_workers=3) as pool:
        f_timeout = pool.submit(monkey_preprocess.preprocess_with_result, img_timeout, 1.0)
        f_boom = pool.submit(monkey_preprocess.preprocess_with_result, img_boom, 1.0)
        f_ok = pool.submit(monkey_preprocess.preprocess_with_result, img_ok, 1.0)
        r_timeout = f_timeout.result(timeout=5.0)
        r_boom = f_boom.result(timeout=5.0)
        r_ok = f_ok.result(timeout=5.0)

    assert peak_active == 1
    assert r_timeout.image is None and r_timeout.error == "monkeyocr_preprocessor_timeout"
    assert r_boom.image is None and r_boom.error == "RuntimeError: boom"
    assert r_ok.image is not None and r_ok.error is None
    assert r_ok.image.getpixel((0, 0)) == (3, 128, 64)

    # Permit must be released after timeout/exception so a follow-up call succeeds.
    followup = monkey_preprocess.preprocess_with_result(Image.new("RGB", (32, 32), (4, 0, 0)), 1.0)
    assert followup.image is not None and followup.error is None
    assert followup.image.getpixel((0, 0)) == (4, 128, 64)


@pytest.mark.parametrize(
    "call",
    [
        lambda c, pid: c.post(f"/api/pages/{pid}/deskew?confirm=true"),
        lambda c, pid: c.post(f"/api/pages/{pid}/align?confirm=true", json={"level": "basic"}),
    ],
)
def test_a_transform_that_changes_nothing_keeps_the_blocks(tmp_path: Path, call):
    archive = tmp_path / "straight"
    archive.mkdir(parents=True)
    Image.new("RGB", (900, 1300), "white").save(archive / "p.png")
    with TestClient(app) as client:
        project = client.post(
            "/api/projects", json={"name": "ST", "archive_dir": str(archive)}
        ).json()["id"]
        client.post(f"/api/projects/{project}/scan")
        page = client.get(f"/api/projects/{project}/pages").json()["items"][0]["id"]
        client.put(
            f"/api/pages/{page}/annotations",
            json={
                "items": [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[0, 0], [100, 50]],
                        "content": "x",
                        "order_idx": 1,
                    }
                ]
            },
        )
        r = call(client, page)
        assert r.status_code == 200, r.text
        assert len(client.get(f"/api/pages/{page}/annotations").json()["items"]) == 1


def test_tiles_are_revalidated_after_a_transform(tmp_path: Path):
    """Tile URLs carry no transform revision, so a deskew must not leave stale tiles
    in the browser, and authenticated page images must stay out of shared caches."""
    pid = _setup(tmp_path / "tile")
    with TestClient(app) as client:
        page = client.get(f"/api/projects/{pid}/pages").json()["items"][0]
        r = client.get(f"/api/pages/{page['id']}/tile/0/0/0")
        assert r.status_code == 200, r.text
        cache = r.headers["cache-control"]
        assert "public" not in cache and "immutable" not in cache
        assert "private" in cache and "no-cache" in cache


def test_rotate_page_swaps_dimensions_guards_blocks_and_restores_on_reset(tmp_path: Path):
    """POST /api/pages/{id}/rotate saves a lossless PNG master, swaps width/height on 90/270,
    enforces the HTTP 409 block guard, keeps _has_invalid_transform False, and DELETE /deskew
    restores original dimensions without mutating the original scan file."""
    archive = tmp_path / "rot"
    archive.mkdir(parents=True)
    # Asymmetric 200x400 image with a red top-left corner so we can verify orientation.
    src_path = archive / "p.png"
    img = Image.new("RGB", (200, 400), "white")
    for x in range(20):
        for y in range(20):
            img.putpixel((x, y), (255, 0, 0))
    img.save(src_path)
    original_bytes = src_path.read_bytes()

    with TestClient(app) as client:
        project_id = client.post(
            "/api/projects", json={"name": "ROT", "archive_dir": str(archive)}
        ).json()["id"]
        client.post(f"/api/projects/{project_id}/scan")
        page = client.get(f"/api/projects/{project_id}/pages").json()["items"][0]
        page_id = page["id"]
        assert (page["width"], page["height"]) == (200, 400)

        # Invalid angle -> 422
        assert client.post(f"/api/pages/{page_id}/rotate", json={"angle": 45}).status_code == 422

        # Rotate 90° CW -> dimensions swap to (400, 200), top-left red moves to top-right
        r = client.post(f"/api/pages/{page_id}/rotate", json={"angle": 90})
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["rotated"] is True
        assert body["angle"] == 90
        assert (body["width"], body["height"]) == (400, 200)
        assert body["active"]["actual_engine"] == "rotate"
        assert body["active"]["original_size"] == [200, 400]

        with Image.open(pagesvc.deskew_path(page_id)) as master:
            assert master.format == "PNG"
            assert master.size == (400, 200)
            assert master.getpixel((395, 5)) == (255, 0, 0)

        # Original scan file on disk is untouched
        assert src_path.read_bytes() == original_bytes

        # DB row updated and _has_invalid_transform stays False
        updated_page = client.get(f"/api/projects/{project_id}/pages").json()["items"][0]
        assert (updated_page["width"], updated_page["height"]) == (400, 200)
        with connect() as conn:
            row = conn.execute("SELECT * FROM pages WHERE id=?", (page_id,)).fetchone()
        assert pagesvc._has_invalid_transform(row) is False  # noqa: SLF001
        assert client.get(f"/api/pages/{page_id}/preview").status_code == 200
        assert client.get(f"/api/pages/{page_id}/thumbnail").status_code == 200

        # Add a block -> rotate requires ?confirm=true (HTTP 409)
        client.put(
            f"/api/pages/{page_id}/annotations",
            json={
                "items": [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[0, 0], [50, 50]],
                        "content": "x",
                        "order_idx": 1,
                    }
                ]
            },
        )
        assert client.post(f"/api/pages/{page_id}/rotate", json={"angle": 180}).status_code == 409
        assert len(client.get(f"/api/pages/{page_id}/annotations").json()["items"]) == 1

        # Confirming 180° rotation deletes blocks and keeps (400, 200)
        r180 = client.post(f"/api/pages/{page_id}/rotate?confirm=true", json={"angle": 180})
        assert r180.status_code == 200, r180.text
        assert (r180.json()["width"], r180.json()["height"]) == (400, 200)
        assert r180.json()["active"]["original_size"] == [200, 400]
        assert client.get(f"/api/pages/{page_id}/annotations").json()["items"] == []

        # Rotate 270° (90° CCW) swaps back to (200, 400)
        r270 = client.post(f"/api/pages/{page_id}/rotate", json={"angle": 270})
        assert r270.status_code == 200, r270.text
        assert (r270.json()["width"], r270.json()["height"]) == (200, 400)

        # Rotate 90° CW again so width/height are swapped, then reset restores (200, 400)
        assert client.post(f"/api/pages/{page_id}/rotate", json={"angle": 90}).status_code == 200
        assert client.get(f"/api/projects/{project_id}/pages").json()["items"][0]["width"] == 400

        reset = client.delete(f"/api/pages/{page_id}/deskew")
        assert reset.status_code == 200, reset.text
        assert reset.json()["reset"] is True
        assert (reset.json()["width"], reset.json()["height"]) == (200, 400)
        restored = client.get(f"/api/projects/{project_id}/pages").json()["items"][0]
        assert (restored["width"], restored["height"]) == (200, 400)
        assert pagesvc.deskew_path(page_id).exists() is False


def test_accept_candidate_after_90_degree_rotation_restores_original_dimensions(tmp_path: Path):
    """Generating and accepting a candidate after a 90° rotation must succeed and sync DB dimensions."""
    pid = _setup(tmp_path / "rot-cand")
    with TestClient(app) as client:
        page = client.get(f"/api/projects/{pid}/pages").json()["items"][0]
        page_id = page["id"]
        orig_w, orig_h = page["width"], page["height"]

        assert client.post(f"/api/pages/{page_id}/rotate", json={"angle": 90}).status_code == 200
        swapped = client.get(f"/api/projects/{pid}/pages").json()["items"][0]
        assert (swapped["width"], swapped["height"]) == (orig_h, orig_w)

        cand = client.post(f"/api/pages/{page_id}/transform/candidate", json={"engine": "deskew"})
        assert cand.status_code == 200, cand.text
        acc = client.post(f"/api/pages/{page_id}/transform/accept")
        assert acc.status_code == 200, acc.text
        assert (acc.json()["width"], acc.json()["height"]) == (orig_w, orig_h)
        after = client.get(f"/api/projects/{pid}/pages").json()["items"][0]
        assert (after["width"], after["height"]) == (orig_w, orig_h)
