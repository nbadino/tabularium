"""HTTP routes for the Entity Layer (project entity registry and explicit mention links)."""

from __future__ import annotations

from fastapi import APIRouter, Depends

from ..schemas import (
    EntityColumnsPutIn,
    EntityCreateIn,
    EntityListOut,
    EntityMentionDecisionIn,
    EntityOut,
    EntityUpdateIn,
    SeriesEntitiesOut,
)
from ..services import auth as authsvc
from ..services import entities as entity_service
from .deps import ResourceRead, ResourceWrite

router = APIRouter(tags=["entities"], dependencies=[Depends(authsvc.get_current_user)])


def _user_id(user: dict) -> int | None:
    raw = user.get("id") if isinstance(user, dict) else None
    return int(raw) if raw is not None else None


@router.get("/api/projects/{project_id}/entities", response_model=EntityListOut)
def list_project_entities(
    project_id: int,
    _auth: ResourceRead,
    kind: str | None = None,
) -> dict:
    return entity_service.list_entities(project_id, kind=kind)


@router.post("/api/projects/{project_id}/entities", response_model=EntityOut, status_code=201)
def create_project_entity(
    project_id: int,
    payload: EntityCreateIn,
    user: ResourceWrite,
) -> dict:
    return entity_service.create_entity(
        project_id,
        kind=payload.kind,
        canonical_name=payload.canonical_name,
        external_id=payload.external_id,
        authority=payload.authority,
        notes=payload.notes,
        user_id=_user_id(user),
    )


@router.patch("/api/projects/{project_id}/entities/{entity_id}", response_model=EntityOut)
def update_project_entity(
    project_id: int,
    entity_id: int,
    payload: EntityUpdateIn,
    _auth: ResourceWrite,
) -> dict:
    updates = {field: getattr(payload, field) for field in payload.model_fields_set}
    return entity_service.update_entity(project_id, entity_id, updates)


@router.delete("/api/projects/{project_id}/entities/{entity_id}")
def delete_project_entity(
    project_id: int,
    entity_id: int,
    _auth: ResourceWrite,
) -> dict:
    return entity_service.delete_entity(project_id, entity_id)


@router.get(
    "/api/projects/{project_id}/table-series/{series_id}/entities",
    response_model=SeriesEntitiesOut,
)
def get_series_entities(
    project_id: int,
    series_id: str,
    _auth: ResourceRead,
    continuations: bool = True,
    verified_only: bool = False,
) -> dict:
    return entity_service.get_series_entities(
        project_id,
        series_id,
        continuations=continuations,
        verified_only=verified_only,
    )


@router.put(
    "/api/projects/{project_id}/table-series/{series_id}/entities/columns",
    response_model=SeriesEntitiesOut,
)
def put_series_entity_columns(
    project_id: int,
    series_id: str,
    payload: EntityColumnsPutIn,
    _auth: ResourceWrite,
    continuations: bool = True,
    verified_only: bool = False,
) -> dict:
    return entity_service.save_series_entity_columns(
        project_id,
        series_id,
        payload.columns,
        continuations=continuations,
        verified_only=verified_only,
    )


@router.put(
    "/api/projects/{project_id}/table-series/{series_id}/entities/confirm",
    response_model=SeriesEntitiesOut,
)
def put_series_entity_mention(
    project_id: int,
    series_id: str,
    payload: EntityMentionDecisionIn,
    user: ResourceWrite,
    continuations: bool = True,
    verified_only: bool = False,
) -> dict:
    return entity_service.decide_mention(
        project_id,
        series_id,
        column_name=payload.column_name,
        mention_raw=payload.mention_raw,
        action=payload.action,
        entity_id=payload.entity_id,
        user_id=_user_id(user),
        continuations=continuations,
        verified_only=verified_only,
    )
