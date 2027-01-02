"""HTTP routes for Pre-OCR Visual Search (status, indexing, and MaxSim/RRF queries)."""

from __future__ import annotations

from fastapi import APIRouter, Depends

from ..schemas import (
    VisualSearchIndexIn,
    VisualSearchIndexOut,
    VisualSearchQueryIn,
    VisualSearchQueryOut,
    VisualSearchStatusOut,
)
from ..services import auth as authsvc
from ..services import visual_search
from .deps import ResourceRead, ResourceWrite

router = APIRouter(tags=["visual-search"], dependencies=[Depends(authsvc.get_current_user)])


@router.get("/api/projects/{project_id}/visual-search/status", response_model=VisualSearchStatusOut)
def get_visual_search_status(
    project_id: int,
    _auth: ResourceRead,
) -> dict:
    return visual_search.get_status(project_id)


@router.post("/api/projects/{project_id}/visual-search/index", response_model=VisualSearchIndexOut)
def index_visual_search(
    project_id: int,
    payload: VisualSearchIndexIn,
    _auth: ResourceWrite,
) -> dict:
    return visual_search.index_project(
        project_id,
        page_ids=payload.page_ids,
        provider=payload.provider,
        force=payload.force,
    )


@router.post("/api/projects/{project_id}/visual-search/query", response_model=VisualSearchQueryOut)
def query_visual_search(
    project_id: int,
    payload: VisualSearchQueryIn,
    _auth: ResourceRead,
) -> dict:
    return visual_search.query_visual(
        project_id,
        source_page_id=payload.source_page_id,
        query_text=payload.query_text,
        provider=payload.provider,
        include_unread=payload.include_unread,
        fuse_lexical=payload.fuse_lexical,
        limit=payload.limit,
    )
