"""Tests for searchable PDF table alignment fallback when saved hlines are missing."""

from __future__ import annotations

import re
import zlib

from app.services import searchable_pdf
from PIL import Image, ImageDraw


def _make_uneven_table_image(width: int = 800, height: int = 500) -> tuple[Image.Image, list[int]]:
    """Draw a 4-row, 2-column synthetic table with strongly uneven row positions.

    Three tightly spaced rows sit near the top and the fourth sits far below, so
    uniform division (height / 4 = 125 px) disagrees sharply with the printed rows.
    """
    image = Image.new("L", (width, height), 255)
    draw = ImageDraw.Draw(image)
    row_tops = [20, 70, 120, 360]
    row_height = 24
    col_xs = [(40, 220), (480, 660)]
    for y_top in row_tops:
        for x0, x1 in col_xs:
            # Draw several glyph-sized bars so table_detect picks up clear baselines.
            x = x0
            while x + 10 <= x1:
                draw.rectangle([x, y_top, x + 8, y_top + row_height], fill=0)
                x += 16
    return image.convert("RGB"), row_tops


def _grid_without_hlines() -> dict:
    return {
        "rows": 4,
        "cols": 2,
        "cells": [
            {"r": 0, "c": 0, "text": "Header A"},
            {"r": 0, "c": 1, "text": "Header B"},
            {"r": 1, "c": 0, "text": "Row 1 A"},
            {"r": 1, "c": 1, "text": "Row 1 B"},
            {"r": 2, "c": 0, "text": "Row 2 A"},
            {"r": 2, "c": 1, "text": "Row 2 B"},
            {"r": 3, "c": 0, "text": "Row 3 A"},
            {"r": 3, "c": 1, "text": "Row 3 B"},
        ],
    }


def _extract_pdf_text_y(pdf_bytes: bytes) -> dict[str, float]:
    """Return mapping of decoded invisible text -> PDF y coordinate from `Tm` operators."""
    positions: dict[str, float] = {}
    for match in re.finditer(rb"stream\n(.*?)\nendstream", pdf_bytes, re.DOTALL):
        try:
            content = zlib.decompress(match.group(1)).decode("ascii")
        except (zlib.error, UnicodeDecodeError):
            continue
        if "BT 3 Tr" not in content:
            continue
        for tm in re.finditer(
            r"[-0-9.]+ 0 0 [-0-9.]+ [-0-9.]+ ([-0-9.]+) Tm <([0-9A-F]+)> Tj",
            content,
        ):
            y_pt = float(tm.group(1))
            text = bytes.fromhex(tm.group(2)).decode("utf-16-be")
            positions[text] = y_pt
    return positions


def test_table_lines_follow_detected_rows_when_hlines_missing():
    image, row_tops = _make_uneven_table_image()
    grid = _grid_without_hlines()
    block = {
        "id": 1,
        "label": "Table",
        "content": "",
        "points": [[0, 0], [image.width, image.height]],
    }

    lines = searchable_pdf.block_lines(block, grid, (image.width, image.height), image=image)
    by_text = {line.text.strip(): line for line in lines}

    row_height = 24
    labels = ["Header A", "Row 1 A", "Row 2 A", "Row 3 A"]
    for label, y_top in zip(labels, row_tops):
        line = by_text[label]
        y_mid = y_top + row_height / 2
        assert line.y0 <= y_mid <= line.y1

    # Uniform spacing puts row 1 at [125, 250] and row 2 at [250, 375].
    # Detected row 1 stays near [56, 106], far from uniform spacing.
    row1 = by_text["Row 1 A"]
    row2 = by_text["Row 2 A"]
    assert abs(row1.y0 - 125.0) > 40
    assert abs(row2.y0 - 250.0) > 80

    # Detected vlines also keep left/right columns aligned to their printed positions.
    col0 = by_text["Header A"]
    col1 = by_text["Header B"]
    assert col0.x0 < 80 and col0.x1 > 200
    assert col1.x0 < 500 and col1.x1 > 640


def test_write_pdf_passes_image_for_table_row_alignment():
    image, row_tops = _make_uneven_table_image()
    grid = _grid_without_hlines()
    block = {
        "id": 5,
        "label": "Table",
        "content": "",
        "points": [[0, 0], [image.width, image.height]],
    }
    dpi = 72.0  # 1 px == 1 pt for direct comparison
    page = searchable_pdf.PdfPageInput(image=image, dpi=dpi, blocks=[block], grids={5: grid})

    pdf = b"".join(searchable_pdf.write_pdf([page]))
    positions = _extract_pdf_text_y(pdf)

    # In PDF coords (origin bottom-left), uniform row 1 bottom is 500 - 250 = 250 pt.
    assert "Row 1 A " in positions
    assert positions["Row 1 A "] > 350.0
    assert positions["Row 3 A "] <= image.height - (row_tops[3] + 20)


def test_table_lines_fall_back_to_uniform_when_image_is_none():
    grid = _grid_without_hlines()
    block = {"id": 1, "label": "Table", "content": "", "points": [[0, 0], [600, 400]]}

    lines = searchable_pdf.block_lines(block, grid, (600, 400))
    by_text = {line.text.strip(): line for line in lines}
    assert (by_text["Header A"].y0, by_text["Header A"].y1) == (0.0, 100.0)
    assert (by_text["Row 1 A"].y0, by_text["Row 1 A"].y1) == (100.0, 200.0)
    assert (by_text["Row 2 A"].y0, by_text["Row 2 A"].y1) == (200.0, 300.0)
    assert (by_text["Row 3 A"].y0, by_text["Row 3 A"].y1) == (300.0, 400.0)
    assert (by_text["Header A"].x0, by_text["Header A"].x1) == (0.0, 300.0)
    assert (by_text["Header B"].x0, by_text["Header B"].x1) == (300.0, 600.0)


def test_table_lines_fall_back_on_detect_error_or_mismatch(monkeypatch):
    image, _ = _make_uneven_table_image()
    grid = _grid_without_hlines()
    block = {"id": 1, "label": "Table", "content": "", "points": [[0, 0], [600, 400]]}

    def boom(_crop):
        raise RuntimeError("detector failed")

    monkeypatch.setattr(searchable_pdf.table_detect, "detect_grid", boom)
    lines = searchable_pdf.block_lines(block, grid, (600, 400), image=image)
    by_text = {line.text.strip(): line for line in lines}
    assert (by_text["Row 1 A"].y0, by_text["Row 1 A"].y1) == (100.0, 200.0)

    def wrong_rows(_crop):
        return searchable_pdf.table_detect.GridDetection(
            rows=2,
            cols=2,
            vlines=[0.0, 0.5, 1.0],
            hlines=[0.0, 0.5, 1.0],
        )

    monkeypatch.setattr(searchable_pdf.table_detect, "detect_grid", wrong_rows)
    lines = searchable_pdf.block_lines(block, grid, (600, 400), image=image)
    by_text = {line.text.strip(): line for line in lines}
    assert (by_text["Row 1 A"].y0, by_text["Row 1 A"].y1) == (100.0, 200.0)
