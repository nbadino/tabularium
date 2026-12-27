"""Assignments grant no permissions and approvals do not skip the review."""

import pytest
from app import config
from app.db import connect, init_db
from app.main import app
from app.services.users import create_user
from fastapi.testclient import TestClient

PASSWORD = "WorkFixture2026!"


@pytest.fixture()
def team(monkeypatch):
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    init_db()
    with connect() as conn:
        conn.execute("DELETE FROM projects")
        conn.execute("DELETE FROM users")
        ids = {
            name: create_user(conn, name, PASSWORD, role=role)["id"]
            for name, role in [
                ("owner_work", "editor"),
                ("annotator_work", "editor"),
                ("reviewer_work", "editor"),
                ("reader_work", "viewer"),
                ("outsider_work", "editor"),
            ]
        }
        pid = conn.execute(
            "INSERT INTO projects(name,root_dir,owner_id) VALUES('Work','/tmp',?)",
            (ids["owner_work"],),
        ).lastrowid
        for name in ["annotator_work", "reviewer_work", "reader_work"]:
            conn.execute(
                "INSERT INTO project_members(project_id,user_id,role) VALUES(?,?,?)",
                (pid, ids[name], "viewer" if name == "reader_work" else "editor"),
            )
        page = conn.execute(
            "INSERT INTO pages(project_id,rel_path,abs_path,width,height) VALUES(?,'page.png','/tmp/page.png',100,100)",
            (pid,),
        ).lastrowid
        block = conn.execute(
            "INSERT INTO blocks(page_id,label,points,content,confirmed) VALUES(?,'Text','[[0,0],[20,20]]','Aurora',1)",
            (page,),
        ).lastrowid
    return dict(ids=ids, pid=pid, page=page, block=block)


def login(client, who):
    assert (
        client.post("/api/auth/login", json={"username": who, "password": PASSWORD}).status_code
        == 200
    )


def assign(client, team):
    login(client, "owner_work")
    response = client.put(
        f"/api/pages/{team['page']}/work",
        json={
            "expected_version": 0,
            "assignee_id": team["ids"]["annotator_work"],
            "reviewer_id": team["ids"]["reviewer_work"],
        },
    )
    assert response.status_code == 200, response.text
    return response.json()


def submit(client, team):
    login(client, "annotator_work")
    response = client.post(
        f"/api/pages/{team['page']}/work/submit",
        json={"expected_version": 1, "annotation_revision": 0},
    )
    assert response.status_code == 200, response.text
    return response.json()


def test_assignment_permissions_and_eligible_members(team):
    with TestClient(app) as c:
        login(c, "annotator_work")
        url = f"/api/pages/{team['page']}/work"
        assert c.put(url, json={"expected_version": 0}).status_code == 403
        login(c, "owner_work")
        assert (
            c.put(
                url,
                json={
                    "expected_version": 0,
                    "assignee_id": team["ids"]["annotator_work"],
                    "reviewer_id": team["ids"]["annotator_work"],
                },
            ).status_code
            == 422
        )
        assert (
            c.put(
                url, json={"expected_version": 0, "assignee_id": team["ids"]["reader_work"]}
            ).status_code
            == 422
        )
        assert (
            c.put(
                url, json={"expected_version": 0, "assignee_id": team["ids"]["outsider_work"]}
            ).status_code
            == 422
        )
        work = assign(c, team)
        assert work["version"] == 1
        assert c.put(url, json={"expected_version": 0}).status_code == 409
        login(c, "reader_work")
        assert c.get(url).status_code == 200
        assert (
            c.post(
                url + "/submit", json={"expected_version": 1, "annotation_revision": 0}
            ).status_code
            == 403
        )
        login(c, "outsider_work")
        assert c.get(url).status_code == 404


def test_handoff_request_changes_resubmit_and_approve(team):
    with TestClient(app) as c:
        assign(c, team)
        work = submit(c, team)
        assert work["state"] == "pending"
        url = f"/api/pages/{team['page']}/work/review"
        body = {"expected_version": 2, "annotation_revision": 0, "decision": "approved"}
        assert c.post(url, json=body).status_code == 403  # no self-approval
        login(c, "reviewer_work")
        assert c.post(url, json={**body, "decision": "changes_requested"}).status_code == 422
        response = c.post(
            url, json={**body, "decision": "changes_requested", "note": "Correggere Aurora"}
        )
        assert response.status_code == 200, response.text
        assert response.json()["state"] == "changes_requested"
        login(c, "annotator_work")
        assert (
            c.get(f"/api/projects/{team['pid']}/pages").json()["items"][0]["work"]["note"]
            == "Correggere Aurora"
        )
        assert (
            c.post(
                f"/api/pages/{team['page']}/work/submit",
                json={"expected_version": 3, "annotation_revision": 0},
            ).status_code
            == 200
        )
        login(c, "reviewer_work")
        response = c.post(url, json={**body, "expected_version": 4})
        assert response.status_code == 200, response.text
        assert response.json()["state"] == "approved"
        # A later correction invalidates the approval even when it goes through a different API.
        c.patch(f"/api/blocks/{team['block']}", json={"content": "Aurora corrected"})
        work = c.get(f"/api/pages/{team['page']}/work").json()
        assert work["state"] == "changes_requested"
        assert c.get(f"/api/projects/{team['pid']}/pages").json()["items"][0]["status"] == "review"


