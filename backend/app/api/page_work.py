"""Assigned work API; identity, permissions and concurrency are checked on the server."""

from typing import Literal

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field

from ..db import connect
from ..services import live
from ..services import page_work as work
from ..services.i18n import parse_lang
from .deps import ResourceRead, ResourceWrite

router = APIRouter(tags=["page-work"])


def notify(out: dict, user: dict):
    # After the commit: the client can read the updated state again at once.
    try:
        live.hub.publish(
            out["page_id"],
            {
                "type": "annotations_changed",
                "page_id": out["page_id"],
                "revision": out["annotation_revision"],
                "action": "workflow",
                "author": {"id": user.get("id"), "username": user.get("username")},
            },
        )
    except Exception:  # The commit stays valid even if the live notification fails.
        pass
    return out


class AssignmentIn(BaseModel):
    assignee_id: int | None = None
    reviewer_id: int | None = None
    expected_version: int = Field(ge=0)


class BulkAssignmentIn(BaseModel):
    page_ids: list[int] = Field(..., min_length=1, max_length=10000)
    assignee_id: int | None = None
    reviewer_id: int | None = None
    expected_versions: dict[int, int] | None = None
    confirm_reassign: bool = False


class SubmissionIn(BaseModel):
    expected_version: int = Field(ge=0)
    annotation_revision: int = Field(ge=0)


class ReviewIn(SubmissionIn):
    decision: Literal["approved", "changes_requested"]
    note: str = Field(default="", max_length=4000)


class ReopenIn(BaseModel):
    expected_version: int = Field(ge=0)
    note: str = Field(default="", max_length=4000)


@router.get("/api/projects/{project_id}/work-members")
def work_members(project_id: int, user: ResourceRead):
    with connect() as conn:
        return {"items": work.candidates(conn, project_id)}


@router.get("/api/pages/{page_id}/work")
def get_work(page_id: int, user: ResourceRead):
    with connect() as conn:
        return work.get_work(conn, page_id, user)


@router.put("/api/pages/{page_id}/work")
def assign(page_id: int, payload: AssignmentIn, request: Request, user: ResourceWrite):
    with connect() as conn:
        out = work.assign(
            conn,
            page_id,
            payload.assignee_id,
            payload.reviewer_id,
            payload.expected_version,
            user,
            parse_lang(request.headers.get("accept-language")),
        )
    return notify(out, user)


@router.post("/api/projects/{project_id}/pages/bulk-work")
def bulk_assign(project_id: int, payload: BulkAssignmentIn, request: Request, user: ResourceWrite):
    with connect() as conn:
        report = work.bulk_assign(
            conn,
            project_id,
            payload.page_ids,
            payload.assignee_id,
            payload.reviewer_id,
            user,
            parse_lang(request.headers.get("accept-language")),
            expected_versions=payload.expected_versions,
            confirm_reassign=payload.confirm_reassign,
        )
    for item in report["items"]:
        notify(item, user)
    return report


@router.post("/api/pages/{page_id}/work/submit")
def submit(page_id: int, payload: SubmissionIn, request: Request, user: ResourceWrite):
    with connect() as conn:
        out = work.submit(
            conn,
            page_id,
            payload.expected_version,
            payload.annotation_revision,
            user,
            parse_lang(request.headers.get("accept-language")),
        )
    return notify(out, user)


@router.post("/api/pages/{page_id}/work/review")
def review(page_id: int, payload: ReviewIn, request: Request, user: ResourceWrite):
    with connect() as conn:
        out = work.review(
            conn,
            page_id,
            payload.expected_version,
            payload.annotation_revision,
            payload.decision,
            payload.note,
            user,
            parse_lang(request.headers.get("accept-language")),
        )
    return notify(out, user)


@router.post("/api/pages/{page_id}/work/reopen")
def reopen(page_id: int, payload: ReopenIn, request: Request, user: ResourceWrite):
    with connect() as conn:
        out = work.reopen(
            conn,
            page_id,
            payload.expected_version,
            payload.note,
            user,
            parse_lang(request.headers.get("accept-language")),
        )
    return notify(out, user)
