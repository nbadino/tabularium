"""Full-text search in the transcriptions of a project."""
from __future__ import annotations

from fastapi import APIRouter, Depends, Query

from ..schemas import SearchOut, SearchReplaceIn, SearchReplaceOut
from ..services import auth as authsvc
from ..services import search as searchsvc
from .deps import require_resource

router = APIRouter(tags=["search"], dependencies=[Depends(authsvc.get_current_user)])


@router.get("/api/projects/{project_id}/search", response_model=SearchOut)
def search_project(
    project_id: int,
    q: str = Query(max_length=200),
    # Also the words one or two letters away: reading errors in the transcription.
    fuzzy: bool = False,
    limit: int = Query(default=30, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    _auth: dict = Depends(require_resource(write=False)),
) -> dict:
    return searchsvc.search(project_id, q, fuzzy=fuzzy, limit=limit, offset=offset)


@router.post("/api/projects/{project_id}/search/replace", response_model=SearchReplaceOut)
def replace_in_project(
    project_id: int,
    payload: SearchReplaceIn,
    user: dict = Depends(require_resource(write=True)),
) -> dict:
    return searchsvc.replace(project_id, payload, actor=user)

