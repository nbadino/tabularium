"""Unit tests for local OCR paragraph line merging."""

from __future__ import annotations

import pytest
from app.services.ocr import merge_line_detections


def test_merge_empty_and_single_line():
    assert merge_line_detections([]) == []

    single = [{"bbox": [10.0, 20.0, 120.0, 40.0], "text": "Only line", "score": 0.92}]
    merged = merge_line_detections(single)
    assert len(merged) == 1
    assert merged[0]["bbox"] == [10.0, 20.0, 120.0, 40.0]
    assert merged[0]["points"] == [[10.0, 20.0], [120.0, 20.0], [120.0, 40.0], [10.0, 40.0]]
    assert merged[0]["text"] == "Only line"
    assert merged[0]["score"] == pytest.approx(0.92)


def test_merge_single_column_paragraph():
    # Out-of-order input lines with small vertical gaps (8 px <= 0.75 * 20 px = 15 px).
    detections = [
        {"bbox": [40.0, 128.0, 210.0, 148.0], "text": "third line", "score": 0.80},
        {"bbox": [40.0, 72.0, 340.0, 92.0], "text": "First line of paragraph", "score": 0.90},
        {"bbox": [42.0, 100.0, 330.0, 120.0], "text": "second line continues", "score": 0.95},
    ]

    merged = merge_line_detections(detections)
    assert len(merged) == 1
    block = merged[0]
    assert block["text"] == "First line of paragraph\nsecond line continues\nthird line"
    assert block["bbox"] == [40.0, 72.0, 340.0, 148.0]
    assert block["points"] == [[40.0, 72.0], [340.0, 72.0], [340.0, 148.0], [40.0, 148.0]]
    # Length-weighted mean confidence.
    expected_score = (0.90 * 23 + 0.95 * 21 + 0.80 * 10) / (23 + 21 + 10)
    assert block["score"] == pytest.approx(expected_score)


def test_merge_separates_multi_column_layouts():
    detections = [
        # Full-width header well above the two columns.
        {"bbox": [40.0, 20.0, 720.0, 56.0], "text": "NEWSPAPER HEADER", "score": 0.99},
        # Interleaved y-positions across two columns.
        {"bbox": [40.0, 100.0, 340.0, 120.0], "text": "Left line 1", "score": 0.90},
        {"bbox": [410.0, 100.0, 710.0, 120.0], "text": "Right line 1", "score": 0.91},
        {"bbox": [40.0, 128.0, 340.0, 148.0], "text": "Left line 2", "score": 0.92},
        {"bbox": [410.0, 128.0, 710.0, 148.0], "text": "Right line 2", "score": 0.93},
        {"bbox": [40.0, 156.0, 320.0, 176.0], "text": "Left line 3", "score": 0.94},
        {"bbox": [410.0, 156.0, 690.0, 176.0], "text": "Right line 3", "score": 0.95},
    ]

    merged = merge_line_detections(detections)
    assert len(merged) == 3
    assert merged[0]["text"] == "NEWSPAPER HEADER"
    assert merged[1]["text"] == "Left line 1\nLeft line 2\nLeft line 3"
    assert merged[2]["text"] == "Right line 1\nRight line 2\nRight line 3"
    assert merged[1]["bbox"] == [40.0, 100.0, 340.0, 176.0]
    assert merged[2]["bbox"] == [410.0, 100.0, 710.0, 176.0]


def test_merge_keeps_distinct_paragraphs_separated_by_vertical_whitespace():
    detections = [
        {"bbox": [50.0, 100.0, 400.0, 120.0], "text": "Para 1 line 1", "score": 0.9},
        {"bbox": [50.0, 128.0, 400.0, 148.0], "text": "Para 1 line 2", "score": 0.9},
        # Vertical gap = 40 px > 0.75 * 20 px = 15 px.
        {"bbox": [50.0, 188.0, 400.0, 208.0], "text": "Para 2 line 1", "score": 0.9},
        {"bbox": [50.0, 216.0, 400.0, 236.0], "text": "Para 2 line 2", "score": 0.9},
    ]

    merged = merge_line_detections(detections)
    assert len(merged) == 2
    assert merged[0]["text"] == "Para 1 line 1\nPara 1 line 2"
    assert merged[1]["text"] == "Para 2 line 1\nPara 2 line 2"


def test_merge_does_not_merge_incompatible_line_heights():
    detections = [
        # Large heading (height 48 px) directly above small body text (height 16 px, ratio 0.33).
        {"bbox": [50.0, 20.0, 400.0, 68.0], "text": "BIG TITLE", "score": 0.98},
        {"bbox": [50.0, 76.0, 400.0, 92.0], "text": "small subtitle line", "score": 0.91},
    ]

    merged = merge_line_detections(detections)
    assert len(merged) == 2
    assert merged[0]["text"] == "BIG TITLE"
    assert merged[1]["text"] == "small subtitle line"
