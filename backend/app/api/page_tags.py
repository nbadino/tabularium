"""API for project-scoped color page tags and bulk page tag assignment."""

from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends

from ..adapters import page_tags as tagstore
from ..errors import AppError
from ..schemas import (
    PageTagBulkIn,
    PageTagBulkOut,
    PageTagIn,
    PageTagList,
    PageTagOut,
    PageTagUpdate,
)
from ..services import auth as authsvc
from .deps import ResourceRead, ResourceWrite

router = APIRouter(
    tags=["page-tags"],
    dependencies=[Depends(authsvc.get_current_user)],
)


def _project_or_404(project_id: int) -> None:
    from .projects import _get_project_or_404  # noqa: PLC0415

    _get_project_or_404(None, project_id)


def _tag_or_404(project_id: int, tag_id: int) -> dict:
    tag = tagstore.get(project_id, tag_id)
    if tag is None:
        raise AppError(404, "page_tag_not_found")
    return tag


@router.get("/api/projects/{project_id}/tags", response_model=PageTagList)
def list_page_tags(project_id: int, _auth: ResourceRead) -> dict:
    _project_or_404(project_id)
    return {"items": tagstore.list_for_project(project_id)}


@router.post("/api/projects/{project_id}/tags", status_code=201, response_model=PageTagOut)
def create_page_tag(
    project_id: int,
    payload: PageTagIn,
    _auth: ResourceWrite,
) -> dict:
    _project_or_404(project_id)
    created = tagstore.create(project_id, payload.name, payload.color)
    if created is None:
        raise AppError(409, "page_tag_name_taken", params={"name": payload.name})
    return created


@router.patch("/api/projects/{project_id}/tags/{tag_id}", response_model=PageTagOut)
def update_page_tag(
    project_id: int,
    tag_id: int,
    payload: PageTagUpdate,
    _auth: ResourceWrite,
) -> dict:
    _tag_or_404(project_id, tag_id)
    if payload.name is None and payload.color is None:
        raise AppError(400, "no_fields")
    try:
        updated = tagstore.update(project_id, tag_id, name=payload.name, color=payload.color)
    except sqlite3.IntegrityError as exc:
        raise AppError(409, "page_tag_name_taken", params={"name": payload.name or ""}) from exc
    if updated is None:
        raise AppError(404, "page_tag_not_found")
    return updated


@router.delete("/api/projects/{project_id}/tags/{tag_id}")
def delete_page_tag(
    project_id: int,
    tag_id: int,
    _auth: ResourceWrite,
) -> dict:
    _tag_or_404(project_id, tag_id)
    tagstore.delete(project_id, tag_id)
    return {"deleted": True, "id": tag_id}


@router.post("/api/projects/{project_id}/pages/tags", response_model=PageTagBulkOut)
def bulk_assign_page_tags(
    project_id: int,
    payload: PageTagBulkIn,
    _auth: ResourceWrite,
) -> dict:
    _project_or_404(project_id)
    page_ids = list(dict.fromkeys(payload.page_ids))
    if tagstore.foreign_pages(project_id, page_ids):
        raise AppError(404, "pages_not_in_project")
    all_tag_ids = list(dict.fromkeys([*payload.add_tag_ids, *payload.remove_tag_ids]))
    if all_tag_ids and tagstore.foreign_tags(project_id, all_tag_ids):
        raise AppError(404, "page_tag_not_found")
    return tagstore.bulk_assign(
        project_id,
        page_ids,
        add_tag_ids=payload.add_tag_ids,
        remove_tag_ids=payload.remove_tag_ids,
    )
