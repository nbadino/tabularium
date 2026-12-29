# Pre-OCR Visual Search

Pre-OCR Visual Search indexes and retrieves pages — including **unread** scans that have not been
OCRed yet — using patch-level late-interaction embeddings (`MaxSim`), symmetric `int8` quantization,
and optional Reciprocal Rank Fusion (`RRF`) with existing FTS5 lexical results.

## 1. Layers and single ownership (R4)

- **Pure NumPy domain (`backend/app/domain/visual_search.py`)**: zero SQL, zero HTTP, zero PyTorch.
  - `quantize_int8` / `dequantize_int8`: symmetric per-row `int8` quantization with safe zero-norm handling.
  - `pool_patches`: Light-ColPali spatial mean-pooling compression preserving 2D grid topology and L2-renormalization.
  - `maxsim_score`: exact late-interaction `sum_i max_j (q_i . d_j)` returning `(total_score, per_patch_max_scores)`.
  - `patch_heatmap_boxes`: top-scoring patch boxes normalized to Tabularium's `0..1000` coordinate scale.
  - `rrf_fuse`: deterministic Reciprocal Rank Fusion (`1 / (k + rank)`).
  - `extract_local_patch_descriptors`: CPU-only 6D patch layout descriptors (ink density, contrast, horizontal/vertical ruling energy, horizontal/vertical gradient energy).
- **Persistence (`backend/app/adapters/visual_search.py`)**: all SQL against `visual_index_pages` and path-contained `.npz` vector files under `<DATA_DIR>/<project_id>/visual_index/`.
- **Service (`backend/app/services/visual_search.py`)**: orchestrates `local_layout` (built-in CPU Pillow + NumPy) and optional `sidecar` (`TABULARIUM_VISUAL_SEARCH_URL`, SSRF-checked via `url_security.safe_request`, calling `POST /embed-image` and `POST /embed-query`).
- **HTTP API (`backend/app/api/visual_search.py`)**:
  - `GET /api/projects/{project_id}/visual-search/status` (`ResourceRead`)
  - `POST /api/projects/{project_id}/visual-search/index` (`ResourceWrite`)
  - `POST /api/projects/{project_id}/visual-search/query` (`ResourceRead`)
- **UI (`frontend/src/components/VisualSearchPanel.tsx`)**: mounted inside `SearchPage.tsx` via the `Visual pre-OCR` mode toggle.

## 2. Explicit absence (R5)

When `TABULARIUM_VISUAL_SEARCH_URL` is not configured, `status.sidecar_configured` is `false` and
text-to-image queries fail explicitly with `409 visual_sidecar_unconfigured`. Layout similarity
search (`local_layout`) runs locally on CPU with zero GPU or PyTorch dependency.

## 3. Security & Auth (R12)

- Non-members receive `404 project_not_found`.
- Project viewers receive `200` on `status` and `query`, and `403 project_permission_denied` on `index`.
- Project editors and owners receive `200` on `index`.
- Stored `.npz` paths are resolved and verified for strict containment under each project's `visual_index` directory.
