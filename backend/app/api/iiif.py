"""Import of pages from a library's IIIF manifest: inspect, then a job to follow or stop."""

from __future__ import annotations

import threading
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field, StringConstraints

from ..errors import AppError
from ..services import auth as authsvc
from ..services import iiif_import
from ..services.i18n import parse_lang
from ._import_jobs import ImportJobRegistry, validate_collection_target
from .deps import ResourceRead, ResourceWrite

router = APIRouter(tags=["iiif"], dependencies=[Depends(authsvc.get_current_user)])

_registry = ImportJobRegistry(not_found_code="iiif_job_not_found", cancellable=True)


Url = Annotated[str, StringConstraints(strip_whitespace=True, min_length=8, max_length=4000)]


class IiifUrlIn(BaseModel):
    url: Url


class IiifImportIn(IiifUrlIn):
    first: int = Field(default=1, ge=1)
    # None: to the end.
    last: int | None = Field(default=None, ge=1)
    collection_id: int | None = None
    # A new collection with this name, or the existing one that has it.
    collection_name: (
        Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
        | None
    ) = None


def _lang(request: Request) -> str:
    return parse_lang(request.headers.get("accept-language"))


@router.post("/api/projects/{project_id}/iiif/inspect")
def inspect_manifest(
    project_id: int,
    payload: IiifUrlIn,
    request: Request,
    _auth: ResourceWrite,
) -> dict:
    return iiif_import.inspect(project_id, payload.url, _lang(request))


def _run(job_id: str, project_id: int, manifest, payload: IiifImportIn, lang: str) -> None:
    def progress(current: int, total: int) -> None:
        _registry.update(job_id, current=current, total=total)

    try:
        report = iiif_import.run_import(
            project_id,
            manifest,
            first=payload.first,
            last=payload.last,
            collection_id=payload.collection_id,
            collection_name=payload.collection_name,
            lang=lang,
            cancel=_registry.cancel_event(job_id),
            on_progress=progress,
        )
        outcome: dict = {"status": "done", "report": report}
    except Exception as exc:  # noqa: BLE001  (the job must end with a state the UI can show)
        outcome = {"status": "failed", "error": str(exc)}
    _registry.complete(project_id, job_id, **outcome)


@router.post("/api/projects/{project_id}/iiif/import")
def start_import(
    project_id: int,
    payload: IiifImportIn,
    request: Request,
    _auth: ResourceWrite,
) -> dict:
    from .projects import _get_project_or_404  # noqa: PLC0415

    lang = _lang(request)
    _get_project_or_404(None, project_id)
    validate_collection_target(project_id, payload.collection_id, payload.collection_name)
    manifest = iiif_import.read_manifest(payload.url, lang)
    total = len(manifest.canvases)
    last = payload.last or total
    if not payload.first <= last <= total:
        raise AppError(422, "iiif_range", params={"total": total})
    job_id = _registry.create(
        project_id,
        label=manifest.label,
        total=last - payload.first + 1,
    )
    threading.Thread(
        target=_run, args=(job_id, project_id, manifest, payload, lang), daemon=True
    ).start()
    return {"job_id": job_id}


@router.get("/api/projects/{project_id}/iiif/jobs")
def list_import_jobs(
    project_id: int,
    request: Request,
    _auth: ResourceRead,
) -> dict:
    from .projects import _get_project_or_404  # noqa: PLC0415

    _get_project_or_404(None, project_id)
    return {"items": _registry.list_for_project(project_id)}


@router.get("/api/projects/{project_id}/iiif/jobs/{job_id}")
def import_job(
    project_id: int,
    job_id: str,
    request: Request,
    _auth: ResourceRead,
) -> dict:
    return _registry.get(project_id, job_id)


@router.post("/api/projects/{project_id}/iiif/jobs/{job_id}/cancel")
def cancel_import(
    project_id: int,
    job_id: str,
    request: Request,
    _auth: ResourceWrite,
) -> dict:
    """Stop after the page being downloaded. The pages already imported stay."""
    _registry.cancel(project_id, job_id)
    return {"cancelling": True}
