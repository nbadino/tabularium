"""Full-text search in the transcriptions of a project."""
from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Query

from ..schemas import SearchOut, SearchReplaceIn, SearchReplaceOut
from ..services import auth as authsvc
from ..services import search as searchsvc
from .deps import ResourceRead, ResourceWrite

router = APIRouter(tags=["search"], dependencies=[Depends(authsvc.get_current_user)])


@router.get("/api/projects/{project_id}/search", response_model=SearchOut)
def search_project(
    project_id: int,
    q: Annotated[str, Query(max_length=200)],
    _auth: ResourceRead,
    # Also the words one or two letters away: reading errors in the transcription.
    fuzzy: bool = False,
    limit: Annotated[int, Query(ge=1, le=100)] = 30,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> dict:
    return searchsvc.search(project_id, q, fuzzy=fuzzy, limit=limit, offset=offset)


@router.post("/api/projects/{project_id}/search/replace", response_model=SearchReplaceOut)
def replace_in_project(
    project_id: int,
    payload: SearchReplaceIn,
    user: ResourceWrite,
) -> dict:
    return searchsvc.replace(project_id, payload, actor=user)

