"""API ZIP import: chunked upload, inspection, import job (docs/COLLECTIONS.md)."""

from __future__ import annotations

import asyncio
import threading
import time
import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field, StringConstraints
from starlette.requests import ClientDisconnect

from ..adapters import collections as collectionstore
from ..errors import AppError
from ..services import auth as authsvc
from ..services import zip_import
from ..services.i18n import msg, parse_lang
from .deps import ResourceRead, ResourceWrite

router = APIRouter(
    tags=["zip-imports"],
    dependencies=[Depends(authsvc.get_current_user)],
)

_jobs: dict[str, dict] = {}
_jobs_lock = threading.Lock()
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


class ZipUploadIn(BaseModel):
    filename: str = Field(min_length=1, max_length=255)
    size: int = Field(ge=0)


class ZipImportIn(BaseModel):
    # `collections`: one collection per first-level folder; `flat`: every page
    # into `collection_id` (`null` is "no collection").
    layout: Literal["collections", "flat"]
    collection_id: int | None = None
    # A flat import into a new collection with this name (an existing one with
    # the same name, in any case, is reused). Exclusive with `collection_id`.
    collection_name: (
        Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
        | None
    ) = None
    # Optional folder filter when `layout == 'collections'` (or flat partial import).
    include_folders: list[str] | None = None
    # Whether to import bundled PAGE/ALTO XML annotations detected in the archive.
    import_annotations: bool = True
    # Conflict resolution mode for bundled XML annotations on matched pages.
    annotation_mode: Literal["merge", "replace_drafts", "replace"] = "replace_drafts"


def _lang(request: Request) -> str:
    return parse_lang(request.headers.get("accept-language"))


def _refusal(exc: zip_import.UploadError, lang: str) -> HTTPException:
    return AppError(exc.status, exc.code, params=exc.params)


def _project_or_404(project_id: int) -> None:
    from .projects import _get_project_or_404  # noqa: PLC0415

    _get_project_or_404(None, project_id)


@router.post("/api/projects/{project_id}/zip-uploads", status_code=201)
def start_upload(
    project_id: int,
    payload: ZipUploadIn,
    request: Request,
    _auth: ResourceWrite,
) -> dict:
    _project_or_404(project_id)
    try:
        return zip_import.start_upload(project_id, payload.filename, payload.size)
    except zip_import.UploadError as exc:
        raise _refusal(exc, _lang(request)) from exc


@router.put("/api/projects/{project_id}/zip-uploads/{upload_id}")
async def upload_chunk(
    project_id: int,
    upload_id: str,
    request: Request,
    offset: Annotated[int, Query(ge=0)],
    _auth: ResourceWrite,
) -> dict:
    lang = _lang(request)
    declared = int(request.headers.get("content-length") or 0)
    if declared > zip_import.config.ZIP_CHUNK_BYTES:
        raise AppError(413, "zip_chunk_too_large")
    try:
        data = await request.body()
    except ClientDisconnect as exc:
        # The connection dropped mid-piece: nothing was written, the browser asks
        # where the upload stands and sends the piece again.
        raise AppError(400, "zip_chunk_interrupted") from exc
    try:
        return await asyncio.to_thread(zip_import.append_chunk, project_id, upload_id, offset, data)
    except zip_import.UploadError as exc:
        raise _refusal(exc, lang) from exc


@router.get("/api/projects/{project_id}/zip-uploads/{upload_id}")
def upload_status(
    project_id: int,
    upload_id: str,
    request: Request,
    _auth: ResourceWrite,
) -> dict:
    """How many bytes arrived: where an interrupted upload resumes."""
    try:
        return zip_import.status(project_id, upload_id)
    except zip_import.UploadError as exc:
        raise _refusal(exc, _lang(request)) from exc


@router.delete("/api/projects/{project_id}/zip-uploads/{upload_id}")
def cancel_upload(
    project_id: int,
    upload_id: str,
    request: Request,
    _auth: ResourceWrite,
) -> dict:
    try:
        zip_import.cancel(project_id, upload_id)
    except zip_import.UploadError as exc:
        raise _refusal(exc, _lang(request)) from exc
    return {"cancelled": True}


