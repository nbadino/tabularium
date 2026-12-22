"""Importing a PDF on a clean data root.

The first user to register a PDF finds `thumbs/` missing: `scan.py` saves the page's source PNG
there before confirming it, so the import died with `FileNotFoundError` halfway through the
transaction and the scan registered zero pages without explaining why.
"""
from __future__ import annotations

import conftest  # noqa: F401  (sets TABULARIUM_ROOT before the app's modules)

import pytest
from PIL import Image

from app import config
from app.services import pages as pagesvc


def test_ensure_dirs_creates_the_thumbs_directory(tmp_path, monkeypatch):
    """`ensure_dirs` prepares all the folders the code writes to."""
    monkeypatch.setattr(config, "ROOT_DIR", tmp_path)
    monkeypatch.setattr(config, "DATA_DIR", tmp_path / "projects")
    monkeypatch.setattr(config, "MODELS_DIR", tmp_path / "models")

    assert not (tmp_path / "thumbs").exists()
    config.ensure_dirs()
    assert (tmp_path / "thumbs").is_dir()


def test_pdf_source_png_is_writable_after_ensure_dirs(tmp_path, monkeypatch):
    """The path where `scan.py` saves the PNG must be writable.

    It is not enough for the folder to exist in the abstract: the proof is that the real save,
    with the same helper the import uses, succeeds.
    """
    monkeypatch.setattr(config, "ROOT_DIR", tmp_path)
    monkeypatch.setattr(config, "DATA_DIR", tmp_path / "projects")
    monkeypatch.setattr(config, "MODELS_DIR", tmp_path / "models")
    config.ensure_dirs()

    target = pagesvc.pdf_image_path(1)
    assert target.parent == tmp_path / "thumbs"
    Image.new("RGB", (8, 8), (255, 255, 255)).save(target, format="PNG")
    assert target.is_file()
