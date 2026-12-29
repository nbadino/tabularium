"""Integration tests for Value Layer API, DB migration v40, exports, deposit, and auth."""

from __future__ import annotations

import csv
import io
import json
import zipfile

import openpyxl
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from app import config, db
from app.adapters import cell_values as cellvaluestore
from app.db import connect
from app.main import app
from app.services import auth as authsvc
from app.services import table_series
from fastapi.testclient import TestClient

HEAD = ["Port", "Tons", "Freight", "Weight", "Sailed"]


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
        return conn.execute("INSERT INTO projects(name, root_dir) VALUES ('VL', '/vl')").lastrowid


def _add_table(
    pid: int,
    name: str,
    grid: dict,
    *,
    issue_date: str | None = "1912-01-10",
    confirmed: int = 1,
) -> tuple[int, int]:
    with connect() as conn:
        page = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, issue_date, width, height, status) "
            "VALUES (?, ?, ?, ?, 100, 200, 'new')",
            (pid, name, f"/vl/{pid}/{name}", issue_date),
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
    return r.json()["items"][0]["id"]


def test_migration_v40_creates_cell_values(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "mig40.db")
    db.init_db()
    with connect() as conn:
        conn.execute("DROP TABLE cell_values")
        conn.execute("UPDATE meta SET value='39' WHERE key='schema_version'")
        conn.commit()

    db.init_db()
    with connect() as conn:
        ver = conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()["value"]
        assert ver == db.SCHEMA_VERSION
        tables = {
            row["name"] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert "cell_values" in tables
        cols = {row["name"] for row in conn.execute("PRAGMA table_info(cell_values)")}
        assert {
            "block_id",
            "r",
            "c",
            "value",
            "text_at_decision",
            "user_id",
            "decided_at",
        } <= cols


def test_no_rules_preserves_exact_preview_and_export_shapes(project):
    _add_table(
        project, "a.png", _grid([HEAD, ["Havre", "1,200", "£1 2s. 6d.", "3 cwt.", "3 Jan."]])
    )
    with TestClient(app) as client:
        sid = _series_id(client, project)
        prev = client.get(f"/api/projects/{project}/table-series/{sid}").json()
        assert set(prev.keys()) == {"columns", "rows"}
        assert "values" not in prev["rows"][0]
        assert "rules" not in prev["rows"][0]

        csv_r = client.get(f"/api/projects/{project}/table-series/{sid}/export?format=csv")
        header = next(csv.reader(io.StringIO(csv_r.text)))
        assert header == [*table_series.ORIGIN, *HEAD]

        pq_r = client.get(f"/api/projects/{project}/table-series/{sid}/export?format=parquet")
        tbl = pq.read_table(io.BytesIO(pq_r.content))
        assert tbl.column_names == [*table_series.ORIGIN, *HEAD]
        assert tbl.schema.field("Tons").type == pa.string()


def test_rules_manual_overrides_and_typed_exports(project):
    # Include a phantom column at index 1 to ensure manual overrides map to physical (r, c).
    grid = {
        "rows": 7,
        "cols": 6,
        "phantom_cols": [1],
        "header_rows": 1,
        "cells": [
            {"r": 0, "c": 0, "text": "Port"},
            {"r": 0, "c": 2, "text": "Tons"},
            {"r": 0, "c": 3, "text": "Freight"},
            {"r": 0, "c": 4, "text": "Weight"},
            {"r": 0, "c": 5, "text": "Sailed"},
            {"r": 1, "c": 0, "text": "Havre"},
            {"r": 1, "c": 1, "text": "PHANTOM"},
            {"r": 1, "c": 2, "text": "1,200"},
            {"r": 1, "c": 3, "text": "£1 2s. 6d."},
            {"r": 1, "c": 4, "text": "3 cwt. 2 qrs. 14 lbs."},
            {"r": 1, "c": 5, "text": "3 Jan."},
            {"r": 2, "c": 0, "text": "Genoa"},
            {"r": 2, "c": 2, "text": "do."},
            {"r": 2, "c": 3, "text": "2s. 6d."},
            {"r": 2, "c": 4, "text": "14 lbs."},
            {"r": 2, "c": 5, "text": "Jan. 4th, 1912"},
            {"r": 3, "c": 0, "text": "Bremen"},
            {"r": 3, "c": 2, "text": "—"},
            {"r": 3, "c": 3, "text": "6d."},
            {"r": 3, "c": 4, "text": "2 tons"},
            {"r": 3, "c": 5, "text": "30 Feb. 1912"},
            {"r": 4, "c": 0, "text": "Lisbon"},
            {"r": 4, "c": 2, "text": "l5O"},
            {"r": 4, "c": 3, "text": "—"},
            {"r": 4, "c": 4, "text": "12½"},
            {"r": 4, "c": 5, "text": "1912-01-05"},
            {"r": 5, "c": 0, "text": "Cadiz"},
            {"r": 5, "c": 2, "text": "12½"},
            {"r": 5, "c": 3, "text": "£2"},
            {"r": 5, "c": 4, "text": "1 cwt."},
            {"r": 5, "c": 5, "text": "6/1/1912"},
            {"r": 6, "c": 0, "text": "Marseille"},
            {"r": 6, "c": 2, "text": "900"},
            {"r": 6, "c": 3, "text": "£3"},
            {"r": 6, "c": 4, "text": "2 cwt."},
            {"r": 6, "c": 5, "text": "7 Jan."},
        ],
    }
    _, block_id = _add_table(project, "a.png", grid, issue_date="1912-01-10")

    with TestClient(app) as client:
        sid = _series_id(client, project)
        vr_url = f"/api/projects/{project}/table-series/{sid}/value-rules"

        # Invalid unit returns 400 with registered error code.
        bad = client.put(
            vr_url,
            json={"rules": {"Weight": {"type": "quantity", "unit": "bushels"}}},
        )
        assert bad.status_code == 400
        assert bad.json()["code"] == "value_rule_invalid_unit"

        # Initial GET proposes types without applying them.
        initial = client.get(vr_url).json()
        assert initial["rules"] == {}
        assert initial["suggestions"]["Tons"] == "number"
        assert initial["suggestions"]["Freight"] == "money"
        assert initial["suggestions"]["Weight"] == "quantity"
        assert initial["suggestions"]["Sailed"] == "date"

        rules_payload = {
            "Tons": {"type": "number", "nil_meaning": "missing", "ditto": True},
            "Freight": {"type": "money", "nil_meaning": "zero", "unit": "gbp"},
            "Weight": {"type": "quantity", "nil_meaning": "missing", "unit": "cwt"},
            "Sailed": {"type": "date", "date_year_source": "issue_date"},
        }
        saved = client.put(vr_url, json={"rules": rules_payload})
        assert saved.status_code == 200, saved.text
        data = saved.json()
        assert data["unread_total"] == 2
        assert {g["text"] for g in data["unread"]} == {"l5O", "30 Feb. 1912"}

        # Check physical coordinate of "l5O" accounts for phantom column at index 1 -> c=2.
        l5o_group = next(g for g in data["unread"] if g["text"] == "l5O")
        assert l5o_group["samples"][0]["r"] == 4
        assert l5o_group["samples"][0]["c"] == 2

        # Save manual override for "l5O".
        cv_url = f"/api/projects/{project}/blocks/{block_id}/cell-values"
        put_cv = client.put(
            cv_url, json={"r": 4, "c": 2, "value": "150", "text_at_decision": "l5O"}
        )
        assert put_cv.status_code == 200, put_cv.text

        # Preview includes derived columns and manual value.
        prev = client.get(f"/api/projects/{project}/table-series/{sid}").json()
        assert prev["value_columns"] == ["Tons", "Freight", "Weight", "Sailed"]
        assert prev["rows"][0]["values"] == ["", "1200", "1.125", "3.625", "1912-01-03"]
        assert prev["rows"][0]["rules"] == [
            "",
            "number",
            "unit: gbp",
            "unit: cwt",
            "date: issue_date",
        ]
        assert prev["rows"][1]["values"][1] == "1200"
        assert prev["rows"][1]["rules"][1] == "ditto: row 2"
        assert prev["rows"][3]["values"][1] == "150"
        assert prev["rows"][3]["rules"][1] == "manual"

        # CSV export: inline _value / _rule columns with exact decimals.
        csv_r = client.get(f"/api/projects/{project}/table-series/{sid}/export?format=csv")
        rows_csv = list(csv.DictReader(io.StringIO(csv_r.text)))
        assert "Tons_value" in rows_csv[0] and "Tons_rule" in rows_csv[0]
        assert rows_csv[0]["Freight_value"] == "1.125"
        assert rows_csv[0]["Weight_value"] == "3.625"
        assert rows_csv[0]["Sailed_value"] == "1912-01-03"
        assert rows_csv[0]["Sailed_rule"] == "date: issue_date"
        assert rows_csv[2]["Tons_value"] == ""
        assert rows_csv[2]["Tons_rule"] == "nil: missing"
        assert rows_csv[3]["Tons_value"] == "150"
        assert rows_csv[3]["Tons_rule"] == "manual"

        # XLSX export: default includes _rule; include_rules=false omits _rule but keeps _value.
        xlsx_default = openpyxl.load_workbook(
            io.BytesIO(
                client.get(f"/api/projects/{project}/table-series/{sid}/export?format=xlsx").content
            )
        ).active
        hdr_default = [c.value for c in next(xlsx_default.iter_rows(min_row=1, max_row=1))]
        assert "Tons_value" in hdr_default and "Tons_rule" in hdr_default
        row1 = list(next(xlsx_default.iter_rows(min_row=2, max_row=2)))
        assert row1[hdr_default.index("Tons")].data_type == "s"
        assert row1[hdr_default.index("Tons_value")].value == 1200.0
        assert row1[hdr_default.index("Freight_value")].value == 1.125

        xlsx_norules = openpyxl.load_workbook(
            io.BytesIO(
                client.get(
                    f"/api/projects/{project}/table-series/{sid}/export?format=xlsx&include_rules=false"
                ).content
            )
        ).active
        hdr_norules = [c.value for c in next(xlsx_norules.iter_rows(min_row=1, max_row=1))]
        assert "Tons_value" in hdr_norules and "Tons_rule" not in hdr_norules

        # Parquet export: float64 for numeric/money/quantity _value, string for date & _rule.
        pq_tbl = pq.read_table(
            io.BytesIO(
                client.get(
                    f"/api/projects/{project}/table-series/{sid}/export?format=parquet"
                ).content
            )
        )
        assert pq_tbl.schema.field("Tons_value").type == pa.float64()
        assert pq_tbl.schema.field("Freight_value").type == pa.float64()
        assert pq_tbl.schema.field("Weight_value").type == pa.float64()
        assert pq_tbl.schema.field("Sailed_value").type == pa.string()
        assert pq_tbl.schema.field("Tons_rule").type == pa.string()
        pq_dict = pq_tbl.to_pydict()
        assert pq_dict["Tons_value"] == [1200.0, 1200.0, None, 150.0, 12.5, 900.0]
        assert pq_dict["Sailed_value"][2] is None

        # Deposit integration: datapackage.json metadata + typed Parquet + CSV + README.
        deposit_meta = {
            "title": "Shipping VL",
            "version": "1.0",
            "creators": [{"name": "Rossi, Ada"}],
            "columns": {},
        }
        assert client.put(f"/api/projects/{project}/deposit", json=deposit_meta).status_code == 200
        dep_r = client.get(f"/api/projects/{project}/deposit/package?verified_only=false")
        assert dep_r.status_code == 200, dep_r.text
        zf = zipfile.ZipFile(io.BytesIO(dep_r.content))
        files = {name.split("/", 1)[1]: zf.read(name) for name in zf.namelist()}
        dp = json.loads(files["datapackage.json"])
        tbl_res = next(r for r in dp["resources"] if r["name"].startswith("table-01"))
        fields_by_name = {f["name"]: f for f in tbl_res["schema"]["fields"]}
        assert fields_by_name["Tons_value"]["type"] == "number"
        assert fields_by_name["Tons_value"]["valueRule"]["nil_meaning"] == "missing"
        assert fields_by_name["Freight_value"]["unit"] == "gbp"
        assert fields_by_name["Sailed_value"]["type"] == "date"
        assert "Tons_rule" in fields_by_name
        assert "<column>_value" in files["README.md"].decode()
        dep_pq = pq.read_table(io.BytesIO(files[tbl_res["path"].replace(".csv", ".parquet")]))
        assert dep_pq.schema.field("Tons_value").type == pa.float64()
        assert dep_pq.to_pydict()["Tons_value"] == [1200.0, 1200.0, None, 150.0, 12.5, 900.0]

        # Editing the cell text leaves the manual value stored but no longer applied.
        edited_grid = json.loads(json.dumps(grid))
        for cell in edited_grid["cells"]:
            if cell["r"] == 4 and cell["c"] == 2:
                cell["text"] = "15O"
        put_tbl = client.put(f"/api/blocks/{block_id}/table", json=edited_grid)
        assert put_tbl.status_code == 200, put_tbl.text
        assert cellvaluestore.get_for_block(block_id)[(4, 2)]["value"] == "150"
        after = client.get(vr_url).json()
        assert {g["text"] for g in after["unread"]} == {"15O", "30 Feb. 1912"}

        # Undoing the edit brings the manual value back.
        for cell in edited_grid["cells"]:
            if cell["r"] == 4 and cell["c"] == 2:
                cell["text"] = "l5O"
        assert client.put(f"/api/blocks/{block_id}/table", json=edited_grid).status_code == 200
        undone = client.get(f"/api/projects/{project}/table-series/{sid}").json()
        assert undone["rows"][3]["rules"][1] == "manual"

        # Clearing rules removes settings_json.value_rules and restores original export shape.
        cleared = client.put(vr_url, json={"rules": {}})
        assert cleared.status_code == 200
        assert cleared.json()["rules"] == {}
        restored_prev = client.get(f"/api/projects/{project}/table-series/{sid}").json()
        assert set(restored_prev.keys()) == {"columns", "rows"}


def test_delete_manual_value_endpoint(project):
    _, block_id = _add_table(
        project, "a.png", _grid([HEAD, ["Havre", "l5O", "£1", "1 cwt.", "3 Jan."]])
    )
    with TestClient(app) as client:
        cv_url = f"/api/projects/{project}/blocks/{block_id}/cell-values"
        assert client.put(cv_url, json={"r": 1, "c": 1, "value": "150"}).status_code == 200
        assert len(cellvaluestore.get_for_block(block_id)) == 1
        d = client.delete(cv_url, params={"r": 1, "c": 1})
        assert d.status_code == 200 and d.json()["deleted"] is True
        assert cellvaluestore.get_for_block(block_id) == {}


def test_value_layer_enforces_project_auth_and_returns_404_for_foreign_project(
    monkeypatch, project
):
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    _, block_a = _add_table(
        project, "a.png", _grid([HEAD, ["Havre", "10", "£1", "1 cwt.", "3 Jan."]])
    )
    with connect() as conn:
        owner_a = conn.execute(
            "INSERT INTO users (username, password_hash, salt, role) VALUES ('values_alice', 'h', 's', 'editor')"
        ).lastrowid
        owner_b = conn.execute(
            "INSERT INTO users (username, password_hash, salt, role) VALUES ('values_bob', 'h', 's', 'editor')"
        ).lastrowid
        conn.execute("UPDATE projects SET owner_id=? WHERE id=?", (owner_a, project))
        project_b = conn.execute(
            "INSERT INTO projects(name, root_dir, owner_id) VALUES ('B', '/b', ?)",
            (owner_b,),
        ).lastrowid

    alice, _ = authsvc.create_session(int(owner_a))
    bob, _ = authsvc.create_session(int(owner_b))
    alice_h = {"Cookie": f"{config.SESSION_COOKIE}={alice}"}
    bob_h = {"Cookie": f"{config.SESSION_COOKIE}={bob}"}
    with TestClient(app) as client:
        r_sid = client.get(f"/api/projects/{project}/table-series", headers=alice_h)
        assert r_sid.status_code == 200, r_sid.text
        sid = r_sid.json()["items"][0]["id"]

        assert (
            client.get(
                f"/api/projects/{project}/table-series/{sid}/value-rules", headers=bob_h
            ).status_code
            == 404
        )
        assert (
            client.put(
                f"/api/projects/{project}/table-series/{sid}/value-rules",
                json={"rules": {"Tons": {"type": "number"}}},
                headers=bob_h,
            ).status_code
            == 404
        )
        # Bob owns project_b, but block_a belongs to project A -> 404!
        assert (
            client.put(
                f"/api/projects/{project_b}/blocks/{block_a}/cell-values",
                json={"r": 1, "c": 1, "value": "999"},
                headers=bob_h,
            ).status_code
            == 404
        )
        assert (
            client.delete(
                f"/api/projects/{project_b}/blocks/{block_a}/cell-values",
                params={"r": 1, "c": 1},
                headers=bob_h,
            ).status_code
            == 404
        )


def test_manual_override_numeric_validation_and_rowspan_dedup(project):
    grid = {
        "rows": 3,
        "cols": 2,
        "header_rows": 1,
        "cells": [
            {"r": 0, "c": 0, "text": "Tons"},
            {"r": 0, "c": 1, "text": "Freight"},
            {"r": 1, "c": 0, "rowspan": 2, "text": "l5O"},
            {"r": 1, "c": 1, "text": "bad"},
            {"r": 2, "c": 1, "text": "£2"},
        ],
    }
    _, block_id = _add_table(project, "span.png", grid)
    with TestClient(app) as client:
        sid = _series_id(client, project)
        vr_url = f"/api/projects/{project}/table-series/{sid}/value-rules"
        saved = client.put(
            vr_url,
            json={
                "rules": {
                    "Tons": {"type": "number"},
                    "Freight": {"type": "money", "unit": "gbp"},
                }
            },
        )
        assert saved.status_code == 200, saved.text
        # Rowspan cell (1, 0) appears in 2 data rows but must be counted once.
        l5o = next(g for g in saved.json()["unread"] if g["text"] == "l5O")
        assert l5o["count"] == 1
        assert len(l5o["samples"]) == 1
        assert saved.json()["unread_total"] == 2

        cv_url = f"/api/projects/{project}/blocks/{block_id}/cell-values"
        bad = client.put(
            cv_url,
            json={"r": 1, "c": 0, "value": "not-a-number", "text_at_decision": "l5O"},
        )
        assert bad.status_code == 422
        assert bad.json()["code"] == "value_manual_not_numeric"

        ok_frac = client.put(
            cv_url,
            json={"r": 1, "c": 0, "value": "12 1/2", "text_at_decision": "l5O"},
        )
        assert ok_frac.status_code == 200, ok_frac.text
        ok_money = client.put(
            cv_url,
            json={"r": 1, "c": 1, "value": "£1 2s. 6d.", "text_at_decision": "bad"},
        )
        assert ok_money.status_code == 200, ok_money.text

        pq_tbl = pq.read_table(
            io.BytesIO(
                client.get(
                    f"/api/projects/{project}/table-series/{sid}/export?format=parquet"
                ).content
            )
        )
        assert pq_tbl.to_pydict()["Tons_value"] == [12.5, 12.5]
        assert pq_tbl.to_pydict()["Freight_value"] == [1.125, 2.0]
