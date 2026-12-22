"""Shared API dependencies for access to resources.

`require_resource(write=...)` resolves from the path the resource being touched (project, page
or block) and guarantees the current user's access:
- no resource in the path → authentication only (router level).
- `write=False` → reading is enough (owner/editor/viewer/member).
- `write=True` → owner/editor/editor member required.

In local mode (`TABULARIUM_AUTH=off`) nothing is checked.
"""
from __future__ import annotations

from fastapi import Depends, HTTPException, Request

from ..adapters import pages as pagestore
from ..services import auth as authsvc


def _resolve_project(request: Request, params: dict) -> int | None:
    """The project the resource in the path belongs to, if there is one."""
    if "project_id" in params:
        return int(params["project_id"])
    if "page_id" in params:
        project_id = pagestore.project_of_page(int(params["page_id"]))
        if project_id is None:
            raise HTTPException(status_code=404, detail="pagina non trovata")
        return project_id
    if "block_id" in params:
        project_id = pagestore.project_of_block(int(params["block_id"]))
        if project_id is None:
            raise HTTPException(status_code=404, detail="blocco non trovato")
        return project_id
    return None


def require_resource(write: bool = False):
    """Dependency factory: access to the path's resource (read or write)."""

    def dep(
        request: Request,
        user: dict = Depends(authsvc.get_current_user),
    ) -> dict:
        project_id = _resolve_project(request, request.path_params)
        if project_id is not None:
            authsvc.require_project_access(project_id, user, write=write)
        return user

    return dep
