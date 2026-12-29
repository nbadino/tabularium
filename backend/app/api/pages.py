"""Pages API: listing, metadata updates, thumbnails and previews."""

from __future__ import annotations

import hashlib
import json
import logging
import threading
import uuid
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field, model_validator

from .. import config
from ..adapters import annotations as annotationstore
from ..adapters import pages as pagestore
from ..db import connect  # noqa: F401  (approvals, reviews, deskew: P7.1)
from ..errors import AppError, raise_mapped_error
from ..schemas import (
    PageList,
    PageOut,
    PageReorderIn,
    PageReorderOut,
    PageSums,
    PageUpdate,
    ProjectSumsOut,
    ReviewQueueOut,
)
from ..services import auth as authsvc
from ..services import collections as collectionsvc
from ..services import images, review_queue, table_checks
from ..services import page_work as worksvc
from ..services import pages as pagesvc
from ..services import trash as trashsvc
from ..services.i18n import parse_lang
from ._import_jobs import ImportJobRegistry
from .deps import ResourceRead, ResourceWrite

router = APIRouter(
    tags=["pages"],
    dependencies=[Depends(authsvc.get_current_user)],
)
logger = logging.getLogger(__name__)
_transform_registry = ImportJobRegistry(
    not_found_code="transform_job_not_found",
    cancellable=True,
)


class ReviewIn(BaseModel):
    reviewer: str = Field(default="local", min_length=1, max_length=120)
    status: str = Field(pattern="^(pending|pass|fail)$")
    errors: list[str] = Field(default_factory=list, max_length=100)
    notes: str = Field(default="", max_length=4000)


PAGE_STATUSES = ["new", "annotated", "qa", "review", "approved", "exported"]
MANUAL_PAGE_STATUSES = {"new", "annotated", "review"}


def _get_page_or_404(page_id: int):
    row = pagestore.get(page_id)
    if row is None:
        raise AppError(404, "page_not_found")
    return row


def _parse_tag_filter(raw: list[str] | None) -> list[int]:
    """Parse repeated or comma-separated positive integer tag IDs."""
    if not raw:
        return []
    out: list[int] = []
    seen: set[int] = set()
    for chunk in raw:
        for part in chunk.split(","):
            token = part.strip()
            if not token:
                continue
            if not token.isdigit() or int(token) <= 0:
                raise AppError(400, "page_tag_filter_invalid")
            tid = int(token)
            if tid not in seen:
                seen.add(tid)
                out.append(tid)
    return out


@router.get("/api/projects/{project_id}/pages", response_model=PageList)
def list_pages(
    project_id: int,
    request: Request,
    _auth: ResourceRead,
    page_type: str | None = None,
    status: str | None = None,
    # A collection id, or `none` for the pages without a collection.
    collection: str | None = None,
    # Repeated (`?tag=1&tag=2`) or comma-separated (`?tag=1,2`) tag IDs with AND semantics.
    tag: Annotated[list[str] | None, Query()] = None,
    # No default cap: a fixed one (200, then 10,000) silently truncated large
    # corpora, and the pages beyond it could not be seen anywhere. Callers
    # that want fewer pages ask for them.
    limit: Annotated[int | None, Query(ge=1)] = None,
    # Only the pages created after this id: the poll during an import fetches
    # the new ones, not the whole project again every 3 seconds.
    after_id: Annotated[int | None, Query(ge=0)] = None,
) -> Response:
    if collection is not None and collection != "none" and not collection.isdigit():
        raise AppError(400, "collection_filter_invalid")
    tag_ids = _parse_tag_filter(tag)
    rows, total = pagestore.list_for_project(
        project_id,
        page_type=page_type,
        status=status,
        collection=collection,
        tag_ids=tag_ids,
        limit=limit,
        after_id=after_id,
    )
    with connect() as conn:
        work_items = worksvc.project_work(conn, project_id, _auth)
    for row in rows:
        row["work"] = work_items.get(row["id"])
    # JSON written directly: the rows already have the shape of `PageListItem`
    # (the query picks the columns), and validating them one by one with
    # pydantic was half the request time on a 15,000-page project.
    body = json.dumps(
        {"items": rows, "total": total}, ensure_ascii=False, separators=(",", ":")
    ).encode()
    # Reopening an unchanged project does not download the list again: the
    # browser revalidates with the ETag and gets an empty 304.
    etag = hashlib.blake2b(body, digest_size=16).hexdigest()
    headers = {"ETag": f'"{etag}"', "Cache-Control": "private, no-cache"}
    if etag in _etag_values(request.headers.get("if-none-match")):
        return Response(status_code=304, headers=headers)
    return Response(content=body, media_type="application/json", headers=headers)


def _etag_values(header: str | None) -> set[str]:
    """The tags of `If-None-Match`, without `W/`, quotes or the encoding suffix
    proxies and CDNs add when they compress (`"abc-zstd"`, `W/"abc"`)."""
    out = set()
    for part in (header or "").split(","):
        value = part.strip().removeprefix("W/").strip('"')
        if value:
            out.add(value.split("-", 1)[0])
    return out


