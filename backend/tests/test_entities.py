"""Integration tests for the Entity Layer API, migration v41, exports, deposit, and auth."""

from __future__ import annotations

import csv
import hashlib
import io
import json
import zipfile

import openpyxl
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from app import config, db
from app.db import connect
from app.main import app
from app.services import auth as authsvc
from app.services import table_series
from fastapi.testclient import TestClient

HEAD = ["Port", "Ship", "Tons"]

DEPOSIT_META = {
    "title": "Shipping Registry 1912",
    "description": "Port arrivals.",
    "version": "1.0",
    "license": "CC-BY-4.0",
    "creators": [{"name": "Rossi, Ada", "affiliation": "Archive"}],
    "keywords": ["shipping"],
    "columns": {"Port": {"description": "Port of departure"}},
}


def _grid(rows: list[list[str]], **extra) -> dict:
    return {
        "rows": len(rows),
        "cols": len(rows[0]),
        **extra,
        "cells": [
            {"r": r, "c": c, "text": t} for r, row in enumerate(rows) for c, t in enumerate(row)
        ],
    }


@pytest.fixture
def project():
    db.init_db()
    with connect() as conn:
        return conn.execute("INSERT INTO projects(name, root_dir) VALUES ('EL', '/el')").lastrowid


def _add_table(pid: int, name: str, grid: dict, *, confirmed: int = 1) -> tuple[int, int]:
    with connect() as conn:
        page = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, issue_date, width, height, status) "
            "VALUES (?, ?, ?, '1912-01-10', 100, 200, 'new')",
            (pid, name, f"/el/{pid}/{name}"),
        ).lastrowid
        block = conn.execute(
            "INSERT INTO blocks(page_id, label, prefill_source, confirmed) VALUES (?, 'Table', 'model', ?)",
            (page, confirmed),
        ).lastrowid
        conn.execute(
            "INSERT INTO tables(block_id, grid_json) VALUES (?, ?)",
            (block, json.dumps(grid)),
        )
    return int(page), int(block)


def _series_id(client: TestClient, pid: int) -> str:
    r = client.get(f"/api/projects/{pid}/table-series")
    assert r.status_code == 200, r.text
    return str(r.json()["items"][0]["id"])


