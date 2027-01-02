"""Pure NumPy math for Pre-OCR Visual Search (late-interaction MaxSim, pooling, quantization, RRF).

Zero SQL, zero HTTP, zero PyTorch: values in, values out.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

import numpy as np

_EPS = 1e-12


def _as_2d_float32(vecs: np.ndarray) -> np.ndarray:
    arr = np.asarray(vecs, dtype=np.float32)
    if arr.ndim == 1:
        if arr.size == 0:
            return np.zeros((0, 0), dtype=np.float32)
        return arr.reshape(1, -1)
    if arr.ndim != 2:
        raise ValueError(f"expected 2D embedding array, got shape {arr.shape}")
    return arr


def l2_normalize_rows(vecs: np.ndarray) -> np.ndarray:
    """Safely L2-normalize each row of a 2D array, keeping zero-norm rows as zeros."""
    arr = _as_2d_float32(vecs)
    if arr.shape[0] == 0 or arr.shape[1] == 0:
        return arr.copy()
    norms = np.linalg.norm(arr, axis=1, keepdims=True)
    safe_norms = np.where(norms > _EPS, norms, 1.0)
    out = np.where(norms > _EPS, arr / safe_norms, 0.0)
    return np.asarray(out, dtype=np.float32)


def quantize_int8(vecs: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Symmetric per-row int8 quantization returning ``(q_int8, scales_float32)``.

    Zero-norm rows quantize cleanly to all zeros with unit scale so dequantization
    never produces NaNs or divides by zero.
    """
    arr = _as_2d_float32(vecs)
    n_rows, dim = arr.shape
    if n_rows == 0 or dim == 0:
        return np.zeros((n_rows, dim), dtype=np.int8), np.zeros((n_rows,), dtype=np.float32)
    max_abs = np.max(np.abs(arr), axis=1)
    nonzero = max_abs > _EPS
    scales = np.where(nonzero, max_abs / 127.0, 1.0).astype(np.float32)
    scaled = arr / scales[:, None]
    q = np.clip(np.rint(scaled), -127, 127).astype(np.int8)
    if not np.all(nonzero):
        q[~nonzero] = 0
    return q, scales


def dequantize_int8(q: np.ndarray, scales: np.ndarray) -> np.ndarray:
    """Restore ``float32`` vectors from ``(q_int8, scales_float32)``."""
    q_arr = np.asarray(q, dtype=np.float32)
    if q_arr.ndim == 1:
        q_arr = q_arr.reshape(1, -1) if q_arr.size else q_arr.reshape(0, 0)
    if q_arr.ndim != 2:
        raise ValueError(f"expected 2D quantized array, got shape {q_arr.shape}")
    s_arr = np.asarray(scales, dtype=np.float32).reshape(-1)
    if q_arr.shape[0] == 0:
        return np.zeros(q_arr.shape, dtype=np.float32)
    if s_arr.shape[0] != q_arr.shape[0]:
        raise ValueError(
            f"scales length {s_arr.shape[0]} does not match vector count {q_arr.shape[0]}"
        )
    return np.asarray(q_arr * s_arr[:, None], dtype=np.float32)


def pool_patches(
    vecs: np.ndarray,
    grid_rows: int,
    grid_cols: int,
    factor: int = 2,
) -> tuple[np.ndarray, int, int]:
    """Light-ColPali spatial mean-pooling compression preserving 2D grid structure.

    Groups ``factor x factor`` spatial neighborhoods, averages each block, and safely
    L2-renormalizes non-zero pooled vectors.
    """
    if grid_rows <= 0 or grid_cols <= 0:
        raise ValueError("grid_rows and grid_cols must be positive")
    if factor <= 0:
        raise ValueError("factor must be positive")
    arr = _as_2d_float32(vecs)
    expected = grid_rows * grid_cols
    if arr.shape[0] != expected:
        raise ValueError(
            f"expected {expected} patch vectors ({grid_rows}x{grid_cols}), got {arr.shape[0]}"
        )
    if factor == 1:
        return l2_normalize_rows(arr), grid_rows, grid_cols

    dim = arr.shape[1]
    grid = arr.reshape(grid_rows, grid_cols, dim)
    if grid_rows % factor == 0 and grid_cols % factor == 0:
        new_rows = grid_rows // factor
        new_cols = grid_cols // factor
        pooled_grid = grid.reshape(new_rows, factor, new_cols, factor, dim).mean(axis=(1, 3))
        pooled = pooled_grid.reshape(new_rows * new_cols, dim)
    else:
        new_rows = (grid_rows + factor - 1) // factor
        new_cols = (grid_cols + factor - 1) // factor
        pooled_rows: list[np.ndarray] = []
        for r in range(new_rows):
            r0 = r * factor
            r1 = min(grid_rows, r0 + factor)
            for c in range(new_cols):
                c0 = c * factor
                c1 = min(grid_cols, c0 + factor)
                pooled_rows.append(grid[r0:r1, c0:c1, :].mean(axis=(0, 1)))
        pooled = np.stack(pooled_rows, axis=0)
    return l2_normalize_rows(pooled), new_rows, new_cols


