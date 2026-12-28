"""Regression tests: batched SQLite queries in consensus open_disagreements and list_runs."""

from __future__ import annotations

import json
import threading
import time

import pytest
from app import db
from app.adapters import consensus as runstore
from app.db import connect
from app.services import consensus, consensus_decisions


def _track_queries(monkeypatch):
    """Instrument `runstore.connect` to count connections and record executed SQL."""
    orig_connect = runstore.connect
    stats: dict[str, object] = {"connections": 0, "statements": []}

    def tracked_connect():
        conn = orig_connect()
        stats["connections"] = int(stats["connections"]) + 1
        stmts: list[str] = stats["statements"]  # type: ignore[assignment]
        # `db.connect()` executes 2 PRAGMAs before returning the connection.
        stmts.extend(["PRAGMA foreign_keys = ON", "PRAGMA busy_timeout = 30000"])
        conn.set_trace_callback(stmts.append)
        return conn

    monkeypatch.setattr(runstore, "connect", tracked_connect)
    return stats


def _create_project(name: str) -> int:
    db.init_db()
    with connect() as conn:
        pid = conn.execute(
            "INSERT INTO projects(name, root_dir) VALUES (?, ?)", (name, f"/{name}")
        ).lastrowid
    return int(pid)


def _add_compared_page(
    conn,
    project_id: int,
    name: str,
    *,
    run_id: int | None = None,
    text_a: str = "tons 1250",
    text_b: str = "tons 1260",
) -> tuple[int, int]:
    page_id = int(
        conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height, status) "
            "VALUES (?, ?, ?, 100, 100, 'annotated')",
            (project_id, name, f"/batch/{project_id}/{name}"),
        ).lastrowid
    )
    if run_id is None:
        run_id = int(
            conn.execute(
                "INSERT INTO consensus_runs(project_id, state, models_json) "
                "VALUES (?, 'finished', '[]')",
                (project_id,),
            ).lastrowid
        )
    for key, text in (("m0", text_a), ("m1", text_b)):
        blocks = [{"label": "Text", "points": [[0, 0], [90, 90]], "content": text}]
        conn.execute(
            "INSERT INTO consensus_outputs(run_id, page_id, model_key, state, blocks_json, ended_at) "
            "VALUES (?, ?, ?, 'finished', ?, '2026-01-01')",
            (run_id, page_id, key, json.dumps(blocks)),
        )
    return page_id, run_id


