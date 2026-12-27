"""The review queue: the pages with the most to look at come first."""

from __future__ import annotations

import json

import pytest
from app import db
from app.db import connect
from app.main import app
from fastapi.testclient import TestClient

GOOD = [
    ["C", "Merch.", "Treas.", "Total"],
    ["Austria", "10", "1", "11"],
    ["France", "20", "2", "22"],
    ["Total", "30", "3", "33"],
]
BAD = [*GOOD[:2], ["France", "20", "2", "29"], GOOD[3]]


def _grid(rows):
    return {
        "rows": len(rows),
        "cols": len(rows[0]),
        "cells": [
            {"r": r, "c": c, "text": t} for r, row in enumerate(rows) for c, t in enumerate(row)
        ],
    }


@pytest.fixture
def project():
    db.init_db()
    with connect() as conn:
        return conn.execute("INSERT INTO projects(name, root_dir) VALUES ('Q', '/q')").lastrowid


def _page(pid: int, name: str, *, status="new", grid=None, text=None, confirmed=0) -> int:
    with connect() as conn:
        page = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height, status) VALUES (?, ?, ?, 100, 100, ?)",
            (pid, name, f"/q/{pid}/{name}", status),
        ).lastrowid
        if grid or text:
            block = conn.execute(
                "INSERT INTO blocks(page_id, label, points, content, prefill_source, confirmed) "
                "VALUES (?, ?, '[[0,0],[90,90]]', ?, 'model', ?)",
                (page, "Table" if grid else "Text", text or "", confirmed),
            ).lastrowid
            if grid:
                conn.execute(
                    "INSERT INTO tables(block_id, grid_json) VALUES (?, ?)",
                    (block, json.dumps(_grid(grid))),
                )
    return page


def _compare(pid: int, page: int, *texts: str) -> int:
    with connect() as conn:
        run = conn.execute(
            "INSERT INTO consensus_runs(project_id, state, models_json) VALUES (?, 'finished', '[]')",
            (pid,),
        ).lastrowid
        for n, text in enumerate(texts):
            blocks = [{"label": "Text", "points": [[0, 0], [90, 90]], "content": text}]
            conn.execute(
                "INSERT INTO consensus_outputs(run_id, page_id, model_key, state, blocks_json, ended_at) "
                "VALUES (?, ?, ?, 'finished', ?, '2026-01-01')",
                (run, page, f"m{n}", json.dumps(blocks)),
            )
    return run


def _queue(pid: int) -> dict:
    with TestClient(app) as client:
        r = client.get(f"/api/projects/{pid}/review-queue")
    assert r.status_code == 200, r.text
    return r.json()


def test_doubtful_then_unchecked_then_checked(project):
    checked = _page(project, "a.png", grid=GOOD)
    unchecked = _page(project, "b.png", text="nothing to compare")
    disagree = _page(project, "c.png", text="tons 1250")
    _compare(project, disagree, "tons 1250", "tons 1260")
    wrong = _page(project, "d.png", grid=BAD)
    out = _queue(project)
    assert [i["page_id"] for i in out["items"]] == [wrong, disagree, unchecked, checked]
    by_id = {i["page_id"]: i for i in out["items"]}
    assert by_id[wrong]["sums_failed"] == by_id[wrong]["doubts"] == 2
    assert by_id[disagree]["digits"] == 1 and by_id[disagree]["compared"]
    # Zero doubts because nothing was checked is not zero doubts after a check.
    assert (by_id[unchecked]["doubts"], by_id[unchecked]["checked"]) == (0, False)
    assert (by_id[checked]["doubts"], by_id[checked]["checked"]) == (0, True)


def test_approved_and_unread_pages_are_counted_not_listed(project):
    _page(project, "a.png", status="approved", grid=BAD, confirmed=1)
    _page(project, "b.png")
    _page(project, "c.png", status="missing", grid=BAD)
    assert _queue(project) == {"items": [], "unread": 1, "done": 1, "comparing": 0}


def test_settled_and_verified_disagreements_leave_the_count(project):
    page = _page(project, "a.png", text="tons 1250")
    run = _compare(project, page, "tons 1250", "tons 1260")
    assert _queue(project)["items"][0]["doubts"] == 1
    with connect() as conn:
        decision = conn.execute(
            "INSERT INTO consensus_decisions(run_id, page_id, cluster_id, kind, after_json) "
            "VALUES (?, ?, 0, 'resolved', '{\"resolved\": true}')",
            (run, page),
        ).lastrowid
    assert _queue(project)["items"][0]["doubts"] == 0
    with connect() as conn:
        conn.execute("DELETE FROM consensus_decisions WHERE id=?", (decision,))
        conn.execute("UPDATE blocks SET confirmed=1 WHERE page_id=?", (page,))
    assert _queue(project)["items"][0]["doubts"] == 0


def test_a_superseded_comparison_does_not_count(project):
    page = _page(project, "a.png", text="tons 1250")
    run = _compare(project, page, "tons 1250", "tons 1260")
    with connect() as conn:
        conn.execute("UPDATE pages SET consensus_cleared_through=? WHERE id=?", (run, page))
    item = _queue(project)["items"][0]
    assert item["doubts"] == 0 and not item["compared"]


