"""Regression tests for critical backend type contracts fixed alongside the mypy gate."""

from __future__ import annotations

from pathlib import Path

import pytest
from app.adapters import annotations as annotationstore
from app.adapters import runs as runstore
from app.api import blocks as blocks_api
from app.errors import AppError
from app.services import model_adapters
from app.services import pages as pagesvc
from app.services import recognition as recsvc
from PIL import Image


def test_monkeyocrv2_adapter_implements_request_overrides() -> None:
    adapter = model_adapters.MonkeyOCRv2ParsingAdapter()
    assert adapter.request_overrides("layout") == {}
    assert adapter.request_overrides("table") == {}


def test_get_block_raises_404_when_parent_page_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    class _FakeWriter:
        def __enter__(self) -> _FakeWriter:
            return self

        def __exit__(self, *args: object) -> None:
            return None

        def block(self, block_id: int) -> dict[str, int]:
            return {"id": block_id, "page_id": 999}

        def page(self, page_id: int) -> None:
            return None

    monkeypatch.setattr(annotationstore, "writing", lambda: _FakeWriter())

    with pytest.raises(AppError) as exc_info:
        blocks_api.get_block(1, None)  # type: ignore[arg-type]
    assert exc_info.value.status_code == 404


def test_run_import_raises_when_run_missing_on_start(monkeypatch: pytest.MonkeyPatch) -> None:
    failed_calls: list[tuple[int, object, str]] = []

    monkeypatch.setattr(runstore, "start", lambda run_id, started: None)
    monkeypatch.setattr(
        runstore,
        "fail",
        lambda run_id, job_id, *, error, ended: failed_calls.append((run_id, job_id, error)),
    )

    with pytest.raises(RuntimeError, match="recognition run #42 not found"):
        recsvc._run_import(42, model_adapters.MonkeyOCRv2ParsingAdapter(), "model", {}, {}, None)

    assert len(failed_calls) == 1
    assert failed_calls[0][0] == 42
    assert failed_calls[0][1] is None


def test_crop_block_image_and_jpeg_accept_mapping_page(tmp_path: Path) -> None:
    img_path = tmp_path / "sample.png"
    Image.new("RGB", (40, 30), color=(255, 255, 255)).save(img_path)
    page: dict[str, object] = {
        "id": 101,
        "abs_path": str(img_path),
        "source_kind": "image",
        "width": 40,
        "height": 30,
        "meta_json": "{}",
        "pdf_page": None,
    }

    crop = pagesvc.crop_block_image(page, (5, 5, 25, 20))
    assert crop.size == (20, 15)

    jpeg = pagesvc.crop_block_jpeg(page, (5, 5, 25, 20))
    assert jpeg.startswith(b"\xff\xd8")
