"""The citable package of a project's tables: its description, and the ZIP."""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask

from ..adapters import projects as projectstore
from ..errors import AppError
from ..schemas import DepositMetadata
from ..services import auth as authsvc
from ..services import deposit
from ..services.i18n import parse_lang
from .deps import require_resource

router = APIRouter(tags=["deposit"], dependencies=[Depends(authsvc.get_current_user)])


def _existing(project_id: int) -> None:
    if projectstore.get(project_id) is None:
        raise AppError(404, "project_not_found")


@router.get("/api/projects/{project_id}/deposit", response_model=DepositMetadata)
def read_deposit(project_id: int, _auth: dict = Depends(require_resource(write=False))) -> dict:
    _existing(project_id)
    return deposit.get_metadata(project_id)


@router.put("/api/projects/{project_id}/deposit", response_model=DepositMetadata)
def save_deposit(
    project_id: int,
    payload: DepositMetadata,
    _auth: dict = Depends(require_resource(write=True)),
) -> dict:
    _existing(project_id)
    return deposit.save_metadata(project_id, payload.model_dump())


@router.get("/api/projects/{project_id}/deposit/package")
def download_deposit(
    project_id: int,
    request: Request,
    series: list[str] | None = Query(default=None),
    continuations: bool = True,
    verified_only: bool = True,
    _auth: dict = Depends(require_resource(write=False)),
) -> FileResponse:
    """The package of the chosen series, all of them when none is named."""
    _existing(project_id)
    work = Path(tempfile.mkdtemp(prefix="tabularium-deposit-"))
    try:
        archive = deposit.build(
            project_id,
            work,
            series_ids=series,
            continuations=continuations,
            verified_only=verified_only,
            lang=parse_lang(request.headers.get("accept-language")),
        )
    except BaseException:
        shutil.rmtree(work, ignore_errors=True)
        raise
    return FileResponse(
        archive,
        media_type="application/zip",
        filename=archive.name,
        background=BackgroundTask(shutil.rmtree, work, ignore_errors=True),
    )
