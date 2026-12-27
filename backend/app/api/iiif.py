"""Import of pages from a library's IIIF manifest: inspect, then a job to follow or stop."""

from __future__ import annotations

import threading
import time
import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field, StringConstraints

from ..adapters import collections as collectionstore
from ..errors import AppError
from ..services import auth as authsvc
from ..services import iiif_import
from ..services.i18n import parse_lang
from .deps import ResourceRead, ResourceWrite

router = APIRouter(tags=["iiif"], dependencies=[Depends(authsvc.get_current_user)])

_jobs: dict[str, dict] = {}
_cancels: dict[str, threading.Event] = {}
_lock = threading.Lock()
_JOB_TTL_SECONDS = 3600.0
_MAX_RECENT_JOBS_PER_PROJECT = 20


def _prune_jobs_locked(project_id: int, now: float | None = None) -> None:
    """Keep all running jobs and at most _MAX_RECENT_JOBS_PER_PROJECT recent finished jobs per project."""
    cutoff = (time.time() if now is None else now) - _JOB_TTL_SECONDS
    finished = [
        (jid, job)
        for jid, job in _jobs.items()
        if job.get("project_id") == project_id and job.get("status") != "running"
    ]
    finished.sort(
        key=lambda pair: float(pair[1].get("updated_at") or pair[1].get("created_at") or 0.0),
        reverse=True,
    )
    for idx, (jid, job) in enumerate(finished):
        ts = float(job.get("updated_at") or job.get("created_at") or 0.0)
        if idx >= _MAX_RECENT_JOBS_PER_PROJECT or ts < cutoff:
            _jobs.pop(jid, None)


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
        with _lock:
            if job_id in _jobs:
                _jobs[job_id].update(current=current, total=total, updated_at=time.time())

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
        outcome = {"status": "done", "report": report, "updated_at": time.time()}
    except Exception as exc:  # noqa: BLE001  (the job must end with a state the UI can show)
        outcome = {"status": "failed", "error": str(exc), "updated_at": time.time()}
    with _lock:
        if job_id in _jobs:
            _jobs[job_id].update(outcome)
        _cancels.pop(job_id, None)
        _prune_jobs_locked(project_id)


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
    now = time.time()
    with _lock:
        _prune_jobs_locked(project_id, now=now)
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
            "created_at": now,
            "updated_at": now,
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


@router.get("/api/projects/{project_id}/iiif/jobs")
def list_import_jobs(
    project_id: int,
    request: Request,
    _auth: ResourceRead,
) -> dict:
    from .projects import _get_project_or_404  # noqa: PLC0415

    _get_project_or_404(None, project_id)
    with _lock:
        _prune_jobs_locked(project_id)
        items = [dict(job) for job in _jobs.values() if job.get("project_id") == project_id]
    items.sort(
        key=lambda j: (
            0 if j.get("status") == "running" else 1,
            -float(j.get("updated_at") or j.get("created_at") or 0.0),
        )
    )
    return {"items": items}


@router.get("/api/projects/{project_id}/iiif/jobs/{job_id}")
def import_job(
    project_id: int,
    job_id: str,
    request: Request,
    _auth: ResourceRead,
) -> dict:
    return _job(project_id, job_id, request)


@router.post("/api/projects/{project_id}/iiif/jobs/{job_id}/cancel")
def cancel_import(
    project_id: int,
    job_id: str,
    request: Request,
    _auth: ResourceWrite,
) -> dict:
    """Stop after the page being downloaded. The pages already imported stay."""
    _job(project_id, job_id, request)
    with _lock:
        if event := _cancels.get(job_id):
            event.set()
    return {"cancelling": True}