def test_legacy_approval_and_reviews_cannot_bypass_assigned_review(team):
    with TestClient(app) as c:
        assign(c, team)
        submit(c, team)
        assert (
            c.post(f"/api/pages/{team['page']}/approve", json={"confirm_drafts": True}).status_code
            == 409
        )
        result = c.post(
            f"/api/projects/{team['pid']}/pages/approve", json={"confirm_drafts": True}
        ).json()
        assert result["approved"] == 0 and result["skipped_count"] == 1
        assert (
            c.post(
                f"/api/pages/{team['page']}/reviews",
                json={"reviewer": "reviewer_work", "status": "pass"},
            ).status_code
            == 409
        )


def test_review_checks_the_version_seen_and_preserves_readiness(team):
    with TestClient(app) as c:
        assign(c, team)
        login(c, "annotator_work")
        c.patch(f"/api/blocks/{team['block']}", json={"confirmed": False})
        assert (
            c.post(
                f"/api/pages/{team['page']}/work/submit",
                json={"expected_version": 1, "annotation_revision": 1},
            ).status_code
            == 409
        )
        c.patch(f"/api/blocks/{team['block']}", json={"confirmed": True})
        assert (
            c.post(
                f"/api/pages/{team['page']}/work/submit",
                json={"expected_version": 1, "annotation_revision": 2},
            ).status_code
            == 200
        )
        login(c, "reviewer_work")
        c.patch(f"/api/blocks/{team['block']}", json={"content": "Updated"})
        body = {"expected_version": 2, "annotation_revision": 2, "decision": "approved"}
        assert c.post(f"/api/pages/{team['page']}/work/review", json=body).status_code == 409
        assert (
            c.post(
                f"/api/pages/{team['page']}/work/review", json={**body, "annotation_revision": 3}
            ).status_code
            == 200
        )


def test_stale_block_and_table_writes_roll_back_without_overwriting(team):
    with TestClient(app) as c:
        login(c, "annotator_work")
        block = f"/api/blocks/{team['block']}"
        assert (
            c.patch(block + "?expected_revision=0", json={"content": "Current"}).status_code == 200
        )
        assert c.patch(block + "?expected_revision=0", json={"content": "Stale"}).status_code == 409
        assert c.get(block).json()["content"] == "Current"
        assert c.delete(block + "?expected_revision=0").status_code == 409
        assert c.get(block).status_code == 200
        c.patch(block + "?expected_revision=1", json={"label": "Table"})
        grid = {
            "rows": 1,
            "cols": 1,
            "cells": [{"r": 0, "c": 0, "text": "Value", "rowspan": 1, "colspan": 1}],
        }
        assert c.put(block + "/table?expected_revision=1", json=grid).status_code == 409
        assert c.get(block + "/table").json()["grid"] is None
        assert c.put(block + "/table?expected_revision=2", json=grid).status_code == 200
        assert c.get(block).json()["annotation_revision"] == 3


