"""Dataset API: building and state of a project's dataset."""

from __future__ import annotations

import json
import logging
import shutil
from typing import Literal

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field

from ..db import connect
from ..errors import AppError, raise_mapped_error
from ..services import auth as authsvc
from ..services import collections as collectionsvc
from ..services import dataset_builder as builder
from ..services import export_formats, paddle_dataset
from ..services.i18n import parse_lang
from .deps import ResourceRead, ResourceWrite

router = APIRouter(
    tags=["datasets"],
    dependencies=[Depends(authsvc.get_current_user)],
)
logger = logging.getLogger(__name__)


class DatasetScope(BaseModel):
    """The whole project, or chosen collections (and/or the pages without one)."""

    kind: Literal["project", "collections"] = "project"
    collection_ids: list[int] = Field(default_factory=list, max_length=1000)
    include_unassigned: bool = False


class BuildRequest(BaseModel):
    split_ratio: float = Field(default=0.90, gt=0.0, lt=1.0)
    seed: int = 42
    split_strategy: str = Field(
        default="page", pattern="^(page|issue|year|source|scanner|collection|page_type)$"
    )
    split_mode: Literal["auto", "manual"] = "auto"
    validation_page_ids: list[int] | None = Field(default=None, max_length=10000)
    validation_scope: DatasetScope | None = None
    adapter_id: str = "monkeyocrv2-parsing"
    approved_only: bool = False
    pilot_only: bool = False
    table_band_rows: int = Field(default=15, ge=4, le=100)
    table_band_overlap: int = Field(default=2, ge=0, le=20)
    include_full_tables: bool = True
    exclude_unclear_gap: bool = False
    scope: DatasetScope = Field(default_factory=DatasetScope)


class PaddleBuildRequest(BaseModel):
    split_ratio: float = Field(default=0.90, gt=0.0, lt=1.0)
    seed: int = 42
    approved_only: bool = True
    split_mode: Literal["auto", "manual"] = "auto"
    validation_page_ids: list[int] | None = Field(default=None, max_length=10000)
    validation_scope: DatasetScope | None = None


def _require_project(project_id: int) -> None:
    from ..api.projects import _get_project_or_404  # noqa: PLC0415

    with connect() as conn:
        _get_project_or_404(conn, project_id)


@router.post("/api/projects/{project_id}/datasets/build")
def build_dataset(
    project_id: int,
    payload: BuildRequest,
    request: Request,
    _auth: ResourceWrite,
) -> dict:
    lang = parse_lang(request.headers.get("accept-language"))
    _require_project(project_id)
    try:
        return builder.build_datasets(
            project_id,
            payload.split_ratio,
            payload.seed,
            payload.split_strategy,
            payload.adapter_id,
            payload.approved_only,
            payload.pilot_only,
            payload.table_band_rows,
            payload.table_band_overlap,
            payload.include_full_tables,
            lang=lang,
            scope=payload.scope.model_dump(),
            exclude_unclear_gap=payload.exclude_unclear_gap,
            split_mode=payload.split_mode,
            validation_page_ids=payload.validation_page_ids,
            validation_scope=(
                payload.validation_scope.model_dump()
                if payload.validation_scope is not None
                else None
            ),
        )
    except (collectionsvc.ScopeError, builder.ManualSplitError) as exc:
        raise AppError(exc.status, exc.code) from exc
    except ValueError as exc:
        raise_mapped_error(400, "dataset_export_failed", exc, logger=logger)


@router.get("/api/projects/{project_id}/datasets")
def get_dataset(
    project_id: int,
    _auth: ResourceRead,
) -> dict:
    _require_project(project_id)
    report_path = builder._project_dir(project_id) / "dataset" / "report.json"  # noqa: SLF001
    if not report_path.exists():
        return {"built": False, "report": None}
    try:
        report = json.loads(report_path.read_text(encoding="utf-8"))
    except (TypeError, ValueError):
        return {"built": False, "report": None}
    return {
        "built": True,
        "report": report,
        "stale": builder.snapshot_staleness(project_id, report) is not None,
    }


@router.delete("/api/projects/{project_id}/datasets")
def delete_dataset(
    project_id: int,
    _auth: ResourceWrite,
) -> dict:
    """Remove generated dataset artifacts for a project without touching source pages."""
    _require_project(project_id)
    dataset_dir = builder._project_dir(project_id) / "dataset"  # noqa: SLF001
    if not dataset_dir.exists():
        return {"deleted": False}
    shutil.rmtree(dataset_dir)
    return {"deleted": True}


@router.post("/api/projects/{project_id}/datasets/build-paddle")
def build_paddle_dataset(
    project_id: int,
    payload: PaddleBuildRequest,
    _auth: ResourceWrite,
) -> dict:
    """Create the PaddleX (COCO layout) and PP-OCR rec (one cell per line) views.

    They are two models *different* from PaddleOCR-VL: the detector learns where a table is, the
    line recogniser learns the single cell and is the local engine used by the OCR prefill. The
    VLM (PaddleOCR-VL) is trained from the Training Center instead, which writes the `messages`
    view of its run.
    """
    _require_project(project_id)
    try:
        return paddle_dataset.build(
            project_id,
            payload.split_ratio,
            payload.seed,
            payload.approved_only,
            split_mode=payload.split_mode,
            validation_page_ids=payload.validation_page_ids,
            validation_scope=(
                payload.validation_scope.model_dump()
                if payload.validation_scope is not None
                else None
            ),
        )
    except (collectionsvc.ScopeError, builder.ManualSplitError) as exc:
        raise AppError(exc.status, exc.code) from exc
    except (OSError, ValueError) as exc:
        raise_mapped_error(400, "dataset_export_failed", exc, logger=logger)


@router.post("/api/projects/{project_id}/datasets/export/{format_name}")
def export_dataset_format(
    project_id: int,
    format_name: str,
    _auth: ResourceWrite,
) -> dict:
    """Export the same ground truth in a format not tied to ms-swift."""
    _require_project(project_id)
    if format_name not in {"internal", "coco", "html", "page", "alto"}:
        raise AppError(400, "format_unsupported")
    return export_formats.export_formats(project_id, (format_name,))
