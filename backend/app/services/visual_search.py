"""Pre-OCR Visual Search service: CPU layout indexing, optional late-interaction sidecar, and RRF fusion.

All SQL and `.npz` persistence lives in `adapters/visual_search.py`.
All NumPy vector math, MaxSim scoring, heatmap generation, and RRF live in `domain/visual_search.py`.
"""

from __future__ import annotations

import base64
import io
import math
import os
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlparse

import numpy as np
import requests
from PIL import Image

from ..adapters import pages as pagestore
from ..adapters import store
from ..adapters import visual_search as visualstore
from ..domain import visual_search as domain
from ..errors import AppError
from . import pages as pagesvc
from . import search as searchsvc
from .url_security import is_loopback_url, safe_request

PROVIDER_LOCAL = "local_layout"
PROVIDER_SIDECAR = "sidecar"
LOCAL_MODEL_NAME = "local-layout-6d"
DEFAULT_SIDECAR_MODEL = "colqwen2.5"

LOCAL_GRID_ROWS = 8
LOCAL_GRID_COLS = 6
LOCAL_MAX_SIDE = 1024
SIDECAR_MAX_SIDE = 1280
SIDECAR_TIMEOUT_S = 30


@dataclass(frozen=True)
class SidecarConfig:
    url: str
    model_name: str
    allow_local: bool


def _is_valid_http_url(raw: str) -> bool:
    parsed = urlparse(raw)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return False
    if parsed.username or parsed.password:
        return False
    if parsed.scheme != "https" and not is_loopback_url(raw):
        return False
    return True


def _sidecar_config() -> SidecarConfig | None:
    raw_url = os.environ.get("TABULARIUM_VISUAL_SEARCH_URL", "").strip()
    if not raw_url:
        raw_val = store.get_or("visual_search_url", "")
        raw_url = str(raw_val or "").strip()
    if not raw_url:
        return None
    normalized = raw_url.rstrip("/")
    if not _is_valid_http_url(normalized):
        return None
    model_name = os.environ.get("TABULARIUM_VISUAL_SEARCH_MODEL", "").strip()
    if not model_name:
        stored_model = store.get_or("visual_search_model", "")
        model_name = str(stored_model or "").strip() or DEFAULT_SIDECAR_MODEL
    return SidecarConfig(
        url=normalized,
        model_name=model_name,
        allow_local=is_loopback_url(normalized),
    )


def _require_sidecar() -> SidecarConfig:
    cfg = _sidecar_config()
    if cfg is None:
        raise AppError(409, "visual_sidecar_unconfigured")
    return cfg


def _fit_image(img: Image.Image, *, max_side: int) -> Image.Image:
    w, h = img.size
    longest = max(w, h)
    if longest <= max_side or longest <= 0:
        return img.copy()
    scale = max_side / float(longest)
    new_w = max(1, int(round(w * scale)))
    new_h = max(1, int(round(h * scale)))
    return img.resize((new_w, new_h), Image.Resampling.BILINEAR)


def _encode_png_base64(img: Image.Image) -> str:
    with img.convert("RGB") as rgb:
        fitted = _fit_image(rgb, max_side=SIDECAR_MAX_SIDE)
    try:
        buf = io.BytesIO()
        fitted.save(buf, format="PNG")
        return base64.b64encode(buf.getvalue()).decode("ascii")
    finally:
        fitted.close()


def _infer_grid_shape(n_patches: int, grid_rows: Any, grid_cols: Any) -> tuple[int, int]:
    if (
        isinstance(grid_rows, int)
        and not isinstance(grid_rows, bool)
        and isinstance(grid_cols, int)
        and not isinstance(grid_cols, bool)
    ):
        if grid_rows > 0 and grid_cols > 0 and grid_rows * grid_cols == n_patches:
            return grid_rows, grid_cols
    side = math.isqrt(n_patches)
    if side > 0 and side * side == n_patches:
        return side, side
    return 1, max(1, n_patches)


