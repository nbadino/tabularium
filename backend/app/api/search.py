"""Full-text search in the transcriptions of a project."""

from __future__ import annotations

from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query

from ..schemas import SearchOut, SearchReplaceIn, SearchReplaceOut
from ..services import auth as authsvc
from ..services import search as searchsvc
from .deps import ResourceRead, ResourceWrite

router = APIRouter(tags=["search"], dependencies=[Depends(authsvc.get_current_user)])


def _parse_collection_id(raw: str | None) -> int | Literal["none"] | None:
    if raw is None:
        return None
    if raw == "none":
        return "none"
    return int(raw)


@router.get("/api/projects/{project_id}/search", response_model=SearchOut)
def search_project(
    project_id: int,
    q: Annotated[str, Query(max_length=200)],
    _auth: ResourceRead,
    # Also the words one or two letters away: reading errors in the transcription.
    fuzzy: bool = False,
    collection_id: Annotated[str | None, Query(pattern=r"^(none|[1-9]\d*)$")] = None,
    status: Literal["all", "draft", "confirmed"] = "all",
    label: Annotated[str | None, Query(max_length=100)] = None,
    content_type: Literal["all", "text", "table"] = "all",
    limit: Annotated[int, Query(ge=1, le=100)] = 30,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> dict:
    clean_label = label.strip() if label else None
    return searchsvc.search(
        project_id,
        q,
        fuzzy=fuzzy,
        limit=limit,
        offset=offset,
        collection_id=_parse_collection_id(collection_id),
        status=status,
        label=clean_label or None,
        content_type=content_type,
    )


@router.post("/api/projects/{project_id}/search/replace", response_model=SearchReplaceOut)
def replace_in_project(
    project_id: int,
    payload: SearchReplaceIn,
    user: ResourceWrite,
) -> dict:
    return searchsvc.replace(project_id, payload, actor=user)
