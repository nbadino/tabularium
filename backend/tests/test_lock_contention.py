"""Concurrency regression tests: per-project locks and lock-free I/O."""

from __future__ import annotations

import json
import threading
import time

from app import db
from app.api import pages as pages_api
from app.db import connect
from app.services import consensus, update_check


def _sample_grid() -> dict:
    rows = [
        ["C", "A", "B", "Total"],
        ["R1", "10", "5", "15"],
        ["Total", "10", "5", "15"],
    ]
    return {
        "rows": len(rows),
        "cols": len(rows[0]),
        "cells": [
            {"r": r, "c": c, "text": t} for r, row in enumerate(rows) for c, t in enumerate(row)
        ],
    }


def _create_project_with_table(name: str) -> int:
    db.init_db()
    with connect() as conn:
        pid = conn.execute(
            "INSERT INTO projects(name, root_dir) VALUES (?, ?)", (name, f"/{name}")
        ).lastrowid
        page_id = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height, status) "
            "VALUES (?, 'p1.png', ?, 100, 100, 'annotated')",
            (pid, f"/{name}/p1.png"),
        ).lastrowid
        block_id = conn.execute(
            "INSERT INTO blocks(page_id, label, points, content, order_idx) "
            "VALUES (?, 'Table', '[[0,0],[90,90]]', '', 1)",
            (page_id,),
        ).lastrowid
        conn.execute(
            "INSERT INTO tables(block_id, grid_json) VALUES (?, ?)",
            (block_id, json.dumps(_sample_grid())),
        )
    return int(pid)


def _create_empty_project(name: str) -> int:
    db.init_db()
    with connect() as conn:
        pid = conn.execute(
            "INSERT INTO projects(name, root_dir) VALUES (?, ?)", (name, f"/{name}")
        ).lastrowid
    return int(pid)


def _create_project_with_consensus(name: str) -> int:
    db.init_db()
    with connect() as conn:
        pid = conn.execute(
            "INSERT INTO projects(name, root_dir) VALUES (?, ?)", (name, f"/{name}")
        ).lastrowid
        page_id = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height, status) "
            "VALUES (?, 'p1.png', ?, 100, 100, 'annotated')",
            (pid, f"/{name}/p1.png"),
        ).lastrowid
        run_id = conn.execute(
            "INSERT INTO consensus_runs(project_id, state, models_json) VALUES (?, 'finished', '[]')",
            (pid,),
        ).lastrowid
        for idx, text in enumerate(("tons 1250", "tons 1260")):
            blocks = [{"label": "Text", "points": [[0, 0], [90, 90]], "content": text}]
            conn.execute(
                "INSERT INTO consensus_outputs(run_id, page_id, model_key, state, blocks_json, ended_at) "
                "VALUES (?, ?, ?, 'finished', ?, '2026-01-01')",
                (run_id, page_id, f"m{idx}", json.dumps(blocks)),
            )
    return int(pid)


def test_current_sums_different_projects_do_not_block_each_other(monkeypatch):
    """A 400 ms table sum computation on Project 1 must not stall Project 2."""
    p1 = _create_project_with_table("sums_slow_p1")
    p2 = _create_empty_project("sums_fast_p2")

    monkeypatch.setattr(pages_api, "_SUMS_CACHE", {})
    monkeypatch.setitem(pages_api._SUMS_STATE, "loaded", True)

    entered = threading.Event()
    orig_check_grid = pages_api.table_checks.check_grid

    def slow_check_grid(grid: dict) -> dict:
        entered.set()
        time.sleep(0.4)
        return orig_check_grid(grid)

    monkeypatch.setattr(pages_api.table_checks, "check_grid", slow_check_grid)

    errors: list[BaseException] = []
    results: dict[str, object] = {}

    def run_p1() -> None:
        try:
            results["p1"] = pages_api._current_sums(p1)
        except BaseException as exc:  # pragma: no cover - surfaced below
            errors.append(exc)

    worker = threading.Thread(target=run_p1)
    worker.start()
    assert entered.wait(timeout=2.0), "Project 1 did not enter check_grid"

    start = time.monotonic()
    res_p2 = pages_api._current_sums(p2)
    elapsed = time.monotonic() - start

    worker.join(timeout=5.0)
    assert not errors, errors
    assert res_p2.pages == {}
    assert elapsed < 0.1, f"Project 2 stalled for {elapsed * 1000:.1f} ms behind Project 1"


def test_current_sums_same_project_serializes_cold_recomputation(monkeypatch):
    """Duplicate cold requests for the same project serialize and compute only once."""
    p1 = _create_project_with_table("sums_same_p1")

    monkeypatch.setattr(pages_api, "_SUMS_CACHE", {})
    monkeypatch.setitem(pages_api._SUMS_STATE, "loaded", True)

    entered = threading.Event()
    calls = 0
    orig_check_grid = pages_api.table_checks.check_grid

    def slow_check_grid(grid: dict) -> dict:
        nonlocal calls
        calls += 1
        entered.set()
        time.sleep(0.15)
        return orig_check_grid(grid)

    monkeypatch.setattr(pages_api.table_checks, "check_grid", slow_check_grid)

    results: list[object] = []
    errors: list[BaseException] = []

    def run_first() -> None:
        try:
            results.append(pages_api._current_sums(p1))
        except BaseException as exc:  # pragma: no cover
            errors.append(exc)

    t1 = threading.Thread(target=run_first)
    t1.start()
    assert entered.wait(timeout=2.0), "First request did not enter check_grid"

    second = pages_api._current_sums(p1)
    t1.join(timeout=5.0)
    assert not errors, errors
    assert calls == 1, f"Expected single cold computation, got {calls}"
    assert results == [second]


