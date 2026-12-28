"""API of the persistent bulk recognition sessions."""

from __future__ import annotations

from typing import Annotated, Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import JSONResponse, PlainTextResponse, Response, StreamingResponse
from pydantic import BaseModel, Field

from ..adapters import collections as collectionstore
from ..adapters import runs as runstore
from ..errors import AppError
from ..services import auth as authsvc
from ..services import recognition as recognitionsvc
from ..services.i18n import parse_lang
from .deps import CurrentUser, ResourceRead, ResourceWrite

router = APIRouter(
    tags=["recognition"],
    dependencies=[Depends(authsvc.get_current_user)],
)


class RecognitionRunCreate(BaseModel):
    page_ids: list[int] = Field(min_length=1, max_length=10000)
    engine: Literal["model", "ocr"] = "model"
    mode: Literal["merge", "replace_drafts", "replace_all"] = "replace_drafts"
    # `replace_all` deletes human/verified annotations and resets approved pages
    # to review: require explicit confirmation from the caller (R9).
    confirm: bool = False
    # `document`: the pages go to the model together (models that parse whole
    # documents, e.g. Unlimited-OCR 2); otherwise like `native`.
    model_mode: Literal["native", "two_stage", "end2end", "document"] = "native"
    stop_policy: Literal["none", "disable_inference"] = "disable_inference"
    # A saved model (compute profile) to read with instead of the active one.
    profile_id: int | None = None


@router.get("/api/recognition-runs")
def list_recognition_runs(
    user: CurrentUser,
    project_id: Annotated[int | None, Query()] = None,
) -> dict:
    if project_id is not None:
        authsvc.require_project_access(project_id, user, write=False)
    runs = recognitionsvc.list_runs(project_id)
    if project_id is None and not authsvc.is_admin(user):
        runs = [
            run
            for run in runs
            if authsvc.get_project_access(int(run["project_id"]), user) is not None
        ]
    return {"items": runs}


@router.post("/api/projects/{project_id}/recognition-runs", status_code=202)
def create_recognition_run(
    project_id: int,
    payload: RecognitionRunCreate,
    request: Request,
    user: ResourceWrite,
) -> dict:
    lang = parse_lang(request.headers.get("accept-language"))
    if payload.mode == "replace_all" and not payload.confirm:
        raise AppError(409, "prefill_confirm")
    if payload.stop_policy != "none" and payload.profile_id is None and not authsvc.is_admin(user):
        raise AppError(403, "only_admin_inference_off")
    return recognitionsvc.create_run(
        project_id,
        payload.page_ids,
        engine=payload.engine,
        mode=payload.mode,
        model_mode=payload.model_mode,
        stop_policy=payload.stop_policy,
        owner_id=user.get("id"),
        lang=lang,
        profile_id=payload.profile_id,
    )


@router.get("/api/projects/{project_id}/recognition-runs/{run_id}")
def get_recognition_run(
    project_id: int,
    run_id: int,
    _user: ResourceRead,
    result_page: int | None = None,
) -> dict:
    # The raw output travels only for the requested page: the page list does not show it, and it
    # weighed megabytes on a long session.
    run = recognitionsvc.get_run(run_id, results=result_page if result_page is not None else "none")
    if int(run["project_id"]) != project_id:
        raise AppError(404, "recognition_session_not_found")
    return run


def _run_in_project_or_404(run_id: int, project_id: int) -> None:
    """Ownership from the run row alone: decoding every page's output just to compare
    project ids was the heaviest part of cancel, retry and export."""
    row = runstore.get(run_id)
    if row is None or int(row["project_id"]) != project_id:
        raise AppError(404, "recognition_session_not_found")


@router.post("/api/projects/{project_id}/recognition-runs/{run_id}/cancel")
def cancel_recognition_run(
    project_id: int,
    run_id: int,
    _user: ResourceWrite,
) -> dict:
    _run_in_project_or_404(run_id, project_id)
    return recognitionsvc.cancel_run(run_id)


