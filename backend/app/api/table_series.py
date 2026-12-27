"""Tables of the same structure assembled into one dataset."""

from __future__ import annotations

import os
import tempfile
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask

from ..schemas import TableSeriesOut, TableSeriesPreview
from ..services import auth as authsvc
from ..services import table_series
from ..services.i18n import parse_lang
from .deps import require_resource

router = APIRouter(tags=["table-series"], dependencies=[Depends(authsvc.get_current_user)])


@router.get("/api/projects/{project_id}/table-series", response_model=TableSeriesOut)
def list_table_series(
    project_id: int,
    verified_only: bool = False,
    _auth: dict = Depends(require_resource(write=False)),
) -> dict:
    return table_series.list_series(project_id, verified_only=verified_only)


@router.get(
    "/api/projects/{project_id}/table-series/{series_id}", response_model=TableSeriesPreview
)
def preview_table_series(
    project_id: int,
    series_id: str,
    request: Request,
    continuations: bool = True,
    verified_only: bool = False,
    _auth: dict = Depends(require_resource(write=False)),
) -> dict:
    """The first rows of the assembled table."""
    return table_series.preview(
        project_id,
        series_id,
        continuations=continuations,
        verified_only=verified_only,
        lang=parse_lang(request.headers.get("accept-language")),
    )


@router.get("/api/projects/{project_id}/table-series/{series_id}/export")
def export_table_series(
    project_id: int,
    series_id: str,
    request: Request,
    fmt: Literal["xlsx", "parquet", "csv"] = Query(default="xlsx", alias="format"),
    continuations: bool = True,
    verified_only: bool = False,
    _auth: dict = Depends(require_resource(write=False)),
) -> FileResponse:
    handle, name = tempfile.mkstemp(suffix=f".{fmt}", prefix="tabularium-series-")
    os.close(handle)
    path = Path(name)
    try:
        table_series.export(
            project_id,
            series_id,
            fmt,
            path,
            continuations=continuations,
            verified_only=verified_only,
            base_url=os.environ.get("TABULARIUM_PUBLIC_URL", "").strip() or str(request.base_url),
            lang=parse_lang(request.headers.get("accept-language")),
        )
    except BaseException:
        path.unlink(missing_ok=True)
        raise
    return FileResponse(
        path,
        media_type=table_series.FORMATS[fmt],
        filename=f"project-{project_id}-tables-{series_id}.{fmt}",
        background=BackgroundTask(path.unlink, missing_ok=True),
    )
