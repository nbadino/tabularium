"""14-day soft-delete recycle bin for pages and projects.

Soft-deleted pages and projects stay in the database with ``deleted_at`` / ``deleted_by``
and retain their cached/uploaded files on disk until permanently purged or expired after
``TRASH_RETENTION_DAYS``. External ``archive_dir`` files are never removed.
"""

from __future__ import annotations

import logging
import math
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .. import config
from ..adapters import pages as pagestore
from ..adapters import projects as projectstore
from ..db import connect
from . import audit as auditsvc
from . import collections as collectionsvc

TRASH_RETENTION_DAYS = 14
_DAILY_INTERVAL_SECONDS = 24 * 60 * 60

logger = logging.getLogger("tabularium")

_cleanup_lock = threading.Lock()
_cleanup_started = False


class TrashRestoreConflict(Exception):
    """Restoring trashed page(s) would collide with an active page at the same path."""

    def __init__(self, conflicts: list[dict[str, Any]]) -> None:
        super().__init__("trash_restore_conflict")
        self.conflicts = conflicts


def _utc_now(now: datetime | None = None) -> datetime:
    if now is None:
        return datetime.now(timezone.utc)
    if now.tzinfo is None:
        return now.replace(tzinfo=timezone.utc)
    return now.astimezone(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.isoformat(timespec="seconds")


def _parse_iso(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _actor_id(actor: dict | None) -> int | None:
    if not actor:
        return None
    uid = actor.get("id")
    if uid is None:
        return None
    val = int(uid)
    return val if val > 0 else None


def days_remaining(
    deleted_at: str | None,
    *,
    now: datetime | None = None,
    retention_days: int = TRASH_RETENTION_DAYS,
) -> int:
    """Whole days left before automatic permanent removal (clamped to >= 0)."""
    dt = _parse_iso(deleted_at)
    if dt is None:
        return retention_days
    expiry = dt + timedelta(days=retention_days)
    remaining_seconds = (expiry - _utc_now(now)).total_seconds()
    if remaining_seconds <= 0:
        return 0
    return min(retention_days, max(1, math.ceil(remaining_seconds / 86400)))


def list_trashed_pages(project_id: int, *, now: datetime | None = None) -> list[dict[str, Any]]:
    rows = pagestore.list_trashed_for_project(project_id)
    for row in rows:
        row["days_remaining"] = days_remaining(row.get("deleted_at"), now=now)
    return rows


def restore_pages(
    project_id: int,
    page_ids: list[int],
    *,
    actor: dict | None,
) -> list[int]:
    """Restore soft-deleted pages in `project_id`; raises `TrashRestoreConflict` on path collision."""
    unique_ids = sorted({int(pid) for pid in page_ids})
    if not unique_ids:
        return []
    with connect() as conn:
        candidates = pagestore.get_trashed_for_project(conn, project_id, unique_ids)
        if not candidates:
            return []
        conflicts: list[dict[str, Any]] = []
        seen_paths: set[tuple[str, int]] = set()
        for row in candidates:
            key = (str(row["abs_path"]), -1 if row["pdf_page"] is None else int(row["pdf_page"]))
            if key in seen_paths or pagestore.has_active_path_conflict(
                conn, project_id, str(row["abs_path"]), row["pdf_page"]
            ):
                conflicts.append({"id": int(row["id"]), "rel_path": row["rel_path"]})
            seen_paths.add(key)
        if conflicts:
            raise TrashRestoreConflict(conflicts)
        restored_ids = pagestore.restore_rows(conn, project_id, [int(r["id"]) for r in candidates])
        if restored_ids:
            auditsvc.record(
                conn,
                actor,
                "pages.restored",
                resource_type="project",
                resource_id=project_id,
                payload={"page_ids": restored_ids},
            )
    return restored_ids


def purge_pages(
    project_id: int,
    page_ids: list[int],
    *,
    actor: dict | None,
    action: str = "pages.purged",
) -> list[dict[str, Any]]:
    """Permanently delete trashed pages and unlink cached files and orphaned owned uploads."""
    unique_ids = sorted({int(pid) for pid in page_ids})
    if not unique_ids:
        return []
    with connect() as conn:
        purged = pagestore.purge_rows(conn, project_id, unique_ids)
        if purged:
            auditsvc.record(
                conn,
                actor,
                action,
                resource_type="project",
                resource_id=project_id,
                payload={"page_ids": [int(row["id"]) for row in purged]},
            )
        orphans = {
            row["abs_path"]
            for row in purged
            if collectionsvc._owned_upload(project_id, row["abs_path"])
            and not pagestore.path_in_use(conn, row["abs_path"])
        }
    for row in purged:
        collectionsvc._remove_page_files(int(row["id"]))
    for path in orphans:
        Path(path).unlink(missing_ok=True)
    return purged


def soft_delete_project(
    project_id: int,
    *,
    actor: dict | None,
    now: datetime | None = None,
) -> tuple[dict[str, Any] | None, int]:
    """Soft-delete an active project and its active pages (no files removed yet)."""
    project = projectstore.get(project_id)
    if project is None:
        return None, 0
    active_page_ids = projectstore.page_ids(project_id)
    if active_page_ids and pagestore.in_active_recognition(active_page_ids):
        raise collectionsvc.PagesBusy()
    deleted_at = _iso(_utc_now(now))
    deleted_by = _actor_id(actor)
    with connect() as conn:
        trashed_pages = projectstore.soft_delete(
            conn, project_id, deleted_at=deleted_at, deleted_by=deleted_by
        )
        auditsvc.record(
            conn,
            actor,
            "project.trashed",
            resource_type="project",
            resource_id=project_id,
            payload={"name": project["name"], "pages_trashed": trashed_pages},
        )
    return project, trashed_pages


def list_trashed_projects(
    user_id: int | None,
    *,
    privileged: bool,
    now: datetime | None = None,
) -> list[dict[str, Any]]:
    rows = projectstore.list_trashed_for_user(user_id, privileged=privileged)
    for row in rows:
        row["days_remaining"] = days_remaining(row.get("deleted_at"), now=now)
    return rows


def restore_project(
    project_id: int,
    *,
    actor: dict | None,
) -> tuple[dict[str, Any] | None, int]:
    """Restore a trashed project and only the pages deleted alongside it."""
    with connect() as conn:
        project, restored_pages = projectstore.restore(conn, project_id)
        if project is not None:
            auditsvc.record(
                conn,
                actor,
                "project.restored",
                resource_type="project",
                resource_id=project_id,
                payload={"name": project["name"], "pages_restored": restored_pages},
            )
    return project, restored_pages


def purge_project(
    project_id: int,
    *,
    actor: dict | None,
    action: str = "project.purged",
) -> dict[str, Any] | None:
    """Permanently delete a trashed project, its DB rows, cached page files, and owned uploads."""
    project = projectstore.get(project_id, include_deleted=True)
    if project is None or project.get("deleted_at") is None:
        return None
    with connect() as conn:
        rows = projectstore.page_rows_for_purge(conn, project_id)
        projectstore.delete_in_conn(conn, project_id)
        auditsvc.record(
            conn,
            actor,
            action,
            resource_type="project",
            resource_id=project_id,
            payload={"name": project["name"], "pages_purged": len(rows)},
        )
        orphans = {
            row["abs_path"]
            for row in rows
            if collectionsvc._owned_upload(project_id, row["abs_path"])
            and not pagestore.path_in_use(conn, row["abs_path"])
        }
    for row in rows:
        collectionsvc._remove_page_files(int(row["id"]))
    for path in orphans:
        Path(path).unlink(missing_ok=True)
    uploads_dir = config.DATA_DIR / str(project_id) / "uploads"
    if uploads_dir.exists() and uploads_dir.is_dir():
        try:
            uploads_dir.rmdir()
        except OSError:
            pass
    project_dir = config.DATA_DIR / str(project_id)
    if project_dir.exists() and project_dir.is_dir():
        try:
            project_dir.rmdir()
        except OSError:
            pass
    return project


def purge_expired_trash(
    *,
    retention_days: int = TRASH_RETENTION_DAYS,
    now: datetime | None = None,
) -> dict[str, int]:
    """Permanently remove trashed projects and pages older than `retention_days`."""
    cutoff = _iso(_utc_now(now) - timedelta(days=retention_days))
    purged_projects = 0
    purged_pages = 0

    with connect() as conn:
        expired_projects = projectstore.expired_trashed_projects(conn, cutoff)
    for proj in expired_projects:
        if purge_project(int(proj["id"]), actor=None, action="project.expired_purged") is not None:
            purged_projects += 1

    with connect() as conn:
        expired_pages = pagestore.expired_trashed_pages(conn, cutoff)
    by_project: dict[int, list[int]] = {}
    for row in expired_pages:
        by_project.setdefault(int(row["project_id"]), []).append(int(row["id"]))
    for project_id, ids in by_project.items():
        purged = purge_pages(project_id, ids, actor=None, action="pages.expired_purged")
        purged_pages += len(purged)

    if purged_projects or purged_pages:
        logger.info(
            "trash cleanup: purged %d expired project(s) and %d expired page(s)",
            purged_projects,
            purged_pages,
        )
    return {"projects": purged_projects, "pages": purged_pages}


def _cleanup_loop() -> None:
    stop = threading.Event()
    while not stop.wait(_DAILY_INTERVAL_SECONDS):
        try:
            purge_expired_trash()
        except Exception:  # noqa: BLE001
            logger.exception("daily trash cleanup failed")


def start_cleanup_thread() -> None:
    """Start the daily background trash expiry cleanup thread once per process."""
    global _cleanup_started
    with _cleanup_lock:
        if _cleanup_started:
            return
        _cleanup_started = True
    threading.Thread(target=_cleanup_loop, name="tabularium-trash-cleanup", daemon=True).start()