def _call_sidecar_embed_image(
    cfg: SidecarConfig,
    img: Image.Image,
    *,
    page_id: int,
) -> tuple[np.ndarray, int, int, str]:
    b64 = _encode_png_base64(img)
    endpoint = f"{cfg.url}/embed-image"
    try:
        resp = safe_request(
            "POST",
            endpoint,
            allow_local=cfg.allow_local,
            timeout=SIDECAR_TIMEOUT_S,
            json={"image_base64": b64, "page_id": int(page_id)},
        )
    except AppError:
        raise
    except (requests.RequestException, OSError) as exc:
        raise AppError(502, "visual_sidecar_unreachable") from exc

    try:
        if resp.status_code >= 400:
            raise AppError(502, "visual_sidecar_unreachable")
        try:
            payload = resp.json()
        except ValueError as exc:
            raise AppError(502, "visual_sidecar_unreachable") from exc
    finally:
        close = getattr(resp, "close", None)
        if callable(close):
            close()

    raw_vecs = payload.get("embeddings") if isinstance(payload, dict) else None
    if raw_vecs is None and isinstance(payload, dict):
        raw_vecs = payload.get("vectors")
    if not isinstance(raw_vecs, list) or not raw_vecs:
        raise AppError(502, "visual_sidecar_unreachable")
    try:
        vecs = np.asarray(raw_vecs, dtype=np.float32)
    except (TypeError, ValueError) as exc:
        raise AppError(502, "visual_sidecar_unreachable") from exc
    shape = vecs.shape
    if len(shape) != 2 or shape[0] == 0 or shape[1] == 0 or not np.all(np.isfinite(vecs)):
        raise AppError(502, "visual_sidecar_unreachable")
    grid_rows, grid_cols = _infer_grid_shape(
        shape[0],
        payload.get("grid_rows"),
        payload.get("grid_cols"),
    )
    model_name = str(payload.get("model") or cfg.model_name)
    return domain.l2_normalize_rows(vecs), grid_rows, grid_cols, model_name


def _call_sidecar_embed_query(cfg: SidecarConfig, query_text: str) -> np.ndarray:
    endpoint = f"{cfg.url}/embed-query"
    try:
        resp = safe_request(
            "POST",
            endpoint,
            allow_local=cfg.allow_local,
            timeout=SIDECAR_TIMEOUT_S,
            json={"query": query_text},
        )
    except AppError:
        raise
    except (requests.RequestException, OSError) as exc:
        raise AppError(502, "visual_sidecar_unreachable") from exc

    try:
        if resp.status_code >= 400:
            raise AppError(502, "visual_sidecar_unreachable")
        try:
            payload = resp.json()
        except ValueError as exc:
            raise AppError(502, "visual_sidecar_unreachable") from exc
    finally:
        close = getattr(resp, "close", None)
        if callable(close):
            close()

    raw_vecs = payload.get("embeddings") if isinstance(payload, dict) else None
    if raw_vecs is None and isinstance(payload, dict):
        raw_vecs = payload.get("vectors")
    if not isinstance(raw_vecs, list) or not raw_vecs:
        raise AppError(502, "visual_sidecar_unreachable")
    try:
        vecs = np.asarray(raw_vecs, dtype=np.float32)
    except (TypeError, ValueError) as exc:
        raise AppError(502, "visual_sidecar_unreachable") from exc
    shape = vecs.shape
    if len(shape) != 2 or shape[0] == 0 or shape[1] == 0 or not np.all(np.isfinite(vecs)):
        raise AppError(502, "visual_sidecar_unreachable")
    return domain.l2_normalize_rows(vecs)


def _compute_local_vectors(img: Image.Image) -> tuple[np.ndarray, int, int, str]:
    with img.convert("L") as lum:
        gray = _fit_image(lum, max_side=LOCAL_MAX_SIDE)
    try:
        arr = np.asarray(gray, dtype=np.float32)
    finally:
        gray.close()
    vecs = domain.extract_local_patch_descriptors(
        arr,
        grid_rows=LOCAL_GRID_ROWS,
        grid_cols=LOCAL_GRID_COLS,
    )
    return vecs, LOCAL_GRID_ROWS, LOCAL_GRID_COLS, LOCAL_MODEL_NAME


def get_status(project_id: int) -> dict[str, Any]:
    """Return indexing counts, unread page count, and explicit sidecar configuration status."""
    pages, total_pages = pagestore.list_for_project(project_id)
    unread_pages = sum(1 for p in pages if int(p.get("blocks") or 0) == 0)
    indexed_pages = visualstore.count_indexed_pages(project_id)
    providers = visualstore.provider_stats(project_id)
    cfg = _sidecar_config()
    return {
        "total_pages": int(total_pages),
        "unread_pages": int(unread_pages),
        "indexed_pages": int(indexed_pages),
        "sidecar_configured": cfg is not None,
        "sidecar_model": cfg.model_name if cfg is not None else None,
        "providers": providers,
    }