@router.post("/api/projects/{project_id}/zip-uploads/{upload_id}/inspect")
def inspect_upload(
    project_id: int,
    upload_id: str,
    request: Request,
    _auth: ResourceWrite,
) -> dict:
    try:
        return zip_import.inspect(project_id, upload_id)
    except zip_import.UploadError as exc:
        raise _refusal(exc, _lang(request)) from exc


def _run_job(job_id: str, project_id: int, upload_id: str, payload: ZipImportIn, lang: str) -> None:
    def progress(phase: str, current: int, total: int) -> None:
        with _jobs_lock:
            if job_id in _jobs:
                _jobs[job_id].update(
                    phase=phase, current=current, total=total, updated_at=time.time()
                )

    try:
        report = zip_import.run_import(
            project_id,
            upload_id,
            layout=payload.layout,
            collection_id=payload.collection_id,
            collection_name=payload.collection_name,
            include_folders=payload.include_folders,
            import_annotations=payload.import_annotations,
            annotation_mode=payload.annotation_mode,
            lang=lang,
            on_progress=progress,
        )
    except zip_import.UploadError as exc:
        with _jobs_lock:
            if job_id in _jobs:
                _jobs[job_id].update(
                    status="failed", error=msg(exc.code, lang, **exc.params), updated_at=time.time()
                )
            _prune_jobs_locked(project_id)
        return
    except Exception as exc:  # noqa: BLE001  (the job must end with a state the UI can show)
        with _jobs_lock:
            if job_id in _jobs:
                _jobs[job_id].update(status="failed", error=str(exc), updated_at=time.time())
            _prune_jobs_locked(project_id)
        return
    with _jobs_lock:
        if job_id in _jobs:
            _jobs[job_id].update(status="done", report=report, updated_at=time.time())
        _prune_jobs_locked(project_id)


@router.post("/api/projects/{project_id}/zip-uploads/{upload_id}/import")
def import_upload(
    project_id: int,
    upload_id: str,
    payload: ZipImportIn,
    request: Request,
    _auth: ResourceWrite,
) -> dict:
    lang = _lang(request)
    if payload.collection_id is not None and payload.collection_name:
        raise AppError(422, "zip_target_ambiguous")
    if (
        payload.collection_id is not None
        and collectionstore.get(project_id, payload.collection_id) is None
    ):
        raise AppError(404, "collection_not_found")
    try:
        # Refuse at once what the job would refuse: an unknown, incomplete or
        # already imported archive, or one over a global limit.
        zip_import.inspect(project_id, upload_id)
        filename = zip_import.upload_filename(project_id, upload_id)
    except zip_import.UploadError as exc:
        raise _refusal(exc, lang) from exc
    job_id = uuid.uuid4().hex
    now = time.time()
    with _jobs_lock:
        _prune_jobs_locked(project_id, now=now)
        _jobs[job_id] = {
            "id": job_id,
            "project_id": project_id,
            "filename": filename,
            "status": "running",
            "phase": "extracting",
            "current": 0,
            "total": 0,
            "report": None,
            "error": None,
            "created_at": now,
            "updated_at": now,
        }
    threading.Thread(
        target=_run_job, args=(job_id, project_id, upload_id, payload, lang), daemon=True
    ).start()
    return {"job_id": job_id}


@router.get("/api/projects/{project_id}/zip-jobs")
def list_import_jobs(
    project_id: int,
    request: Request,
    _auth: ResourceRead,
) -> dict:
    _project_or_404(project_id)
    with _jobs_lock:
        _prune_jobs_locked(project_id)
        items = [dict(job) for job in _jobs.values() if job.get("project_id") == project_id]
    items.sort(
        key=lambda j: (
            0 if j.get("status") == "running" else 1,
            -float(j.get("updated_at") or j.get("created_at") or 0.0),
        )
    )
    return {"items": items}


@router.get("/api/projects/{project_id}/zip-jobs/{job_id}")
def import_job(
    project_id: int,
    job_id: str,
    request: Request,
    _auth: ResourceRead,
) -> dict:
    with _jobs_lock:
        job = _jobs.get(job_id)
        job = dict(job) if job else None
    if not job or job.get("project_id") != project_id:
        raise AppError(404, "zip_job_not_found")
    return job
