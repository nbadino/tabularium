"""API endpoints for PAGE XML and ALTO XML annotation import."""
from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile

from .. import config
from ..services import auth as authsvc
from ..services import xml_import
from ..services import zip_import
from ..services.i18n import msg, parse_lang
from .deps import require_resource

router = APIRouter(
    tags=["xml-imports"],
    dependencies=[Depends(authsvc.get_current_user)],
)


def _lang(request: Request) -> str:
    return parse_lang(request.headers.get("accept-language"))


def _project_or_404(project_id: int) -> None:
    from .projects import _get_project_or_404  # noqa: PLC0415

    _get_project_or_404(None, project_id)


async def _read_uploads(
    files: list[UploadFile], lang: str
) -> list[xml_import.RawXmlInput]:
    if not files:
        raise HTTPException(status_code=400, detail=msg("no_file_selected", lang))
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
                raise HTTPException(
                    status_code=413,
                    detail=msg("zip_too_large", lang, mb=max_bytes // (1024 * 1024)),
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
    files: list[UploadFile] = File(...),
    _auth: dict = Depends(require_resource(write=True)),
) -> dict:
    """Dry-run preview of PAGE/ALTO XML or ZIP annotation import."""
    lang = _lang(request)
    _project_or_404(project_id)
    uploads = await _read_uploads(files, lang)
    try:
        return xml_import.preview_import(project_id, uploads, lang=lang)
    except zip_import.UploadError as exc:
        raise HTTPException(
            status_code=exc.status, detail=msg(exc.code, lang, **exc.params)
        ) from exc


@router.post("/api/projects/{project_id}/import-annotations")
async def commit_xml_import(
    project_id: int,
    request: Request,
    files: list[UploadFile] = File(...),
    mode: Literal["merge", "replace_drafts", "replace"] = Form("replace_drafts"),
    _auth: dict = Depends(require_resource(write=True)),
) -> dict:
    """Import PAGE/ALTO XML or ZIP annotations onto matching project pages."""
    lang = _lang(request)
    _project_or_404(project_id)
    uploads = await _read_uploads(files, lang)
    try:
        return xml_import.commit_import(project_id, uploads, mode=mode, lang=lang)
    except zip_import.UploadError as exc:
        raise HTTPException(
            status_code=exc.status, detail=msg(exc.code, lang, **exc.params)
        ) from exc