def index_project(
    project_id: int,
    *,
    page_ids: list[int] | None = None,
    provider: str | None = None,
    force: bool = False,
) -> dict[str, Any]:
    """Build or refresh pre-OCR visual patch vectors for active pages in ``project_id``."""
    cfg = _sidecar_config()
    resolved_provider = provider or (PROVIDER_SIDECAR if cfg is not None else PROVIDER_LOCAL)
    if resolved_provider == PROVIDER_SIDECAR:
        cfg = _require_sidecar()
    elif resolved_provider != PROVIDER_LOCAL:
        raise AppError(400, "visual_invalid_query")

    active_pages = [
        p for p in pagestore.all_for_project(project_id) if str(p.get("status") or "") != "missing"
    ]
    by_id = {int(p["id"]): p for p in active_pages}
    if page_ids is not None:
        unique_ids = list(dict.fromkeys(int(pid) for pid in page_ids))
        missing = [pid for pid in unique_ids if pid not in by_id]
        if missing:
            raise AppError(404, "pages_not_in_project")
        targets = [by_id[pid] for pid in unique_ids]
    else:
        targets = active_pages

    existing_ids = {
        int(row["page_id"])
        for row in visualstore.list_index_rows(project_id, provider=resolved_provider)
    }

    indexed = 0
    skipped = 0
    failed = 0
    errors: list[str] = []

    for page in targets:
        pid = int(page["id"])
        if not force and pid in existing_ids:
            skipped += 1
            continue

        img = pagesvc.load_source_image(page)
        if img is None:
            failed += 1
            errors.append(f"{page['rel_path']}: source image unavailable")
            continue

        try:
            if resolved_provider == PROVIDER_SIDECAR:
                assert cfg is not None
                vecs, grid_rows, grid_cols, model_name = _call_sidecar_embed_image(
                    cfg, img, page_id=pid
                )
            else:
                vecs, grid_rows, grid_cols, model_name = _compute_local_vectors(img)
        except AppError:
            raise
        except (OSError, ValueError, RuntimeError):
            failed += 1
            errors.append(f"{page['rel_path']}: failed to compute visual descriptors")
            continue
        finally:
            img.close()

        rel_path, quant = visualstore.save_patch_vectors(
            project_id,
            pid,
            resolved_provider,
            vecs,
            quant="int8",
        )
        visualstore.upsert_index_row(
            project_id=project_id,
            page_id=pid,
            provider=resolved_provider,
            model_name=model_name,
            grid_rows=grid_rows,
            grid_cols=grid_cols,
            dim=int(vecs.shape[1]),
            quant=quant,
            vec_path=rel_path,
        )
        indexed += 1

    return {
        "provider": resolved_provider,
        "indexed": indexed,
        "skipped": skipped,
        "failed": failed,
        "errors": errors,
    }