def test_open_disagreements_different_projects_do_not_block_each_other(monkeypatch):
    """A 400 ms consensus comparison on Project 1 must not stall Project 2."""
    p1 = _create_project_with_consensus("open_slow_p1")
    p2 = _create_empty_project("open_fast_p2")

    monkeypatch.setattr(consensus, "_OPEN", {})
    monkeypatch.setattr(consensus, "_SUMMARIES", {})
    monkeypatch.setitem(consensus._OPEN_STATE, "root", str(consensus.config.ROOT_DIR))

    entered = threading.Event()
    orig_compare_page = consensus.metric.compare_page

    def slow_compare_page(outputs: dict) -> dict:
        entered.set()
        time.sleep(0.4)
        return orig_compare_page(outputs)

    monkeypatch.setattr(consensus.metric, "compare_page", slow_compare_page)

    errors: list[BaseException] = []
    results: dict[str, object] = {}

    def run_p1() -> None:
        try:
            results["p1"] = consensus.open_disagreements(p1)
        except BaseException as exc:  # pragma: no cover
            errors.append(exc)

    worker = threading.Thread(target=run_p1)
    worker.start()
    assert entered.wait(timeout=2.0), "Project 1 did not enter compare_page"

    start = time.monotonic()
    res_p2 = consensus.open_disagreements(p2)
    elapsed = time.monotonic() - start

    worker.join(timeout=5.0)
    assert not errors, errors
    assert res_p2 == ({}, set())
    assert elapsed < 0.1, f"Project 2 stalled for {elapsed * 1000:.1f} ms behind Project 1"


def test_update_check_cached_reader_does_not_block_behind_refresh(monkeypatch):
    """A cached reader must return immediately while a forced refresh waits on GitHub."""
    update_check.reset_cache()
    try:
        monkeypatch.setattr(
            update_check,
            "_fetch_latest",
            lambda: {
                "latest": "1.0.0",
                "url": "https://example.test/v1.0.0",
                "published_at": None,
            },
        )
        initial = update_check.status()
        assert initial["latest"] == "1.0.0"

        entered = threading.Event()

        def slow_fetch() -> dict:
            entered.set()
            time.sleep(0.4)
            return {
                "latest": "2.0.0",
                "url": "https://example.test/v2.0.0",
                "published_at": None,
            }

        monkeypatch.setattr(update_check, "_fetch_latest", slow_fetch)

        errors: list[BaseException] = []
        refreshed: dict[str, object] = {}

        def run_refresh() -> None:
            try:
                refreshed["out"] = update_check.status(force=True)
            except BaseException as exc:  # pragma: no cover
                errors.append(exc)

        worker = threading.Thread(target=run_refresh)
        worker.start()
        assert entered.wait(timeout=2.0), "Forced refresh did not enter _fetch_latest"

        start = time.monotonic()
        cached = update_check.status()
        elapsed = time.monotonic() - start

        worker.join(timeout=5.0)
        assert not errors, errors
        assert cached["latest"] == "1.0.0"
        assert elapsed < 0.05, f"Cached reader stalled for {elapsed * 1000:.1f} ms"
        assert update_check.status()["latest"] == "2.0.0"
    finally:
        update_check.reset_cache()


def test_concurrent_cache_saves_produce_valid_json(monkeypatch):
    """Concurrent cache saves use unique temp files and leave valid JSON on disk."""
    monkeypatch.setattr(
        pages_api,
        "_SUMS_CACHE",
        {
            i: (f"hash-{i}", pages_api.PageSums(checks=2, failed=0, rows=1, cols=1))
            for i in range(20)
        },
    )
    monkeypatch.setattr(
        consensus,
        "_OPEN",
        {str(i): [1, [["m0", "2026-01-01"], ["m1", "2026-01-01"]], {}] for i in range(20)},
    )

    errors: list[BaseException] = []
    barrier = threading.Barrier(8)

    def writer(idx: int) -> None:
        try:
            barrier.wait(timeout=2.0)
            for _ in range(5):
                if idx % 2 == 0:
                    pages_api._save_sums()
                else:
                    consensus._save_open()
        except BaseException as exc:  # pragma: no cover
            errors.append(exc)

    threads = [threading.Thread(target=writer, args=(i,)) for i in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=5.0)

    assert not errors, errors
    sums_data = json.loads(pages_api._sums_file().read_text(encoding="utf-8"))
    open_data = json.loads(consensus._open_file().read_text(encoding="utf-8"))
    assert len(sums_data) == 20
    assert len(open_data) == 20
    cache_dir = pages_api._sums_file().parent
    assert not list(cache_dir.glob("*.tmp"))
