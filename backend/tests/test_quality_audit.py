"""End-to-end API, DB, training-exclusion, crop, and deposit tests for Quality Audit."""

from __future__ import annotations

import csv
import hashlib
import io
import json
import zipfile
from pathlib import Path

import pytest
from app import config, db
from app.db import connect
from app.main import app
from app.services import auth as authsvc
from app.services import dataset_builder, deposit, pilot
from fastapi.testclient import TestClient
from PIL import Image

META = {
    "title": "Shipping audit test, 1912",
    "description": "Audit deposit integration.",
    "version": "1.0",
    "license": "CC-BY-4.0",
    "creators": [{"name": "Rossi, Ada"}],
    "keywords": ["audit"],
    "columns": {},
}


def _grid(rows: list[list[str]], *, hlines: list[float] | None = None) -> dict:
    data = {
        "rows": len(rows),
        "cols": len(rows[0]),
        "cells": [
            {"r": r, "c": c, "text": t} for r, row in enumerate(rows) for c, t in enumerate(row)
        ],
    }
    if hlines is not None:
        data["hlines"] = hlines
    return data


def _add_table(
    pid: int,
    name: str,
    rows: list[list[str]],
    *,
    issue_date: str | None = "1912-03-01",
    img_path: Path | None = None,
    hlines: list[float] | None = None,
) -> tuple[int, int]:
    abs_path = str(img_path) if img_path is not None else f"/t/{pid}/{name}"
    width, height = (200, 120)
    points = json.dumps([[0, 0], [200, 0], [200, 120], [0, 120]])
    with connect() as conn:
        page_id = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height, issue_date, status, content_sha256) "
            "VALUES (?, ?, ?, ?, ?, ?, 'annotated', 'abc')",
            (pid, name, abs_path, width, height, issue_date),
        ).lastrowid
        block_id = conn.execute(
            "INSERT INTO blocks(page_id, label, points, confirmed) VALUES (?, 'Table', ?, 1)",
            (page_id, points),
        ).lastrowid
        conn.execute(
            "INSERT INTO tables(block_id, grid_json) VALUES (?, ?)",
            (block_id, json.dumps(_grid(rows, hlines=hlines))),
        )
    return int(page_id), int(block_id)


@pytest.fixture
def project():
    db.init_db()
    with connect() as conn:
        pid = conn.execute("INSERT INTO projects(name, root_dir) VALUES ('Audit', '/t')").lastrowid
    return int(pid)


def _series_id(client: TestClient, pid: int) -> str:
    r = client.get(f"/api/projects/{pid}/table-series")
    assert r.status_code == 200, r.text
    return r.json()["items"][0]["id"]


