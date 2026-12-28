"""Tables of the same structure assembled into one dataset."""

from __future__ import annotations

import os
import tempfile
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask

from ..schemas import TableSeriesOut, TableSeriesPreview
from ..services import auth as authsvc
from ..services import table_series
from ..services.i18n import parse_lang
from .deps import ResourceRead

router = APIRouter(tags=["table-series"], dependencies=[Depends(authsvc.get_current_user)])


@router.get(
    "/api/projects/{project_id}/table-series",
    response_model=TableSeriesOut,
    response_model_exclude_unset=True,
)
def list_table_series(
    project_id: int,
    _auth: ResourceRead,
    verified_only: bool = False,
    include_preview: bool = False,
    continuations: bool = True,
) -> dict:
    return table_series.list_series(
        project_id,
        verified_only=verified_only,
        include_preview=include_preview,
        continuations=continuations,
    )


@router.get(
    "/api/projects/{project_id}/table-series/{series_id}", response_model=TableSeriesPreview
)
def preview_table_series(
    project_id: int,
    series_id: str,
    request: Request,
    _auth: ResourceRead,
    continuations: bool = True,
    verified_only: bool = False,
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
    _auth: ResourceRead,
    fmt: Annotated[Literal["xlsx", "parquet", "csv"], Query(alias="format")] = "xlsx",
    continuations: bool = True,
    verified_only: bool = False,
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