def maxsim_score(query_vecs: np.ndarray, page_vecs: np.ndarray) -> tuple[float, np.ndarray]:
    """Exact late-interaction MaxSim: ``sum_i max_j (q_i . d_j)`` after safe L2-normalization.

    Returns ``(total_score, per_patch_max_scores)`` where ``per_patch_max_scores`` has shape
    ``(n_patches,)`` storing each page patch's peak similarity across query vectors.
    """
    q = l2_normalize_rows(query_vecs)
    d = l2_normalize_rows(page_vecs)
    n_patches = d.shape[0]
    if q.shape[0] == 0 or n_patches == 0 or q.shape[1] == 0 or d.shape[1] == 0:
        return 0.0, np.zeros((n_patches,), dtype=np.float32)
    if q.shape[1] != d.shape[1]:
        raise ValueError(f"dimension mismatch: query dim {q.shape[1]} != page dim {d.shape[1]}")
    sim = np.matmul(q, d.T)
    total_score = float(np.sum(np.max(sim, axis=1)))
    per_patch_max = np.max(sim, axis=0).astype(np.float32)
    return total_score, per_patch_max


def patch_heatmap_boxes(
    patch_scores: np.ndarray,
    grid_rows: int,
    grid_cols: int,
    *,
    top_k: int = 6,
    threshold_ratio: float = 0.65,
) -> list[dict[str, Any]]:
    """Convert top-scoring grid patches to normalized ``[x1, y1, x2, y2]`` boxes in ``0..1000``.

    Keeps patches with ``score >= max_score * threshold_ratio`` (and ``score > 0``), capped at
    ``top_k``, sorted descending by score. Returns ``[]`` for empty or non-positive scores.
    """
    if grid_rows <= 0 or grid_cols <= 0 or top_k <= 0:
        return []
    scores = np.asarray(patch_scores, dtype=np.float32).reshape(-1)
    expected = grid_rows * grid_cols
    if scores.size == 0 or scores.size != expected:
        return []
    max_score = float(np.max(scores))
    if not np.isfinite(max_score) or max_score <= 0.0:
        return []

    cutoff = max_score * float(threshold_ratio)
    candidates = [
        (float(scores[idx]), idx)
        for idx in range(expected)
        if np.isfinite(scores[idx]) and float(scores[idx]) > 0.0 and float(scores[idx]) >= cutoff
    ]
    candidates.sort(key=lambda item: (-item[0], item[1]))

    cell_w = 1000.0 / float(grid_cols)
    cell_h = 1000.0 / float(grid_rows)
    boxes: list[dict[str, Any]] = []
    for score, idx in candidates[:top_k]:
        r = idx // grid_cols
        c = idx % grid_cols
        x1 = round(min(1000.0, max(0.0, c * cell_w)), 2)
        y1 = round(min(1000.0, max(0.0, r * cell_h)), 2)
        x2 = round(min(1000.0, max(0.0, (c + 1) * cell_w)), 2)
        y2 = round(min(1000.0, max(0.0, (r + 1) * cell_h)), 2)
        boxes.append({"bbox": [x1, y1, x2, y2], "score": round(score, 6)})
    return boxes