def test_open_disagreements_batches_decision_queries(monkeypatch):
    """Warm-cache open_disagreements uses at most 2 SQLite connections across many pages
    and preserves exact resolved/reopened/reverted semantics."""
    pid = _create_project("batch_open_disagreements")
    with connect() as conn:
        shared_run = int(
            conn.execute(
                "INSERT INTO consensus_runs(project_id, state, models_json) "
                "VALUES (?, 'finished', '[]')",
                (pid,),
            ).lastrowid
        )
        pages: list[tuple[int, int]] = []
        for idx in range(20):
            # Mix pages sharing a run and pages in separate runs.
            run_arg = shared_run if idx < 12 else None
            pages.append(_add_compared_page(conn, pid, f"p{idx:02d}.png", run_id=run_arg))

        # Page 0: settled
        p0, r0 = pages[0]
        conn.execute(
            "INSERT INTO consensus_decisions(run_id, page_id, cluster_id, kind, after_json) "
            "VALUES (?, ?, 0, 'resolved', '{\"resolved\": true}')",
            (r0, p0),
        )

        # Page 1: settled then reopened -> still open
        p1, r1 = pages[1]
        conn.execute(
            "INSERT INTO consensus_decisions(run_id, page_id, cluster_id, kind, after_json) "
            "VALUES (?, ?, 0, 'resolved', '{\"resolved\": true}')",
            (r1, p1),
        )
        conn.execute(
            "INSERT INTO consensus_decisions(run_id, page_id, cluster_id, kind, after_json) "
            "VALUES (?, ?, 0, 'reopened', '{\"resolved\": false}')",
            (r1, p1),
        )

        # Page 2: settled then reverted -> open again
        p2, r2 = pages[2]
        d2 = int(
            conn.execute(
                "INSERT INTO consensus_decisions(run_id, page_id, cluster_id, kind, after_json) "
                "VALUES (?, ?, 0, 'resolved', '{\"resolved\": true}')",
                (r2, p2),
            ).lastrowid
        )
        rev2 = int(
            conn.execute(
                "INSERT INTO consensus_decisions(run_id, page_id, cluster_id, kind, after_json, about_id) "
                "VALUES (?, ?, 0, 'revert', '{\"resolved\": false}', ?)",
                (r2, p2, d2),
            ).lastrowid
        )
        conn.execute("UPDATE consensus_decisions SET reverted_by=? WHERE id=?", (rev2, d2))

        # Page 3: settled, reverted, then redone (revert of revert) -> settled
        p3, r3 = pages[3]
        d3 = int(
            conn.execute(
                "INSERT INTO consensus_decisions(run_id, page_id, cluster_id, kind, after_json) "
                "VALUES (?, ?, 0, 'resolved', '{\"resolved\": true}')",
                (r3, p3),
            ).lastrowid
        )
        rev3 = int(
            conn.execute(
                "INSERT INTO consensus_decisions(run_id, page_id, cluster_id, kind, after_json, about_id) "
                "VALUES (?, ?, 0, 'revert', '{\"resolved\": false}', ?)",
                (r3, p3, d3),
            ).lastrowid
        )
        conn.execute("UPDATE consensus_decisions SET reverted_by=? WHERE id=?", (rev3, d3))
        redo3 = int(
            conn.execute(
                "INSERT INTO consensus_decisions(run_id, page_id, cluster_id, kind, after_json, about_id) "
                "VALUES (?, ?, 0, 'revert', '{\"resolved\": true}', ?)",
                (r3, p3, rev3),
            ).lastrowid
        )
        conn.execute("UPDATE consensus_decisions SET reverted_by=? WHERE id=?", (redo3, rev3))

        # Page 4: comment and non-cluster decision -> still open
        p4, r4 = pages[4]
        conn.execute(
            "INSERT INTO consensus_decisions(run_id, page_id, cluster_id, kind, after_json, comment) "
            "VALUES (?, ?, 0, 'comment', 'null', 'checking')",
            (r4, p4),
        )
        conn.execute(
            "INSERT INTO consensus_decisions(run_id, page_id, cluster_id, kind, after_json) "
            "VALUES (?, ?, NULL, 'adopt_page', '{\"blocks\": 1}')",
            (r4, p4),
        )

        # Page 15 (separate run): settled
        p15, r15 = pages[15]
        conn.execute(
            "INSERT INTO consensus_decisions(run_id, page_id, cluster_id, kind, after_json) "
            "VALUES (?, ?, 0, 'resolved', '{\"resolved\": true}')",
            (r15, p15),
        )

    monkeypatch.setattr(consensus, "OPEN_BUDGET_S", 60.0)
    # Warm the _OPEN cache first.
    consensus.open_disagreements(pid)

    stats = _track_queries(monkeypatch)
    disagreements, pending = consensus.open_disagreements(pid)

    assert pending == set()
    assert stats["connections"] <= 2, f"Expected <= 2 connections, got {stats['connections']}"
    assert len(stats["statements"]) <= 6, (
        f"Expected constant <= 6 SQL statements, got {len(stats['statements'])}"
    )

    settled_pages = {p0, p3, p15}
    for page_id, _run_id in pages:
        expected_digits = 0 if page_id in settled_pages else 1
        assert disagreements[page_id]["digits"] == expected_digits, (
            f"page {page_id}: expected digits={expected_digits}, got {disagreements[page_id]}"
        )


def test_list_runs_batches_output_counts_and_skips_redundant_get(monkeypatch):
    """list_runs uses at most 2 SQLite connections and never re-fetches individual runs."""
    pid = _create_project("batch_list_runs")
    models = json.dumps(
        [
            {"key": "p1", "profile_id": 1, "name": "M1", "adapter_id": "a", "model_name": "m1"},
            {"key": "p2", "profile_id": 2, "name": "M2", "adapter_id": "b", "model_name": "m2"},
        ]
    )
    run_ids: list[int] = []
    with connect() as conn:
        page_id = int(
            conn.execute(
                "INSERT INTO pages(project_id, rel_path, abs_path, width, height, status) "
                "VALUES (?, 'r.png', '/batch/r.png', 100, 100, 'annotated')",
                (pid,),
            ).lastrowid
        )
        states_cycle = [
            ("finished", "finished"),
            ("finished", "failed"),
            ("queued", "running"),
            ("cancelled", "finished"),
        ]
        for idx in range(12):
            run_id = int(
                conn.execute(
                    "INSERT INTO consensus_runs(project_id, state, models_json) "
                    "VALUES (?, 'finished', ?)",
                    (pid, models),
                ).lastrowid
            )
            run_ids.append(run_id)
            s1, s2 = states_cycle[idx % len(states_cycle)]
            conn.execute(
                "INSERT INTO consensus_outputs(run_id, page_id, model_key, state, blocks_json) "
                "VALUES (?, ?, 'p1', ?, '[]')",
                (run_id, page_id, s1),
            )
            conn.execute(
                "INSERT INTO consensus_outputs(run_id, page_id, model_key, state, blocks_json) "
                "VALUES (?, ?, 'p2', ?, '[]')",
                (run_id, page_id, s2),
            )

    expected = [consensus.get_run(rid) for rid in reversed(run_ids)]

    stats = _track_queries(monkeypatch)
    actual = consensus.list_runs(pid)

    assert actual == expected
    assert stats["connections"] <= 2, f"Expected <= 2 connections, got {stats['connections']}"
    redundant = [
        sql for sql in stats["statements"] if "SELECT * FROM consensus_runs WHERE id=" in sql
    ]
    assert redundant == [], f"Unexpected redundant consensus_runs lookups: {redundant}"