@router.post("/api/projects/{project_id}/recognition-runs/{run_id}/pause")
def pause_recognition_run(
    project_id: int,
    run_id: int,
    request: Request,
    _user: ResourceWrite,
) -> dict:
    _run_in_project_or_404(run_id, project_id)
    return recognitionsvc.pause_run(run_id, parse_lang(request.headers.get("accept-language")))


@router.post("/api/projects/{project_id}/recognition-runs/{run_id}/resume")
def resume_recognition_run(
    project_id: int,
    run_id: int,
    request: Request,
    _user: ResourceWrite,
) -> dict:
    _run_in_project_or_404(run_id, project_id)
    return recognitionsvc.resume_run(run_id, parse_lang(request.headers.get("accept-language")))


@router.post("/api/projects/{project_id}/recognition-runs/{run_id}/retry", status_code=202)
def retry_recognition_run(
    project_id: int,
    run_id: int,
    request: Request,
    user: ResourceWrite,
) -> dict:
    _run_in_project_or_404(run_id, project_id)
    return recognitionsvc.retry_failed_run(
        run_id,
        owner_id=user.get("id"),
        allow_stop=authsvc.is_admin(user),
        lang=parse_lang(request.headers.get("accept-language")),
    )


@router.get("/api/projects/{project_id}/recognition-runs/{run_id}/export")
def export_recognition_run(
    project_id: int,
    run_id: int,
    request: Request,
    _user: ResourceRead,
    scope: Literal["raw", "reviewed"] = "reviewed",
    format: Literal[
        "json", "text", "csv", "markdown", "pdf", "page_zip", "alto_zip", "tei_xml", "docx"
    ] = "json",
    # Only the pages of one collection: its id, or `none` for the pages without one.
    collection: str | None = None,
    include_mets: bool = True,
    include_images: bool = False,
    page_ids: str | None = None,
    exclude_labels: str | None = None,
    tag_mode: Literal["none", "all", "selected"] = "all",
    tag_types: str | None = None,
    page_breaks: bool = True,
    line_breaks: bool = False,
    include_page_headers: bool = True,
):
    _run_in_project_or_404(run_id, project_id)
    lang = parse_lang(request.headers.get("accept-language"))
    if collection is not None and collection != "none":
        if not collection.isdigit():
            raise AppError(400, "collection_filter_invalid")
        if collectionstore.get(project_id, int(collection)) is None:
            raise AppError(404, "collection_not_found")
    body, filename = recognitionsvc.export_document(
        run_id,
        scope,
        format,
        collection,
        include_mets=include_mets,
        include_images=include_images,
        page_ids=page_ids,
        exclude_labels=exclude_labels,
        tag_mode=tag_mode,
        tag_types=tag_types,
        page_breaks=page_breaks,
        line_breaks=line_breaks,
        include_page_headers=include_page_headers,
        lang=lang,
    )
    if format in {"page_zip", "alto_zip"}:
        return StreamingResponse(body, media_type="application/zip", headers=_attachment(filename))
    if format == "tei_xml":
        return Response(
            body, media_type="application/xml; charset=utf-8", headers=_attachment(filename)
        )
    if format == "docx":
        return StreamingResponse(
            body,
            media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            headers=_attachment(filename),
        )
    if format == "pdf":
        return StreamingResponse(body, media_type="application/pdf", headers=_attachment(filename))
    if format == "markdown":
        return Response(
            body, media_type="text/markdown; charset=utf-8", headers=_attachment(filename)
        )
    if format == "text":
        return PlainTextResponse(body, headers=_attachment(filename))
    if format == "csv":
        return Response(
            "\ufeff" + body, media_type="text/csv; charset=utf-8", headers=_attachment(filename)
        )
    return JSONResponse(body, headers=_attachment(filename, inline=True))


def _attachment(filename: str, *, inline: bool = False) -> dict[str, str]:
    """`Content-Disposition` with an ASCII fallback and the UTF-8 name (RFC 6266)."""
    fallback = filename.encode("ascii", "replace").decode().replace("?", "_").replace('"', "_")
    kind = "inline" if inline else "attachment"
    return {
        "Content-Disposition": f"{kind}; filename=\"{fallback}\"; filename*=UTF-8''{quote(filename)}"
    }