# Result per table, keyed by a fingerprint of its content: only what changed
# is recomputed. ponytail: grows by one entry per saved table, never emptied;
# an LRU if volumes reach hundreds of thousands of tables.
#
# Also saved to disk, with a stable fingerprint (Python's `hash()` changes at
# every start): kept in memory only, after every restart or deploy the first
# Studio opening recomputed every table of the project (~6 s of CPU for 468
# tables), and meanwhile the server answered almost no other request.
_SUMS_CACHE: dict[int, tuple[str, PageSums]] = {}
_SUMS_STATE = {"loaded": False}
_SUMS_LOCK = threading.Lock()
_SUMS_PROJECT_LOCKS: dict[int, threading.Lock] = {}
_SUMS_PROJECT_LOCKS_LOCK = threading.Lock()


def _sums_project_lock(project_id: int) -> threading.Lock:
    with _SUMS_PROJECT_LOCKS_LOCK:
        lock = _SUMS_PROJECT_LOCKS.get(project_id)
        if lock is None:
            lock = threading.Lock()
            _SUMS_PROJECT_LOCKS[project_id] = lock
        return lock


def _sums_file() -> Path:
    return config.ROOT_DIR / "cache" / "table_sums.json"


def _load_sums() -> None:
    with _SUMS_LOCK:
        if _SUMS_STATE["loaded"]:
            return
        path = _sums_file()
    loaded: dict[int, tuple[str, PageSums]] = {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        for block_id, (key, checks, failed, rows, cols) in data.items():
            loaded[int(block_id)] = (
                str(key),
                PageSums(checks=checks, failed=failed, rows=rows, cols=cols),
            )
    except (OSError, TypeError, ValueError):
        pass  # No file, or an unreadable one: recompute, as the first time.
    with _SUMS_LOCK:
        if _SUMS_STATE["loaded"]:
            return
        _SUMS_STATE["loaded"] = True
        for block_id, value in loaded.items():
            _SUMS_CACHE.setdefault(block_id, value)


def _save_sums() -> None:
    with _SUMS_LOCK:
        data = {
            str(block_id): [key, v.checks, v.failed, v.rows, v.cols]
            for block_id, (key, v) in _SUMS_CACHE.items()
        }
    path = _sums_file()
    tmp: Path | None = None
    try:
        payload = json.dumps(data, separators=(",", ":"))
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(f".{threading.get_ident()}.{uuid.uuid4().hex}.tmp")
        tmp.write_text(payload, encoding="utf-8")
        tmp.replace(path)
    except OSError:
        if tmp is not None:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
        # Only a cache: without it, the next start recomputes.


@router.get("/api/projects/{project_id}/sum-failures", response_model=ProjectSumsOut)
def project_sum_failures(
    project_id: int,
    _auth: ResourceRead,
) -> ProjectSumsOut:
    """How many sums do not add up, page by page: the page list shows it next
    to the status, so one knows where to look without opening every table.
    Separate from the list because it costs ~8 ms per table the first time."""
    return _current_sums(project_id)


@router.get("/api/projects/{project_id}/review-queue", response_model=ReviewQueueOut)
def project_review_queue(
    project_id: int,
    _auth: ResourceRead,
    assignee_id: Annotated[int | None, Query(ge=1)] = None,
    reviewer_id: Annotated[int | None, Query(ge=1)] = None,
    work_state: Annotated[
        Literal["annotation", "pending", "changes_requested", "approved"] | None,
        Query(),
    ] = None,
    collection: Annotated[str | None, Query()] = None,
    doubt_kind: Annotated[
        Literal["sums_failed", "digits", "text", "missing", "any", "none"] | None,
        Query(),
    ] = None,
    unassigned_only: Annotated[bool, Query()] = False,
) -> dict:
    """The pages left to review, the most doubtful first (`services/review_queue.py`)."""
    if collection is not None and collection != "none" and not collection.isdigit():
        raise AppError(400, "collection_filter_invalid")
    return review_queue.build(
        project_id,
        _current_sums(project_id).pages,
        assignee_id=assignee_id,
        reviewer_id=reviewer_id,
        work_state=work_state,
        collection=collection,
        doubt_kind=doubt_kind,
        unassigned_only=unassigned_only,
    )


def _current_sums(project_id: int) -> ProjectSumsOut:
    _load_sums()
    # One computation per project at a time: the Studio asks for the sums twice in a row
    # when it opens, and two full recomputations in parallel doubled the CPU on that
    # project. The second waits and finds the cache, while other projects run concurrently.
    with _sums_project_lock(project_id):
        return _project_sums(project_id)


def _project_sums(project_id: int) -> ProjectSumsOut:
    rows = pagestore.sum_failures_inputs(project_id)
    pages: dict[int, PageSums] = {}
    misses: list[tuple[int, int, str | None]] = []
    with _SUMS_LOCK:
        cached_by_block = {block_id: _SUMS_CACHE.get(block_id) for _, block_id, _ in rows}
    for page_id, block_id, stored_hash in rows:
        cached = cached_by_block[block_id]
        if stored_hash and cached is not None and cached[0] == stored_hash:
            table = cached[1]
            if table.checks:
                prev = pages.get(page_id) or PageSums(checks=0, failed=0)
                pages[page_id] = PageSums(
                    checks=prev.checks + table.checks,
                    failed=prev.failed + table.failed,
                    rows=prev.rows + table.rows,
                    cols=prev.cols + table.cols,
                )
        else:
            misses.append((page_id, block_id, stored_hash))
    if misses:
        grids = pagestore.table_grids_by_block_ids([block_id for _, block_id, _ in misses])
        changed = False
        to_backfill: list[tuple[str, int]] = []
        for page_id, block_id, stored_hash in misses:
            if block_id not in grids:
                continue
            grid_json = grids[block_id]
            key = pagestore.grid_hash(grid_json)
            if not stored_hash:
                to_backfill.append((key, block_id))
            with _SUMS_LOCK:
                cached = _SUMS_CACHE.get(block_id)
            if cached is None or cached[0] != key:
                try:
                    out = table_checks.check_grid(json.loads(grid_json or "{}"))
                except (TypeError, ValueError):
                    continue
                cached = (
                    key,
                    PageSums(
                        checks=len(out["checks"]),
                        failed=out["failed"],
                        rows=sum(c["kind"] == "row" for c in out["checks"]),
                        cols=sum(c["kind"] == "col" for c in out["checks"]),
                    ),
                )
                with _SUMS_LOCK:
                    _SUMS_CACHE[block_id] = cached
                changed = True
            table = cached[1]
            if table.checks:
                prev = pages.get(page_id) or PageSums(checks=0, failed=0)
                pages[page_id] = PageSums(
                    checks=prev.checks + table.checks,
                    failed=prev.failed + table.failed,
                    rows=prev.rows + table.rows,
                    cols=prev.cols + table.cols,
                )
        if to_backfill:
            pagestore.backfill_grid_hashes(to_backfill)
        if changed:
            _save_sums()
    return ProjectSumsOut(pages=pages)


@router.patch("/api/pages/{page_id}", response_model=PageOut)
def update_page(
    page_id: int,
    payload: PageUpdate,
    user: ResourceWrite,
) -> PageOut:
    updates = payload.model_dump(exclude_unset=True)
    if not updates:
        raise AppError(400, "no_fields")
    if "status" in updates:
        if updates["status"] not in PAGE_STATUSES:
            raise AppError(400, "invalid_status", params={"status": updates["status"]})
        if updates["status"] not in MANUAL_PAGE_STATUSES:
            raise AppError(409, "protected_transition")
    _get_page_or_404(page_id)
    pagestore.update_fields(page_id, updates)
    if True:
        row = _get_page_or_404(page_id)
        return PageOut(
            id=row["id"],
            project_id=row["project_id"],
            rel_path=row["rel_path"],
            abs_path=row["abs_path"],
            source_kind=row["source_kind"],
            pdf_page=row["pdf_page"],
            width=row["width"],
            height=row["height"],
            issue_date=row["issue_date"],
            issue_no=row["issue_no"],
            page_no=row["page_no"],
            page_type=row["page_type"],
            status=row["status"],
            created_at=row["created_at"],
            annotation_revision=row["annotation_revision"],
            collection_id=row["collection_id"],
            sort_order=row["sort_order"],
        )


@router.post("/api/projects/{project_id}/pages/reorder", response_model=PageReorderOut)
def reorder_pages(
    project_id: int,
    payload: PageReorderIn,
    _user: ResourceWrite,
) -> dict:
    """Atomically reorder project pages by target position, reference page, or filename order."""
    return pagesvc.reorder_pages(
        project_id,
        page_ids=payload.page_ids,
        target_position=payload.target_position,
        before_page_id=payload.before_page_id,
        after_page_id=payload.after_page_id,
        reset_to_filename=payload.reset_to_filename,
    )


# Computing "page ready" is shared domain logic: it lives in
# ``services/pages.py::compute_readiness``. The router exposes it over HTTP.


@router.get("/api/pages/{page_id}/readiness")
def page_readiness(
    page_id: int,
    request: Request,
    _auth: ResourceRead,
) -> dict:
    lang = parse_lang(request.headers.get("accept-language"))
    return pagesvc.compute_readiness(page_id, lang=lang)


@router.post("/api/pages/{page_id}/approve")
def approve_page(
    page_id: int,
    request: Request,
    user: ResourceWrite,
    payload: BulkApproveIn | None = None,
) -> dict:
    lang = parse_lang(request.headers.get("accept-language"))
    confirm_drafts = bool(payload and payload.confirm_drafts)
    readiness = pagesvc.approve_page(page_id, confirm_drafts=confirm_drafts, lang=lang, actor=user)
    accepted = {
        key: readiness[key]
        for key in ("confirmed_blocks", "confirmed_cells", "annotation_revision")
        if key in readiness
    }
    if accepted:
        from .blocks import _notify_live

        _notify_live(page_id, accepted.get("annotation_revision"), "approval", user)
    return readiness


class BulkApproveIn(BaseModel):
    # `None` = every page of the project; a list = only those.
    page_ids: list[int] | None = None
    # Also confirm unverified drafts (turning them into truth): explicit, because it teaches the
    # model its own output. Without it, only pages already ready are approved and the others are
    # reported as skipped.
    confirm_drafts: bool = False


@router.post("/api/projects/{project_id}/pages/approve")
def approve_pages_bulk(
    project_id: int,
    payload: BulkApproveIn,
    request: Request,
    user: ResourceWrite,
) -> dict:
    """Approve the project's pages in bulk (with `confirm_drafts`, the drafts too)."""
    lang = parse_lang(request.headers.get("accept-language"))
    report = pagesvc.approve_pages(
        project_id,
        payload.page_ids,
        confirm_drafts=payload.confirm_drafts,
        lang=lang,
        actor=user,
    )
    accepted_revisions = report.pop("accepted_revisions")
    from .blocks import _notify_live

    for pid, revision in accepted_revisions.items():
        _notify_live(pid, revision, "approval", user)
    return report


@router.get("/api/pages/{page_id}/reviews")
def page_reviews(
    page_id: int,
    _auth: ResourceRead,
) -> dict:
    _get_page_or_404(page_id)
    return {
        "page_id": page_id,
        "items": [
            row | {"errors": json.loads(row.get("errors_json") or "[]")}
            for row in pagestore.reviews(page_id)
        ],
    }


@router.post("/api/pages/{page_id}/reviews")
def add_page_review(
    page_id: int,
    payload: ReviewIn,
    _auth: ResourceWrite,
) -> dict:
    _get_page_or_404(page_id)
    with connect() as conn:
        if worksvc.configured(conn, page_id):
            worksvc.fail("work_use_review")
    review_id = pagestore.add_review(
        page_id,
        reviewer=payload.reviewer,
        status=payload.status,
        errors=payload.errors,
        notes=payload.notes,
    )
    return {"id": review_id, "page_id": page_id, **payload.model_dump()}


@router.get("/api/pages/{page_id}/thumbnail")
def page_thumbnail(
    page_id: int,
    _auth: ResourceRead,
) -> FileResponse:
    page = pagestore.get(page_id, include_deleted=True)
    if page is None:
        raise AppError(404, "page_not_found")
    thumb = pagesvc.ensure_thumbnail(page)
    # Archive, Recognize and Studio show the same hundreds of thumbnails: without even a short
    # cache the browser revalidated them one by one at every change of screen. A minute is
    # enough for a round between screens, and after a new master the ETag changes anyway at the
    # first revalidation.
    return FileResponse(
        thumb, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=60"}
    )


@router.get("/api/pages/{page_id}/preview")
def page_preview(
    page_id: int,
    _auth: ResourceRead,
) -> FileResponse:
    page = _get_page_or_404(page_id)
    preview = pagesvc.ensure_preview(page)
    return FileResponse(preview, media_type="image/jpeg")


def _invalidate_page_cache(page_id: int) -> None:
    """Delete cached thumbnails/previews/tiles so they are regenerated from the deskew."""
    for p in (pagesvc.thumb_path(page_id), pagesvc.preview_path(page_id)):
        if p.exists():
            p.unlink(missing_ok=True)
    tiles = config.ROOT_DIR / "tiles" / f"p{page_id}"
    if tiles.exists():
        import shutil

        shutil.rmtree(tiles, ignore_errors=True)


def _drop_transform(page_id: int) -> None:
    """Back to the original image: the file and the metadata that says it is active."""
    pagesvc.deskew_path(page_id).unlink(missing_ok=True)
    pagesvc.legacy_deskew_path(page_id).unlink(missing_ok=True)
    pagesvc.transform_meta_path(page_id).unlink(missing_ok=True)


@router.post("/api/pages/{page_id}/deskew")
def deskew_page(
    page_id: int,
    _auth: ResourceWrite,
    confirm: Annotated[bool, Query(description="delete the blocks already annotated")] = False,
) -> dict:
    """Straighten the page (text deskew). Changes the coordinates: requires a page without
    blocks, or ?confirm=true to delete them and start over."""
    from ..services import images as imgmod

    page = _get_page_or_404(page_id)
    with annotationstore.writing() as writer:
        n_blocks = writer.count_blocks(page_id)
    if n_blocks and not confirm:
        raise AppError(409, "deskew_has_blocks", params={"n": n_blocks})

    img = pagesvc.load_original_source_image(page)
    if img is None:
        raise pagesvc.source_missing(page)
    out, angle = imgmod.deskew(img)
    noop = abs(angle) < 0.3
    if noop and pagesvc._active_transform_path(page_id) is None:  # noqa: SLF001
        return {"page_id": page_id, "deskewed": False, "angle": 0.0}

    if confirm:
        with annotationstore.writing() as writer:
            writer.delete_page_blocks(page_id)
    _invalidate_page_cache(page_id)

    desk = pagesvc.deskew_path(page_id)
    if noop:
        active_meta = pagesvc.read_transform_meta(page_id)
        _drop_transform(page_id)
        pagesvc.restore_original_dimensions(page, active_meta)
        return {"page_id": page_id, "deskewed": False, "angle": 0.0}
    desk.parent.mkdir(parents=True, exist_ok=True)
    out.convert("RGB").save(desk, "PNG", compress_level=4)
    pagesvc.legacy_deskew_path(page_id).unlink(missing_ok=True)
    if out.size != (int(page["width"]), int(page["height"])):
        pagestore.update_fields(page_id, {"width": out.size[0], "height": out.size[1]})
    pagesvc.mark_transform(
        page_id,
        "deskew",
        out.size,
        details={"requested_engine": "deskew", "actual_engine": "deskew", "angle": angle},
    )
    return {"page_id": page_id, "deskewed": True, "angle": angle}


@router.delete("/api/pages/{page_id}/deskew")
def deskew_remove(
    page_id: int,
    _auth: ResourceWrite,
    confirm: Annotated[bool, Query(description="delete the blocks already annotated")] = False,
) -> dict:
    """Remove every saved transformation and go back to the original image."""
    page = _get_page_or_404(page_id)
    with annotationstore.writing() as writer:
        n_blocks = writer.count_blocks(page_id)
        if n_blocks and not confirm:
            raise AppError(409, "reset_has_blocks")
        if confirm:
            writer.delete_page_blocks(page_id)
    active_meta = pagesvc.read_transform_meta(page_id)
    _drop_transform(page_id)
    orig_w, orig_h = pagesvc.restore_original_dimensions(page, active_meta)
    pagesvc.clear_candidate(page_id)
    _invalidate_page_cache(page_id)
    return {"page_id": page_id, "deskewed": False, "reset": True, "width": orig_w, "height": orig_h}


class RotateRequest(BaseModel):
    angle: Literal[90, 180, 270]


@router.post("/api/pages/{page_id}/rotate")
def rotate_page_endpoint(
    page_id: int,
    payload: RotateRequest,
    _auth: ResourceWrite,
    confirm: Annotated[bool, Query(description="delete the blocks already annotated")] = False,
) -> dict:
    """Losslessly rotate the page master by 90, 180, or 270 degrees clockwise.

    Changes page coordinates (and swaps width/height on 90/270): requires a page without
    blocks or ?confirm=true to delete them.
    """
    page = _get_page_or_404(page_id)
    with annotationstore.writing() as writer:
        n_blocks = writer.count_blocks(page_id)
    if n_blocks and not confirm:
        raise AppError(409, "align_has_blocks", params={"n": n_blocks})
    (new_w, new_h), _meta = pagesvc.rotate_page_master(page, payload.angle)
    if confirm:
        with annotationstore.writing() as writer:
            writer.delete_page_blocks(page_id)
    pagesvc.clear_candidate(page_id)
    _invalidate_page_cache(page_id)
    return _transform_state(page_id) | {
        "rotated": True,
        "angle": payload.angle,
        "width": new_w,
        "height": new_h,
    }


class AlignRequest(BaseModel):
    level: str = Field(default="medium", pattern="^(basic|medium|high)$")
    strength: float = Field(default=1.0, ge=0.0, le=2.0)


class TransformCandidateRequest(BaseModel):
    engine: str = Field(pattern="^(deskew|monkeyocr|perspective|mesh)$")
    perspective_points: list[list[float]] | None = None
    mesh_grid: list[list[list[float]]] | None = None


@router.post("/api/pages/{page_id}/align")
def align_page_endpoint(
    page_id: int,
    payload: AlignRequest,
    _auth: ResourceWrite,
    confirm: Annotated[bool, Query(description="delete the blocks already annotated")] = False,
) -> dict:
    """Align the page with a chosen quality level: basic = rotation only, medium/high = official
    MonkeyOCRv2 preprocessor. Changes the coordinates: requires a page without blocks or
    ?confirm=true."""
    from ..services import dewarp

    page = _get_page_or_404(page_id)
    with annotationstore.writing() as writer:
        n_blocks = writer.count_blocks(page_id)
    if n_blocks and not confirm:
        raise AppError(409, "align_has_blocks", params={"n": n_blocks})

    img = pagesvc.load_original_source_image(page)
    if img is None:
        raise pagesvc.source_missing(page)
    result = dewarp.align_page_result(img, payload.level, payload.strength)
    aligned, angle = result.image, result.angle
    engine, diagnostics = result.actual_engine, result.diagnostics
    noop = payload.level == "basic" and abs(angle) < 0.05
    if noop and pagesvc._active_transform_path(page_id) is None:  # noqa: SLF001
        return {"page_id": page_id, "applied": False, "angle": 0.0, "level": "basic"}

    if confirm:
        with annotationstore.writing() as writer:
            writer.delete_page_blocks(page_id)
    _invalidate_page_cache(page_id)

    desk = pagesvc.deskew_path(page_id)
    active_meta = pagesvc.read_transform_meta(page_id)
    if noop:
        _drop_transform(page_id)
        pagesvc.restore_original_dimensions(page, active_meta)
        return {"page_id": page_id, "applied": False, "angle": 0.0, "level": "basic"}
    desk.parent.mkdir(parents=True, exist_ok=True)
    aligned.convert("RGB").save(desk, "PNG", compress_level=4)
    pagesvc.legacy_deskew_path(page_id).unlink(missing_ok=True)
    if aligned.size != (int(page["width"]), int(page["height"])):
        pagestore.update_fields(page_id, {"width": aligned.size[0], "height": aligned.size[1]})
    pagesvc.mark_transform(
        page_id,
        payload.level,
        aligned.size,
        details={
            "requested_engine": payload.level,
            "actual_engine": engine,
            "angle": angle,
            "diagnostics": diagnostics,
        },
    )
    return {
        "page_id": page_id,
        "applied": True,
        "angle": angle,
        "level": payload.level,
        "engine": engine,
    }


def _transform_state(page_id: int) -> dict:

    from ..services import monkey_preprocess

    active = pagesvc.read_transform_meta(page_id)
    candidate = pagesvc.read_transform_meta(page_id, candidate=True)
    return {
        "page_id": page_id,
        "active": active,
        "candidate": candidate,
        "original_preview_url": f"/api/pages/{page_id}/transform-preview/original",
        "active_preview_url": f"/api/pages/{page_id}/preview" if active else None,
        "candidate_preview_url": (
            f"/api/pages/{page_id}/transform-preview/candidate" if candidate else None
        ),
        "engines": {
            "deskew": {"available": images.cv2_available()},
            "perspective": {"available": images.cv2_available()},
            "mesh": {"available": True},
            # The only neural rectification: the model's own.
            "monkeyocr": {"available": monkey_preprocess.available()},
        },
    }


@router.get("/api/pages/{page_id}/transform")
def transform_state(
    page_id: int,
    _auth: ResourceRead,
) -> dict:
    with connect():
        _get_page_or_404(page_id)
    return _transform_state(page_id)


@router.get("/api/pages/{page_id}/transform-preview/{kind}")
def transform_preview(
    page_id: int,
    kind: str,
    _auth: ResourceRead,
) -> FileResponse:
    with connect():
        page = _get_page_or_404(page_id)
        preview = pagesvc.ensure_transform_preview(page, kind)
    return FileResponse(preview, media_type="image/jpeg", headers={"Cache-Control": "no-cache"})


@router.post("/api/pages/{page_id}/transform/candidate")
def generate_transform_candidate(
    page_id: int,
    payload: TransformCandidateRequest,
    _auth: ResourceWrite,
) -> dict:
    """Generate a lossless proposal without changing canvas, crops or annotations."""
    from ..services import dewarp

    with connect():
        page = _get_page_or_404(page_id)
    image = pagesvc.load_original_source_image(page)
    if image is None:
        raise pagesvc.source_missing(page)
    result = dewarp.run_transform(
        image.convert("RGB"),
        payload.engine,
        perspective_points=payload.perspective_points,
        mesh_grid=payload.mesh_grid,
    )
    if result.actual_engine == "none":
        raise AppError(
            422,
            "transform_candidate_invalid",
            extra={
                "engine": payload.engine,
                "error": result.error,
                "diagnostics": result.diagnostics,
            },
        )
    pagesvc.clear_candidate(page_id)
    candidate = pagesvc.candidate_path(page_id)
    candidate.parent.mkdir(parents=True, exist_ok=True)
    result.image.convert("RGB").save(candidate, "PNG", compress_level=4)
    metadata = pagesvc.mark_transform(
        page_id,
        result.actual_engine,
        result.image.size,
        path=pagesvc.candidate_meta_path(page_id),
        details={
            "requested_engine": result.requested_engine,
            "actual_engine": result.actual_engine,
            "angle": result.angle,
            "warnings": result.warnings,
            "error": result.error,
            "diagnostics": result.diagnostics,
        },
    )
    return _transform_state(page_id) | {"generated": metadata}


@router.post("/api/pages/{page_id}/transform/accept")
def accept_transform_candidate(
    page_id: int,
    _auth: ResourceWrite,
    confirm: Annotated[bool, Query(description="delete the blocks already annotated")] = False,
) -> dict:
    """Atomically promote the proposal to master after an explicit confirmation."""
    candidate = pagesvc.candidate_path(page_id)
    metadata = pagesvc.read_transform_meta(page_id, candidate=True)
    if not candidate.exists() or metadata is None:
        raise AppError(404, "transform_candidate_missing")
    try:
        from PIL import Image

        with Image.open(candidate) as image:
            candidate_size = image.size
            image.verify()
    except (OSError, ValueError) as exc:
        raise_mapped_error(422, "transform_candidate_corrupt", exc, logger=logger)
    page = _get_page_or_404(page_id)
    active_meta = pagesvc.read_transform_meta(page_id)
    expected_size = pagesvc.original_size_from_meta(page, active_meta)
    if candidate_size != expected_size and candidate_size != (
        int(page["width"]),
        int(page["height"]),
    ):
        raise AppError(422, "transform_candidate_size_mismatch")
    with annotationstore.writing() as writer:
        n_blocks = writer.count_blocks(page_id)
        if n_blocks and not confirm:
            raise AppError(409, "transform_has_blocks", params={"n": n_blocks})
        if confirm:
            writer.delete_page_blocks(page_id)
    active = pagesvc.deskew_path(page_id)
    active.parent.mkdir(parents=True, exist_ok=True)
    candidate.replace(active)
    pagesvc.legacy_deskew_path(page_id).unlink(missing_ok=True)
    if candidate_size != (int(page["width"]), int(page["height"])):
        pagestore.update_fields(page_id, {"width": candidate_size[0], "height": candidate_size[1]})
    pagesvc.mark_transform(
        page_id,
        str(metadata.get("actual_engine") or metadata.get("engine") or "unknown"),
        candidate_size,
        details={
            **metadata,
            "accepted": True,
            "original_size": [expected_size[0], expected_size[1]],
        },
    )
    pagesvc.clear_candidate(page_id)
    _invalidate_page_cache(page_id)
    return _transform_state(page_id) | {
        "accepted": True,
        "width": candidate_size[0],
        "height": candidate_size[1],
    }


@router.delete("/api/pages/{page_id}/transform/candidate")
def reject_transform_candidate(
    page_id: int,
    _auth: ResourceWrite,
) -> dict:
    with connect():
        _get_page_or_404(page_id)
    pagesvc.clear_candidate(page_id)
    return _transform_state(page_id) | {"rejected": True}


class DeletePagesIn(BaseModel):
    page_ids: list[int] = Field(..., min_length=1, max_length=10000)


@router.delete("/api/pages/{page_id}")
def delete_page(
    page_id: int,
    user: ResourceWrite,
) -> dict:
    """Move a single page to the project's 14-day Trash (never touches external source files)."""
    row = _get_page_or_404(page_id)
    try:
        deleted = collectionsvc.delete_pages_for_project(
            int(row["project_id"]),
            [page_id],
            actor=user,
            action="page.trashed",
        )
    except collectionsvc.PagesBusy as exc:
        raise AppError(409, "collection_pages_busy") from exc
    return {"deleted": len(deleted), "trashed": len(deleted)}


@router.post("/api/projects/{project_id}/pages/delete")
def delete_project_pages(
    project_id: int,
    payload: DeletePagesIn,
    user: ResourceWrite,
) -> dict:
    """Move selected pages to the project's 14-day Trash (never touches external source files)."""
    try:
        deleted = collectionsvc.delete_pages_for_project(
            project_id,
            payload.page_ids,
            actor=user,
            action="pages.trashed",
        )
    except collectionsvc.PagesBusy as exc:
        raise AppError(409, "collection_pages_busy") from exc
    return {
        "deleted": len(deleted),
        "trashed": len(deleted),
        "deleted_ids": [int(r["id"]) for r in deleted],
    }


@router.get("/api/projects/{project_id}/trash/pages")
def list_trashed_pages(
    project_id: int,
    _auth: ResourceRead,
) -> dict:
    """List soft-deleted pages currently in this project's 14-day Trash."""
    items = trashsvc.list_trashed_pages(project_id)
    return {
        "items": items,
        "total": len(items),
        "retention_days": trashsvc.TRASH_RETENTION_DAYS,
    }


@router.post("/api/projects/{project_id}/trash/pages/restore")
def restore_trashed_pages(
    project_id: int,
    payload: DeletePagesIn,
    user: ResourceWrite,
) -> dict:
    """Restore soft-deleted pages back to the active project."""
    try:
        restored_ids = trashsvc.restore_pages(project_id, payload.page_ids, actor=user)
    except trashsvc.TrashRestoreConflict as exc:
        files = ", ".join(str(c["rel_path"]) for c in exc.conflicts[:5])
        raise AppError(409, "trash_restore_conflict", params={"files": files}) from exc
    return {"restored": len(restored_ids), "restored_ids": restored_ids}


@router.post("/api/projects/{project_id}/trash/pages/purge")
def purge_trashed_pages(
    project_id: int,
    payload: DeletePagesIn,
    user: ResourceWrite,
) -> dict:
    """Permanently delete soft-deleted pages and unlink their cached/owned files."""
    purged = trashsvc.purge_pages(project_id, payload.page_ids, actor=user)
    return {"purged": len(purged), "purged_ids": [int(r["id"]) for r in purged]}


class BatchTransformIn(BaseModel):
    page_ids: list[int] = Field(..., min_length=1, max_length=10000)
    operation: Literal["rotate", "deskew", "reset"]
    angle: Literal[90, 180, 270] | None = None
    on_annotated: Literal["skip", "overwrite"] = "skip"

    @model_validator(mode="after")
    def _validate_angle(self) -> BatchTransformIn:
        if self.operation == "rotate" and self.angle is None:
            raise ValueError("angle is required when operation is 'rotate'")
        if self.operation != "rotate" and self.angle is not None:
            raise ValueError("angle is only allowed when operation is 'rotate'")
        return self


def _transform_single_page(
    page: dict,
    *,
    operation: Literal["rotate", "deskew", "reset"],
    angle: Literal[90, 180, 270] | None,
    on_annotated: Literal["skip", "overwrite"],
) -> Literal["transformed", "skipped", "noop"]:
    """Apply one batch transform operation to `page`.

    Checks `writer.count_blocks(page_id)` before mutating any image files and
    preserves original scans as immutable on disk.
    """
    from ..services import images as imgmod

    page_id = int(page["id"])
    with annotationstore.writing() as writer:
        n_blocks = writer.count_blocks(page_id)
    if n_blocks > 0 and on_annotated == "skip":
        return "skipped"

    if operation == "rotate":
        assert angle is not None
        pagesvc.rotate_page_master(page, angle)
        if n_blocks > 0 and on_annotated == "overwrite":
            with annotationstore.writing() as writer:
                writer.delete_page_blocks(page_id)
        pagesvc.clear_candidate(page_id)
        _invalidate_page_cache(page_id)
        return "transformed"

    if operation == "deskew":
        img = pagesvc.load_original_source_image(page)
        if img is None:
            raise pagesvc.source_missing(page)
        try:
            out, detected_angle = imgmod.deskew(img)
        finally:
            img.close()
        noop = abs(detected_angle) < 0.3
        if noop and pagesvc._active_transform_path(page_id) is None:  # noqa: SLF001
            return "noop"
        if n_blocks > 0 and on_annotated == "overwrite":
            with annotationstore.writing() as writer:
                writer.delete_page_blocks(page_id)
        _invalidate_page_cache(page_id)
        if noop:
            active_meta = pagesvc.read_transform_meta(page_id)
            _drop_transform(page_id)
            pagesvc.restore_original_dimensions(page, active_meta)
            pagesvc.clear_candidate(page_id)
            return "transformed"
        desk = pagesvc.deskew_path(page_id)
        desk.parent.mkdir(parents=True, exist_ok=True)
        out.convert("RGB").save(desk, "PNG", compress_level=4)
        pagesvc.legacy_deskew_path(page_id).unlink(missing_ok=True)
        if out.size != (int(page["width"]), int(page["height"])):
            pagestore.update_fields(page_id, {"width": out.size[0], "height": out.size[1]})
        pagesvc.mark_transform(
            page_id,
            "deskew",
            out.size,
            details={
                "requested_engine": "deskew",
                "actual_engine": "deskew",
                "angle": detected_angle,
            },
        )
        pagesvc.clear_candidate(page_id)
        return "transformed"

    # operation == "reset"
    has_transform = (
        pagesvc._active_transform_path(page_id) is not None  # noqa: SLF001
        or pagesvc.read_transform_meta(page_id) is not None
        or pagesvc.candidate_path(page_id).exists()
    )
    if not has_transform:
        return "noop"
    if n_blocks > 0 and on_annotated == "overwrite":
        with annotationstore.writing() as writer:
            writer.delete_page_blocks(page_id)
    active_meta = pagesvc.read_transform_meta(page_id)
    _drop_transform(page_id)
    pagesvc.restore_original_dimensions(page, active_meta)
    pagesvc.clear_candidate(page_id)
    _invalidate_page_cache(page_id)
    return "transformed"


def _run_batch_transform(
    job_id: str,
    project_id: int,
    page_ids: list[int],
    payload: BatchTransformIn,
) -> None:
    transformed_ids: list[int] = []
    skipped_ids: list[int] = []
    noop_ids: list[int] = []
    failed: list[dict[str, object]] = []
    cancel_event = _transform_registry.cancel_event(job_id)
    processed = 0
    try:
        for page_id in page_ids:
            if cancel_event is not None and cancel_event.is_set():
                _transform_registry.complete(
                    project_id,
                    job_id,
                    status="cancelled",
                    current=processed,
                    transformed_ids=list(transformed_ids),
                    skipped_ids=list(skipped_ids),
                    noop_ids=list(noop_ids),
                    failed=list(failed),
                    cancelled=True,
                )
                return
            try:
                page = pagestore.get(page_id)
                if page is None or int(page["project_id"]) != project_id:
                    failed.append({"page_id": page_id, "error": "page not found in project"})
                elif pagestore.in_active_recognition([page_id]):
                    failed.append(
                        {"page_id": page_id, "error": "page locked by active recognition"}
                    )
                else:
                    outcome = _transform_single_page(
                        page,
                        operation=payload.operation,
                        angle=payload.angle,
                        on_annotated=payload.on_annotated,
                    )
                    if outcome == "transformed":
                        transformed_ids.append(page_id)
                    elif outcome == "skipped":
                        skipped_ids.append(page_id)
                    else:
                        noop_ids.append(page_id)
            except Exception as exc:  # noqa: BLE001
                logger.warning("Batch transform failed for page %s: %s", page_id, exc)
                failed.append({"page_id": page_id, "error": str(exc)})
            processed += 1
            _transform_registry.update(
                job_id,
                current=processed,
                transformed_ids=list(transformed_ids),
                skipped_ids=list(skipped_ids),
                noop_ids=list(noop_ids),
                failed=list(failed),
            )
    except Exception as exc:  # noqa: BLE001
        logger.exception("Batch transform job %s crashed", job_id)
        _transform_registry.complete(
            project_id,
            job_id,
            status="failed",
            current=processed,
            transformed_ids=list(transformed_ids),
            skipped_ids=list(skipped_ids),
            noop_ids=list(noop_ids),
            failed=list(failed),
            error=str(exc),
            cancelled=False,
        )
        return
    _transform_registry.complete(
        project_id,
        job_id,
        status="done",
        current=processed,
        transformed_ids=list(transformed_ids),
        skipped_ids=list(skipped_ids),
        noop_ids=list(noop_ids),
        failed=list(failed),
        cancelled=False,
    )


@router.post("/api/projects/{project_id}/pages/transform")
def start_batch_transform(
    project_id: int,
    payload: BatchTransformIn,
    _auth: ResourceWrite,
) -> dict:
    """Start a cancellable background job to rotate, auto-deskew, or reset selected pages."""
    from .projects import _get_project_or_404  # noqa: PLC0415

    _get_project_or_404(None, project_id)
    unique_ids = list(dict.fromkeys(int(pid) for pid in payload.page_ids))
    found = pagestore.get_many(unique_ids)
    for pid in unique_ids:
        row = found.get(pid)
        if row is None or int(row["project_id"]) != project_id:
            raise AppError(404, "page_not_in_project", params={"id": pid})
    if pagestore.in_active_recognition(unique_ids):
        raise AppError(409, "collection_pages_busy")
    job_id = _transform_registry.create(
        project_id,
        operation=payload.operation,
        angle=payload.angle,
        on_annotated=payload.on_annotated,
        total=len(unique_ids),
        transformed_ids=[],
        skipped_ids=[],
        noop_ids=[],
        failed=[],
        cancelled=False,
    )
    threading.Thread(
        target=_run_batch_transform,
        args=(job_id, project_id, unique_ids, payload),
        daemon=True,
    ).start()
    return {"job_id": job_id, "status": "running", "total": len(unique_ids)}


@router.get("/api/projects/{project_id}/pages/transform/{job_id}")
def get_batch_transform_job(
    project_id: int,
    job_id: str,
    _auth: ResourceRead,
) -> dict:
    """Poll progress and results of a project-scoped batch transform job."""
    return _transform_registry.get(project_id, job_id)


@router.post("/api/projects/{project_id}/pages/transform/{job_id}/cancel")
def cancel_batch_transform_job(
    project_id: int,
    job_id: str,
    _auth: ResourceWrite,
) -> dict:
    """Request cancellation of a running batch transform job before the next page."""
    _transform_registry.cancel(project_id, job_id)
    return {"cancelling": True}


@router.get("/api/pages/{page_id}/tile/{level}/{x}/{y}")
def page_tile(
    page_id: int,
    level: int,
    x: int,
    y: int,
    _auth: ResourceRead,
) -> FileResponse:
    page = _get_page_or_404(page_id)
    tile = pagesvc.ensure_tile(page, level, x, y)
    return FileResponse(
        tile, media_type="image/jpeg", headers={"Cache-Control": "private, no-cache"}
    )
