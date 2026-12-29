"""Persistence adapter for Pre-OCR Visual Search (`.npz` patch vectors and `visual_index_pages`).

All SQL and filesystem operations for visual search live here; `services/visual_search.py`
stays free of direct database queries.
"""

from __future__ import annotations

import os
import re
import shutil
import tempfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import numpy as np

from .. import config
from ..db import connect
from ..domain import visual_search as domain

_VALID_QUANTS = frozenset({"int8", "float32"})
_ORDER_BY_P = "COALESCE(p.sort_order, 2147483647), p.rel_path, p.pdf_page, p.id"


def _now_iso() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def _safe_provider_slug(provider: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "_", str(provider or "").strip()).strip("_")
    if not slug:
        raise ValueError("provider must not be empty")
    return slug


def visual_index_root(project_id: int) -> Path:
    """Return the resolved project root directory for persisted visual index vectors."""
    return (config.DATA_DIR / str(int(project_id)) / "visual_index").resolve()


def resolve_vector_path(project_id: int, rel_path: str) -> Path:
    """Resolve ``rel_path`` inside ``visual_index_root(project_id)`` and reject path traversal."""
    cleaned = str(rel_path or "").strip()
    if not cleaned:
        raise ValueError("empty vector path")
    candidate = Path(cleaned)
    if candidate.is_absolute():
        raise ValueError("vector path must be relative")
    root = visual_index_root(project_id)
    resolved = (root / candidate).resolve()
    if resolved == root or not resolved.is_relative_to(root):
        raise ValueError("vector path escapes project visual_index directory")
    return resolved


