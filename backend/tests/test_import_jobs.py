"""Unit tests for the shared ImportJobRegistry and collection target validation."""

from __future__ import annotations

import pytest
from app.adapters import collections as collectionstore
from app.api import iiif, zip_imports
from app.api._import_jobs import ImportJobRegistry, validate_collection_target
from app.errors import AppError


def test_ttl_eviction_drops_expired_finished_jobs_but_keeps_running():
    registry = ImportJobRegistry(not_found_code="test_job_not_found", ttl_seconds=60.0)
    registry.create(1, job_id="running-old", now=100.0)
    registry.create(1, job_id="done-expired", status="done", now=100.0)
    registry.create(1, job_id="done-fresh", status="done", now=170.0)

    items = registry.list_for_project(1, now=200.0)
    assert [item["id"] for item in items] == ["running-old", "done-fresh"]
    with pytest.raises(AppError) as exc:
        registry.get(1, "done-expired")
    assert exc.value.status_code == 404
    assert exc.value.code == "test_job_not_found"


def test_retention_cap_keeps_all_running_and_newest_finished_per_project():
    registry = ImportJobRegistry(
        not_found_code="test_job_not_found",
        ttl_seconds=3600.0,
        max_recent_per_project=2,
    )
    registry.create(1, job_id="run-1", now=1000.0)
    registry.create(1, job_id="run-2", now=1005.0)
    for i in range(4):
        registry.create(1, job_id=f"done-{i}", status="done", now=1010.0 + i)

    items = registry.list_for_project(1, now=1020.0)
    assert [item["id"] for item in items] == ["run-2", "run-1", "done-3", "done-2"]


def test_sort_order_prefers_running_then_most_recent_timestamp():
    registry = ImportJobRegistry(not_found_code="test_job_not_found")
    registry.create(1, job_id="done-newest", status="done", now=500.0)
    registry.create(1, job_id="running-older", now=100.0)
    registry.create(1, job_id="running-newer", now=200.0)
    registry.create(1, job_id="failed-mid", status="failed", now=400.0)
    registry.create(
        1,
        job_id="done-created-fallback",
        status="done",
        now=300.0,
        updated_at=None,
        created_at=450.0,
    )

    items = registry.list_for_project(1, now=550.0)
    assert [item["id"] for item in items] == [
        "running-newer",
        "running-older",
        "done-newest",
        "done-created-fallback",
        "failed-mid",
    ]


def test_project_isolation_for_lookup_listing_and_pruning():
    registry = ImportJobRegistry(
        not_found_code="custom_not_found",
        max_recent_per_project=1,
    )
    jid_p1 = registry.create(1, job_id="p1-done-1", status="done", now=100.0)
    registry.create(1, job_id="p1-done-2", status="done", now=110.0)
    jid_p2 = registry.create(2, job_id="p2-done-1", status="done", now=105.0)

    assert [j["id"] for j in registry.list_for_project(1, now=120.0)] == ["p1-done-2"]
    assert [j["id"] for j in registry.list_for_project(2, now=120.0)] == [jid_p2]

    with pytest.raises(AppError) as wrong_project:
        registry.get(1, jid_p2)
    assert wrong_project.value.status_code == 404
    assert wrong_project.value.code == "custom_not_found"

    with pytest.raises(AppError) as pruned:
        registry.get(1, jid_p1)
    assert pruned.value.status_code == 404
    assert pruned.value.code == "custom_not_found"


def test_progress_update_and_single_block_completion_with_pruning():
    registry = ImportJobRegistry(
        not_found_code="test_job_not_found",
        cancellable=True,
        max_recent_per_project=1,
    )
    registry.create(1, job_id="older-done", status="done", now=100.0)
    jid = registry.create(1, job_id="active", now=110.0, phase="extracting")
    assert registry.cancel_event(jid) is not None

    registry.update(jid, now=120.0, phase="registering", current=3, total=10)
    snap = registry.get(1, jid)
    assert snap["phase"] == "registering"
    assert snap["current"] == 3
    assert snap["total"] == 10
    assert snap["updated_at"] == 120.0

    registry.complete(1, jid, status="done", now=130.0, report={"registered": 10})
    done = registry.get(1, jid)
    assert done["status"] == "done"
    assert done["report"] == {"registered": 10}
    assert done["updated_at"] == 130.0
    # Completion clears the cancel event and prunes older finished jobs.
    assert registry.cancel_event(jid) is None
    assert [j["id"] for j in registry.list_for_project(1, now=135.0)] == [jid]


def test_cancellation_signals_event_and_enforces_project_ownership():
    registry = ImportJobRegistry(not_found_code="iiif_job_not_found", cancellable=True)
    jid = registry.create(1, job_id="cancellable-job", now=100.0)
    event = registry.cancel_event(jid)
    assert event is not None
    assert not event.is_set()

    with pytest.raises(AppError) as wrong_project:
        registry.cancel(2, jid)
    assert wrong_project.value.status_code == 404
    assert wrong_project.value.code == "iiif_job_not_found"
    assert not event.is_set()

    registry.cancel(1, jid)
    assert event.is_set()

    registry.complete(1, jid, status="done", now=110.0)
    assert registry.cancel_event(jid) is None
    # Cancelling an already-finished job still checks ownership and is a safe no-op.
    registry.cancel(1, jid)


def test_routers_use_separate_registry_instances_and_error_codes():
    assert iiif._registry is not zip_imports._registry
    assert iiif._registry.not_found_code == "iiif_job_not_found"
    assert iiif._registry.cancellable is True
    assert zip_imports._registry.not_found_code == "zip_job_not_found"
    assert zip_imports._registry.cancellable is False


def test_validate_collection_target(monkeypatch):
    seen: list[tuple[int, int]] = []

    def fake_get(project_id: int, collection_id: int):
        seen.append((project_id, collection_id))
        return {"id": collection_id, "name": "Register 1912"} if collection_id == 7 else None

    monkeypatch.setattr(collectionstore, "get", fake_get)

    # Valid combinations: neither, name only, existing id only.
    validate_collection_target(42, None, None)
    validate_collection_target(42, None, "New Collection")
    validate_collection_target(42, 7, None)
    assert seen == [(42, 7)]

    # Ambiguous: both id and name provided (must fail before querying collectionstore).
    with pytest.raises(AppError) as ambiguous:
        validate_collection_target(42, 7, "New Collection")
    assert ambiguous.value.status_code == 422
    assert ambiguous.value.code == "zip_target_ambiguous"
    assert seen == [(42, 7)]

    # Missing collection id.
    with pytest.raises(AppError) as missing:
        validate_collection_target(42, 999, None)
    assert missing.value.status_code == 404
    assert missing.value.code == "collection_not_found"
    assert seen == [(42, 7), (42, 999)]
