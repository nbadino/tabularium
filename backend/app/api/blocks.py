"""Annotations (blocks) API per page, and the label taxonomy."""

from __future__ import annotations

import json
import logging
from contextlib import contextmanager
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from PIL import Image

from ..adapters import annotations as annotationstore
from ..adapters import projects as projectstore
from ..domain import otsl
from ..errors import AppError, raise_mapped_error
from ..schemas import (
    BlockBulkWrite,
    BlockCommentIn,
    BlockCommentListOut,
    BlockCommentOut,
    BlockCommentUpdate,
    BlockListOut,
    BlockOut,
    BlockTagIn,
    BlockTagListOut,
    BlockTagOut,
    BlockTagUpdate,
    BlockUpdate,
    LabelIn,
    LabelSchemaOut,
    LabelsIn,
    PageRevisionDetailOut,
    PageRevisionListOut,
    PageRevisionRestoreIn,
    PageRevisionRestoreOut,
    TableCell,
    TableCellRecognizeOut,
    TableCellRecognizeRequest,
    TableChecksOut,
    TableDetectOut,
    TableDetectRequest,
    TableGrid,
    TableGridOut,
    TableSaveOut,
    TableStructureRepair,
)
from ..services import audit as auditsvc
from ..services import auth as authsvc
from ..services import blocks as blockssvc
from ..services import inference, labeling, model_labels, standoff, table_checks, table_detect
from ..services import live as livesvc
from ..services import ocr as ocrmod
from ..services import pages as pagesvc
from ..services import revisions as revisionsvc
from ..services import table_guard as table_guard_svc
from ..services import table_hint as table_hint_svc
from ..services.i18n import parse_lang
from ..services.table_provenance import with_cell_provenance
from .deps import ResourceRead, ResourceWrite

router = APIRouter(
    tags=["annotations"],
    dependencies=[Depends(authsvc.get_current_user)],
)
logger = logging.getLogger(__name__)


def _get_page_or_404(writer, page_id: int):
    row = writer.page(page_id)
    if row is None:
        raise AppError(404, "page_not_found")
    return row


def _get_block_or_404(writer, block_id: int):
    row = writer.block(block_id)
    if row is None:
        raise AppError(404, "block_not_found")
    return row


def _advance_revision(writer, page_id: int, expected: int | None) -> None:
    if expected is None:
        writer.bump_revision(page_id)
    elif writer.bump_revision(page_id, expected) != 1:
        raise AppError(409, "work_revision_changed")


def _notify_live(page_id: int | None, revision: int | None, action: str, user: dict | None) -> None:
    """Tell the page's other clients that the annotations changed.

    Never raises: a lost live event must not fail the write that produced it. The client ignores
    the echo of its own change by comparing the revision, so there is no need to filter out the
    author here.
    """
    if page_id is None or revision is None:
        return
    try:
        livesvc.hub.publish(
            int(page_id),
            {
                "type": "annotations_changed",
                "page_id": int(page_id),
                "revision": int(revision),
                "action": action,
                "author": {"id": (user or {}).get("id"), "username": (user or {}).get("username")},
            },
        )
    except Exception:  # noqa: BLE001
        pass


@router.get("/api/pages/{page_id}/annotations", response_model=BlockListOut)
def list_annotations(
    page_id: int,
    _auth: ResourceRead,
) -> BlockListOut:
    return blockssvc.list_page_blocks(page_id)


@router.put("/api/pages/{page_id}/annotations", response_model=BlockListOut)
def replace_annotations(
    page_id: int,
    payload: BlockBulkWrite,
    user: ResourceWrite,
) -> BlockListOut:
    """Synchronise the page's blocks (logic in ``services/blocks.py``)."""
    result = blockssvc.sync_annotations(page_id, payload, actor=user)
    _notify_live(page_id, result.annotation_revision, "sync", user)
    return result


@router.delete("/api/pages/{page_id}/annotations")
def delete_page_annotations(
    page_id: int,
    user: ResourceWrite,
    expected_revision: Annotated[int | None, Query(ge=0)] = None,
) -> dict:
    """Delete every block of the page, linked grids included."""
    with annotationstore.writing() as writer:
        _get_page_or_404(writer, page_id)
        count = writer.delete_page_blocks(page_id)
        _advance_revision(writer, page_id, expected_revision)
        writer.mark_new(page_id)
        revision = writer.revision(page_id)
        revisionsvc.record_snapshot(
            writer.conn,
            page_id,
            revision=int(revision),
            actor=user,
            trigger="clear",
        )
        auditsvc.record(
            writer.conn,
            user,
            "page.annotations_deleted",
            resource_type="page",
            resource_id=page_id,
            payload={"deleted": int(count)},
        )
    _notify_live(page_id, int(revision), "clear", user)
    return {"deleted": int(count), "page_id": page_id, "annotation_revision": int(revision)}


