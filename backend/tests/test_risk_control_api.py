"""API, auth isolation, schema v43, review-queue sort, and deposit certificate tests."""

from __future__ import annotations

import io
import json
import zipfile

import pytest
from app import config, db
from app.adapters import consensus as consensusstore
from app.db import connect
from app.main import app
from app.services import risk_control
from app.services.users import create_user
from fastapi.testclient import TestClient


def _grid(rows: list[list[str]]) -> dict:
    return {
        "rows": len(rows),
        "cols": len(rows[0]),
        "cells": [
            {"r": r, "c": c, "text": t} for r, row in enumerate(rows) for c, t in enumerate(row)
        ],
    }


GOOD_TABLE = [
    ["Port", "Merch.", "Treas.", "Total"],
    ["Austria", "10", "1", "11"],
    ["France", "20", "2", "22"],
    ["Total", "30", "3", "33"],
]

BAD_TABLE = [
    ["Port", "Merch.", "Treas.", "Total"],
    ["Austria", "10", "1", "11"],
    ["France", "20", "2", "29"],
    ["Total", "30", "3", "33"],
]


@pytest.fixture
def project_env(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "ROOT_DIR", tmp_path)
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "tabularium.db")
    db.init_db()
    with connect() as conn:
        pid = int(
            conn.execute("INSERT INTO projects(name, root_dir) VALUES ('Risk', '/r')").lastrowid
            or 0
        )
        other_pid = int(
            conn.execute("INSERT INTO projects(name, root_dir) VALUES ('Other', '/o')").lastrowid
            or 0
        )
    return {"project_id": pid, "other_project_id": other_pid}


def _add_page(
    pid: int,
    name: str,
    rows: list[list[str]],
    *,
    status: str = "new",
    confirmed: int = 0,
) -> tuple[int, int]:
    with connect() as conn:
        page_id = int(
            conn.execute(
                "INSERT INTO pages(project_id, rel_path, abs_path, width, height, status, content_sha256) "
                "VALUES (?, ?, ?, 100, 100, ?, 'abc')",
                (pid, name, f"/r/{pid}/{name}", status),
            ).lastrowid
            or 0
        )
        block_id = int(
            conn.execute(
                "INSERT INTO blocks(page_id, label, points, content, prefill_source, confirmed) "
                "VALUES (?, 'Table', '[[0,0],[90,90]]', '', 'model', ?)",
                (page_id, confirmed),
            ).lastrowid
            or 0
        )
        conn.execute(
            "INSERT INTO tables(block_id, grid_json) VALUES (?, ?)",
            (block_id, json.dumps(_grid(rows))),
        )
    return page_id, block_id


def _create_closed_audit(
    pid: int,
    page_id: int,
    block_id: int,
    *,
    n_cells: int = 220,
    series_key: str = "series-1",
    verified_only: bool = False,
    closed: bool = True,
    verdicts: dict[int, str] | None = None,
    snapshot: dict | None = None,
) -> int:
    scope = {"verified_only": verified_only, "continuations": True, "stratify": "none"}
    with connect() as conn:
        audit_id = int(
            conn.execute(
                "INSERT INTO quality_audits("
                "project_id, series_key, columns_json, scope_json, seed, size, population, "
                "strata_counts_json, created_by, created_at, closed_at"
                ") VALUES (?, ?, '[\"Tons\"]', ?, 42, ?, ?, '{}', NULL, '2026-01-01T00:00:00Z', ?)",
                (
                    pid,
                    series_key,
                    json.dumps(scope),
                    n_cells,
                    n_cells,
                    "2026-01-02T00:00:00Z" if closed else None,
                ),
            ).lastrowid
            or 0
        )
        if snapshot is not None:
            conn.execute(
                "UPDATE quality_audits SET risk_snapshot_json=? WHERE id=?",
                (json.dumps(snapshot), audit_id),
            )
        for i in range(n_cells):
            verdict = (verdicts or {}).get(i, "match")
            text = "10"
            reading = "10" if verdict == "match" else "11"
            conn.execute(
                "INSERT INTO quality_audit_cells("
                "audit_id, stratum, block_id, page_id, r, c, column_name, issue_date, "
                "text_at_draw, reading, illegible, verdict, reader_id, read_at"
                ") VALUES (?, '__nonempty__', ?, ?, 1, 1, 'Tons', '1901-01-01', ?, ?, 0, ?, 1, '2026-01-01T00:00:00Z')",
                (audit_id, block_id, page_id, text, reading, verdict),
            )
    return audit_id


