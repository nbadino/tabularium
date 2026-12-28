"""Shared in-memory registry and target validation for background import jobs."""

from __future__ import annotations

import threading
import time
import uuid

from ..adapters import collections as collectionstore
from ..errors import AppError

DEFAULT_JOB_TTL_SECONDS = 3600.0
DEFAULT_MAX_RECENT_JOBS_PER_PROJECT = 20


def validate_collection_target(
    project_id: int,
    collection_id: int | None,
    collection_name: str | None,
) -> None:
    """Validate mutual exclusion and existence of an import job's target collection."""
    if collection_id is not None and collection_name:
        raise AppError(422, "zip_target_ambiguous")
    if collection_id is not None and collectionstore.get(project_id, collection_id) is None:
        raise AppError(404, "collection_not_found")


class ImportJobRegistry:
    """Thread-safe in-memory registry for project-scoped background import jobs."""

    def __init__(
        self,
        *,
        not_found_code: str,
        cancellable: bool = False,
        ttl_seconds: float = DEFAULT_JOB_TTL_SECONDS,
        max_recent_per_project: int = DEFAULT_MAX_RECENT_JOBS_PER_PROJECT,
    ) -> None:
        self.not_found_code = not_found_code
        self.cancellable = cancellable
        self.ttl_seconds = ttl_seconds
        self.max_recent_per_project = max_recent_per_project
        self._jobs: dict[str, dict] = {}
        self._cancels: dict[str, threading.Event] = {}
        self._lock = threading.Lock()

    def _prune_locked(self, project_id: int, now: float | None = None) -> None:
        """Keep all running jobs and at most max_recent_per_project recent finished jobs per project."""
        cutoff = (time.time() if now is None else now) - self.ttl_seconds
        finished = [
            (jid, job)
            for jid, job in self._jobs.items()
            if job.get("project_id") == project_id and job.get("status") != "running"
        ]
        finished.sort(
            key=lambda pair: float(pair[1].get("updated_at") or pair[1].get("created_at") or 0.0),
            reverse=True,
        )
        for idx, (jid, job) in enumerate(finished):
            ts = float(job.get("updated_at") or job.get("created_at") or 0.0)
            if idx >= self.max_recent_per_project or ts < cutoff:
                self._jobs.pop(jid, None)
                self._cancels.pop(jid, None)

    def create(
        self,
        project_id: int,
        *,
        job_id: str | None = None,
        now: float | None = None,
        **fields,
    ) -> str:
        """Register a new job after pruning stale finished jobs for the project."""
        jid = job_id or uuid.uuid4().hex
        ts = time.time() if now is None else now
        job = {
            "id": jid,
            "project_id": project_id,
            "status": "running",
            "current": 0,
            "total": 0,
            "report": None,
            "error": None,
            "created_at": ts,
            "updated_at": ts,
            **fields,
        }
        with self._lock:
            self._prune_locked(project_id, now=ts)
            if self.cancellable and job.get("status") == "running":
                self._cancels[jid] = threading.Event()
            self._jobs[jid] = job
        return jid

    def update(self, job_id: str, *, now: float | None = None, **fields) -> None:
        """Update progress fields on a registered job."""
        ts = time.time() if now is None else now
        updates = {**fields, "updated_at": ts}
        with self._lock:
            if job_id in self._jobs:
                self._jobs[job_id].update(updates)

    def complete(
        self,
        project_id: int,
        job_id: str,
        *,
        status: str,
        now: float | None = None,
        **fields,
    ) -> None:
        """Record a job's terminal outcome, clear its cancel event, and prune finished jobs."""
        ts = time.time() if now is None else now
        updates = {**fields, "status": status, "updated_at": ts}
        with self._lock:
            if job_id in self._jobs:
                self._jobs[job_id].update(updates)
            self._cancels.pop(job_id, None)
            self._prune_locked(project_id, now=ts)

    def get(self, project_id: int, job_id: str) -> dict:
        """Return a snapshot of a job belonging to project_id or raise 404."""
        with self._lock:
            job = self._jobs.get(job_id)
            snapshot = dict(job) if job else None
        # The job must belong to the project the caller was authorised on.
        if not snapshot or snapshot.get("project_id") != project_id:
            raise AppError(404, self.not_found_code)
        return snapshot

    def list_for_project(self, project_id: int, *, now: float | None = None) -> list[dict]:
        """Prune stale finished jobs and return project jobs sorted with running first."""
        with self._lock:
            self._prune_locked(project_id, now=now)
            items = [
                dict(job) for job in self._jobs.values() if job.get("project_id") == project_id
            ]
        items.sort(
            key=lambda j: (
                0 if j.get("status") == "running" else 1,
                -float(j.get("updated_at") or j.get("created_at") or 0.0),
            )
        )
        return items

    def cancel_event(self, job_id: str) -> threading.Event | None:
        """Return the cancel event for a running cancellable job, if present."""
        with self._lock:
            return self._cancels.get(job_id)

    def cancel(self, project_id: int, job_id: str) -> None:
        """Verify ownership and signal cancellation if the job has an active cancel event."""
        self.get(project_id, job_id)
        with self._lock:
            if event := self._cancels.get(job_id):
                event.set()

    def remove(self, job_id: str) -> None:
        """Remove a job and any cancel event from the registry."""
        with self._lock:
            self._jobs.pop(job_id, None)
            self._cancels.pop(job_id, None)