def test_migration_v41_creates_entity_tables(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "mig41.db")
    db.init_db()
    with connect() as conn:
        conn.execute("DROP TABLE entity_mentions")
        conn.execute("DROP TABLE project_entities")
        conn.execute("UPDATE meta SET value='40' WHERE key='schema_version'")
        conn.commit()

    db.init_db()
    with connect() as conn:
        ver = conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()["value"]
        assert ver == db.SCHEMA_VERSION
        assert db.SCHEMA_VERSION == "41"
        tables = {
            row["name"] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert {"project_entities", "entity_mentions"} <= tables
        fks = conn.execute("PRAGMA foreign_key_list(entity_mentions)").fetchall()
        assert any(row[2] == "project_entities" and row[6] == "SET NULL" for row in fks)


def test_no_entity_columns_preserves_exact_preview_export_and_deposit(project) -> None:
    _add_table(project, "a.png", _grid([HEAD, ["Genova", "Orion", "120"]]))
    with TestClient(app) as client:
        sid = _series_id(client, project)
        prev = client.get(f"/api/projects/{project}/table-series/{sid}").json()
        assert set(prev.keys()) == {"columns", "rows"}
        assert "entities" not in prev["rows"][0]
        assert "entity_ids" not in prev["rows"][0]

        csv_r = client.get(f"/api/projects/{project}/table-series/{sid}/export?format=csv")
        assert next(csv.reader(io.StringIO(csv_r.text))) == [*table_series.ORIGIN, *HEAD]

        pq_tbl = pq.read_table(
            io.BytesIO(
                client.get(
                    f"/api/projects/{project}/table-series/{sid}/export?format=parquet"
                ).content
            )
        )
        assert pq_tbl.column_names == [*table_series.ORIGIN, *HEAD]

        assert client.put(f"/api/projects/{project}/deposit", json=DEPOSIT_META).status_code == 200
        dep = client.get(f"/api/projects/{project}/deposit/package")
        assert dep.status_code == 200, dep.text
        with zipfile.ZipFile(io.BytesIO(dep.content)) as zf:
            names = {n.split("/", 1)[1] for n in zf.namelist()}
            assert "entities.csv" not in names


def test_entity_crud_and_delete_sets_mention_entity_id_null(project) -> None:
    _add_table(project, "a.png", _grid([HEAD, ["Genoa", "Orion", "100"]]))
    with TestClient(app) as client:
        sid = _series_id(client, project)
        created = client.post(
            f"/api/projects/{project}/entities",
            json={
                "kind": "place",
                "canonical_name": "Genova",
                "authority": "wikidata",
                "external_id": "Q1449",
                "notes": "Main port",
            },
        )
        assert created.status_code == 201, created.text
        ent = created.json()
        assert ent["entity_ref"] == "wikidata:Q1449"

        listed = client.get(f"/api/projects/{project}/entities")
        assert listed.status_code == 200
        assert len(listed.json()["items"]) == 1

        patched = client.patch(
            f"/api/projects/{project}/entities/{ent['id']}",
            json={"notes": "Updated note", "external_id": "Q1449"},
        )
        assert patched.status_code == 200
        assert patched.json()["notes"] == "Updated note"

        # Configure Port column and confirm Genoa -> Genova.
        cols_res = client.put(
            f"/api/projects/{project}/table-series/{sid}/entities/columns",
            json={"columns": {"Port": "place"}},
        )
        assert cols_res.status_code == 200, cols_res.text
        # Fuzzy match must NOT auto-confirm.
        genoa = cols_res.json()["mentions"][0]
        assert genoa["status"] == "suggested"
        assert genoa["entity_id"] is None

        conf = client.put(
            f"/api/projects/{project}/table-series/{sid}/entities/confirm",
            json={
                "column_name": "Port",
                "mention_raw": "Genoa",
                "action": "confirm",
                "entity_id": ent["id"],
            },
        )
        assert conf.status_code == 200
        assert conf.json()["mentions"][0]["status"] == "confirmed"

        # Deleting the entity sets entity_mentions.entity_id to NULL via FK ON DELETE SET NULL.
        deleted = client.delete(f"/api/projects/{project}/entities/{ent['id']}")
        assert deleted.status_code == 200
        assert deleted.json()["deleted"] is True

        with connect() as conn:
            row = conn.execute(
                "SELECT entity_id, status FROM entity_mentions WHERE project_id=?",
                (project,),
            ).fetchone()
            assert row is not None
            assert row["entity_id"] is None
            assert row["status"] == "confirmed"

        # Dangling confirmed mention must report unresolved and emit empty/None in preview/export.
        after = client.get(f"/api/projects/{project}/table-series/{sid}/entities").json()
        assert after["mentions"][0]["status"] == "unresolved"
        assert after["mentions"][0]["canonical_name"] is None
        prev = client.get(f"/api/projects/{project}/table-series/{sid}").json()
        assert prev["rows"][0]["entities"] == ["", "", ""]
        assert prev["rows"][0]["entity_ids"] == ["", "", ""]


def test_decide_mention_rejects_unknown_column_name(project) -> None:
    _add_table(project, "a.png", _grid([HEAD, ["Genoa", "Orion", "100"]]))
    with TestClient(app) as client:
        sid = _series_id(client, project)
        ent = client.post(
            f"/api/projects/{project}/entities",
            json={"kind": "place", "canonical_name": "Genova"},
        ).json()

        for action, entity_id in (("confirm", ent["id"]), ("reject", None), ("clear", None)):
            res = client.put(
                f"/api/projects/{project}/table-series/{sid}/entities/confirm",
                json={
                    "column_name": "UnknownColumn",
                    "mention_raw": "Genoa",
                    "action": action,
                    "entity_id": entity_id,
                },
            )
            assert res.status_code == 400, res.text
            body = res.json()
            assert body["code"] == "entity_invalid_column"
            assert body["params"] == {"column": "UnknownColumn"}

        with connect() as conn:
            count = conn.execute(
                "SELECT COUNT(*) AS n FROM entity_mentions WHERE project_id=?", (project,)
            ).fetchone()["n"]
            assert count == 0


def test_exports_and_deposit_include_only_confirmed_entities(project) -> None:
    _add_table(
        project,
        "a.png",
        _grid(
            [
                HEAD,
                ["Genoa", "Orion", "1,200"],
                ["Gênes", "Argo", "800"],
                ["Livorno", "Vega", "500"],
                ["Bremen", "Elbe", "400"],
            ]
        ),
    )
    with TestClient(app) as client:
        sid = _series_id(client, project)
        ent_genova = client.post(
            f"/api/projects/{project}/entities",
            json={
                "kind": "place",
                "canonical_name": "Genova",
                "authority": "wikidata",
                "external_id": "Q1449",
                "notes": "Ligurian port",
            },
        ).json()
        ent_livorno = client.post(
            f"/api/projects/{project}/entities",
            json={"kind": "place", "canonical_name": "Livorno"},
        ).json()

        # Configure value rule on Tons AND entity column on Port to verify combined ordering.
        assert (
            client.put(
                f"/api/projects/{project}/table-series/{sid}/value-rules",
                json={"rules": {"Tons": {"type": "number", "nil_meaning": "missing"}}},
            ).status_code
            == 200
        )
        assert (
            client.put(
                f"/api/projects/{project}/table-series/{sid}/entities/columns",
                json={"columns": {"Port": "place"}},
            ).status_code
            == 200
        )

        # Confirm ONLY Genoa; reject Bremen; leave Livorno suggested (exact match, NOT confirmed!).
        assert (
            client.put(
                f"/api/projects/{project}/table-series/{sid}/entities/confirm",
                json={
                    "column_name": "Port",
                    "mention_raw": "Genoa",
                    "action": "confirm",
                    "entity_id": ent_genova["id"],
                },
            ).status_code
            == 200
        )
        assert (
            client.put(
                f"/api/projects/{project}/table-series/{sid}/entities/confirm",
                json={"column_name": "Port", "mention_raw": "Bremen", "action": "reject"},
            ).status_code
            == 200
        )

        # Verify reject -> clear round-trip works.
        cleared = client.put(
            f"/api/projects/{project}/table-series/{sid}/entities/confirm",
            json={"column_name": "Port", "mention_raw": "Bremen", "action": "clear"},
        )
        assert cleared.status_code == 200
        bremen_m = next(m for m in cleared.json()["mentions"] if m["mention_norm"] == "bremen")
        assert bremen_m["status"] == "unresolved"
        # Unused entity Livorno should not appear in entities.csv.
        assert ent_livorno["id"] != ent_genova["id"]

        expected_tail = [
            "Port",
            "Port_entity",
            "Port_entity_id",
            "Ship",
            "Tons",
            "Tons_value",
            "Tons_rule",
        ]
        # Preview
        prev = client.get(f"/api/projects/{project}/table-series/{sid}").json()
        assert prev["entity_columns"] == {"Port": "place"}
        assert prev["rows"][0]["cells"][0] == "Genoa"
        assert prev["rows"][0]["entities"] == ["Genova", "", ""]
        assert prev["rows"][0]["entity_ids"] == ["wikidata:Q1449", "", ""]
        assert prev["rows"][2]["entities"] == ["", "", ""]

        # CSV export
        csv_r = client.get(f"/api/projects/{project}/table-series/{sid}/export?format=csv")
        assert csv_r.status_code == 200
        rows = list(csv.DictReader(io.StringIO(csv_r.text)))
        assert list(rows[0].keys()) == [*table_series.ORIGIN, *expected_tail]
        assert rows[0]["Port"] == "Genoa"  # transcription untouched!
        assert rows[0]["Port_entity"] == "Genova"
        assert rows[0]["Port_entity_id"] == "wikidata:Q1449"
        assert rows[1]["Port_entity"] == ""
        assert rows[2]["Port_entity"] == ""  # Livorno exact match NOT auto-confirmed!
        assert rows[3]["Port_entity"] == ""

        # XLSX export
        xlsx_r = client.get(f"/api/projects/{project}/table-series/{sid}/export?format=xlsx")
        wb = openpyxl.load_workbook(io.BytesIO(xlsx_r.content))
        ws = wb["Data"]
        header = [cell.value for cell in next(ws.iter_rows(min_row=1, max_row=1))]
        assert header == [*table_series.ORIGIN, *expected_tail]
        port_ent_idx = header.index("Port_entity")
        port_id_idx = header.index("Port_entity_id")
        data_rows = list(ws.iter_rows(min_row=2, values_only=True))
        assert data_rows[0][port_ent_idx] == "Genova"
        assert data_rows[0][port_id_idx] == "wikidata:Q1449"
        assert data_rows[2][port_ent_idx] is None

        # Parquet export (both columns pa.string())
        pq_tbl = pq.read_table(
            io.BytesIO(
                client.get(
                    f"/api/projects/{project}/table-series/{sid}/export?format=parquet"
                ).content
            )
        )
        assert pq_tbl.column_names == [*table_series.ORIGIN, *expected_tail]
        assert pq_tbl.schema.field("Port_entity").type == pa.string()
        assert pq_tbl.schema.field("Port_entity_id").type == pa.string()
        assert pq_tbl.to_pydict()["Port_entity"] == ["Genova", None, None, None]
        assert pq_tbl.to_pydict()["Port_entity_id"] == ["wikidata:Q1449", None, None, None]

        # Deposit ZIP
        assert client.put(f"/api/projects/{project}/deposit", json=DEPOSIT_META).status_code == 200
        dep = client.get(f"/api/projects/{project}/deposit/package")
        assert dep.status_code == 200, dep.text
        with zipfile.ZipFile(io.BytesIO(dep.content)) as zf:
            files = {n.split("/", 1)[1]: zf.read(n) for n in zf.namelist()}

        assert "entities.csv" in files
        ent_rows = list(csv.DictReader(io.StringIO(files["entities.csv"].decode("utf-8"))))
        assert ent_rows == [
            {
                "entity_id": "wikidata:Q1449",
                "kind": "place",
                "canonical_name": "Genova",
                "authority": "wikidata",
                "external_id": "Q1449",
                "notes": "Ligurian port",
            }
        ]
        datapackage = json.loads(files["datapackage.json"])
        res_names = [r["name"] for r in datapackage["resources"]]
        assert "entities" in res_names
        table_res = next(r for r in datapackage["resources"] if r["name"].startswith("table-01"))
        port_field = next(f for f in table_res["schema"]["fields"] if f["name"] == "Port")
        assert port_field["entityKind"] == "place"
        assert "entities.csv" in files["README.md"].decode("utf-8")

        # Verify SHA256SUMS includes and matches entities.csv.
        sums_lines = dict(
            line.split("  ", 1)[::-1]
            for line in files["SHA256SUMS"].decode("utf-8").strip().splitlines()
        )
        assert "entities.csv" in sums_lines
        assert sums_lines["entities.csv"] == hashlib.sha256(files["entities.csv"]).hexdigest()


def test_entities_enforce_project_auth_and_return_404_for_foreign_resources(
    monkeypatch, project
) -> None:
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    _add_table(project, "a.png", _grid([HEAD, ["Genoa", "Orion", "10"]]))
    with connect() as conn:
        owner_a = conn.execute(
            "INSERT INTO users (username, password_hash, salt, role) "
            "VALUES ('entities_alice', 'h', 's', 'editor')"
        ).lastrowid
        owner_b = conn.execute(
            "INSERT INTO users (username, password_hash, salt, role) "
            "VALUES ('entities_bob', 'h', 's', 'editor')"
        ).lastrowid
        conn.execute("UPDATE projects SET owner_id=? WHERE id=?", (owner_a, project))
        project_b = conn.execute(
            "INSERT INTO projects(name, root_dir, owner_id) VALUES ('B', '/b', ?)", (owner_b,)
        ).lastrowid
    _add_table(int(project_b), "b.png", _grid([HEAD, ["Cork", "Echo", "20"]]))
    token_a, _ = authsvc.create_session(int(owner_a))
    token_b, _ = authsvc.create_session(int(owner_b))
    alice_h = {"Cookie": f"{config.SESSION_COOKIE}={token_a}"}
    bob_h = {"Cookie": f"{config.SESSION_COOKIE}={token_b}"}

    with TestClient(app) as client:
        r_sid_a = client.get(f"/api/projects/{project}/table-series", headers=alice_h)
        assert r_sid_a.status_code == 200, r_sid_a.text
        sid_a = r_sid_a.json()["items"][0]["id"]
        ent_a = client.post(
            f"/api/projects/{project}/entities",
            json={"kind": "place", "canonical_name": "Genova"},
            headers=alice_h,
        )
        assert ent_a.status_code == 201
        ent_a_id = ent_a.json()["id"]

        r_sid_b = client.get(f"/api/projects/{project_b}/table-series", headers=bob_h)
        assert r_sid_b.status_code == 200, r_sid_b.text
        sid_b = r_sid_b.json()["items"][0]["id"]
        # Foreign project access must return 404 (not 403).
        assert client.get(f"/api/projects/{project}/entities", headers=bob_h).status_code == 404
        assert (
            client.post(
                f"/api/projects/{project}/entities",
                json={"kind": "place", "canonical_name": "X"},
                headers=bob_h,
            ).status_code
            == 404
        )
        assert (
            client.patch(
                f"/api/projects/{project}/entities/{ent_a_id}",
                json={"notes": "hijack"},
                headers=bob_h,
            ).status_code
            == 404
        )
        assert (
            client.delete(f"/api/projects/{project}/entities/{ent_a_id}", headers=bob_h).status_code
            == 404
        )
        assert (
            client.get(
                f"/api/projects/{project}/table-series/{sid_a}/entities", headers=bob_h
            ).status_code
            == 404
        )
        # Foreign entity_id passed inside project_b must return 404.
        assert (
            client.patch(
                f"/api/projects/{project_b}/entities/{ent_a_id}",
                json={"notes": "cross"},
                headers=bob_h,
            ).status_code
            == 404
        )
        assert (
            client.put(
                f"/api/projects/{project_b}/table-series/{sid_b}/entities/confirm",
                json={
                    "column_name": "Port",
                    "mention_raw": "Cork",
                    "action": "confirm",
                    "entity_id": ent_a_id,
                },
                headers=bob_h,
            ).status_code
            == 404
        )