def test_schema_and_consensus_confidence_nullable(project_env) -> None:
    pid = project_env["project_id"]
    with connect() as conn:
        ver = conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()["value"]
        assert ver == db.SCHEMA_VERSION == "44"
        cols = {row["name"] for row in conn.execute("PRAGMA table_info(consensus_outputs)")}
        assert "confidence_json" in cols
        tables = {
            row["name"] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert "risk_calibrations" in tables

    page_id, _ = _add_page(pid, "p1.png", GOOD_TABLE)
    run_id = consensusstore.create_finished(
        pid, [{"key": "m1"}, {"key": "m2"}], owner_id=None, at="2026-01-01"
    )
    consensusstore.add_finished_outputs(
        run_id,
        page_id,
        {"m1": [], "m2": []},
        at="2026-01-01",
        confidences_by_model={
            "m1": {"mean_entropy": 0.12, "min_margin": 1.8, "min_logprob": -0.25},
            "m2": None,
        },
    )
    outputs = {o["model_key"]: o for o in consensusstore.page_outputs(run_id, page_id)}
    assert outputs["m1"]["confidence"]["mean_entropy"] == pytest.approx(0.12)
    assert outputs["m2"]["confidence"] is None


def test_risk_control_auth_isolation_and_audit_validation(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(config, "ROOT_DIR", tmp_path)
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "auth.db")
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    db.init_db()

    with connect() as conn:
        owner = create_user(conn, "owner_u", "OwnerPass123!", role="editor")
        viewer = create_user(conn, "viewer_u", "ViewerPass123!", role="viewer")
        outsider = create_user(conn, "outsider_u", "OutPass123!", role="editor")
        pid = int(
            conn.execute(
                "INSERT INTO projects(name, root_dir, owner_id) VALUES ('P', '/p', ?)",
                (owner["id"],),
            ).lastrowid
            or 0
        )
        other_pid = int(
            conn.execute(
                "INSERT INTO projects(name, root_dir, owner_id) VALUES ('O', '/o', ?)",
                (outsider["id"],),
            ).lastrowid
            or 0
        )
        conn.execute(
            "INSERT INTO project_members(project_id, user_id, role) VALUES (?, ?, 'viewer')",
            (pid, viewer["id"]),
        )
    page_id, block_id = _add_page(pid, "p1.png", GOOD_TABLE)
    other_page, other_block = _add_page(other_pid, "o1.png", GOOD_TABLE)
    open_audit = _create_closed_audit(pid, page_id, block_id, closed=False, n_cells=10)
    other_audit = _create_closed_audit(other_pid, other_page, other_block, closed=True, n_cells=10)

    def _login(username: str, password: str) -> TestClient:
        client = TestClient(app)
        res = client.post("/api/auth/login", json={"username": username, "password": password})
        assert res.status_code == 200, res.text
        return client

    out_client = _login("outsider_u", "OutPass123!")
    assert out_client.get(f"/api/projects/{pid}/risk-control").status_code == 404
    assert (
        out_client.post(f"/api/projects/{pid}/risk-control/calibrate", json={}).status_code == 404
    )

    view_client = _login("viewer_u", "ViewerPass123!")
    assert view_client.get(f"/api/projects/{pid}/risk-control").status_code == 200
    assert (
        view_client.post(f"/api/projects/{pid}/risk-control/calibrate", json={}).status_code == 403
    )

    own_client = _login("owner_u", "OwnerPass123!")
    assert (
        own_client.post(
            f"/api/projects/{pid}/risk-control/calibrate", json={"audit_id": other_audit}
        ).status_code
        == 404
    )
    assert (
        own_client.post(
            f"/api/projects/{pid}/risk-control/calibrate", json={"audit_id": open_audit}
        ).status_code
        == 409
    )
    assert (
        own_client.post(f"/api/projects/{pid}/risk-control/calibrate", json={}).status_code == 409
    )


def test_calibrate_review_queue_sort_and_deposit_scope_guard(project_env) -> None:
    pid = project_env["project_id"]
    good_page, good_block = _add_page(pid, "good.png", GOOD_TABLE, confirmed=0)
    bad_page, _bad_block = _add_page(pid, "bad.png", BAD_TABLE, confirmed=0)

    snapshot = {
        "pages": {
            str(good_page): {"score": 0.15, "checked": True, "revision": 0},
            str(bad_page): {"score": 0.8, "checked": True, "revision": 0},
        },
        "strata": ["__nonempty__"],
    }
    # Underpowered audit (n=220, M=20 -> p=0.98^220=0.0117 > 0.05/20=0.0025) must stay uncertified.
    small_audit_id = _create_closed_audit(
        pid, good_page, good_block, n_cells=220, verified_only=False, snapshot=snapshot
    )
    # Verdict convention: ambiguous & auditor_misread are NOT dataset errors.
    # n=320 satisfies 0.98^320 = 0.00155 <= 0.05/20 = 0.0025 so Holm-Bonferroni certifies.
    audit_id = _create_closed_audit(
        pid,
        good_page,
        good_block,
        n_cells=320,
        verified_only=False,
        verdicts={0: "ambiguous", 1: "auditor_misread"},
        snapshot=snapshot,
    )
    # Set real series_key matching the table series of good_page/bad_page.
    with TestClient(app) as client:
        series_list = client.get(f"/api/projects/{pid}/table-series").json()["items"]
        series_id = series_list[0]["id"]
        with connect() as conn:
            conn.execute(
                "UPDATE quality_audits SET series_key=? WHERE id IN (?, ?)",
                (series_id, small_audit_id, audit_id),
            )

        before = client.get(f"/api/projects/{pid}/risk-control").json()
        assert before["calibrated"] is False
        assert before["has_logprobs"] is False

        uncert = client.post(
            f"/api/projects/{pid}/risk-control/calibrate",
            json={"alpha": 0.02, "delta": 0.05, "audit_id": small_audit_id},
        )
        assert uncert.status_code == 200, uncert.text
        assert uncert.json()["calibrated"] is True
        assert uncert.json()["certified"] is False
        assert uncert.json()["calibration"]["threshold"] is None

        cal = client.post(
            f"/api/projects/{pid}/risk-control/calibrate",
            json={"alpha": 0.02, "delta": 0.05, "audit_id": audit_id},
        )
        assert cal.status_code == 200, cal.text
        data = cal.json()
        assert data["calibrated"] is True
        assert data["certified"] is True
        assert data["calibration"]["threshold"] is not None
        assert data["citable_sentence"] and "·" not in data["citable_sentence"]

        # Pages are NEVER auto-approved or auto-confirmed.
        with connect() as conn:
            statuses = {
                row["id"]: row["status"]
                for row in conn.execute("SELECT id, status FROM pages WHERE project_id=?", (pid,))
            }
            confirmed = {
                row["page_id"]: row["confirmed"]
                for row in conn.execute(
                    "SELECT page_id, confirmed FROM blocks WHERE page_id IN (?, ?)",
                    (good_page, bad_page),
                )
            }
        assert statuses[good_page] == "new"
        assert statuses[bad_page] == "new"
        assert confirmed[good_page] == 0

        q_risk = client.get(f"/api/projects/{pid}/review-queue?sort=risk").json()["items"]
        assert [i["page_id"] for i in q_risk] == [bad_page, good_page]
        assert q_risk[0]["risk_score"] > q_risk[1]["risk_score"]

        # Deposit certificate present when verified_only matches audit scope (False).
        meta = {
            "title": "Risk Deposit",
            "description": "Test",
            "version": "1.0",
            "license": "CC-BY-4.0",
            "creators": [{"name": "Tester"}],
            "keywords": [],
            "columns": {},
        }
        assert client.put(f"/api/projects/{pid}/deposit", json=meta).status_code == 200
        pkg = client.get(f"/api/projects/{pid}/deposit/package", params={"verified_only": False})
        assert pkg.status_code == 200, pkg.text
        zf = zipfile.ZipFile(io.BytesIO(pkg.content))
        files = {n.split("/", 1)[1]: zf.read(n) for n in zf.namelist()}
        dp = json.loads(files["datapackage.json"])
        rc_meta = dp["provenance"]["risk_control"]
        assert rc_meta["certified"] is True
        assert rc_meta["audit_id"] == audit_id
        assert rc_meta["citable_sentence"] in files["README.md"].decode("utf-8")

        # Scope mismatch (verified_only=True deposit vs verified_only=False audit): omitted!
        with connect() as conn:
            conn.execute("UPDATE blocks SET confirmed=1 WHERE page_id=?", (good_page,))
        pkg2 = client.get(f"/api/projects/{pid}/deposit/package", params={"verified_only": True})
        assert pkg2.status_code == 200, pkg2.text
        zf2 = zipfile.ZipFile(io.BytesIO(pkg2.content))
        files2 = {n.split("/", 1)[1]: zf2.read(n) for n in zf2.namelist()}
        dp2 = json.loads(files2["datapackage.json"])
        assert "risk_control" not in dp2["provenance"]

        # Cells a person already verified say nothing about the pages still to review.
        verified_audit_id = _create_closed_audit(
            pid, good_page, good_block, n_cells=320, verified_only=True, snapshot=snapshot
        )
        refused = client.post(
            f"/api/projects/{pid}/risk-control/calibrate", json={"audit_id": verified_audit_id}
        )
        assert refused.status_code == 409
        # An audit drawn before scores were frozen cannot certify anything.
        old_audit_id = _create_closed_audit(pid, good_page, good_block, n_cells=320)
        refused = client.post(
            f"/api/projects/{pid}/risk-control/calibrate", json={"audit_id": old_audit_id}
        )
        assert refused.status_code == 409
        # Without an explicit audit, the usable one is picked, not the newest.
        auto = client.post(f"/api/projects/{pid}/risk-control/calibrate", json={})
        assert auto.status_code == 200, auto.text
        assert auto.json()["calibration"]["audit_id"] == audit_id


OTHER_TABLE = [["Ship", "Crew"], ["Ann", "7"], ["Total", "7"]]


def test_certificate_covers_only_the_open_pages_the_audit_drew_from(project_env) -> None:
    """Draw, read, close and calibrate through the API, with the state frozen at the draw."""
    pid = project_env["project_id"]
    good = [_add_page(pid, f"good{i}.png", GOOD_TABLE) for i in range(4)]
    bad_page, _ = _add_page(pid, "bad.png", BAD_TABLE)
    done_page, _ = _add_page(pid, "done.png", GOOD_TABLE, status="approved", confirmed=1)
    other_page, _ = _add_page(pid, "other.png", OTHER_TABLE)
    good_pages = {page for page, _block in good}

    with TestClient(app) as client:
        base = f"/api/projects/{pid}"
        series = client.get(f"{base}/table-series").json()["items"]
        sid = next(s["id"] for s in series if "Merch." in s["columns"])
        audit = client.post(
            f"{base}/quality-audits", json={"series_id": sid, "size": 1000, "seed": 1}
        ).json()
        assert "risk_snapshot" not in audit  # it would hint at which pages look wrong
        # Every cell is read as the dataset has it.
        with connect() as conn:
            conn.execute(
                "UPDATE quality_audit_cells SET reading=text_at_draw, verdict='match' "
                "WHERE audit_id=?",
                (audit["id"],),
            )
        assert client.post(f"{base}/quality-audits/{audit['id']}/close").status_code == 200

        # A correction after the draw changes the live score, not the calibration.
        with connect() as conn:
            conn.execute(
                "UPDATE tables SET grid_json=?, grid_hash=NULL WHERE block_id="
                "(SELECT id FROM blocks WHERE page_id=?)",
                (json.dumps(_grid(GOOD_TABLE)), bad_page),
            )
        res = client.post(
            f"{base}/risk-control/calibrate",
            json={"alpha": 0.25, "delta": 0.05, "audit_id": audit["id"]},
        )
        assert res.status_code == 200, res.text
        data = res.json()
        assert data["certified"] is True
        assert data["population_pages"] == 5  # the open pages of the series: 4 good, 1 bad
        with connect() as conn:
            on_open = conn.execute(
                "SELECT COUNT(*) FROM quality_audit_cells WHERE audit_id=? AND page_id!=? "
                "AND stratum!='__empty__'",
                (audit["id"], done_page),
            ).fetchone()[0]
        assert data["calibration"]["calibration_cells"] == on_open

        frozen = json.loads(
            connect()
            .execute("SELECT risk_snapshot_json FROM quality_audits WHERE id=?", (audit["id"],))
            .fetchone()[0]
        )
        assert set(frozen["pages"]) == {str(p) for p in good_pages | {bad_page}}
        assert frozen["pages"][str(bad_page)]["score"] > frozen["pages"][str(good[0][0])]["score"]

        def tiers() -> dict[int, str]:
            queue = client.get(f"{base}/review-queue?sort=risk").json()["items"]
            return {item["page_id"]: item["risk_tier"] for item in queue}

        now = tiers()
        assert all(now[page] == "certified_low" for page in good_pages)
        assert now[other_page] != "certified_low"  # another series: never audited

        # A page changed since the draw is no longer the page that was certified.
        changed = good[0][0]
        with connect() as conn:
            conn.execute(
                "UPDATE pages SET annotation_revision=annotation_revision+1 WHERE id=?", (changed,)
            )
        assert tiers()[changed] != "certified_low"


def test_calibration_saved_without_a_page_list_is_not_a_certificate(project_env) -> None:
    pid = project_env["project_id"]
    page_id, block_id = _add_page(pid, "p.png", GOOD_TABLE)
    audit_id = _create_closed_audit(pid, page_id, block_id, n_cells=5)
    with connect() as conn:
        conn.execute(
            "INSERT INTO risk_calibrations(project_id, audit_id, alpha, delta, certified, "
            "threshold, summary_json, created_at) VALUES (?, ?, 0.02, 0.05, 1, 0.95, '{}', 'x')",
            (pid, audit_id),
        )
    status = risk_control.get_status(pid)
    assert status["certified"] is False
    assert status["reason"] == "outdated_calibration"
    assert status["citable_sentence"] is None
    assert risk_control.deposit_certificate(pid, [audit_id], verified_only=False) is None