def test_open_disagreements_releases_project_lock_before_settled_query(monkeypatch):
    """Concurrent open_disagreements calls for the same project do not hold
    _open_project_lock during the settled-decision query."""
    pid = _create_project("batch_lock_release")
    with connect() as conn:
        _add_compared_page(conn, pid, "p0.png")

    monkeypatch.setattr(consensus, "OPEN_BUDGET_S", 60.0)
    consensus.open_disagreements(pid)

    entered = threading.Event()
    lock_states: list[bool] = []

    if hasattr(consensus_decisions, "resolved_for_pages"):
        orig = consensus_decisions.resolved_for_pages

        def wrapped(pairs):
            lock_states.append(consensus._open_project_lock(pid).locked())
            entered.set()
            time.sleep(0.25)
            return orig(pairs)

        monkeypatch.setattr(consensus_decisions, "resolved_for_pages", wrapped)
    else:
        orig_single = consensus_decisions.resolved_for

        def wrapped_single(run_id, page_id):
            lock_states.append(consensus._open_project_lock(pid).locked())
            entered.set()
            time.sleep(0.25)
            return orig_single(run_id, page_id)

        monkeypatch.setattr(consensus_decisions, "resolved_for", wrapped_single)

    errors: list[BaseException] = []

    def worker() -> None:
        try:
            consensus.open_disagreements(pid)
        except BaseException as exc:  # pragma: no cover
            errors.append(exc)

    t1 = threading.Thread(target=worker)
    t1.start()
    assert entered.wait(timeout=2.0), "First request did not reach settled-decision lookup"

    start = time.monotonic()
    consensus.open_disagreements(pid)
    elapsed = time.monotonic() - start

    t1.join(timeout=5.0)
    assert not errors, errors
    assert lock_states and all(not locked for locked in lock_states), (
        f"_open_project_lock was held during settled-decision lookup: {lock_states}"
    )
    assert elapsed < 0.45, f"Concurrent warm-cache readers serialized ({elapsed * 1000:.1f} ms)"


def test_batched_queries_handle_large_parameter_lists(monkeypatch):
    """Chunking keeps IN (...) clauses safely below SQLite parameter limits."""
    pid = _create_project("batch_large_params")
    n_items = 600
    with connect() as conn:
        run_id = int(
            conn.execute(
                "INSERT INTO consensus_runs(project_id, state, models_json) "
                "VALUES (?, 'finished', '[]')",
                (pid,),
            ).lastrowid
        )
        pairs: list[tuple[int, int]] = []
        for idx in range(n_items):
            page_id = int(
                conn.execute(
                    "INSERT INTO pages(project_id, rel_path, abs_path, width, height, status) "
                    "VALUES (?, ?, ?, 100, 100, 'annotated')",
                    (pid, f"lp{idx:04d}.png", f"/batch/lp{idx:04d}.png"),
                ).lastrowid
            )
            pairs.append((run_id, page_id))
            if idx in (0, 599):
                conn.execute(
                    "INSERT INTO consensus_decisions(run_id, page_id, cluster_id, kind, after_json) "
                    "VALUES (?, ?, 0, 'resolved', '{\"resolved\": true}')",
                    (run_id, page_id),
                )
        extra_runs: list[int] = [run_id]
        for _ in range(n_items - 1):
            rid = int(
                conn.execute(
                    "INSERT INTO consensus_runs(project_id, state, models_json) "
                    "VALUES (?, 'finished', '[]')",
                    (pid,),
                ).lastrowid
            )
            extra_runs.append(rid)
        conn.execute(
            "INSERT INTO consensus_outputs(run_id, page_id, model_key, state, blocks_json) "
            "VALUES (?, ?, 'p1', 'finished', '[]')",
            (extra_runs[-1], pairs[0][1]),
        )

    if not hasattr(consensus_decisions, "resolved_for_pages") or not hasattr(
        runstore, "counts_for_runs"
    ):
        pytest.fail("Batched helpers resolved_for_pages / counts_for_runs not implemented")

    resolved = consensus_decisions.resolved_for_pages(pairs)
    assert resolved.get(pairs[0]) == [0]
    assert resolved.get(pairs[-1]) == [0]
    assert resolved.get(pairs[1], []) == []

    counts = runstore.counts_for_runs(extra_runs)
    assert counts.get(extra_runs[-1]) == {"finished": 1}
    assert counts.get(extra_runs[0], {}) == {}