@router.get("/api/pages/{page_id}/revisions", response_model=PageRevisionListOut)
def list_page_revisions(
    page_id: int,
    _auth: ResourceRead,
    limit: int = Query(default=200, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> PageRevisionListOut:
    """List persisted page revision snapshots newest first."""
    return revisionsvc.list_page_revisions(page_id, limit=limit, offset=offset)


@router.get("/api/pages/{page_id}/revisions/{revision_id}", response_model=PageRevisionDetailOut)
def get_page_revision(
    page_id: int,
    revision_id: int,
    _auth: ResourceRead,
) -> PageRevisionDetailOut:
    """Fetch a single persisted page revision including its full block and table snapshot."""
    return revisionsvc.get_page_revision(page_id, revision_id)


@router.post(
    "/api/pages/{page_id}/revisions/{revision_id}/restore", response_model=PageRevisionRestoreOut
)
def restore_page_revision(
    page_id: int,
    revision_id: int,
    user: ResourceWrite,
    payload: PageRevisionRestoreIn | None = None,
) -> PageRevisionRestoreOut:
    """Atomically restore a saved page revision as a new top revision."""
    expected = payload.expected_revision if payload is not None else None
    result = revisionsvc.restore_page_revision(
        page_id,
        revision_id,
        expected_revision=expected,
        actor=user,
    )
    _notify_live(page_id, result.annotation_revision, "restore", user)
    return result


@router.get("/api/blocks/{block_id}", response_model=BlockOut)
def get_block(block_id: int, _auth: ResourceRead) -> BlockOut:
    """The block's real context, even when the table is opened from a direct link."""
    with annotationstore.writing() as writer:
        block = _get_block_or_404(writer, block_id)
        page = writer.page(block["page_id"])
        if page is None:
            raise AppError(404, "page_not_found")
        return blockssvc.block_out_with_children(writer, block).model_copy(
            update={
                "project_id": page["project_id"],
                "annotation_revision": page["annotation_revision"],
            }
        )


@router.patch("/api/blocks/{block_id}", response_model=BlockOut)
def update_block(
    block_id: int,
    payload: BlockUpdate,
    user: ResourceWrite,
    expected_revision: Annotated[int | None, Query(ge=0)] = None,
) -> BlockOut:
    updates = payload.model_dump(exclude_unset=True)
    if not updates:
        raise AppError(400, "no_fields")
    if "points" in updates:
        updates["points"] = json.dumps(updates["points"])
    if "confirmed" in updates:
        updates["confirmed"] = 1 if updates["confirmed"] else 0
    with annotationstore.writing() as writer:
        block = _get_block_or_404(writer, block_id)
        if any(
            block[key] != updates[key] for key in ("content", "label", "points") if key in updates
        ):
            writer.mark_edited(block_id)
        if "content" in updates and block["content"] != updates["content"]:
            blockssvc.rebase_block_tags_if_changed(
                writer, block_id, str(block["content"] or ""), str(updates["content"] or "")
            )
        writer.update_fields(block_id, updates)
        _advance_revision(writer, block["page_id"], expected_revision)
        revision = writer.revision(block["page_id"])
        revisionsvc.record_snapshot(
            writer.conn,
            int(block["page_id"]),
            revision=int(revision),
            actor=user,
            trigger="autosave",
        )
        auditsvc.record(
            writer.conn, user, "block.updated", resource_type="block", resource_id=block_id
        )
        out = blockssvc.block_out_with_children(writer, _get_block_or_404(writer, block_id))
        out.annotation_revision = revision
    _notify_live(out.page_id, out.annotation_revision, "block", user)
    return out


# --- Standoff inline textual tags ---------------------------------------------
def _author_name(user: dict | None) -> str:
    username = (user or {}).get("username")
    return str(username) if username else "local"


def _ensure_taggable_block(block: dict) -> None:
    if block["label"] in standoff.NON_TEXT_BLOCK_LABELS:
        raise AppError(400, "tag_invalid_block", params={"label": str(block["label"])})


@router.get("/api/blocks/{block_id}/tags", response_model=BlockTagListOut)
def list_block_tags(
    block_id: int,
    _auth: ResourceRead,
) -> BlockTagListOut:
    with annotationstore.writing() as writer:
        block = _get_block_or_404(writer, block_id)
        return BlockTagListOut(
            items=[blockssvc.tag_out(row) for row in writer.tags_for_block(block_id)],
            annotation_revision=writer.revision(block["page_id"]),
        )


@router.post("/api/blocks/{block_id}/tags", response_model=BlockTagOut, status_code=201)
def create_block_tag(
    block_id: int,
    payload: BlockTagIn,
    user: ResourceWrite,
    expected_revision: Annotated[int | None, Query(ge=0)] = None,
) -> BlockTagOut:
    with annotationstore.writing() as writer:
        block = _get_block_or_404(writer, block_id)
        _ensure_taggable_block(block)
        try:
            standoff.validate_tag_offsets(
                str(block["content"] or ""), payload.start_offset, payload.end_offset
            )
        except ValueError as exc:
            raise AppError(422, "tag_invalid_offsets") from exc
        _advance_revision(writer, block["page_id"], expected_revision)
        tag_id = writer.insert_tag(
            block_id,
            tag_type=payload.tag_type,
            start_offset=payload.start_offset,
            end_offset=payload.end_offset,
            attrs=payload.attrs,
            author=_author_name(user),
        )
        revision = writer.revision(block["page_id"])
        auditsvc.record(
            writer.conn,
            user,
            "block.tag_created",
            resource_type="block",
            resource_id=block_id,
            payload={"tag_id": tag_id, "tag_type": payload.tag_type},
        )
        row = writer.tag(tag_id)
        if row is None:
            raise AppError(404, "tag_not_found")
        page_id = int(block["page_id"])
    _notify_live(page_id, int(revision), "block_tag", user)
    return blockssvc.tag_out(row, annotation_revision=int(revision))


@router.patch("/api/blocks/{block_id}/tags/{tag_id}", response_model=BlockTagOut)
def update_block_tag(
    block_id: int,
    tag_id: int,
    payload: BlockTagUpdate,
    user: ResourceWrite,
    expected_revision: Annotated[int | None, Query(ge=0)] = None,
) -> BlockTagOut:
    updates = payload.model_dump(exclude_unset=True)
    if not updates:
        raise AppError(400, "no_fields")
    with annotationstore.writing() as writer:
        block = _get_block_or_404(writer, block_id)
        _ensure_taggable_block(block)
        existing = writer.tag(tag_id)
        if existing is None or int(existing["block_id"]) != block_id:
            raise AppError(404, "tag_not_found")
        next_start = updates.get("start_offset", int(existing["start_offset"]))
        next_end = updates.get("end_offset", int(existing["end_offset"]))
        try:
            standoff.validate_tag_offsets(str(block["content"] or ""), next_start, next_end)
        except ValueError as exc:
            raise AppError(422, "tag_invalid_offsets") from exc
        db_updates: dict = {}
        if "tag_type" in updates:
            db_updates["tag_type"] = updates["tag_type"]
        if "start_offset" in updates:
            db_updates["start_offset"] = next_start
        if "end_offset" in updates:
            db_updates["end_offset"] = next_end
        if "attrs" in updates:
            db_updates["attrs_json"] = json.dumps(updates["attrs"] or {}, ensure_ascii=False)
        _advance_revision(writer, block["page_id"], expected_revision)
        writer.update_tag(tag_id, db_updates)
        revision = writer.revision(block["page_id"])
        auditsvc.record(
            writer.conn,
            user,
            "block.tag_updated",
            resource_type="block",
            resource_id=block_id,
            payload={"tag_id": tag_id},
        )
        row = writer.tag(tag_id)
        if row is None:
            raise AppError(404, "tag_not_found")
        page_id = int(block["page_id"])
    _notify_live(page_id, int(revision), "block_tag", user)
    return blockssvc.tag_out(row, annotation_revision=int(revision))


@router.delete("/api/blocks/{block_id}/tags/{tag_id}")
def delete_block_tag(
    block_id: int,
    tag_id: int,
    user: ResourceWrite,
    expected_revision: Annotated[int | None, Query(ge=0)] = None,
) -> dict:
    with annotationstore.writing() as writer:
        block = _get_block_or_404(writer, block_id)
        existing = writer.tag(tag_id)
        if existing is None or int(existing["block_id"]) != block_id:
            raise AppError(404, "tag_not_found")
        _advance_revision(writer, block["page_id"], expected_revision)
        writer.delete_tag(tag_id)
        revision = writer.revision(block["page_id"])
        auditsvc.record(
            writer.conn,
            user,
            "block.tag_deleted",
            resource_type="block",
            resource_id=block_id,
            payload={"tag_id": tag_id},
        )
        page_id = int(block["page_id"])
    _notify_live(page_id, int(revision), "block_tag", user)
    return {"deleted": True, "id": tag_id, "annotation_revision": int(revision)}


# --- Per-block editorial comments ---------------------------------------------
@router.get("/api/blocks/{block_id}/comments", response_model=BlockCommentListOut)
def list_block_comments(
    block_id: int,
    _auth: ResourceRead,
) -> BlockCommentListOut:
    with annotationstore.writing() as writer:
        block = _get_block_or_404(writer, block_id)
        return BlockCommentListOut(
            items=[blockssvc.comment_out(row) for row in writer.comments_for_block(block_id)],
            annotation_revision=writer.revision(block["page_id"]),
        )


@router.post("/api/blocks/{block_id}/comments", response_model=BlockCommentOut, status_code=201)
def create_block_comment(
    block_id: int,
    payload: BlockCommentIn,
    user: ResourceWrite,
    expected_revision: Annotated[int | None, Query(ge=0)] = None,
) -> BlockCommentOut:
    body = payload.body.strip()
    if not body:
        raise AppError(422, "comment_empty")
    with annotationstore.writing() as writer:
        block = _get_block_or_404(writer, block_id)
        _advance_revision(writer, block["page_id"], expected_revision)
        comment_id = writer.insert_comment(block_id, author=_author_name(user), body=body)
        revision = writer.revision(block["page_id"])
        auditsvc.record(
            writer.conn,
            user,
            "block.comment_created",
            resource_type="block",
            resource_id=block_id,
            payload={"comment_id": comment_id},
        )
        row = writer.comment(comment_id)
        if row is None:
            raise AppError(404, "comment_not_found")
        page_id = int(block["page_id"])
    _notify_live(page_id, int(revision), "block_comment", user)
    return blockssvc.comment_out(row, annotation_revision=int(revision))


@router.patch("/api/blocks/{block_id}/comments/{comment_id}", response_model=BlockCommentOut)
def update_block_comment(
    block_id: int,
    comment_id: int,
    payload: BlockCommentUpdate,
    user: ResourceWrite,
    expected_revision: Annotated[int | None, Query(ge=0)] = None,
) -> BlockCommentOut:
    updates = payload.model_dump(exclude_unset=True)
    if not updates:
        raise AppError(400, "no_fields")
    body = updates.get("body")
    if body is not None:
        body = body.strip()
        if not body:
            raise AppError(422, "comment_empty")
    with annotationstore.writing() as writer:
        block = _get_block_or_404(writer, block_id)
        existing = writer.comment(comment_id)
        if existing is None or int(existing["block_id"]) != block_id:
            raise AppError(404, "comment_not_found")
        _advance_revision(writer, block["page_id"], expected_revision)
        writer.update_comment(
            comment_id,
            body=body,
            resolved=updates.get("resolved"),
        )
        revision = writer.revision(block["page_id"])
        auditsvc.record(
            writer.conn,
            user,
            "block.comment_updated",
            resource_type="block",
            resource_id=block_id,
            payload={"comment_id": comment_id, "resolved": updates.get("resolved")},
        )
        row = writer.comment(comment_id)
        if row is None:
            raise AppError(404, "comment_not_found")
        page_id = int(block["page_id"])
    _notify_live(page_id, int(revision), "block_comment", user)
    return blockssvc.comment_out(row, annotation_revision=int(revision))


@router.delete("/api/blocks/{block_id}/comments/{comment_id}")
def delete_block_comment(
    block_id: int,
    comment_id: int,
    user: ResourceWrite,
    expected_revision: Annotated[int | None, Query(ge=0)] = None,
) -> dict:
    with annotationstore.writing() as writer:
        block = _get_block_or_404(writer, block_id)
        existing = writer.comment(comment_id)
        if existing is None or int(existing["block_id"]) != block_id:
            raise AppError(404, "comment_not_found")
        _advance_revision(writer, block["page_id"], expected_revision)
        writer.delete_comment(comment_id)
        revision = writer.revision(block["page_id"])
        auditsvc.record(
            writer.conn,
            user,
            "block.comment_deleted",
            resource_type="block",
            resource_id=block_id,
            payload={"comment_id": comment_id},
        )
        page_id = int(block["page_id"])
    _notify_live(page_id, int(revision), "block_comment", user)
    return {"deleted": True, "id": comment_id, "annotation_revision": int(revision)}


@router.delete("/api/blocks/{block_id}")
def delete_block(
    block_id: int,
    user: ResourceWrite,
    expected_revision: Annotated[int | None, Query(ge=0)] = None,
) -> dict:
    with annotationstore.writing() as writer:
        block = _get_block_or_404(writer, block_id)
        writer.delete_block(block_id)
        _advance_revision(writer, block["page_id"], expected_revision)
        revision = writer.revision(block["page_id"])
        revisionsvc.record_snapshot(
            writer.conn,
            int(block["page_id"]),
            revision=int(revision),
            actor=user,
            trigger="delete_block",
        )
        auditsvc.record(
            writer.conn, user, "block.deleted", resource_type="block", resource_id=block_id
        )
        page_id = int(block["page_id"])
    _notify_live(page_id, int(revision), "block", user)
    return {"deleted": True, "id": block["id"], "annotation_revision": int(revision)}


def _label_schema(settings: dict) -> LabelSchemaOut:
    """The project's schema with, for every class, the models that know it."""
    schema = labeling.project_schema(settings)
    for label in schema.labels:
        label.known_models = model_labels.known_models_for(label.name)
    return schema


def _load_settings(project_id: int) -> dict:
    settings = projectstore.settings_json_or_none(project_id)
    if settings is None:
        raise AppError(404, "project_not_found")
    return settings


def _store_custom_labels(settings: dict, customs: list[dict]) -> None:
    if customs:
        settings["labels"] = customs
    else:
        settings.pop("labels", None)


@contextmanager
def _editing_settings(project_id: int):
    """Read and write in one write transaction: two tabs no longer erase each other."""
    with projectstore.editing_settings(project_id) as settings:
        if settings is None:
            raise AppError(404, "project_not_found")
        yield settings


def _validate_or_400(items, lang: str) -> list[dict]:
    try:
        return labeling.validate_labels(items)
    except labeling.LabelValidationError as exc:
        raise AppError(400, exc.code, params=exc.params) from exc


@router.get("/api/projects/{project_id}/labels", response_model=LabelSchemaOut)
def project_labels(
    project_id: int,
    _auth: ResourceRead,
) -> LabelSchemaOut:
    """The project's classes (default + custom) with their origin and the models that know them."""
    return _label_schema(_load_settings(project_id))


@router.put("/api/projects/{project_id}/labels", response_model=LabelSchemaOut)
def put_project_labels(
    project_id: int,
    payload: LabelsIn,
    request: Request,
    _auth: ResourceWrite,
) -> LabelSchemaOut:
    """Replace the project's **custom** classes (the defaults stay).

    Additive: defaults are not touched, custom ones are added/removed.
    """
    lang = parse_lang(request.headers.get("accept-language"))
    cleaned = _validate_or_400(payload.labels, lang)
    with _editing_settings(project_id) as settings:
        _store_custom_labels(settings, cleaned)
    return _label_schema(settings)


@router.post("/api/projects/{project_id}/labels", response_model=LabelSchemaOut)
def create_project_label(
    project_id: int,
    payload: LabelIn,
    request: Request,
    _auth: ResourceWrite,
) -> LabelSchemaOut:
    """Create **one** custom class, without touching the others.

    It is the quick gesture from the Studio (creating a class while annotating): unlike the PUT
    it does not rewrite the whole list, so two tabs do not overwrite each other.
    """
    lang = parse_lang(request.headers.get("accept-language"))
    cleaned = _validate_or_400([payload], lang)
    with _editing_settings(project_id) as settings:
        customs = list(settings.get("labels") or [])
        name = cleaned[0]["name"]
        if any(str(c.get("name")) == name for c in customs):
            raise AppError(409, "label_name_duplicate", params={"name": name})
        customs.append(cleaned[0])
        _store_custom_labels(settings, customs)
    return _label_schema(settings)


# --- Tables -------------------------------------------------------------------
def _get_table_grid(row) -> dict | None:
    if row is None:
        return None
    try:
        grid = json.loads(row["grid_json"] or "{}")
    except (TypeError, ValueError):
        return None
    return grid if grid else None


@router.post("/api/tables/checks", response_model=TableChecksOut)
def table_checks_post(payload: TableGrid) -> TableChecksOut:
    """Arithmetic checks of a grid, without saving it: the editor asks for them at every change,
    even for a draft that is not on the server yet."""
    return TableChecksOut.model_validate(table_checks.check_grid(payload.model_dump()))


@router.get("/api/blocks/{block_id}/table", response_model=TableGridOut)
def block_table_get(
    block_id: int,
    _auth: ResourceRead,
) -> TableGridOut:
    with annotationstore.writing() as writer:
        block = _get_block_or_404(writer, block_id)
        grid = _get_table_grid(writer.table(block_id))
        if grid:
            grid = with_cell_provenance(grid, block["prefill_source"])
        return TableGridOut(grid=TableGrid.model_validate(grid) if grid else None)


@router.put("/api/blocks/{block_id}/table", response_model=TableSaveOut)
def block_table_put(
    block_id: int,
    payload: TableGrid,
    user: ResourceWrite,
    expected_revision: Annotated[int | None, Query(ge=0)] = None,
) -> TableSaveOut:
    for name, lines, expected in (
        ("vlines", payload.vlines, payload.cols + 1),
        ("hlines", payload.hlines, payload.rows + 1),
    ):
        if not lines:
            continue
        if len(lines) != expected:
            raise AppError(
                400, "grid_boundaries_count", params={"name": name, "expected": expected}
            )
        if any(value < 0 or value > 1 for value in lines) or any(
            right <= left for left, right in zip(lines, lines[1:])
        ):
            raise AppError(400, "grid_boundaries_order", params={"name": name})
    if payload.row_columns or payload.row_columns_proven:
        if len(payload.row_columns) != payload.rows:
            raise AppError(400, "row_columns_rows")
        if len(payload.row_columns_proven) != payload.rows:
            raise AppError(400, "row_columns_proven_rows")
        for row, proven in zip(payload.row_columns, payload.row_columns_proven):
            if len(row) != max(0, payload.cols - 1) or len(proven) != len(row):
                raise AppError(400, "row_columns_cardinality")
            if any(value < 0 or value > 1 for value in row) or any(
                right <= left for left, right in zip(row, row[1:])
            ):
                raise AppError(400, "row_columns_order")
    grid = {
        "rows": payload.rows,
        "cols": payload.cols,
        "cells": [c.model_dump() for c in payload.cells],
        "phantom_cols": payload.phantom_cols,
        "header_rows": payload.header_rows,
        "vlines": payload.vlines,
        "hlines": payload.hlines,
        "row_columns": payload.row_columns,
        "row_columns_proven": payload.row_columns_proven,
        "misprints": payload.misprints,
        "structure_repairs": [r.model_dump(exclude_none=True) for r in payload.structure_repairs],
    }
    try:
        otsl_str = otsl.grid_to_otsl(grid)
    except ValueError as exc:
        raise_mapped_error(400, "block_grid_invalid", exc, logger=logger)

    with annotationstore.writing() as writer:
        block = _get_block_or_404(writer, block_id)
        stored = writer.table(block_id)
        if _cells(json.loads(stored["grid_json"]) if stored else {}) != _cells(grid):
            writer.mark_edited(block_id)
        writer.upsert_table(block_id, grid)
        _advance_revision(writer, block["page_id"], expected_revision)
        revision = writer.revision(block["page_id"])
        revisionsvc.record_snapshot(
            writer.conn,
            int(block["page_id"]),
            revision=int(revision),
            actor=user,
            trigger="autosave",
        )
        auditsvc.record(
            writer.conn, user, "table.updated", resource_type="block", resource_id=block_id
        )
        page_id = int(block["page_id"])
    _notify_live(page_id, int(revision), "table", user)
    return TableSaveOut(
        grid=TableGrid.model_validate(grid),
        otsl=otsl_str,
        annotation_revision=int(revision),
    )


def _cells(grid: dict) -> set[tuple[int, int, str]]:
    """What a grid says: opening and saving it unchanged is not an edit."""
    return {
        (cell.get("r"), cell.get("c"), str(cell.get("text", "")))
        for cell in grid.get("cells", [])
        if str(cell.get("text", ""))
    }


def _block_bbox(block) -> tuple[int, int, int, int]:
    try:
        points = json.loads(block["points"] or "[]")
    except (TypeError, ValueError) as exc:
        raise AppError(400, "block_no_points_valid") from exc
    if not points:
        raise AppError(400, "block_no_points")
    xs = [float(p[0]) for p in points]
    ys = [float(p[1]) for p in points]
    return (int(min(xs)), int(min(ys)), int(max(xs)), int(max(ys)))


@router.post("/api/blocks/{block_id}/table/detect", response_model=TableDetectOut)
def block_table_detect(
    block_id: int,
    payload: TableDetectRequest,
    request: Request,
    _auth: ResourceWrite,
) -> TableDetectOut:
    """Propose rows and columns of the table block from the geometry.

    DEPRECATED (geometric path, see `services/table_detect.py`): the Studio UI ("Detect grid",
    re-detection on resize) is the last user. Model-agnostic correction does not go through
    here.

    Nothing is saved: the result goes back to the editor as a draft, which the user accepts,
    corrects or discards. `column_support` says on how many rows each boundary is attested, so
    it is clear at once which ones hold and which need checking.
    """
    with annotationstore.writing() as writer:
        block = _get_block_or_404(writer, block_id)
        page = writer.page(block["page_id"])
        if page is None:
            raise AppError(404, "page_not_found")
        image = pagesvc.crop_block_image(page, _block_bbox(block))
        project_settings = projectstore.settings_json(page["project_id"])
        table_hint = table_hint_svc.get_table_hint(project_settings)

    try:
        detection = table_detect.detect_grid(
            image,
            min_support=payload.min_support,
            suppress_leaders=payload.suppress_leaders,
        )
    except ValueError as exc:
        raise_mapped_error(422, "block_ocr_invalid", exc, logger=logger)

    rows, cols = detection.rows, detection.cols
    vlines, hlines = detection.vlines, detection.hlines
    cells = table_detect.empty_cells(rows, cols)
    ocr_stats: dict | None = None
    prefill_source: str | None = None
    structure_repairs: list[TableStructureRepair] = []

    if payload.fill == "ocr":
        engine = ocrmod.OcrEngine()
        if not engine.available:
            raise AppError(400, "ocr_unavailable")
        try:
            cells, ocr_stats = table_detect.fill_cells(
                image,
                vlines,
                hlines,
                engine,
                pitch=int(detection.diagnostics.get("pitch_px", 20)),
                min_score=payload.min_score,
                # Skew matters here too: without it, the gaps between words are looked for in
                # the wrong frame and the boundary does not bend where it should.
                shear=float(detection.diagnostics.get("shear", 0.0)),
            )
        except Exception as exc:  # noqa: BLE001
            raise_mapped_error(
                400, "ocr_engine_error", exc, logger=logger, params={"engine": engine.name}
            )
        ocr_stats["engine"] = engine.name
        prefill_source = "ocr"

    elif payload.fill == "model":
        # Here the model gives structure AND content: the grid returned is the model's, not the
        # geometric one. The detected row boundaries only serve to cut the bands without
        # splitting a row in half.
        cfg = inference.get_inference_config()
        if not cfg.get("enabled", True):
            raise AppError(400, "inference_off_prefill")
        client = inference.get_vllm_client()
        if not client.ping():
            raise AppError(400, "model_unavailable", params={"url": client.url})
        try:
            grid_dict = client.table_grid(
                image,
                row_bounds=[round(h * image.height) for h in hlines],
                rows_per_band=payload.rows_per_band,
                header_rows=payload.header_rows,
                hint=table_hint,
            )
        except RuntimeError as exc:
            raise_mapped_error(400, "block_cell_fill_failed", exc, logger=logger)
        guarded = table_guard_svc.apply(grid_dict, table_guard_svc.resolve(project_settings))
        if guarded is not None:
            grid_dict = guarded
        structure_repairs = [
            TableStructureRepair.model_validate(item)
            for item in (grid_dict.get("structure_repairs") or [])
        ]
        if grid_dict["rows"]:
            rows, cols = grid_dict["rows"], grid_dict["cols"]
            cells = grid_dict["cells"]
            # The model's rows do not match the geometric ones: the rules go back to uniform
            # spacing until the user moves them.
            vlines = [i / cols for i in range(cols + 1)]
            hlines = [i / rows for i in range(rows + 1)]
        filled = sum(1 for c in cells if (c.get("text") or "").strip())
        ocr_stats = {
            "engine": f"model:{client.model}",
            "cells": len(cells),
            "filled": filled,
            "blank": len(cells) - filled,
            "below_threshold": 0,
            "mean_score": 0.0,
        }
        prefill_source = "model"

    # Prefill is not truth: every cell with text is born unverified, so export tells the
    # proposed text from the text a human confirmed. Cells without text are not concerned (there
    # is nothing to verify).
    if prefill_source:
        cells = [
            {
                **c,
                "source": prefill_source,
                "verified": not (c.get("text") or "").strip(),
            }
            for c in cells
        ]

    grid = TableGrid(
        rows=rows,
        cols=cols,
        cells=[TableCell.model_validate(c) for c in cells],
        phantom_cols=[],
        vlines=vlines,
        hlines=hlines,
        row_columns=(
            detection.diagnostics.get("row_columns", []) if payload.fill != "model" else []
        ),
        row_columns_proven=(
            detection.diagnostics.get("row_columns_proven", []) if payload.fill != "model" else []
        ),
        structure_repairs=structure_repairs,
    )
    return TableDetectOut(
        grid=grid,
        column_support=detection.column_support,
        warnings=detection.warnings,
        diagnostics=detection.diagnostics,
        ocr=ocr_stats,
    )


@router.post(
    "/api/blocks/{block_id}/table/cell-recognize",
    response_model=TableCellRecognizeOut,
)
def block_table_cell_recognize(
    block_id: int,
    payload: TableCellRecognizeRequest,
    request: Request,
    _auth: ResourceWrite,
) -> TableCellRecognizeOut:
    """Recognise again a single cell of the saved grid.

    Nothing is persisted: the text goes back to the editor as a proposal (`source=ocr`,
    `verified=false`) until the annotator confirms it. It serves when one cell is wrong:
    rerunning the whole table would erase the work done — and verified — on the others.
    """
    with annotationstore.writing() as writer:
        block = _get_block_or_404(writer, block_id)
        page = writer.page(block["page_id"])
        if page is None:
            raise AppError(404, "page_not_found")
        grid = _get_table_grid(writer.table(block_id))
    if not grid:
        raise AppError(422, "table_grid_missing_skip", params={"id": block_id})

    rows, cols = int(grid["rows"]), int(grid["cols"])
    if payload.r >= rows or payload.c >= cols:
        raise AppError(422, "cell_outside_grid")

    # The requested cell may be covered by a merged one: the full extent of the owner is
    # recognised, not just that slot.
    owner: dict | None = None
    for cell in grid.get("cells", []):
        if (
            cell["r"] <= payload.r < cell["r"] + cell["rowspan"]
            and cell["c"] <= payload.c < cell["c"] + cell["colspan"]
        ):
            owner = cell
            break
    if owner is None:
        raise AppError(422, "cell_outside_grid")

    hlines = [float(v) for v in grid.get("hlines", [])] or [i / rows for i in range(rows + 1)]
    vlines = [float(v) for v in grid.get("vlines", [])] or [i / cols for i in range(cols + 1)]

    image = pagesvc.crop_block_image(page, _block_bbox(block))
    width, height = image.width, image.height
    r0, r1 = owner["r"], owner["r"] + owner["rowspan"]
    c0, c1 = owner["c"], owner["c"] + owner["colspan"]
    x0 = round(vlines[c0] * width)
    x1 = round(vlines[c1] * width)
    y0 = round(hlines[r0] * height)
    y1 = round(hlines[r1] * height)

    # Same treatment as the full-grid prefill (table_detect.fill_cells): recognisers want some
    # air and a typical height, otherwise short cells almost always come back empty.
    diffs = sorted(b - a for a, b in zip(hlines, hlines[1:]) if b > a)
    pitch = max(8, int(round(diffs[len(diffs) // 2] * height)) if diffs else height // rows)
    pad = max(2, int(0.25 * pitch))
    target_h = max(24, int(2.5 * pitch))

    engine = ocrmod.OcrEngine()
    if not engine.available:
        raise AppError(400, "ocr_unavailable")
    try:
        crop = image.crop(
            (
                max(0, x0 - pad),
                max(0, y0 - pad),
                min(width, x1 + pad),
                min(height, y1 + pad),
            )
        )
        if crop.width < 2 or crop.height < 2:
            raise AppError(422, "cell_too_small")
        scale = target_h / crop.height
        crop = crop.resize((max(8, int(crop.width * scale)), target_h), Image.Resampling.LANCZOS)
        text, score = engine.recognize_line(crop)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        raise_mapped_error(
            400, "ocr_engine_error", exc, logger=logger, params={"engine": engine.name}
        )

    if score < payload.min_score:
        text = ""
    return TableCellRecognizeOut(text=text, score=round(score, 4), engine=engine.name)


@router.get("/api/blocks/{block_id}/crop")
def block_crop(
    block_id: int,
    _auth: ResourceRead,
) -> Response:
    """Crop of the block's region (page pixels) as an in-memory JPEG."""
    with annotationstore.writing() as writer:
        block = _get_block_or_404(writer, block_id)
        page = writer.page(block["page_id"])
        if page is None:
            raise AppError(404, "page_not_found")
        data = pagesvc.crop_block_jpeg(page, _block_bbox(block))
    return Response(content=data, media_type="image/jpeg")
