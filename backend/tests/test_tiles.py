"""Tests for synchronized on-demand tile generation and decoded-source reuse."""

from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path

import pytest
from app import config
from app.adapters import pages as pagestore
from app.api import pages as pages_api
from app.errors import AppError
from app.main import app
from app.services import pages as pagesvc
from fastapi.testclient import TestClient
from PIL import Image


def _make_page_dict(page_id: int, img_path: Path, width: int, height: int) -> dict:
    return {
        "id": page_id,
        "abs_path": str(img_path),
        "source_kind": "image",
        "pdf_page": None,
        "width": width,
        "height": height,
        "meta_json": None,
    }


def _clear_decoded_cache() -> None:
    with pagesvc._decoded_lock:
        pagesvc._decoded.clear()
        pagesvc._decoding.clear()


@pytest.mark.parametrize("level", [0, 1])
def test_concurrent_cold_burst_builds_level_once_and_reuses_decoded_source(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, level: int
) -> None:
    """A 12-tile concurrent cold burst calls _decoded_source once, writes _level.jpg once,
    skips resize on level 0 for an RGB source, and evicts per-level locks afterwards."""
    monkeypatch.setattr(config, "ROOT_DIR", tmp_path / "root")
    _clear_decoded_cache()

    src_path = tmp_path / f"scan_z{level}.png"
    # 3072x4096 gives 6x8 tiles at level 0 and 3x4 = 12 tiles at level 1.
    Image.new("RGB", (3072, 4096), color=(180, 190, 200)).save(src_path, format="PNG")
    page = _make_page_dict(100 + level, src_path, 3072, 4096)

    orig_decoded = pagesvc._decoded_source
    orig_load = pagesvc._load_source_image
    orig_resize = Image.Image.resize
    orig_save_atomic = getattr(pagesvc, "_save_jpeg_atomic", None)

    counts = {"decoded": 0, "load": 0, "resize": 0, "level_writes": 0}
    counts_lock = threading.Lock()

    def spy_decoded(p):
        with counts_lock:
            counts["decoded"] += 1
        return orig_decoded(p)

    def spy_load(*args, **kwargs):
        with counts_lock:
            counts["load"] += 1
        return orig_load(*args, **kwargs)

    def spy_resize(self, *args, **kwargs):
        with counts_lock:
            counts["resize"] += 1
        return orig_resize(self, *args, **kwargs)

    monkeypatch.setattr(pagesvc, "_decoded_source", spy_decoded)
    monkeypatch.setattr(pagesvc, "_load_source_image", spy_load)
    monkeypatch.setattr(Image.Image, "resize", spy_resize)

    if orig_save_atomic is not None:

        def spy_save_atomic(image: Image.Image, target: Path) -> None:
            if target.name == "_level.jpg":
                with counts_lock:
                    counts["level_writes"] += 1
            return orig_save_atomic(image, target)

        monkeypatch.setattr(pagesvc, "_save_jpeg_atomic", spy_save_atomic)
    else:
        orig_img_save = Image.Image.save

        def spy_img_save(self, fp, *args, **kwargs):
            if isinstance(fp, (str, Path)) and Path(fp).name == "_level.jpg":
                with counts_lock:
                    counts["level_writes"] += 1
            return orig_img_save(self, fp, *args, **kwargs)

        monkeypatch.setattr(Image.Image, "save", spy_img_save)

    coords = [(x, y) for y in range(4) for x in range(3)]  # 12 tiles
    barrier = threading.Barrier(len(coords))

    def worker(x: int, y: int) -> Path:
        barrier.wait()
        return pagesvc.ensure_tile(page, level, x, y)

    with ThreadPoolExecutor(max_workers=len(coords)) as pool:
        results = list(pool.map(lambda xy: worker(*xy), coords))

    assert len(results) == 12
    for tile_file in results:
        assert tile_file.exists()
        with Image.open(tile_file) as im:
            im.load()
            assert im.size == (pagesvc.TILE_SIZE, pagesvc.TILE_SIZE)

    assert counts["load"] == 0
    assert counts["decoded"] == 1
    assert counts["level_writes"] == 1
    if level == 0:
        assert counts["resize"] == 0
    else:
        assert counts["resize"] == 1

    # Per-level lock table must be evicted once in-flight workers finish.
    assert getattr(pagesvc, "_tile_level_locks", None) == {}


