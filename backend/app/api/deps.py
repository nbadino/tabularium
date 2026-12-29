"""Shared API dependencies for access to resources.

`require_resource(write=...)` resolves from the path the resource being touched (project, page
or block) and guarantees the current user's access:
- no resource in the path → authentication only (router level).
- `write=False` → reading is enough (owner/editor/viewer/member).
- `write=True` → owner/editor/editor member required.

In local mode (`TABULARIUM_AUTH=off`) nothing is checked.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import Depends, Request

from ..adapters import pages as pagestore
from ..errors import AppError
from ..services import auth as authsvc

CurrentUser = Annotated[dict, Depends(authsvc.get_current_user)]


def require_admin(user: CurrentUser) -> dict:
    return authsvc.require_admin(user)


AdminUser = Annotated[dict, Depends(require_admin)]


def _resolve_project(params: dict) -> int | None:
    """The project the resource in the path belongs to, if there is one."""
    if "project_id" in params:
        return int(params["project_id"])
    if "page_id" in params:
        project_id = pagestore.project_of_page(int(params["page_id"]))
        if project_id is None:
            raise AppError(404, "page_not_found")
        return project_id
    if "block_id" in params:
        project_id = pagestore.project_of_block(int(params["block_id"]))
        if project_id is None:
            raise AppError(404, "block_not_found")
        return project_id
    return None


def require_resource(write: bool = False):
    """Dependency factory: access to the path's resource (read or write)."""

    def dep(
        request: Request,
        user: CurrentUser,
    ) -> dict:
        project_id = _resolve_project(request.path_params)
        if project_id is not None:
            try:
                authsvc.require_project_access(project_id, user, write=write)
            except AppError as exc:
                if (
                    exc.status_code == 404
                    and exc.code == "project_not_found"
                    and "project_id" not in request.path_params
                ):
                    if "page_id" in request.path_params:
                        raise AppError(404, "page_not_found") from exc
                    if "block_id" in request.path_params:
                        raise AppError(404, "block_not_found") from exc
                raise
        return user

    return dep


ResourceRead = Annotated[dict, Depends(require_resource(write=False))]
ResourceWrite = Annotated[dict, Depends(require_resource(write=True))]
