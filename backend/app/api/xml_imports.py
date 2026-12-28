"""API endpoints for PAGE XML and ALTO XML annotation import."""

from __future__ import annotations

import asyncio
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, File, Form, Request, UploadFile

from .. import config
from ..errors import AppError
from ..services import auth as authsvc
from ..services import xml_import, zip_import
from ..services.i18n import parse_lang
from .deps import ResourceWrite

router = APIRouter(
    tags=["xml-imports"],
    dependencies=[Depends(authsvc.get_current_user)],
)


def _lang(request: Request) -> str:
    return parse_lang(request.headers.get("accept-language"))


def _project_or_404(project_id: int) -> None:
    from .projects import _get_project_or_404  # noqa: PLC0415

    _get_project_or_404(None, project_id)


async def _read_uploads(files: list[UploadFile], lang: str) -> list[xml_import.RawXmlInput]:
    if not files:
        raise AppError(400, "no_file_selected")
    uploads: list[xml_import.RawXmlInput] = []
    max_bytes = config.ZIP_MAX_ARCHIVE_BYTES
    total_read = 0
    for upload in files:
        chunks: list[bytes] = []
        file_bytes = 0
        while chunk := await upload.read(1 << 20):
            file_bytes += len(chunk)
            total_read += len(chunk)
            if total_read > max_bytes:
                raise AppError(
                    413,
                    "zip_too_large",
                    params={"mb": max_bytes // (1024 * 1024)},
                )
            chunks.append(chunk)
        uploads.append(
            xml_import.RawXmlInput(
                filename=upload.filename or "upload.xml",
                data=b"".join(chunks),
            )
        )
    return uploads


@router.post("/api/projects/{project_id}/import-annotations/preview")
async def preview_xml_import(
    project_id: int,
    request: Request,
    files: Annotated[list[UploadFile], File()],
    _auth: ResourceWrite,
) -> dict:
    """Dry-run preview of PAGE/ALTO XML or ZIP annotation import."""
    lang = _lang(request)
    await asyncio.to_thread(_project_or_404, project_id)
    uploads = await _read_uploads(files, lang)
    try:
        return await asyncio.to_thread(xml_import.preview_import, project_id, uploads, lang=lang)
    except zip_import.UploadError as exc:
        raise AppError(exc.status, exc.code, params=exc.params) from exc


@router.post("/api/projects/{project_id}/import-annotations")
async def commit_xml_import(
    project_id: int,
    request: Request,
    files: Annotated[list[UploadFile], File()],
    _auth: ResourceWrite,
    mode: Annotated[Literal["merge", "replace_drafts", "replace"], Form()] = "replace_drafts",
) -> dict:
    """Import PAGE/ALTO XML or ZIP annotations onto matching project pages."""
    lang = _lang(request)
    await asyncio.to_thread(_project_or_404, project_id)
    uploads = await _read_uploads(files, lang)
    try:
        return await asyncio.to_thread(
            xml_import.commit_import, project_id, uploads, mode=mode, lang=lang
        )
    except zip_import.UploadError as exc:
        raise AppError(exc.status, exc.code, params=exc.params) from exc