def test_long_comparisons_are_spread_over_several_requests(project, monkeypatch):
    from app.services import consensus

    pages = [_page(project, f"{n}.png", text="tons 1250") for n in range(2)]
    for page in pages:
        _compare(project, page, "tons 1250", "tons 1260")
    monkeypatch.setattr(consensus, "OPEN_BUDGET_S", -1.0)
    assert _queue(project)["comparing"] == 2
    monkeypatch.setattr(consensus, "OPEN_BUDGET_S", 60.0)
    assert _queue(project)["comparing"] == 0
    # Computed once: after a restart they come from the disk.
    monkeypatch.setitem(consensus._OPEN_STATE, "root", "")
    monkeypatch.setattr(consensus, "OPEN_BUDGET_S", -1.0)
    out = _queue(project)
    assert out["comparing"] == 0 and [i["digits"] for i in out["items"]] == [1, 1]


def test_review_queue_metadata_and_server_filters(project):
    from app.services.users import create_user

    with connect() as conn:
        ann1 = create_user(conn, "ann_q1", "QueuePass2026!", role="editor")["id"]
        ann2 = create_user(conn, "ann_q2", "QueuePass2026!", role="editor")["id"]
        rev1 = create_user(conn, "rev_q1", "QueuePass2026!", role="editor")["id"]
        col1 = conn.execute(
            "INSERT INTO collections(project_id, name) VALUES (?, 'Ledgers')", (project,)
        ).lastrowid
        col2 = conn.execute(
            "INSERT INTO collections(project_id, name) VALUES (?, 'Census')", (project,)
        ).lastrowid

    p_sums = _page(project, "p1.png", grid=BAD)
    p_digits = _page(project, "p2.png", text="tons 1250")
    _compare(project, p_digits, "tons 1250", "tons 1260")
    p_clean = _page(project, "p3.png", grid=GOOD)

    with connect() as conn:
        conn.execute("UPDATE pages SET collection_id=? WHERE id=?", (col1, p_sums))
        conn.execute("UPDATE pages SET collection_id=? WHERE id=?", (col2, p_digits))
        conn.execute(
            "INSERT INTO page_work(page_id, assignee_id, reviewer_id, state, version) VALUES (?, ?, ?, 'pending', 2)",
            (p_sums, ann1, rev1),
        )
        conn.execute(
            "INSERT INTO page_work(page_id, assignee_id, reviewer_id, state, version) VALUES (?, ?, ?, 'changes_requested', 3)",
            (p_digits, ann2, rev1),
        )

    with TestClient(app) as client:
        # Unfiltered includes all 3 with assignment & collection metadata.
        base = client.get(f"/api/projects/{project}/review-queue").json()
        by_id = {i["page_id"]: i for i in base["items"]}
        assert by_id[p_sums]["collection_id"] == col1
        assert by_id[p_sums]["assignee_id"] == ann1
        assert by_id[p_sums]["assignee_name"] == "ann_q1"
        assert by_id[p_sums]["reviewer_id"] == rev1
        assert by_id[p_sums]["reviewer_name"] == "rev_q1"
        assert by_id[p_sums]["work_state"] == "pending"
        assert by_id[p_sums]["work_version"] == 2
        assert by_id[p_clean]["collection_id"] is None
        assert by_id[p_clean]["assignee_id"] is None
        assert by_id[p_clean]["work_state"] == "annotation"
        assert by_id[p_clean]["work_version"] == 0

        # Filter by assignee_id.
        r = client.get(f"/api/projects/{project}/review-queue", params={"assignee_id": ann1}).json()
        assert [i["page_id"] for i in r["items"]] == [p_sums]

        # Filter by reviewer_id.
        r = client.get(f"/api/projects/{project}/review-queue", params={"reviewer_id": rev1}).json()
        assert {i["page_id"] for i in r["items"]} == {p_sums, p_digits}

        # Filter by work_state.
        r = client.get(
            f"/api/projects/{project}/review-queue", params={"work_state": "changes_requested"}
        ).json()
        assert [i["page_id"] for i in r["items"]] == [p_digits]

        # Filter by collection id and 'none'.
        r = client.get(
            f"/api/projects/{project}/review-queue", params={"collection": str(col1)}
        ).json()
        assert [i["page_id"] for i in r["items"]] == [p_sums]
        r = client.get(
            f"/api/projects/{project}/review-queue", params={"collection": "none"}
        ).json()
        assert [i["page_id"] for i in r["items"]] == [p_clean]
        assert (
            client.get(
                f"/api/projects/{project}/review-queue", params={"collection": "bad"}
            ).status_code
            == 400
        )

        # Filter by doubt_kind.
        r = client.get(
            f"/api/projects/{project}/review-queue", params={"doubt_kind": "sums_failed"}
        ).json()
        assert [i["page_id"] for i in r["items"]] == [p_sums]
        r = client.get(
            f"/api/projects/{project}/review-queue", params={"doubt_kind": "digits"}
        ).json()
        assert [i["page_id"] for i in r["items"]] == [p_digits]
        r = client.get(
            f"/api/projects/{project}/review-queue", params={"doubt_kind": "none"}
        ).json()
        assert [i["page_id"] for i in r["items"]] == [p_clean]
        r = client.get(f"/api/projects/{project}/review-queue", params={"doubt_kind": "any"}).json()
        assert {i["page_id"] for i in r["items"]} == {p_sums, p_digits}

        # Filter by unassigned_only.
        r = client.get(
            f"/api/projects/{project}/review-queue", params={"unassigned_only": "true"}
        ).json()
        assert [i["page_id"] for i in r["items"]] == [p_clean]

        # Combined filters.
        r = client.get(
            f"/api/projects/{project}/review-queue",
            params={"reviewer_id": rev1, "work_state": "pending", "doubt_kind": "sums_failed"},
        ).json()
        assert [i["page_id"] for i in r["items"]] == [p_sums]