def test_warm_level_skips_source_open_and_enforces_bounds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When _level.jpg already exists, uncached tiles perform 0 source opens and still
    return 404 tile_out_image for out-of-bounds coordinates."""
    monkeypatch.setattr(config, "ROOT_DIR", tmp_path / "root")
    _clear_decoded_cache()

    src_path = tmp_path / "warm.png"
    Image.new("RGB", (1024, 1024), color=(100, 120, 140)).save(src_path, format="PNG")
    page = _make_page_dict(201, src_path, 1024, 1024)

    # Prime _level.jpg via (0, 0) tile.
    first_tile = pagesvc.ensure_tile(page, 0, 0, 0)
    assert first_tile.exists()
    assert pagesvc._level_path(201, 0).exists()

    def forbid_source(*args, **kwargs):
        raise AssertionError("warm level must not open source image")

    monkeypatch.setattr(pagesvc, "_decoded_source", forbid_source)
    monkeypatch.setattr(pagesvc, "_load_source_image", forbid_source)

    # Uncached in-bounds tile succeeds without touching source.
    second_tile = pagesvc.ensure_tile(page, 0, 1, 1)
    assert second_tile.exists()
    with Image.open(second_tile) as im:
        im.load()
        assert im.size == (512, 512)

    # Out-of-bounds coordinates still raise 404 tile_out_image.
    with pytest.raises(AppError) as exc_info:
        pagesvc.ensure_tile(page, 0, 2, 0)
    assert exc_info.value.status_code == 404
    assert exc_info.value.code == "tile_out_image"


def test_staggered_concurrency_stress_has_zero_corrupt_reads_or_orphan_temps(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Staggered concurrent tile requests produce 0 PIL decode errors and leave no
    orphaned temporary files in the tile directory."""
    monkeypatch.setattr(config, "ROOT_DIR", tmp_path / "root")
    _clear_decoded_cache()

    src_path = tmp_path / "stress.png"
    Image.new("RGB", (2048, 2048), color=(80, 90, 100)).save(src_path, format="PNG")
    page = _make_page_dict(301, src_path, 2048, 2048)

    # 16 unique tiles requested twice each with slight staggering to exercise both
    # cold-level contention and warm-level / same-tile concurrent writers.
    tasks = [
        (x, y, idx) for idx, (x, y) in enumerate([(x, y) for y in range(4) for x in range(4)] * 2)
    ]

    def worker(x: int, y: int, idx: int) -> tuple[int, int]:
        if idx % 3 == 1:
            time.sleep(0.002)
        elif idx % 3 == 2:
            time.sleep(0.005)
        path = pagesvc.ensure_tile(page, 0, x, y)
        with Image.open(path) as im:
            im.load()
            return im.size

    with ThreadPoolExecutor(max_workers=16) as pool:
        sizes = list(pool.map(lambda t: worker(*t), tasks))

    assert len(sizes) == 32
    assert all(sz == (512, 512) for sz in sizes)

    level_dir = pagesvc._level_path(301, 0).parent
    files = sorted(p.name for p in level_dir.iterdir())
    assert all(name.endswith(".jpg") and not name.startswith(".") for name in files)
    assert "_level.jpg" in files