def rrf_fuse(
    visual_ranks: Sequence[int],
    lexical_ranks: Sequence[int],
    *,
    k: int = 60,
) -> list[tuple[int, float]]:
    """Deterministic Reciprocal Rank Fusion over ranked page ID lists.

    Returns ``[(page_id, fused_score), ...]`` sorted descending by ``fused_score`` with
    deterministic tie-breaking by ascending ``page_id``.
    """
    if k < 0:
        raise ValueError("k must be non-negative")
    scores: dict[int, float] = {}
    for ranking in (visual_ranks, lexical_ranks):
        seen: set[int] = set()
        rank = 0
        for raw_id in ranking:
            pid = int(raw_id)
            if pid in seen:
                continue
            seen.add(pid)
            rank += 1
            scores[pid] = scores.get(pid, 0.0) + 1.0 / float(k + rank)
    return sorted(scores.items(), key=lambda item: (-item[1], item[0]))


def extract_local_patch_descriptors(
    gray_array: np.ndarray,
    *,
    grid_rows: int = 8,
    grid_cols: int = 6,
) -> np.ndarray:
    """Extract pure-NumPy 6D layout descriptors per grid cell for CPU-only similarity search.

    Features per patch:
    0. ink density below adaptive page threshold
    1. normalized contrast (std * 2)
    2. horizontal ruling energy (95th percentile row ink density)
    3. vertical ruling energy (95th percentile column ink density)
    4. horizontal gradient energy (mean ``|dI/dx|``)
    5. vertical gradient energy (mean ``|dI/dy|``)

    Returns L2-normalized ``float32`` array of shape ``(grid_rows * grid_cols, 6)``.
    """
    if grid_rows <= 0 or grid_cols <= 0:
        raise ValueError("grid_rows and grid_cols must be positive")
    arr = np.asarray(gray_array, dtype=np.float32)
    if arr.ndim == 3:
        arr = arr[..., :3].mean(axis=2)
    if arr.ndim != 2 or arr.shape[0] == 0 or arr.shape[1] == 0:
        return np.zeros((grid_rows * grid_cols, 6), dtype=np.float32)

    max_val = float(np.max(arr))
    if max_val > 1.0:
        arr = arr / 255.0
    arr = np.clip(arr, 0.0, 1.0)

    page_mean = float(np.mean(arr))
    page_std = float(np.std(arr))
    ink_thresh = min(0.88, max(0.15, page_mean - max(0.08, 0.5 * page_std)))
    ink_mask = (arr < ink_thresh).astype(np.float32)

    h, w = arr.shape
    y_edges = np.linspace(0, h, grid_rows + 1, dtype=int)
    x_edges = np.linspace(0, w, grid_cols + 1, dtype=int)

    feats = np.zeros((grid_rows * grid_cols, 6), dtype=np.float32)
    idx = 0
    for r in range(grid_rows):
        y0 = int(y_edges[r])
        y1 = max(y0 + 1, int(y_edges[r + 1])) if y0 < h else h
        if y0 >= y1:
            idx += grid_cols
            continue
        for c in range(grid_cols):
            x0 = int(x_edges[c])
            x1 = max(x0 + 1, int(x_edges[c + 1])) if x0 < w else w
            if x0 >= x1:
                idx += 1
                continue
            patch = arr[y0:y1, x0:x1]
            patch_ink = ink_mask[y0:y1, x0:x1]

            ink_density = float(np.mean(patch_ink))
            contrast = min(1.0, float(np.std(patch)) * 2.0)
            row_ink = np.mean(patch_ink, axis=1)
            col_ink = np.mean(patch_ink, axis=0)
            h_rule = float(np.percentile(row_ink, 95)) if row_ink.size else 0.0
            v_rule = float(np.percentile(col_ink, 95)) if col_ink.size else 0.0
            h_grad = float(np.mean(np.abs(np.diff(patch, axis=1)))) if patch.shape[1] > 1 else 0.0
            v_grad = float(np.mean(np.abs(np.diff(patch, axis=0)))) if patch.shape[0] > 1 else 0.0

            feats[idx, 0] = ink_density
            feats[idx, 1] = contrast
            feats[idx, 2] = h_rule
            feats[idx, 3] = v_rule
            feats[idx, 4] = h_grad
            feats[idx, 5] = v_grad
            idx += 1

    return l2_normalize_rows(feats)
