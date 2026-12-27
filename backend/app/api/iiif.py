"""Import of pages from a library's IIIF manifest: inspect, then a job to follow or stop."""

from __future__ import annotations

import threading
import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field, StringConstraints

from ..adapters import collections as collectionstore
from ..errors import AppError
from ..services import auth as authsvc
from ..services import iiif_import
from ..services.i18n import parse_lang
from .deps import require_resource

router = APIRouter(tags=["iiif"], dependencies=[Depends(authsvc.get_current_user)])

_jobs: dict[str, dict] = {}
_cancels: dict[str, threading.Event] = {}
_lock = threading.Lock()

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
    _auth: dict = Depends(require_resource(write=True)),
) -> dict:
    return iiif_import.inspect(project_id, payload.url, _lang(request))


def _run(job_id: str, project_id: int, manifest, payload: IiifImportIn, lang: str) -> None:
    def progress(current: int, total: int) -> None:
        with _lock:
            _jobs[job_id].update(current=current, total=total)

    try:
        report = iiif_import.run_import(
            project_id,
            manifest,
            first=payload.first,
            last=payload.last,
            collection_id=payload.collection_id,
            collection_name=payload.collection_name,
            lang=lang,
            cancel=_cancels[job_id],
            on_progress=progress,
        )
        outcome = {"status": "done", "report": report}
    except Exception as exc:  # noqa: BLE001  (the job must end with a state the UI can show)
        outcome = {"status": "failed", "error": str(exc)}
    with _lock:
        _jobs[job_id].update(outcome)
        _cancels.pop(job_id, None)


@router.post("/api/projects/{project_id}/iiif/import")
def start_import(
    project_id: int,
    payload: IiifImportIn,
    request: Request,
    _auth: dict = Depends(require_resource(write=True)),
) -> dict:
    from .projects import _get_project_or_404  # noqa: PLC0415

    lang = _lang(request)
    _get_project_or_404(None, project_id)
    if payload.collection_id is not None and payload.collection_name:
        raise AppError(422, "zip_target_ambiguous")
    if (
        payload.collection_id is not None
        and collectionstore.get(project_id, payload.collection_id) is None
    ):
        raise AppError(404, "collection_not_found")
    manifest = iiif_import.read_manifest(payload.url, lang)
    total = len(manifest.canvases)
    last = payload.last or total
    if not payload.first <= last <= total:
        raise AppError(422, "iiif_range", params={"total": total})
    job_id = uuid.uuid4().hex
    with _lock:
        _cancels[job_id] = threading.Event()
        _jobs[job_id] = {
            "id": job_id,
            "project_id": project_id,
            "status": "running",
            "label": manifest.label,
            "current": 0,
            "total": last - payload.first + 1,
            "report": None,
            "error": None,
        }
    threading.Thread(
        target=_run, args=(job_id, project_id, manifest, payload, lang), daemon=True
    ).start()
    return {"job_id": job_id}


def _job(project_id: int, job_id: str, request: Request) -> dict:
    with _lock:
        job = dict(_jobs.get(job_id) or {})
    # The job must belong to the project the caller was authorised on.
    if job.get("project_id") != project_id:
        raise AppError(404, "iiif_job_not_found")
    return job


@router.get("/api/projects/{project_id}/iiif/jobs/{job_id}")
def import_job(
    project_id: int,
    job_id: str,
    request: Request,
    _auth: dict = Depends(require_resource(write=False)),
) -> dict:
    return _job(project_id, job_id, request)


@router.post("/api/projects/{project_id}/iiif/jobs/{job_id}/cancel")
def cancel_import(
    project_id: int,
    job_id: str,
    request: Request,
    _auth: dict = Depends(require_resource(write=True)),
) -> dict:
    """Stop after the page being downloaded. The pages already imported stay."""
    _job(project_id, job_id, request)
    with _lock:
        if event := _cancels.get(job_id):
            event.set()
    return {"cancelling": True}
