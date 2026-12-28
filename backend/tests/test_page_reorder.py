"""Tests for manual page sort_order, reorder API, reset to filename order, and query propagation."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from app import config, db
from app.adapters import consensus as consensusstore
from app.adapters import exports as exportstore
from app.adapters import pages as pagestore
from app.adapters import search as searchstore
from app.main import app
from app.services import auth as authsvc
from app.services import security
from fastapi.testclient import TestClient


@pytest.fixture
def isolated_env(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(config, "ROOT_DIR", tmp_path)
    monkeypatch.setattr(config, "DATA_DIR", tmp_path / "data")
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "tabularium.db")
    db.init_db()
    return tmp_path


def _seed_project(tmp_path: Path, filenames: list[str]) -> tuple[int, list[int]]:
    with db.connect() as conn:
        cur = conn.execute(
            "INSERT INTO projects (name, root_dir) VALUES (?, ?)",
            ("Venice Ledger", str(tmp_path / "proj")),
        )
        project_id = int(cur.lastrowid or 0)
        page_ids: list[int] = []
        for name in filenames:
            pid = pagestore.insert_image_page(
                conn,
                project_id=project_id,
                rel_path=name,
                abs_path=str(tmp_path / "proj" / name),
                width=800,
                height=1000,
                issue_no=None,
                page_no=None,
                page_type=None,
                meta_json="{}",
            )
            assert pid is not None
            page_ids.append(pid)
        conn.commit()
    return project_id, page_ids


def _insert(tmp_path: Path, project_id: int, name: str) -> int:
    with db.connect() as conn:
        pid = pagestore.insert_image_page(
            conn,
            project_id=project_id,
            rel_path=name,
            abs_path=str(tmp_path / "proj" / name),
            width=800,
            height=1000,
            issue_no=None,
            page_no=None,
            page_type=None,
            meta_json="{}",
        )
        conn.commit()
    assert pid is not None
    return pid


def _orders(project_id: int) -> dict[int, int | None]:
    return {p["id"]: p["sort_order"] for p in pagestore.all_for_project(project_id)}


def test_pages_keep_filename_order_until_the_first_reorder(isolated_env: Path):
    project_id, [p10, p2] = _seed_project(isolated_env, ["folio_10.tif", "folio_2.tif"])
    p1 = _insert(isolated_env, project_id, "folio_1.tif")
    assert _orders(project_id) == {p1: None, p2: None, p10: None}

    # The first move starts from the natural order the list shows, not from the `rel_path` one.
    res = TestClient(app).post(
        f"/api/projects/{project_id}/pages/reorder",
        json={"page_ids": [p1], "after_page_id": p2},
    )
    assert [item["id"] for item in res.json()["items"]] == [p2, p1, p10]

    # From then on a new page goes last.
    p3 = _insert(isolated_env, project_id, "folio_3.tif")
    assert _orders(project_id) == {p2: 1, p1: 2, p10: 3, p3: 4}


def test_reset_accepts_digits_that_are_not_decimal(isolated_env: Path):
    project_id, [p1, p2] = _seed_project(isolated_env, ["f1².tif", "f1.tif"])
    res = TestClient(app).post(
        f"/api/projects/{project_id}/pages/reorder", json={"reset_to_filename": True}
    )
    assert res.status_code == 200
    assert {item["id"] for item in res.json()["items"]} == {p1, p2}


def test_reorder_target_position_before_after_multi_and_reset(isolated_env: Path):
    project_id, [p1, p2, p3, p4, p5] = _seed_project(
        isolated_env,
        ["folio_1.tif", "folio_2.tif", "folio_10.tif", "folio_3.tif", "folio_4.tif"],
    )
    client = TestClient(app)

    # 1. Move single page p5 to target_position 2
    res = client.post(
        f"/api/projects/{project_id}/pages/reorder",
        json={"page_ids": [p5], "target_position": 2},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["updated"] == 5
    assert [item["id"] for item in body["items"]] == [p1, p5, p2, p4, p3]
    assert [item["sort_order"] for item in body["items"]] == [1, 2, 3, 4, 5]

    # Verify persistence via GET /api/projects/{id}/pages
    listed = client.get(f"/api/projects/{project_id}/pages").json()["items"]
    assert [p["id"] for p in listed] == [p1, p5, p2, p4, p3]
    assert [p["sort_order"] for p in listed] == [1, 2, 3, 4, 5]

    # 2. Multi-page move: move [p3, p4] before p1
    res = client.post(
        f"/api/projects/{project_id}/pages/reorder",
        json={"page_ids": [p4, p3], "before_page_id": p1},
    )
    assert res.status_code == 200
    assert [item["id"] for item in res.json()["items"]] == [p4, p3, p1, p5, p2]

    # 3. Move [p3] after p5
    res = client.post(
        f"/api/projects/{project_id}/pages/reorder",
        json={"page_ids": [p3], "after_page_id": p5},
    )
    assert res.status_code == 200
    assert [item["id"] for item in res.json()["items"]] == [p4, p1, p5, p3, p2]

    # 4. Reset to natural filename order (folio_1, folio_2, folio_3, folio_4, folio_10)
    res = client.post(
        f"/api/projects/{project_id}/pages/reorder",
        json={"reset_to_filename": True},
    )
    assert res.status_code == 200
    assert [item["id"] for item in res.json()["items"]] == [p1, p2, p4, p5, p3]
    assert [item["sort_order"] for item in res.json()["items"]] == [1, 2, 3, 4, 5]


def test_reorder_validation_errors(isolated_env: Path):
    project_id, [p1, p2] = _seed_project(isolated_env, ["a.tif", "b.tif"])
    other_project_id, [other_p] = _seed_project(isolated_env, ["z.tif"])
    assert other_project_id != project_id
    client = TestClient(app)

    # Empty page_ids without reset
    res = client.post(
        f"/api/projects/{project_id}/pages/reorder",
        json={"page_ids": [], "target_position": 1},
    )
    assert res.status_code == 400
    assert res.json()["code"] == "page_reorder_invalid"

    # Conflicting targets
    res = client.post(
        f"/api/projects/{project_id}/pages/reorder",
        json={"page_ids": [p1], "target_position": 1, "before_page_id": p2},
    )
    assert res.status_code == 400
    assert res.json()["code"] == "page_reorder_invalid"

    # Page from another project
    res = client.post(
        f"/api/projects/{project_id}/pages/reorder",
        json={"page_ids": [other_p], "target_position": 1},
    )
    assert res.status_code == 404
    assert res.json()["code"] == "pages_not_in_project"

    # Reference page from another project
    res = client.post(
        f"/api/projects/{project_id}/pages/reorder",
        json={"page_ids": [p1], "before_page_id": other_p},
    )
    assert res.status_code == 404
    assert res.json()["code"] == "page_not_in_project"


def test_sort_order_propagates_to_exports_search_tables_and_consensus(isolated_env: Path):
    project_id, [p1, p2, p3] = _seed_project(
        isolated_env, ["a_first.tif", "b_second.tif", "c_third.tif"]
    )
    # Add blocks and tables to all three pages
    with db.connect() as conn:
        for pid, word in [(p1, "venice alpha"), (p2, "venice beta"), (p3, "venice gamma")]:
            cur = conn.execute(
                "INSERT INTO blocks (page_id, label, kind, points, content, order_idx, confirmed) "
                "VALUES (?, 'Table', 'table', '[]', ?, 1, 1)",
                (pid, word),
            )
            bid = int(cur.lastrowid or 0)
            conn.execute(
                "INSERT INTO tables (block_id, grid_json) VALUES (?, ?)",
                (bid, json.dumps({"rows": 1, "cols": 1, "cells": []})),
            )
        conn.commit()
    searchstore.refresh()

    # Reorder to [p3, p1, p2]
    client = TestClient(app)
    res = client.post(
        f"/api/projects/{project_id}/pages/reorder",
        json={"page_ids": [p3], "target_position": 1},
    )
    assert res.status_code == 200
    expected = [p3, p1, p2]

    # Exports
    exported = exportstore.pages_with_blocks(project_id)
    assert list(exported.keys()) == expected

    # Project tables
    tables = list(pagestore.project_tables(project_id))
    assert [t["page_id"] for t in tables] == expected

    # all_for_project, sources, active_with_block_counts
    assert [r["id"] for r in pagestore.all_for_project(project_id)] == expected
    assert [r["id"] for r in pagestore.sources(project_id, set(expected))] == expected
    assert [r["id"] for r in pagestore.active_with_block_counts(project_id)] == expected

    # Search find and candidates_for_replace
    found, _, _ = searchstore.find(project_id, "venice", limit=10, offset=0)
    assert [item["page_id"] for item in found] == expected
    candidates = searchstore.candidates_for_replace(project_id, include_tables=True)
    assert [item["page_id"] for item in candidates] == expected

    # Consensus run_page_states
    run_id = consensusstore.create(
        project_id,
        [p1, p2, p3],
        [{"key": "m1", "name": "Model 1"}],
        owner_id=None,
    )
    states = consensusstore.run_page_states(run_id)
    assert [s["page_id"] for s in states] == expected


def _create_user(username: str, role: str) -> int:
    salt, pw_hash = security.hash_password("TestPass123!")
    with db.connect() as conn:
        cur = conn.execute(
            "INSERT INTO users (username, password_hash, salt, role, active) VALUES (?, ?, ?, ?, 1)",
            (username, pw_hash, salt, role),
        )
        conn.commit()
        return int(cur.lastrowid or 0)


def test_reorder_requires_project_write_permission(isolated_env: Path, monkeypatch):
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    owner_id = _create_user("owner1", "editor")
    viewer_id = _create_user("viewer1", "viewer")
    editor_id = _create_user("editor1", "editor")

    project_id, [p1, p2] = _seed_project(isolated_env, ["p1.tif", "p2.tif"])
    with db.connect() as conn:
        conn.execute("UPDATE projects SET owner_id=? WHERE id=?", (owner_id, project_id))
        conn.execute(
            "INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'viewer')",
            (project_id, viewer_id),
        )
        conn.execute(
            "INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'editor')",
            (project_id, editor_id),
        )
        conn.commit()

    # Viewer is rejected with 403
    viewer_client = TestClient(app)
    viewer_token, _ = authsvc.create_session(viewer_id)
    viewer_client.cookies[config.SESSION_COOKIE] = viewer_token
    res = viewer_client.post(
        f"/api/projects/{project_id}/pages/reorder",
        json={"page_ids": [p2], "target_position": 1},
    )
    assert res.status_code == 403

    # Editor succeeds
    editor_client = TestClient(app)
    editor_token, _ = authsvc.create_session(editor_id)
    editor_client.cookies[config.SESSION_COOKIE] = editor_token
    res = editor_client.post(
        f"/api/projects/{project_id}/pages/reorder",
        json={"page_ids": [p2], "target_position": 1},
    )
    assert res.status_code == 200
    assert [item["id"] for item in res.json()["items"]] == [p2, p1]


def test_insert_page_avoids_read_before_write_in_deferred_transaction(isolated_env: Path):
    """Inserting a page in a deferred transaction must not SELECT before INSERT (WAL snapshot upgrade)."""
    project_id, [p1] = _seed_project(isolated_env, ["p1.tif"])

    # Before manual reorder, both image and PDF inserts issue a single INSERT and leave sort_order NULL.
    with db.connect() as conn:
        statements: list[str] = []
        conn.set_trace_callback(statements.append)
        conn.execute("BEGIN")
        conn.execute("SAVEPOINT pdf_block")
        statements.clear()
        pdf_id = pagestore.insert_pdf_page(
            conn,
            project_id=project_id,
            rel_path="book.pdf",
            abs_path=str(isolated_env / "proj" / "book.pdf"),
            pdf_page=0,
            width=800,
            height=1000,
            issue_no=None,
            page_no="1",
            page_type=None,
            meta_json="{}",
        )
        assert pdf_id is not None
        assert len(statements) == 1
        assert statements[0].lstrip().upper().startswith("INSERT")
        conn.execute("RELEASE pdf_block")
        conn.commit()

    assert _orders(project_id) == {p1: None, pdf_id: None}

    # Once the project has manual order, a single INSERT assigns MAX(sort_order) + 1 atomically.
    res = TestClient(app).post(
        f"/api/projects/{project_id}/pages/reorder",
        json={"page_ids": [pdf_id], "target_position": 1},
    )
    assert res.status_code == 200

    with db.connect() as conn:
        statements = []
        conn.set_trace_callback(statements.append)
        conn.execute("BEGIN")
        conn.execute("SAVEPOINT pdf_block")
        statements.clear()
        pdf_id_2 = pagestore.insert_pdf_page(
            conn,
            project_id=project_id,
            rel_path="book.pdf",
            abs_path=str(isolated_env / "proj" / "book.pdf"),
            pdf_page=1,
            width=800,
            height=1000,
            issue_no=None,
            page_no="2",
            page_type=None,
            meta_json="{}",
        )
        img_id_2 = pagestore.insert_image_page(
            conn,
            project_id=project_id,
            rel_path="p2.tif",
            abs_path=str(isolated_env / "proj" / "p2.tif"),
            width=800,
            height=1000,
            issue_no=None,
            page_no=None,
            page_type=None,
            meta_json="{}",
        )
        assert pdf_id_2 is not None and img_id_2 is not None
        assert len(statements) == 2
        assert all(s.lstrip().upper().startswith("INSERT") for s in statements)
        conn.execute("RELEASE pdf_block")
        conn.commit()

    assert _orders(project_id) == {pdf_id: 1, p1: 2, pdf_id_2: 3, img_id_2: 4}