def query_visual(
    project_id: int,
    *,
    source_page_id: int | None = None,
    query_text: str | None = None,
    provider: str | None = None,
    include_unread: bool = True,
    fuse_lexical: bool = False,
    limit: int = 20,
) -> dict[str, Any]:
    """Run late-interaction MaxSim visual search by example page or sidecar text query."""
    clean_query = (query_text or "").strip()
    has_page = source_page_id is not None
    has_text = bool(clean_query)
    if has_page == has_text:
        raise AppError(400, "visual_invalid_query")

    cfg = _sidecar_config()

    if has_page:
        assert source_page_id is not None
        page = pagestore.get(int(source_page_id))
        if (
            page is None
            or int(page["project_id"]) != int(project_id)
            or str(page.get("status") or "") == "missing"
        ):
            raise AppError(404, "page_not_found_in_project")

        if provider is None:
            if (
                cfg is not None
                and visualstore.get_index_row(project_id, int(source_page_id), PROVIDER_SIDECAR)
                is not None
            ):
                resolved_provider = PROVIDER_SIDECAR
            else:
                resolved_provider = PROVIDER_LOCAL
        else:
            resolved_provider = provider

        if resolved_provider not in (PROVIDER_LOCAL, PROVIDER_SIDECAR):
            raise AppError(400, "visual_invalid_query")
        source_row = visualstore.get_index_row(project_id, int(source_page_id), resolved_provider)
        if source_row is None:
            raise AppError(409, "visual_not_indexed")
        try:
            query_vecs = visualstore.load_patch_vectors(
                project_id,
                str(source_row["vec_path"]),
                str(source_row["quant"]),
            )
        except ValueError as exc:
            raise AppError(409, "visual_not_indexed") from exc
        if query_vecs is None or query_vecs.size == 0:
            raise AppError(409, "visual_not_indexed")
        query_kind = "similar_page"
    else:
        resolved_provider = provider or PROVIDER_SIDECAR
        if resolved_provider != PROVIDER_SIDECAR:
            raise AppError(400, "visual_invalid_query")
        cfg = _require_sidecar()
        query_vecs = _call_sidecar_embed_query(cfg, clean_query)
        query_kind = "text_to_image"

    rows = visualstore.list_index_rows(project_id, provider=resolved_provider)
    scored_hits: list[dict[str, Any]] = []
    for row in rows:
        pid = int(row["page_id"])
        if source_page_id is not None and pid == int(source_page_id):
            continue
        if not include_unread and bool(row["is_unread"]):
            continue
        try:
            page_vecs = visualstore.load_patch_vectors(
                project_id,
                str(row["vec_path"]),
                str(row["quant"]),
            )
        except ValueError:
            continue
        if (
            page_vecs is None
            or page_vecs.shape[0] == 0
            or page_vecs.shape[1] != query_vecs.shape[1]
        ):
            continue

        score, patch_scores = domain.maxsim_score(query_vecs, page_vecs)
        boxes = domain.patch_heatmap_boxes(
            patch_scores,
            int(row["grid_rows"]),
            int(row["grid_cols"]),
        )
        scored_hits.append(
            {
                "page_id": pid,
                "rel_path": str(row["rel_path"]),
                "pdf_page": row["pdf_page"],
                "page_no": row["page_no"],
                "status": str(row["status"]),
                "is_unread": bool(row["is_unread"]),
                "score": round(float(score), 6),
                "boxes": boxes,
                "lexical_rank": None,
            }
        )

    scored_hits.sort(key=lambda item: (-float(item["score"]), int(item["page_id"])))

    if fuse_lexical and has_text:
        lexical_out = searchsvc.search(
            project_id,
            clean_query,
            fuzzy=True,
            limit=100,
            offset=0,
        )
        lexical_ranks: list[int] = []
        lexical_rank_map: dict[int, int] = {}
        for item in lexical_out.get("items", []):
            lpid = int(item["page_id"])
            if lpid not in lexical_rank_map:
                lexical_ranks.append(lpid)
                lexical_rank_map[lpid] = len(lexical_ranks)

        visual_ranks = [int(item["page_id"]) for item in scored_hits]
        fused = domain.rrf_fuse(visual_ranks, lexical_ranks)
        visual_by_page = {int(item["page_id"]): item for item in scored_hits}
        missing_pids = [pid for pid, _ in fused if pid not in visual_by_page]
        extra_pages = pagestore.get_many(missing_pids) if missing_pids else {}

        fused_items: list[dict[str, Any]] = []
        for pid, fused_score in fused:
            if pid in visual_by_page:
                hit = dict(visual_by_page[pid])
                hit["score"] = round(float(fused_score), 6)
                hit["lexical_rank"] = lexical_rank_map.get(pid)
                fused_items.append(hit)
            elif pid in extra_pages:
                p = extra_pages[pid]
                if (
                    int(p["project_id"]) != int(project_id)
                    or str(p.get("status") or "") == "missing"
                ):
                    continue
                fused_items.append(
                    {
                        "page_id": pid,
                        "rel_path": str(p["rel_path"]),
                        "pdf_page": p["pdf_page"],
                        "page_no": p["page_no"],
                        "status": str(p["status"]),
                        "is_unread": False,
                        "score": round(float(fused_score), 6),
                        "boxes": [],
                        "lexical_rank": lexical_rank_map.get(pid),
                    }
                )
        items = fused_items[:limit]
    else:
        items = scored_hits[:limit]

    return {
        "provider": resolved_provider,
        "query_kind": query_kind,
        "sidecar_configured": cfg is not None,
        "items": items,
    }
