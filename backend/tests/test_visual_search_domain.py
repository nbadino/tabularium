"""Unit tests for pure-NumPy Pre-OCR Visual Search domain logic."""

from __future__ import annotations

import numpy as np
import pytest
from app.domain import visual_search as domain


def _make_ruled_table(height: int = 320, width: int = 240) -> np.ndarray:
    img = np.full((height, width), 255.0, dtype=np.float32)
    for y in range(40, 281, 30):
        img[y : y + 2, 20:220] = 20.0
    for x in range(20, 221, 50):
        img[40:282, x : x + 2] = 20.0
    return img


def _make_sparse_text(height: int = 320, width: int = 240) -> np.ndarray:
    img = np.full((height, width), 255.0, dtype=np.float32)
    for y in (50, 90, 130):
        for x in range(30, 150, 18):
            img[y : y + 6, x : x + 9] = 30.0
    return img


def test_quantize_int8_roundtrip_and_zero_norm_safety() -> None:
    vecs = np.array(
        [
            [0.6, -0.8, 0.0, 0.0],
            [0.0, 0.0, 0.0, 0.0],
            [-0.25, 0.5, 0.75, -0.35],
        ],
        dtype=np.float32,
    )
    q, scales = domain.quantize_int8(vecs)
    assert q.dtype == np.int8
    assert scales.dtype == np.float32
    assert q.shape == vecs.shape
    assert scales.shape == (3,)
    assert np.all(q[1] == 0)

    restored = domain.dequantize_int8(q, scales)
    assert restored.dtype == np.float32
    assert np.all(np.isfinite(restored))
    assert np.allclose(restored[1], 0.0)
    assert np.allclose(restored[0], vecs[0], atol=0.01)
    assert np.allclose(restored[2], vecs[2], atol=0.01)

    with pytest.raises(ValueError, match="2D"):
        domain.dequantize_int8(np.zeros((2, 2, 2), dtype=np.int8), np.ones(2, dtype=np.float32))


def test_pool_patches_preserves_grid_and_renormalizes() -> None:
    vecs = np.arange(16 * 4, dtype=np.float32).reshape(16, 4)
    vecs[[0, 1, 4, 5]] = 0.0  # first 2x2 block in 4x4 grid is all zero
    pooled, new_r, new_c = domain.pool_patches(vecs, 4, 4, factor=2)
    assert (new_r, new_c) == (2, 2)
    assert pooled.shape == (4, 4)
    assert np.allclose(pooled[0], 0.0)
    norms = np.linalg.norm(pooled[1:], axis=1)
    assert np.allclose(norms, 1.0, atol=1e-5)

    # Non-divisible grid (3x3 with factor=2 -> 2x2)
    odd_vecs = np.ones((9, 3), dtype=np.float32)
    odd_pooled, r2, c2 = domain.pool_patches(odd_vecs, 3, 3, factor=2)
    assert (r2, c2) == (2, 2)
    assert odd_pooled.shape == (4, 3)
    assert np.allclose(np.linalg.norm(odd_pooled, axis=1), 1.0, atol=1e-5)


def test_maxsim_score_exact_math_and_patch_peaks() -> None:
    q = np.array([[1.0, 0.0], [0.0, 1.0]], dtype=np.float32)
    d = np.array([[1.0, 0.0], [0.6, 0.8], [0.0, 0.0]], dtype=np.float32)
    total, patch_peaks = domain.maxsim_score(q, d)
    # q[0] peaks at d[0] (1.0); q[1] peaks at d[1] (0.8) -> total 1.8
    assert total == pytest.approx(1.8, abs=1e-5)
    # d[0] peak across q: 1.0, d[1] peak across q: 0.8, d[2] peak: 0.0
    assert patch_peaks.shape == (3,)
    assert np.allclose(patch_peaks, [1.0, 0.8, 0.0], atol=1e-5)

    empty_total, empty_peaks = domain.maxsim_score(np.zeros((0, 2), dtype=np.float32), d)
    assert empty_total == 0.0
    assert np.allclose(empty_peaks, 0.0)


def test_patch_heatmap_boxes_0_to_1000_bounds_and_empty() -> None:
    scores = np.array([0.1, 0.9, 0.8, 0.2, 0.7, 0.0], dtype=np.float32)
    boxes = domain.patch_heatmap_boxes(scores, 2, 3, top_k=2, threshold_ratio=0.65)
    assert len(boxes) == 2
    assert boxes[0]["score"] >= boxes[1]["score"]
    # idx=1 -> r=0, c=1 in 2x3 grid
    assert boxes[0]["bbox"] == [333.33, 0.0, 666.67, 500.0]
    for box in boxes:
        x1, y1, x2, y2 = box["bbox"]
        assert 0.0 <= x1 < x2 <= 1000.0
        assert 0.0 <= y1 < y2 <= 1000.0

    assert domain.patch_heatmap_boxes(np.zeros(6, dtype=np.float32), 2, 3) == []
    assert domain.patch_heatmap_boxes(np.array([], dtype=np.float32), 2, 3) == []


def test_rrf_fuse_determinism_and_tiebreak() -> None:
    fused = domain.rrf_fuse([10, 20, 30], [20, 40, 10], k=60)
    # 10: 1/61 + 1/63; 20: 1/62 + 1/61 -> 10 < 20 slightly? 1/61+1/62 > 1/61+1/63!
    assert [pid for pid, _ in fused[:2]] == [20, 10]
    # Tiebreak by ascending page_id
    tied = domain.rrf_fuse([5, 2], [2, 5], k=60)
    assert [pid for pid, _ in tied] == [2, 5]
    assert tied[0][1] == pytest.approx(tied[1][1])


def test_extract_local_patch_descriptors_distinguishes_table_text_and_blank() -> None:
    table_a = domain.extract_local_patch_descriptors(_make_ruled_table())
    table_b = domain.extract_local_patch_descriptors(_make_ruled_table() * 0.95)
    sparse_text = domain.extract_local_patch_descriptors(_make_sparse_text())
    blank = domain.extract_local_patch_descriptors(np.full((320, 240), 255.0, dtype=np.float32))

    assert table_a.shape == (48, 6)
    assert table_a.dtype == np.float32
    assert np.allclose(blank, 0.0)

    sim_table_table, _ = domain.maxsim_score(table_a, table_b)
    sim_table_text, _ = domain.maxsim_score(table_a, sparse_text)
    sim_table_blank, _ = domain.maxsim_score(table_a, blank)

    assert sim_table_table > sim_table_text
    assert sim_table_text > sim_table_blank
    assert sim_table_blank == 0.0