def test_non_rgb_source_does_not_mutate_shared_decoded_image(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Generating tiles from a grayscale source converts a copy without mutating the
    shared image in _decoded_source."""
    monkeypatch.setattr(config, "ROOT_DIR", tmp_path / "root")
    _clear_decoded_cache()

    src_path = tmp_path / "gray.png"
    Image.new("L", (600, 600), color=128).save(src_path, format="PNG")
    page = _make_page_dict(401, src_path, 600, 600)

    tile = pagesvc.ensure_tile(page, 0, 0, 0)
    assert tile.exists()
    cached = pagesvc._decoded_source(page)
    assert cached is not None
    assert cached.mode == "L"
    assert cached.size == (600, 600)


def test_page_tile_releases_db_connection_before_ensure_tile(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """page_tile must not hold a SQLite connect() context open while ensure_tile runs."""
    archive = tmp_path / "tile_db_conn"
    archive.mkdir(parents=True)
    Image.new("RGB", (600, 600), color=(210, 210, 210)).save(archive / "p.png")

    with TestClient(app) as client:
        project_id = client.post(
            "/api/projects", json={"name": "TileDBConn", "archive_dir": str(archive)}
        ).json()["id"]
        client.post(f"/api/projects/{project_id}/scan")
        page_id = client.get(f"/api/projects/{project_id}/pages").json()["items"][0]["id"]

        active_conns = 0
        conns_during_ensure: list[int] = []

        orig_api_connect = pages_api.connect
        orig_store_connect = pagestore.connect
        orig_ensure_tile = pagesvc.ensure_tile

        @contextmanager
        def tracked_api_connect(*args, **kwargs):
            nonlocal active_conns
            active_conns += 1
            try:
                with orig_api_connect(*args, **kwargs) as conn:
                    yield conn
            finally:
                active_conns -= 1

        @contextmanager
        def tracked_store_connect(*args, **kwargs):
            nonlocal active_conns
            active_conns += 1
            try:
                with orig_store_connect(*args, **kwargs) as conn:
                    yield conn
            finally:
                active_conns -= 1

        def spy_ensure_tile(page, level, x, y):
            conns_during_ensure.append(active_conns)
            return orig_ensure_tile(page, level, x, y)

        monkeypatch.setattr(pages_api, "connect", tracked_api_connect)
        monkeypatch.setattr(pagestore, "connect", tracked_store_connect)
        monkeypatch.setattr(pagesvc, "ensure_tile", spy_ensure_tile)

        resp = client.get(f"/api/pages/{page_id}/tile/0/0/0")
        assert resp.status_code == 200, resp.text
        assert resp.headers["cache-control"] == "private, no-cache"
        assert conns_during_ensure == [0]


def test_atomic_save_cleans_up_temp_file_on_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """If encoding a JPEG fails, no orphaned temporary file is left behind."""
    target = tmp_path / "tiles" / "0_0.jpg"
    img = Image.new("RGB", (64, 64), color=(10, 20, 30))

    def boom(self, *args, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(Image.Image, "save", boom)
    with pytest.raises(OSError, match="disk full"):
        pagesvc._save_jpeg_atomic(img, target)

    assert not target.exists()
    assert list(target.parent.iterdir()) == []


def test_decoded_source_fallback_closes_opened_image(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When _source_file returns None, _decoded_source closes the fallback image handle."""
    src_path = tmp_path / "fallback.png"
    Image.new("RGB", (64, 64), color=(1, 2, 3)).save(src_path, format="PNG")
    page = _make_page_dict(501, src_path, 64, 64)

    closed = False

    class _TrackedImage:
        def __init__(self, inner: Image.Image) -> None:
            self._inner = inner

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            nonlocal closed
            closed = True
            self._inner.close()

        def load(self):
            return self._inner.load()

        def copy(self):
            return self._inner.copy()

    monkeypatch.setattr(pagesvc, "_source_file", lambda _p: None)
    monkeypatch.setattr(
        pagesvc, "_load_source_image", lambda _p: _TrackedImage(Image.open(src_path))
    )

    result = pagesvc._decoded_source(page)
    assert result is not None
    assert closed is True
    assert result.size == (64, 64)