def test_migration_v41_and_evidence_survives_block_deletion(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "mig41.db")
    db.init_db()
    with connect() as conn:
        conn.execute("DROP TABLE quality_audit_cells")
        conn.execute("DROP TABLE quality_audits")
        conn.execute("UPDATE meta SET value='40' WHERE key='schema_version'")
        conn.commit()

    db.init_db()
    with connect() as conn:
        ver = conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()["value"]
        assert ver == db.SCHEMA_VERSION
        tables = {
            row["name"] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert {"quality_audits", "quality_audit_cells"} <= tables

        pid = conn.execute("INSERT INTO projects(name, root_dir) VALUES ('Keep', '/t')").lastrowid
    _page_id, block_id = _add_table(
        int(pid), "p1.png", [["Port", "Tons"], ["Havre", "100"], ["Genoa", "200"]]
    )
    with TestClient(app) as client:
        sid = _series_id(client, int(pid))
        created = client.post(
            f"/api/projects/{pid}/quality-audits",
            json={"series_id": sid, "size": 4, "seed": 7},
        )
        assert created.status_code == 201, created.text
        audit_id = created.json()["id"]

        # Deleting the table block must NOT cascade-delete audit evidence.
        deleted = client.delete(f"/api/blocks/{block_id}")
        assert deleted.status_code == 200, deleted.text

        after = client.get(f"/api/projects/{pid}/quality-audits/{audit_id}")
        assert after.status_code == 200
        assert len(after.json()["cells"]) == 4
        assert after.json()["changed_since_draw"] == 4
        assert after.json()["stale"] is True


def test_blindness_invariant_unfinished_gate_correction_and_training_exclusion(project):
    page1, block1 = _add_table(
        project,
        "a.png",
        [["Port", "Tons"], ["Havre", "120"], ["Genoa", "300"]],
        issue_date="1905-01-01",
    )
    page2, _ = _add_table(
        project,
        "b.png",
        [["Port", "Tons"], ["Pisa", "40"]],
        issue_date="1915-01-01",
    )
    with TestClient(app) as client:
        sid = _series_id(client, project)
        listed = client.get(f"/api/projects/{project}/quality-audits", params={"series_id": sid})
        assert listed.status_code == 200
        assert [row["size"] for row in listed.json()["what_size_buys"]] == [100, 300, 750]

        created = client.post(
            f"/api/projects/{project}/quality-audits",
            json={"series_id": sid, "size": 6, "seed": 11, "stratify": "column"},
        )
        assert created.status_code == 201, created.text
        body = created.json()
        audit_id = body["id"]

        # Blindness: unread cells NEVER expose text_at_draw, current_text, stratum, is_empty, or matches.
        for cell in body["cells"]:
            assert cell["text_at_draw"] is None
            assert cell["stratum"] is None
            assert cell["is_empty"] is None
            assert "current_text" not in cell
            assert "matches" not in cell
            assert "disagreement" not in cell

        # Unfinished audit gives NO error rate and cannot close early.
        assert body["report"]["performed"] is False
        assert body["report"]["rate"] is None
        assert (
            client.post(f"/api/projects/{project}/quality-audits/{audit_id}/close").status_code
            == 409
        )

        # Training exclusion + pilot exclusion.
        assert {page1, page2} <= dataset_builder.gold_page_ids(project)
        pilot_out = pilot.sample_pilot(project, target=30, seed=42)
        assert {p["id"] for p in pilot_out["pages"]} == set()

        # Record a manual value on (block1, 1, 1) ("120") to verify the correction keeps it.
        client.put(
            f"/api/projects/{project}/blocks/{block1}/cell-values",
            json={"r": 1, "c": 1, "value": "120", "text_at_decision": "120"},
        )

        # Read all cells blind; deliberately disagree on (block1, 1, 1) -> "125".
        truth = {
            (block1, 1, 0): "Havre",
            (block1, 1, 1): "125",  # disagree (dataset has "120")
            (block1, 2, 0): "Genoa",
            (block1, 2, 1): "300",
        }
        target_cell_id = None
        for cell in body["cells"]:
            key = (cell["block_id"], cell["r"], cell["c"])
            reading = truth.get(key)
            if reading is None:
                reading = "Pisa" if cell["c"] == 0 else "40"
            if key == (block1, 1, 1):
                target_cell_id = cell["id"]
            r = client.post(
                f"/api/projects/{project}/quality-audits/{audit_id}/cells/{cell['id']}/read",
                json={"reading": reading, "illegible": False},
            )
            assert r.status_code == 200, r.text
            # Re-reading an already-read cell is rejected (blindness invariant).
            reread = client.post(
                f"/api/projects/{project}/quality-audits/{audit_id}/cells/{cell['id']}/read",
                json={"reading": "changed", "illegible": False},
            )
            assert reread.status_code == 409
            assert reread.json()["code"] == "audit_cell_already_read"

            # Just-read cell reveals text_at_draw, stratum, is_empty, and match info; unread stay blind.
            updated = r.json()["cells"]
            mine = next(c for c in updated if c["id"] == cell["id"])
            assert mine["text_at_draw"] is not None
            assert mine["stratum"] is not None
            assert mine["is_empty"] is False
            assert "matches" in mine
            for other in updated:
                if not other["is_read"]:
                    assert other["text_at_draw"] is None
                    assert other["stratum"] is None
                    assert other["is_empty"] is None
                    assert "matches" not in other
                    assert "current_text" not in other

        # Cannot close before settling the disagreement.
        assert target_cell_id is not None
        close_early = client.post(f"/api/projects/{project}/quality-audits/{audit_id}/close")
        assert close_early.status_code == 409
        assert close_early.json()["code"] == "audit_incomplete"

        # Settle as dataset_wrong WITH apply_correction=True.
        settled = client.post(
            f"/api/projects/{project}/quality-audits/{audit_id}/cells/{target_cell_id}/settle",
            json={"verdict": "dataset_wrong", "apply_correction": True},
        )
        assert settled.status_code == 200, settled.text
        # text_at_draw stays frozen at "120" and changed_since_draw becomes 1!
        s_cell = next(c for c in settled.json()["cells"] if c["id"] == target_cell_id)
        assert s_cell["text_at_draw"] == "120"
        assert settled.json()["changed_since_draw"] == 1
        assert settled.json()["stale"] is True

        # Table API round-trip must return HTTP 200 with source="manual" (not invalid "human").
        tbl_get = client.get(f"/api/blocks/{block1}/table")
        assert tbl_get.status_code == 200, tbl_get.text
        api_cell = next(c for c in tbl_get.json()["grid"]["cells"] if c["r"] == 1 and c["c"] == 1)
        assert api_cell["text"] == "125"
        assert api_cell["source"] == "manual"
        assert api_cell["verified"] is True

        # Underlying table grid WAS corrected to "125" and the manual value is kept (ignored while stale).
        with connect() as conn:
            grid = json.loads(
                conn.execute("SELECT grid_json FROM tables WHERE block_id=?", (block1,)).fetchone()[
                    "grid_json"
                ]
            )
            stored = next(c["text"] for c in grid["cells"] if c["r"] == 1 and c["c"] == 1)
            assert stored == "125"
            manual_left = conn.execute(
                "SELECT COUNT(*) FROM cell_values WHERE block_id=?", (block1,)
            ).fetchone()[0]
            assert manual_left == 1

        # Close audit -> full report still records the 1 error out of 6!
        closed = client.post(f"/api/projects/{project}/quality-audits/{audit_id}/close")
        assert closed.status_code == 200, closed.text
        rep = closed.json()["report"]
        assert rep["performed"] is True
        assert rep["wrong_nonempty"] == 1
        assert rep["digits_wrong_nonempty"] == 1
        assert rep["headline"] is not None
        assert "1 wrong" in rep["headline"]
        assert closed.json()["unrecognized_rows_note"]

        # Closed audit refuses further edits.
        assert (
            client.post(
                f"/api/projects/{project}/quality-audits/{audit_id}/cells/{target_cell_id}/read",
                json={"reading": "120"},
            ).status_code
            == 409
        )


def test_crop_returns_row_when_hlines_known_and_table_otherwise(project, tmp_path):
    img_path_1 = tmp_path / "scan1.png"
    img_path_2 = tmp_path / "scan2.png"
    Image.new("RGB", (200, 120), color=(240, 240, 240)).save(img_path_1)
    Image.new("RGB", (200, 120), color=(230, 230, 230)).save(img_path_2)
    _, b_with = _add_table(
        project,
        "with_hlines.png",
        [["Port", "Tons"], ["Havre", "10"]],
        img_path=img_path_1,
        hlines=[0.0, 0.5, 1.0],
    )
    _, b_without = _add_table(
        project,
        "no_hlines.png",
        [["Port", "Tons"], ["Genoa", "20"]],
        img_path=img_path_2,
        hlines=None,
    )
    with TestClient(app) as client:
        sid = _series_id(client, project)
        created = client.post(
            f"/api/projects/{project}/quality-audits",
            json={"series_id": sid, "size": 4, "seed": 9},
        )
        assert created.status_code == 201
        audit_id = created.json()["id"]
        cells = created.json()["cells"]
        with_h = next(c for c in cells if c["block_id"] == b_with)
        no_h = next(c for c in cells if c["block_id"] == b_without)

        r1 = client.get(
            f"/api/projects/{project}/quality-audits/{audit_id}/cells/{with_h['id']}/crop"
        )
        assert r1.status_code == 200
        assert r1.headers["content-type"] == "image/jpeg"
        assert r1.headers["x-tabularium-crop-scope"] == "row"
        row_img = Image.open(io.BytesIO(r1.content))
        assert row_img.height < 120

        r2 = client.get(
            f"/api/projects/{project}/quality-audits/{audit_id}/cells/{no_h['id']}/crop"
        )
        assert r2.status_code == 200
        assert r2.headers["x-tabularium-crop-scope"] == "table"
        tbl_img = Image.open(io.BytesIO(r2.content))
        assert tbl_img.height == 120


def test_phase_c_deposit_includes_audit_csv_and_marks_stale_after_edit(project):
    _, block_id = _add_table(
        project,
        "dep.png",
        [["Port", "Tons"], ["Havre", "100"], ["Genoa", "200"]],
    )
    with TestClient(app) as client:
        sid = _series_id(client, project)
        created = client.post(
            f"/api/projects/{project}/quality-audits",
            json={"series_id": sid, "size": 4, "seed": 5},
        ).json()
        audit_id = created["id"]
        for cell in created["cells"]:
            text = (
                "Havre"
                if (cell["r"], cell["c"]) == (1, 0)
                else "100"
                if (cell["r"], cell["c"]) == (1, 1)
                else "Genoa"
                if (cell["r"], cell["c"]) == (2, 0)
                else "200"
            )
            client.post(
                f"/api/projects/{project}/quality-audits/{audit_id}/cells/{cell['id']}/read",
                json={"reading": text},
            )
        closed = client.post(f"/api/projects/{project}/quality-audits/{audit_id}/close")
        assert closed.status_code == 200

        assert client.put(f"/api/projects/{project}/deposit", json=META).status_code == 200
        pkg = client.get(f"/api/projects/{project}/deposit/package")
        assert pkg.status_code == 200
        zf = zipfile.ZipFile(io.BytesIO(pkg.content))
        files = {name.split("/", 1)[1]: zf.read(name) for name in zf.namelist()}
        assert "audit.csv" in files

        dp = json.loads(files["datapackage.json"])
        audit_meta = dp["provenance"]["error_rate_audit"]
        assert audit_meta["performed"] is True
        assert audit_meta["audit_id"] == audit_id
        assert audit_meta["seed"] == 5
        assert audit_meta["error_rate"] == 0.0
        assert audit_meta["stale"] is False
        assert audit_meta["changed_since_audit"] == 0
        assert any(r["path"] == "audit.csv" for r in dp["resources"])

        rows = list(csv.DictReader(io.StringIO(files["audit.csv"].decode("utf-8"))))
        assert len(rows) == 4
        assert set(rows[0]) == {name for name, _, _ in deposit.AUDIT_COLUMNS}
        for line in files["SHA256SUMS"].decode().splitlines():
            digest, rel = line.split("  ")
            assert hashlib.sha256(files[rel]).hexdigest() == digest

        readme = files["README.md"].decode()
        assert audit_meta["headline"] in readme
        assert "older than the data" not in readme

        # Edit a sampled cell after audit -> deposit marks stale=True and warns in README.
        with connect() as conn:
            conn.execute(
                "UPDATE tables SET grid_json=? WHERE block_id=?",
                (
                    json.dumps(_grid([["Port", "Tons"], ["Havre", "999"], ["Genoa", "200"]])),
                    block_id,
                ),
            )
        pkg2 = client.get(f"/api/projects/{project}/deposit/package")
        zf2 = zipfile.ZipFile(io.BytesIO(pkg2.content))
        files2 = {name.split("/", 1)[1]: zf2.read(name) for name in zf2.namelist()}
        dp2 = json.loads(files2["datapackage.json"])
        audit_meta2 = dp2["provenance"]["error_rate_audit"]
        assert audit_meta2["stale"] is True
        assert audit_meta2["changed_since_audit"] == 1
        assert "older than the data" in files2["README.md"].decode()


def test_quality_audit_auth_and_self_annotation_warning(monkeypatch, project):
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    page_id, block_id = _add_table(project, "auth.png", [["Port", "Tons"], ["Havre", "10"]])
    with connect() as conn:
        alice_id = conn.execute(
            "INSERT INTO users (username, password_hash, salt, role) VALUES ('audit_alice', 'h', 's', 'editor')"
        ).lastrowid
        bob_id = conn.execute(
            "INSERT INTO users (username, password_hash, salt, role) VALUES ('audit_bob', 'h', 's', 'editor')"
        ).lastrowid
        conn.execute("UPDATE projects SET owner_id=? WHERE id=?", (alice_id, project))
        conn.execute(
            "INSERT INTO page_revisions(page_id, revision, actor_id, actor_name, trigger, snapshot_json) "
            "VALUES (?, 1, ?, 'audit_alice', 'autosave', '{}')",
            (page_id, alice_id),
        )
        project_b = conn.execute(
            "INSERT INTO projects(name, root_dir, owner_id) VALUES ('B', '/b', ?)", (bob_id,)
        ).lastrowid

    alice, _ = authsvc.create_session(int(alice_id))
    bob, _ = authsvc.create_session(int(bob_id))
    alice_h = {"Cookie": f"{config.SESSION_COOKIE}={alice}"}
    bob_h = {"Cookie": f"{config.SESSION_COOKIE}={bob}"}

    with TestClient(app) as client:
        sid = client.get(f"/api/projects/{project}/table-series", headers=alice_h).json()["items"][
            0
        ]["id"]
        created = client.post(
            f"/api/projects/{project}/quality-audits",
            json={"series_id": sid, "size": 2, "seed": 3},
            headers=alice_h,
        )
        assert created.status_code == 201
        audit_id = created.json()["id"]
        # Solo researcher is warned, never refused.
        assert created.json()["self_annotated_pages"] == 1
        cell_id = created.json()["cells"][0]["id"]

        # Foreign user gets 404 on every endpoint (R12).
        assert (
            client.get(f"/api/projects/{project}/quality-audits", headers=bob_h).status_code == 404
        )
        assert (
            client.get(
                f"/api/projects/{project}/quality-audits/{audit_id}", headers=bob_h
            ).status_code
            == 404
        )
        assert (
            client.get(
                f"/api/projects/{project_b}/quality-audits/{audit_id}", headers=bob_h
            ).status_code
            == 404
        )
        assert (
            client.post(
                f"/api/projects/{project}/quality-audits/{audit_id}/cells/{cell_id}/read",
                json={"reading": "Havre"},
                headers=bob_h,
            ).status_code
            == 404
        )
        assert (
            client.post(
                f"/api/projects/{project}/quality-audits/{audit_id}/close", headers=bob_h
            ).status_code
            == 404
        )
        assert block_id > 0


def test_audit_live_notify_and_soft_deleted_page_guard(project, monkeypatch):
    from app.services import live as livesvc

    published: list[tuple[int, dict]] = []
    monkeypatch.setattr(
        livesvc.hub, "publish", lambda page_id, payload: published.append((page_id, payload))
    )

    page_live, block_live = _add_table(project, "live.png", [["Port", "Tons"], ["Havre", "100"]])
    page_del, block_del = _add_table(project, "del.png", [["Port", "Tons"], ["Genoa", "200"]])
    with TestClient(app) as client:
        sid = _series_id(client, project)
        created = client.post(
            f"/api/projects/{project}/quality-audits",
            json={"series_id": sid, "size": 4, "seed": 21},
        ).json()
        audit_id = created["id"]
        cells = created["cells"]

        live_num = next(c for c in cells if c["block_id"] == block_live and c["c"] == 1)
        del_num = next(c for c in cells if c["block_id"] == block_del and c["c"] == 1)
        illegible_cell = next(c for c in cells if c["block_id"] == block_live and c["c"] == 0)

        # Illegible cell cannot be re-read either.
        ill = client.post(
            f"/api/projects/{project}/quality-audits/{audit_id}/cells/{illegible_cell['id']}/read",
            json={"reading": None, "illegible": True},
        )
        assert ill.status_code == 200
        ill_again = client.post(
            f"/api/projects/{project}/quality-audits/{audit_id}/cells/{illegible_cell['id']}/read",
            json={"reading": "Havre", "illegible": False},
        )
        assert ill_again.status_code == 409
        assert ill_again.json()["code"] == "audit_cell_already_read"

        # Read both numeric cells with disagreements.
        client.post(
            f"/api/projects/{project}/quality-audits/{audit_id}/cells/{live_num['id']}/read",
            json={"reading": "105", "illegible": False},
        )
        client.post(
            f"/api/projects/{project}/quality-audits/{audit_id}/cells/{del_num['id']}/read",
            json={"reading": "205", "illegible": False},
        )

        # A cell edited after the draw keeps its newer text, and the verdict is not recorded.
        def set_cell(text: str) -> None:
            with connect() as conn:
                raw = conn.execute(
                    "SELECT grid_json FROM tables WHERE block_id=?", (block_live,)
                ).fetchone()["grid_json"]
                grid = json.loads(raw)
                next(c for c in grid["cells"] if c["r"] == 1 and c["c"] == 1)["text"] = text
                conn.execute(
                    "UPDATE tables SET grid_json=? WHERE block_id=?",
                    (json.dumps(grid), block_live),
                )

        settle_live = f"/api/projects/{project}/quality-audits/{audit_id}/cells/{live_num['id']}"
        set_cell("107")
        refused = client.post(
            f"{settle_live}/settle", json={"verdict": "dataset_wrong", "apply_correction": True}
        )
        assert refused.status_code == 409
        assert refused.json()["code"] == "audit_cell_changed"
        table = client.get(f"/api/blocks/{block_live}/table").json()["grid"]
        assert next(c["text"] for c in table["cells"] if c["r"] == 1 and c["c"] == 1) == "107"
        after = client.get(f"/api/projects/{project}/quality-audits/{audit_id}").json()
        assert next(c for c in after["cells"] if c["id"] == live_num["id"])["verdict"] is None
        set_cell("100")

        # Applying a correction on the active page emits a live WS notification.
        s1 = client.post(
            f"/api/projects/{project}/quality-audits/{audit_id}/cells/{live_num['id']}/settle",
            json={"verdict": "dataset_wrong", "apply_correction": True},
        )
        assert s1.status_code == 200
        assert any(
            pid == page_live and payload.get("type") == "annotations_changed"
            for pid, payload in published
        )

        # Soft-deleting page_del makes its cells count as changed since draw and prevents mutation.
        with connect() as conn:
            conn.execute(
                "UPDATE pages SET deleted_at='2026-12-28T12:00:00Z' WHERE id=?", (page_del,)
            )
        s2 = client.post(
            f"/api/projects/{project}/quality-audits/{audit_id}/cells/{del_num['id']}/settle",
            json={"verdict": "dataset_wrong", "apply_correction": True},
        )
        assert s2.status_code == 200
        # 1 modified live cell + 2 cells on soft-deleted page_del = 3 changed_since_draw.
        assert s2.json()["changed_since_draw"] == 3
        assert s2.json()["stale"] is True
        with connect() as conn:
            grid = json.loads(
                conn.execute(
                    "SELECT grid_json FROM tables WHERE block_id=?", (block_del,)
                ).fetchone()["grid_json"]
            )
            stored = next(c["text"] for c in grid["cells"] if c["r"] == 1 and c["c"] == 1)
            assert stored == "200"


def _close_matching_audit(client: TestClient, project: int, audit: dict, lookup: dict) -> None:
    audit_id = audit["id"]
    for cell in audit["cells"]:
        key = (cell["block_id"], cell["r"], cell["c"])
        r = client.post(
            f"/api/projects/{project}/quality-audits/{audit_id}/cells/{cell['id']}/read",
            json={"reading": lookup[key], "illegible": False},
        )
        assert r.status_code == 200, r.text
    closed = client.post(f"/api/projects/{project}/quality-audits/{audit_id}/close")
    assert closed.status_code == 200, closed.text


def test_deposit_multi_series_and_scope_mismatch(project):
    _, b1 = _add_table(project, "s1.png", [["Port", "Tons"], ["Havre", "100"]])
    _, b2 = _add_table(project, "s2.png", [["Name", "Age"], ["Ada", "36"]])
    _add_table(project, "s3.png", [["City", "Code"], ["Paris", "75"]])

    lookup = {
        (b1, 1, 0): "Havre",
        (b1, 1, 1): "100",
        (b2, 1, 0): "Ada",
        (b2, 1, 1): "36",
    }
    with TestClient(app) as client:
        series_items = client.get(f"/api/projects/{project}/table-series").json()["items"]
        sid1 = next(i["id"] for i in series_items if "Port" in i["columns"])
        sid2 = next(i["id"] for i in series_items if "Name" in i["columns"])

        a1 = client.post(
            f"/api/projects/{project}/quality-audits",
            json={"series_id": sid1, "verified_only": True, "size": 2, "seed": 1},
        ).json()
        _close_matching_audit(client, project, a1, lookup)

        a2 = client.post(
            f"/api/projects/{project}/quality-audits",
            json={"series_id": sid2, "verified_only": False, "size": 2, "seed": 2},
        ).json()
        _close_matching_audit(client, project, a2, lookup)

        assert client.put(f"/api/projects/{project}/deposit", json=META).status_code == 200
        pkg = client.get(
            f"/api/projects/{project}/deposit/package", params={"verified_only": False}
        )
        assert pkg.status_code == 200, pkg.text
        zf = zipfile.ZipFile(io.BytesIO(pkg.content))
        files = {name.split("/", 1)[1]: zf.read(name) for name in zf.namelist()}
        dp = json.loads(files["datapackage.json"])
        audit_meta = dp["provenance"]["error_rate_audit"]

        assert audit_meta["performed"] is True
        assert audit_meta["deposit_scope"]["verified_only"] is False
        assert audit_meta["scope_mismatch"] is True
        assert len(audit_meta["series_audits"]) == 2
        assert {e["audit_id"] for e in audit_meta["series_audits"]} == {a1["id"], a2["id"]}
        assert {e["series_key"] for e in audit_meta["series_audits"]} == {sid1, sid2}
        assert len(audit_meta["audited_tables"]) == 2
        assert len(audit_meta["unaudited_tables"]) == 1
        assert "city-code" in audit_meta["unaudited_tables"][0]

        audit_rows = list(csv.DictReader(io.StringIO(files["audit.csv"].decode("utf-8"))))
        assert len(audit_rows) == 4
        assert {int(row["audit_id"]) for row in audit_rows} == {a1["id"], a2["id"]}

        readme = files["README.md"].decode()
        assert "scope mismatch" in readme
        assert "Not audited in this package" in readme
        for tbl in audit_meta["audited_tables"]:
            assert tbl in readme
        assert audit_meta["unaudited_tables"][0] in readme