def save_patch_vectors(
    project_id: int,
    page_id: int,
    provider: str,
    vecs: np.ndarray,
    *,
    quant: str = "int8",
) -> tuple[str, str]:
    """Persist patch vectors to a project-contained ``.npz`` file and return ``(rel_path, quant)``."""
    if quant not in _VALID_QUANTS:
        raise ValueError(f"unsupported quant format: {quant}")
    slug = _safe_provider_slug(provider)
    rel_path = f"{slug}/p{int(page_id)}.npz"
    target = resolve_vector_path(project_id, rel_path)
    target.parent.mkdir(parents=True, exist_ok=True)

    arr = np.asarray(vecs, dtype=np.float32)
    fd, tmp_name = tempfile.mkstemp(prefix=".vec-", suffix=".npz", dir=str(target.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            if quant == "int8":
                q, scales = domain.quantize_int8(arr)
                np.savez_compressed(handle, q=q, scales=scales)
            else:
                np.savez_compressed(handle, vecs=arr)
        os.replace(tmp_path, target)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise
    return rel_path, quant


def load_patch_vectors(project_id: int, rel_path: str, quant: str) -> np.ndarray | None:
    """Load patch vectors from a contained ``.npz`` file, or ``None`` if absent/unreadable."""
    if quant not in _VALID_QUANTS:
        raise ValueError(f"unsupported quant format: {quant}")
    target = resolve_vector_path(project_id, rel_path)
    if not target.is_file():
        return None
    try:
        with np.load(target, allow_pickle=False) as archive:
            if quant == "int8":
                if "q" not in archive or "scales" not in archive:
                    return None
                return domain.dequantize_int8(archive["q"], archive["scales"])
            if "vecs" not in archive:
                return None
            return np.asarray(archive["vecs"], dtype=np.float32)
    except (OSError, ValueError):
        return None


def _decode_row(row: Any) -> dict[str, Any]:
    item = dict(row)
    item["project_id"] = int(item["project_id"])
    item["page_id"] = int(item["page_id"])
    item["grid_rows"] = int(item["grid_rows"])
    item["grid_cols"] = int(item["grid_cols"])
    item["dim"] = int(item["dim"])
    if "is_unread" in item:
        item["is_unread"] = bool(item["is_unread"])
    return item


def upsert_index_row(
    *,
    project_id: int,
    page_id: int,
    provider: str,
    model_name: str,
    grid_rows: int,
    grid_cols: int,
    dim: int,
    quant: str,
    vec_path: str,
    indexed_at: str | None = None,
) -> dict[str, Any]:
    """Insert or update a ``visual_index_pages`` metadata row."""
    stamp = indexed_at or _now_iso()
    with connect() as conn:
        conn.execute(
            "INSERT INTO visual_index_pages ("
            "project_id, page_id, provider, model_name, grid_rows, grid_cols, "
            "dim, quant, vec_path, indexed_at"
            ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(project_id, page_id, provider) DO UPDATE SET "
            "model_name=excluded.model_name, "
            "grid_rows=excluded.grid_rows, "
            "grid_cols=excluded.grid_cols, "
            "dim=excluded.dim, "
            "quant=excluded.quant, "
            "vec_path=excluded.vec_path, "
            "indexed_at=excluded.indexed_at",
            (
                int(project_id),
                int(page_id),
                str(provider),
                str(model_name),
                int(grid_rows),
                int(grid_cols),
                int(dim),
                str(quant),
                str(vec_path),
                stamp,
            ),
        )
        row = conn.execute(
            "SELECT * FROM visual_index_pages WHERE project_id=? AND page_id=? AND provider=?",
            (int(project_id), int(page_id), str(provider)),
        ).fetchone()
    assert row is not None
    return _decode_row(row)


def list_index_rows(project_id: int, provider: str | None = None) -> list[dict[str, Any]]:
    """Return active indexed page rows for ``project_id`` joined with page display metadata."""
    clauses = [
        "v.project_id = ?",
        "p.deleted_at IS NULL",
        "p.status != 'missing'",
    ]
    params: list[Any] = [int(project_id)]
    if provider is not None:
        clauses.append("v.provider = ?")
        params.append(str(provider))
    sql = (
        "SELECT v.project_id, v.page_id, v.provider, v.model_name, "
        "v.grid_rows, v.grid_cols, v.dim, v.quant, v.vec_path, v.indexed_at, "
        "p.rel_path, p.pdf_page, p.page_no, p.status, "
        "(NOT EXISTS (SELECT 1 FROM blocks b WHERE b.page_id = p.id)) AS is_unread "
        "FROM visual_index_pages v "
        "JOIN pages p ON p.id = v.page_id "
        f"WHERE {' AND '.join(clauses)} "
        f"ORDER BY {_ORDER_BY_P}, v.provider"
    )
    with connect() as conn:
        rows = conn.execute(sql, tuple(params)).fetchall()
    return [_decode_row(row) for row in rows]


def get_index_row(project_id: int, page_id: int, provider: str) -> dict[str, Any] | None:
    """Return one ``visual_index_pages`` row for an active page, or ``None``."""
    with connect() as conn:
        row = conn.execute(
            "SELECT v.project_id, v.page_id, v.provider, v.model_name, "
            "v.grid_rows, v.grid_cols, v.dim, v.quant, v.vec_path, v.indexed_at, "
            "p.rel_path, p.pdf_page, p.page_no, p.status, "
            "(NOT EXISTS (SELECT 1 FROM blocks b WHERE b.page_id = p.id)) AS is_unread "
            "FROM visual_index_pages v "
            "JOIN pages p ON p.id = v.page_id "
            "WHERE v.project_id=? AND v.page_id=? AND v.provider=? "
            "AND p.deleted_at IS NULL AND p.status != 'missing'",
            (int(project_id), int(page_id), str(provider)),
        ).fetchone()
    return _decode_row(row) if row is not None else None


def delete_project_provider(project_id: int, provider: str) -> int:
    """Delete all index rows and stored vector files for ``(project_id, provider)``."""
    with connect() as conn:
        cursor = conn.execute(
            "DELETE FROM visual_index_pages WHERE project_id=? AND provider=?",
            (int(project_id), str(provider)),
        )
        deleted = int(cursor.rowcount or 0)
    try:
        slug = _safe_provider_slug(provider)
        root = visual_index_root(project_id)
        provider_dir = (root / slug).resolve()
        if provider_dir != root and provider_dir.is_relative_to(root) and provider_dir.is_dir():
            shutil.rmtree(provider_dir, ignore_errors=True)
    except ValueError:
        pass
    return deleted


def count_indexed_pages(project_id: int) -> int:
    """Count distinct active pages in ``project_id`` with at least one visual index entry."""
    with connect() as conn:
        row = conn.execute(
            "SELECT COUNT(DISTINCT v.page_id) AS cnt "
            "FROM visual_index_pages v "
            "JOIN pages p ON p.id = v.page_id "
            "WHERE v.project_id=? AND p.deleted_at IS NULL AND p.status != 'missing'",
            (int(project_id),),
        ).fetchone()
    return int(row["cnt"] if row is not None else 0)


def provider_stats(project_id: int) -> list[dict[str, Any]]:
    """Aggregate per-provider counts and latest index timestamp for active pages."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT v.provider, MAX(v.model_name) AS model_name, "
            "COUNT(*) AS indexed_pages, MAX(v.indexed_at) AS last_indexed_at "
            "FROM visual_index_pages v "
            "JOIN pages p ON p.id = v.page_id "
            "WHERE v.project_id=? AND p.deleted_at IS NULL AND p.status != 'missing' "
            "GROUP BY v.provider "
            "ORDER BY v.provider",
            (int(project_id),),
        ).fetchall()
    return [
        {
            "provider": str(row["provider"]),
            "model_name": str(row["model_name"]),
            "indexed_pages": int(row["indexed_pages"]),
            "last_indexed_at": row["last_indexed_at"],
        }
        for row in rows
    ]
