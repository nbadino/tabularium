"""Persistent SQLite page revisions: snapshots, coalescing, retention, restore, RBAC."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

from app import config, db
from app.main import app
from app.services import blocks as blockssvc
from app.services import live as livesvc
from app.services.users import create_user
from fastapi.testclient import TestClient
from PIL import Image


def _make_page(tmp_path: Path, client: TestClient, name: str = "rev-proj") -> tuple[int, int]:
    archive = tmp_path / name
    archive.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (400, 600), "white").save(archive / "p01.png")
    proj = client.post("/api/projects", json={"name": name, "archive_dir": str(archive)}).json()
    scan = client.post(f"/api/projects/{proj['id']}/scan")
    assert scan.status_code == 200, scan.text
    pages = client.get(f"/api/projects/{proj['id']}/pages").json()["items"]
    return proj["id"], pages[0]["id"]


def _sample_grid(cell_text: str = "1,420") -> dict:
    return {
        "rows": 2,
        "cols": 2,
        "cells": [
            {"r": 0, "c": 0, "rowspan": 1, "colspan": 1, "text": "Year", "verified": True},
            {"r": 0, "c": 1, "rowspan": 1, "colspan": 1, "text": "Total", "verified": True},
            {"r": 1, "c": 0, "rowspan": 1, "colspan": 1, "text": "1894", "verified": True},
            {"r": 1, "c": 1, "rowspan": 1, "colspan": 1, "text": cell_text, "verified": True},
        ],
        "phantom_cols": [],
        "header_rows": 1,
        "vlines": [0.0, 0.5, 1.0],
        "hlines": [0.0, 0.5, 1.0],
        "row_columns": [],
        "row_columns_proven": [],
        "misprints": [],
        "structure_repairs": [],
    }


def test_migration_33_creates_page_revisions_with_cascade(tmp_path: Path):
    client = TestClient(app)
    _, page_id = _make_page(tmp_path, client, "cascade-proj")
    r = client.put(
        f"/api/pages/{page_id}/annotations",
        json={
            "expected_revision": 0,
            "items": [
                {
                    "label": "Text",
                    "kind": "rect",
                    "points": [[10, 10], [100, 50]],
                    "content": "Hello",
                    "order_idx": 0,
                    "confirmed": True,
                }
            ],
        },
    )
    assert r.status_code == 200
    with db.connect() as conn:
        fks = conn.execute("PRAGMA foreign_key_list(page_revisions)").fetchall()
        assert any(row[2] == "pages" and row[6] == "CASCADE" for row in fks)
        count = conn.execute(
            "SELECT COUNT(*) FROM page_revisions WHERE page_id=?", (page_id,)
        ).fetchone()[0]
        assert count == 1
        conn.execute("DELETE FROM pages WHERE id=?", (page_id,))
        conn.commit()
        after = conn.execute(
            "SELECT COUNT(*) FROM page_revisions WHERE page_id=?", (page_id,)
        ).fetchone()[0]
        assert after == 0


def test_coalescing_window_and_distinct_milestones(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(config, "REVISION_COALESCE_SECONDS", 60)
    client = TestClient(app)
    _, page_id = _make_page(tmp_path, client, "coalesce-proj")

    # First autosave creates row 1
    r1 = client.put(
        f"/api/pages/{page_id}/annotations",
        json={
            "expected_revision": 0,
            "items": [
                {
                    "label": "Text",
                    "kind": "rect",
                    "points": [[10, 10], [100, 50]],
                    "content": "Draft 1",
                    "order_idx": 0,
                    "confirmed": True,
                }
            ],
        },
    )
    assert r1.status_code == 200
    bid = r1.json()["items"][0]["id"]
    rev = r1.json()["annotation_revision"]

    # Rapid second autosave by same author within 60s coalesces into the same row
    r2 = client.patch(
        f"/api/blocks/{bid}?expected_revision={rev}",
        json={"content": "Draft 2"},
    )
    assert r2.status_code == 200
    rev = r2.json()["annotation_revision"]

    revs = client.get(f"/api/pages/{page_id}/revisions").json()
    assert len(revs["items"]) == 1
    assert revs["items"][0]["revision"] == rev
    assert revs["items"][0]["trigger"] == "autosave"

    # Approval always creates a distinct milestone snapshot even within 60s
    ap = client.post(f"/api/pages/{page_id}/approve")
    assert ap.status_code == 200, ap.text

    revs = client.get(f"/api/pages/{page_id}/revisions").json()
    assert len(revs["items"]) == 2
    assert revs["items"][0]["trigger"] == "approve"
    assert revs["items"][1]["trigger"] == "autosave"

    # An autosave right after an approval does NOT overwrite the approval milestone
    r3 = client.patch(
        f"/api/blocks/{bid}?expected_revision={rev}",
        json={"content": "Draft 3"},
    )
    assert r3.status_code == 200
    revs = client.get(f"/api/pages/{page_id}/revisions").json()
    assert len(revs["items"]) == 3
    assert [item["trigger"] for item in revs["items"]] == ["autosave", "approve", "autosave"]

    # Backdate the latest autosave past 60s: next autosave creates a new row
    old_ts = (datetime.now(timezone.utc) - timedelta(seconds=120)).strftime("%Y-%m-%d %H:%M:%S")
    with db.connect() as conn:
        conn.execute(
            "UPDATE page_revisions SET created_at=? WHERE id=?", (old_ts, revs["items"][0]["id"])
        )
        conn.commit()
    r4 = client.patch(
        f"/api/blocks/{bid}?expected_revision={r3.json()['annotation_revision']}",
        json={"content": "Draft 4"},
    )
    assert r4.status_code == 200
    revs = client.get(f"/api/pages/{page_id}/revisions").json()
    assert len(revs["items"]) == 4


def test_restore_preserves_table_grids_history_audit_live_and_survives_trash_clear(
    tmp_path: Path, monkeypatch
):
    monkeypatch.setattr(config, "REVISION_COALESCE_SECONDS", 0)
    client = TestClient(app)
    _, page_id = _make_page(tmp_path, client, "restore-proj")

    # Create a text block and a table block
    r1 = client.put(
        f"/api/pages/{page_id}/annotations",
        json={
            "expected_revision": 0,
            "items": [
                {
                    "label": "Text",
                    "kind": "rect",
                    "points": [[10, 10], [200, 60]],
                    "content": "Annual Return 1893",
                    "order_idx": 0,
                    "confirmed": True,
                },
                {
                    "label": "Table",
                    "kind": "rect",
                    "points": [[10, 80], [350, 300]],
                    "content": "",
                    "order_idx": 1,
                    "confirmed": True,
                },
            ],
        },
    )
    assert r1.status_code == 200
    text_id = r1.json()["items"][0]["id"]
    table_id = r1.json()["items"][1]["id"]
    rev = r1.json()["annotation_revision"]

    # Save initial table grid (1,420)
    t1 = client.put(
        f"/api/blocks/{table_id}/table?expected_revision={rev}", json=_sample_grid("1,420")
    )
    assert t1.status_code == 200
    rev = t1.json()["annotation_revision"]

    # Snapshot ID of the state with "Annual Return 1893" + grid "1,420"
    revs_before = client.get(f"/api/pages/{page_id}/revisions").json()["items"]
    target_rev_id = revs_before[0]["id"]
    target_rev_num = revs_before[0]["revision"]

    # Inspect detail snapshot
    detail = client.get(f"/api/pages/{page_id}/revisions/{target_rev_id}").json()
    assert len(detail["snapshot"]["blocks"]) == 2
    assert detail["snapshot"]["blocks"][1]["grid"]["cells"][3]["text"] == "1,420"

    # Mutate both text and table grid, then delete the text block and clear _TRASH (simulating restart)
    r2 = client.patch(
        f"/api/blocks/{text_id}?expected_revision={rev}", json={"content": "Annual Return 1894"}
    )
    rev = r2.json()["annotation_revision"]
    t2 = client.put(
        f"/api/blocks/{table_id}/table?expected_revision={rev}", json=_sample_grid("1,450")
    )
    rev = t2.json()["annotation_revision"]
    d1 = client.delete(f"/api/blocks/{text_id}?expected_revision={rev}")
    assert d1.status_code == 200
    rev = d1.json()["annotation_revision"]
    blockssvc._TRASH.clear()

    # Stale expected_revision must return HTTP 409
    stale = client.post(
        f"/api/pages/{page_id}/revisions/{target_rev_id}/restore",
        json={"expected_revision": rev - 1},
    )
    assert stale.status_code == 409

    # Capture live broadcast events
    published: list[tuple[int, dict]] = []
    monkeypatch.setattr(
        livesvc.hub, "publish", lambda pid, payload: published.append((pid, payload))
    )

    # Restore target revision with correct expected_revision
    restored = client.post(
        f"/api/pages/{page_id}/revisions/{target_rev_id}/restore",
        json={"expected_revision": rev},
    )
    assert restored.status_code == 200, restored.text
    body = restored.json()
    assert body["annotation_revision"] == rev + 1
    assert body["restored_from_id"] == target_rev_id
    assert body["restored_from_revision"] == target_rev_num
    assert body["revision"]["trigger"] == "restore"
    assert len(body["items"]) == 2
    assert body["items"][0]["content"] == "Annual Return 1893"

    # Linked table grid was restored atomically
    grid_after = client.get(f"/api/blocks/{table_id}/table").json()["grid"]
    assert grid_after is not None
    assert grid_after["cells"][3]["text"] == "1,420"

    # Live broadcast fired
    assert any(
        pid == page_id and ev.get("type") == "annotations_changed" and ev.get("action") == "restore"
        for pid, ev in published
    )

    # Audit event recorded and prior history preserved
    revs_after = client.get(f"/api/pages/{page_id}/revisions").json()["items"]
    assert revs_after[0]["trigger"] == "restore"
    assert revs_after[1]["trigger"] == "delete_block"
    with db.connect() as conn:
        audit_row = conn.execute(
            "SELECT * FROM audit_events WHERE action='page.revision_restored' AND resource_id=?",
            (page_id,),
        ).fetchone()
        assert audit_row is not None


def test_autosave_cap_prunes_old_autosaves_and_keeps_milestones(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(config, "REVISION_COALESCE_SECONDS", 0)
    monkeypatch.setattr(config, "REVISION_AUTOSAVE_LIMIT", 3)
    client = TestClient(app)
    _, page_id = _make_page(tmp_path, client, "cap-proj")

    r = client.put(
        f"/api/pages/{page_id}/annotations",
        json={
            "expected_revision": 0,
            "items": [
                {
                    "label": "Text",
                    "kind": "rect",
                    "points": [[10, 10], [100, 50]],
                    "content": "v0",
                    "order_idx": 0,
                    "confirmed": True,
                }
            ],
        },
    )
    bid = r.json()["items"][0]["id"]
    rev = r.json()["annotation_revision"]
    # Milestone approval
    assert client.post(f"/api/pages/{page_id}/approve").status_code == 200

    # Create 5 more autosaves -> only 3 newest autosaves should remain, plus the approve milestone
    for i in range(1, 6):
        res = client.patch(f"/api/blocks/{bid}?expected_revision={rev}", json={"content": f"v{i}"})
        assert res.status_code == 200
        rev = res.json()["annotation_revision"]

    items = client.get(f"/api/pages/{page_id}/revisions").json()["items"]
    autosaves = [x for x in items if x["trigger"] == "autosave"]
    approvals = [x for x in items if x["trigger"] == "approve"]
    assert len(autosaves) == 3
    assert len(approvals) == 1


def test_workflow_submit_and_review_and_viewer_rbac(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    monkeypatch.setattr(config, "REVISION_COALESCE_SECONDS", 0)
    db.init_db()
    with db.connect() as conn:
        conn.execute("DELETE FROM projects")
        conn.execute("DELETE FROM users")
        create_user(conn, "rev_admin", "StrongPass123!", role="admin")
        annotator = create_user(conn, "rev_annotator", "StrongPass123!", role="editor")
        reviewer = create_user(conn, "rev_reviewer", "StrongPass123!", role="editor")
        viewer = create_user(conn, "rev_viewer", "StrongPass123!", role="viewer")
        create_user(conn, "rev_outsider", "StrongPass123!", role="editor")

    def _client_for(username: str) -> TestClient:
        c = TestClient(app)
        res = c.post("/api/auth/login", json={"username": username, "password": "StrongPass123!"})
        assert res.status_code == 200, res.text
        return c

    c_admin = _client_for("rev_admin")
    c_ann = _client_for("rev_annotator")
    c_rev = _client_for("rev_reviewer")
    c_view = _client_for("rev_viewer")
    c_out = _client_for("rev_outsider")

    proj_id, page_id = _make_page(tmp_path, c_admin, "rbac-rev-proj")
    for uid, role in (
        (annotator["id"], "editor"),
        (reviewer["id"], "editor"),
        (viewer["id"], "viewer"),
    ):
        r = c_admin.put(
            f"/api/projects/{proj_id}/members/{uid}", json={"user_id": uid, "role": role}
        )
        assert r.status_code in (200, 201), r.text

    # Assign page
    w = c_admin.put(
        f"/api/pages/{page_id}/work",
        json={"assignee_id": annotator["id"], "reviewer_id": reviewer["id"], "expected_version": 0},
    )
    assert w.status_code == 200, w.text
    version = w.json()["version"]

    # Annotator saves and submits
    s = c_ann.put(
        f"/api/pages/{page_id}/annotations",
        json={
            "expected_revision": 0,
            "items": [
                {
                    "label": "Text",
                    "kind": "rect",
                    "points": [[10, 10], [100, 50]],
                    "content": "Submitted text",
                    "order_idx": 0,
                    "confirmed": True,
                }
            ],
        },
    )
    assert s.status_code == 200
    rev = s.json()["annotation_revision"]
    sub = c_ann.post(
        f"/api/pages/{page_id}/work/submit",
        json={"expected_version": version, "annotation_revision": rev},
    )
    assert sub.status_code == 200, sub.text
    version = sub.json()["version"]

    # Reviewer approves via workflow review
    rev_res = c_rev.post(
        f"/api/pages/{page_id}/work/review",
        json={
            "expected_version": version,
            "annotation_revision": rev,
            "decision": "approved",
            "note": "Looks good",
        },
    )
    assert rev_res.status_code == 200, rev_res.text

    # Viewer can read revision list and detail, but cannot restore (403)
    list_res = c_view.get(f"/api/pages/{page_id}/revisions")
    assert list_res.status_code == 200
    triggers = [item["trigger"] for item in list_res.json()["items"]]
    assert triggers == ["review", "submit", "autosave"]
    target_id = list_res.json()["items"][-1]["id"]

    detail_res = c_view.get(f"/api/pages/{page_id}/revisions/{target_id}")
    assert detail_res.status_code == 200

    restore_forbidden = c_view.post(
        f"/api/pages/{page_id}/revisions/{target_id}/restore",
        json={"expected_revision": list_res.json()["current_revision"]},
    )
    assert restore_forbidden.status_code == 403

    # Outsider gets 404 (R12)
    assert c_out.get(f"/api/pages/{page_id}/revisions").status_code == 404
    assert (
        c_out.post(f"/api/pages/{page_id}/revisions/{target_id}/restore", json={}).status_code
        == 404
    )