def approve(client, team):
    assign(client, team)
    submit(client, team)
    login(client, "reviewer_work")
    response = client.post(
        f"/api/pages/{team['page']}/work/review",
        json={"expected_version": 2, "annotation_revision": 0, "decision": "approved"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "approved"
    return response.json()


def test_reviewer_or_manager_reopens_an_approved_page_for_correction(team):
    with TestClient(app) as c:
        work = approve(c, team)
        url = f"/api/pages/{team['page']}/work/reopen"
        assert work["can_reopen"] is True
        # A note is required, and the version seen must be the current one.
        assert (
            c.post(url, json={"expected_version": work["version"], "note": "  "}).status_code == 422
        )
        assert (
            c.post(
                url, json={"expected_version": work["version"] - 1, "note": "Riga 12"}
            ).status_code
            == 409
        )
        # The annotator and a reader cannot reopen someone else's approval.
        for who in ("annotator_work", "reader_work"):
            login(c, who)
            assert c.get(f"/api/pages/{team['page']}/work").json()["can_reopen"] is False
            assert (
                c.post(
                    url, json={"expected_version": work["version"], "note": "Riga 12"}
                ).status_code
                == 403
            )
        login(c, "reviewer_work")
        response = c.post(
            url, json={"expected_version": work["version"], "note": "Riga 12: tonnellaggio errato"}
        )
        assert response.status_code == 200, response.text
        reopened = response.json()
        assert reopened["state"] == "changes_requested"
        assert reopened["note"] == "Riga 12: tonnellaggio errato"
        assert reopened["can_reopen"] is False
        # Not approved any more: a second reopen is refused.
        assert (
            c.post(url, json={"expected_version": reopened["version"], "note": "again"}).status_code
            == 409
        )
        assert c.get(f"/api/projects/{team['pid']}/pages").json()["items"][0]["status"] == "review"
        with connect() as conn:
            reviews = conn.execute(
                "SELECT reviewer,status,notes FROM page_reviews WHERE page_id=? ORDER BY id",
                (team["page"],),
            ).fetchall()
            events = [
                r["action"]
                for r in conn.execute(
                    "SELECT action FROM audit_events WHERE resource_type='page' AND resource_id=? ORDER BY id",
                    (team["page"],),
                )
            ]
        assert [tuple(r) for r in reviews][-1] == (
            "reviewer_work",
            "fail",
            "Riga 12: tonnellaggio errato",
        )
        assert events.count("page.reopened") == 1
        assert "page.assigned" in events and events.count("page.assigned") == 1
        # The assignee corrects and resubmits; the reviewer approves again.
        login(c, "annotator_work")
        assert c.get(f"/api/pages/{team['page']}/work").json()["can_submit"] is True
        response = c.post(
            f"/api/pages/{team['page']}/work/submit",
            json={
                "expected_version": reopened["version"],
                "annotation_revision": reopened["annotation_revision"],
            },
        )
        assert response.status_code == 200, response.text
        login(c, "reviewer_work")
        response = c.post(
            f"/api/pages/{team['page']}/work/review",
            json={
                "expected_version": response.json()["version"],
                "annotation_revision": reopened["annotation_revision"],
                "decision": "approved",
            },
        )
        assert response.status_code == 200, response.text
        assert response.json()["state"] == "approved"


def test_project_manager_can_reopen_and_pending_pages_cannot(team):
    with TestClient(app) as c:
        assign(c, team)
        pending = submit(c, team)
        url = f"/api/pages/{team['page']}/work/reopen"
        login(c, "owner_work")
        assert (
            c.post(url, json={"expected_version": pending["version"], "note": "x"}).status_code
            == 409
        )
        login(c, "reviewer_work")
        approved = c.post(
            f"/api/pages/{team['page']}/work/review",
            json={"expected_version": 2, "annotation_revision": 0, "decision": "approved"},
        ).json()
        login(c, "owner_work")
        response = c.post(
            url, json={"expected_version": approved["version"], "note": "Controllo finale"}
        )
        assert response.status_code == 200, response.text
        assert response.json()["state"] == "changes_requested"


def test_bulk_assign_permissions_and_validation(team):
    with connect() as conn:
        page2 = conn.execute(
            "INSERT INTO pages(project_id,rel_path,abs_path,width,height) VALUES(?,'page2.png','/tmp/page2.png',100,100)",
            (team["pid"],),
        ).lastrowid
    url = f"/api/projects/{team['pid']}/pages/bulk-work"
    with TestClient(app) as c:
        # Non-manager editor gets 403.
        login(c, "annotator_work")
        assert (
            c.post(
                url,
                json={
                    "page_ids": [team["page"], page2],
                    "assignee_id": team["ids"]["annotator_work"],
                },
            ).status_code
            == 403
        )
        # Viewer gets 403.
        login(c, "reader_work")
        assert c.post(url, json={"page_ids": [team["page"]]}).status_code == 403
        # Outsider gets 404.
        login(c, "outsider_work")
        assert c.post(url, json={"page_ids": [team["page"]]}).status_code == 404

        login(c, "owner_work")
        # Equal annotator and reviewer -> 422.
        assert (
            c.post(
                url,
                json={
                    "page_ids": [team["page"], page2],
                    "assignee_id": team["ids"]["annotator_work"],
                    "reviewer_id": team["ids"]["annotator_work"],
                },
            ).status_code
            == 422
        )
        # Viewer / outsider cannot be assigned -> 422.
        assert (
            c.post(
                url,
                json={
                    "page_ids": [team["page"]],
                    "assignee_id": team["ids"]["reader_work"],
                },
            ).status_code
            == 422
        )
        assert (
            c.post(
                url,
                json={
                    "page_ids": [team["page"]],
                    "reviewer_id": team["ids"]["outsider_work"],
                },
            ).status_code
            == 422
        )


def test_bulk_assign_updates_conflicts_confirm_audit_and_live(team, monkeypatch):
    from app.services import live

    published: list[tuple[int, dict]] = []
    monkeypatch.setattr(
        live.hub, "publish", lambda page_id, event: published.append((page_id, event))
    )

    with connect() as conn:
        page2 = conn.execute(
            "INSERT INTO pages(project_id,rel_path,abs_path,width,height) VALUES(?,'page2.png','/tmp/page2.png',100,100)",
            (team["pid"],),
        ).lastrowid
        page3 = conn.execute(
            "INSERT INTO pages(project_id,rel_path,abs_path,width,height) VALUES(?,'page3.png','/tmp/page3.png',100,100)",
            (team["pid"],),
        ).lastrowid
    url = f"/api/projects/{team['pid']}/pages/bulk-work"
    with TestClient(app) as c:
        login(c, "owner_work")
        # Assign 3 pages in one request (plus a missing page id -> skipped).
        r = c.post(
            url,
            json={
                "page_ids": [team["page"], page2, page3, 999999],
                "assignee_id": team["ids"]["annotator_work"],
                "reviewer_id": team["ids"]["reviewer_work"],
                "expected_versions": {str(team["page"]): 0, str(page2): 0, str(page3): 0},
            },
        )
        assert r.status_code == 200, r.text
        report = r.json()
        assert report["updated"] == 3
        assert report["updated_ids"] == [team["page"], page2, page3]
        assert report["unchanged"] == 0
        assert report["skipped_count"] == 1
        assert report["skipped"][0]["page_id"] == 999999
        assert report["skipped"][0]["code"] == "page_not_found"
        assert {pid for pid, _ in published} == {team["page"], page2, page3}

        # Audit log recorded per updated page.
        with connect() as conn:
            events = [
                row["resource_id"]
                for row in conn.execute(
                    "SELECT resource_id FROM audit_events WHERE action='page.assigned' AND resource_id IN (?, ?, ?) ORDER BY id",
                    (team["page"], page2, page3),
                )
            ]
        assert events == [team["page"], page2, page3]

        # Re-submitting identical assignment is idempotent (unchanged).
        published.clear()
        r_same = c.post(
            url,
            json={
                "page_ids": [team["page"], page2],
                "assignee_id": team["ids"]["annotator_work"],
                "reviewer_id": team["ids"]["reviewer_work"],
            },
        )
        assert r_same.status_code == 200
        assert r_same.json()["updated"] == 0
        assert r_same.json()["unchanged"] == 2
        assert published == []

        # Submit page 1 so it moves to pending (version becomes 2).
        submit(c, team)

        # Now owner reassigns page 1 (stale version 1) and page 2 (fresh version 1) -> partial success.
        login(c, "owner_work")
        r_conflict = c.post(
            url,
            json={
                "page_ids": [team["page"], page2],
                "assignee_id": team["ids"]["reviewer_work"],
                "reviewer_id": team["ids"]["annotator_work"],
                "expected_versions": {str(team["page"]): 1, str(page2): 1},
            },
        )
        assert r_conflict.status_code == 200, r_conflict.text
        rep_c = r_conflict.json()
        assert rep_c["updated"] == 1
        assert rep_c["updated_ids"] == [page2]
        assert rep_c["skipped_count"] == 1
        assert rep_c["skipped"][0]["page_id"] == team["page"]
        assert rep_c["skipped"][0]["code"] == "work_conflict"

        # Reassigning pending page 1 with fresh version 2 without confirm_reassign -> skipped with guard.
        r_guard = c.post(
            url,
            json={
                "page_ids": [team["page"]],
                "assignee_id": team["ids"]["reviewer_work"],
                "reviewer_id": team["ids"]["annotator_work"],
                "expected_versions": {str(team["page"]): 2},
                "confirm_reassign": False,
            },
        )
        assert r_guard.status_code == 200
        assert r_guard.json()["updated"] == 0
        assert r_guard.json()["skipped"][0]["code"] == "work_reassign_confirm_required"

        # With confirm_reassign=True -> succeeds and resets state to annotation.
        r_ok = c.post(
            url,
            json={
                "page_ids": [team["page"]],
                "assignee_id": team["ids"]["reviewer_work"],
                "reviewer_id": team["ids"]["annotator_work"],
                "expected_versions": {str(team["page"]): 2},
                "confirm_reassign": True,
            },
        )
        assert r_ok.status_code == 200, r_ok.text
        assert r_ok.json()["updated"] == 1
        assert r_ok.json()["items"][0]["state"] == "annotation"
        assert r_ok.json()["items"][0]["assignee_id"] == team["ids"]["reviewer_work"]
