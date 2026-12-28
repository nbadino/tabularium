"""API ZIP import: chunked upload, inspection, import job (docs/COLLECTIONS.md)."""

from __future__ import annotations

import asyncio
import threading
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field, StringConstraints
from starlette.requests import ClientDisconnect

from ..errors import AppError
from ..services import auth as authsvc
from ..services import zip_import
from ..services.i18n import msg, parse_lang
from ._import_jobs import ImportJobRegistry, validate_collection_target
from .deps import ResourceRead, ResourceWrite

router = APIRouter(
    tags=["zip-imports"],
    dependencies=[Depends(authsvc.get_current_user)],
)

_registry = ImportJobRegistry(not_found_code="zip_job_not_found")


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
        _registry.update(job_id, phase=phase, current=current, total=total)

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
        outcome: dict = {"status": "done", "report": report}
    except zip_import.UploadError as exc:
        outcome = {"status": "failed", "error": msg(exc.code, lang, **exc.params)}
    except Exception as exc:  # noqa: BLE001  (the job must end with a state the UI can show)
        outcome = {"status": "failed", "error": str(exc)}
    _registry.complete(project_id, job_id, **outcome)


@router.post("/api/projects/{project_id}/zip-uploads/{upload_id}/import")
def import_upload(
    project_id: int,
    upload_id: str,
    payload: ZipImportIn,
    request: Request,
    _auth: ResourceWrite,
) -> dict:
    lang = _lang(request)
    validate_collection_target(project_id, payload.collection_id, payload.collection_name)
    try:
        # Refuse at once what the job would refuse: an unknown, incomplete or
        # already imported archive, or one over a global limit.
        zip_import.inspect(project_id, upload_id)
        filename = zip_import.upload_filename(project_id, upload_id)
    except zip_import.UploadError as exc:
        raise _refusal(exc, lang) from exc
    job_id = _registry.create(project_id, filename=filename, phase="extracting")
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
    return {"items": _registry.list_for_project(project_id)}


@router.get("/api/projects/{project_id}/zip-jobs/{job_id}")
def import_job(
    project_id: int,
    job_id: str,
    request: Request,
    _auth: ResourceRead,
) -> dict:
    return _registry.get(project_id, job_id)
