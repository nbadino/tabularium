"""Arithmetic checks: the table's sums point to the cells to look at."""

from __future__ import annotations

from fractions import Fraction

from app.main import app
from app.services.table_checks import check_grid, number
from fastapi.testclient import TestClient


def _grid(rows: list[list[str]]) -> dict:
    return {
        "rows": len(rows),
        "cols": len(rows[0]),
        "cells": [
            {"r": r, "c": c, "text": t} for r, row in enumerate(rows) for c, t in enumerate(row)
        ],
    }


COUNTRIES = [
    ["COUNTRIES", "Merchandise.", "Treasure.", "Total."],
    ["Austria", "34,356", "1,036", "35,392"],
    ["France", "250,123", "8,280", "258,403"],
    ["Total", "284,479", "9,316", "293,795"],
]


def test_a_correct_table_balances_everywhere():
    out = check_grid(_grid(COUNTRIES))
    assert (out["passed"], out["failed"], out["suspects"]) == (6, 0, [])


def test_stacked_fractions_read_like_typed_ones():
    assert number("13¹²⁄₂₀") == number("13 12/20") == Fraction(68, 5)
    assert number("125,419⁹⁄₂₀") == Fraction(125419) + Fraction(9, 20)
    assert number("8⅛") == Fraction(65, 8)


def test_one_misread_digit_is_pinpointed():
    rows = [r[:] for r in COUNTRIES]
    rows[2][3] = "258,493"  # 4 letto come 9
    out = check_grid(_grid(rows))
    assert out["failed"] == 2  # the France row and the Total column
    assert out["suspects"] == [[2, 3]]


def test_an_unreadable_number_is_the_suspect():
    rows = [r[:] for r in COUNTRIES]
    rows[1][1] = "34,3S6"
    assert check_grid(_grid(rows))["suspects"] == [[1, 1]]


def test_a_header_shifted_by_one_column_raises_no_alarm():
    """With the header shifted the triple adds up on no row: it is a wrong structure, not thirty
    errors to report."""
    rows = [r[:] for r in COUNTRIES]
    rows[0] = ["Merchandise.", "Treasure.", "Total.", ""]
    out = check_grid(_grid(rows))
    assert all(c["total"][1] != 2 or c["cells"][0][1] != 0 for c in out["checks"])
    assert out["suspects"] == []


def test_a_long_failing_column_flags_its_total_not_every_row():
    """A column of twelve entries that does not add up, without a single digit that fixes it:
    the total is reported, not twelve cells. The column next to it adds up and proves that
    the "Total" row sums the entries above."""
    items = [[f"Item {i}", str(100 + i), str(200 + i)] for i in range(12)]
    items[3][2] = "271"  # 203 → 271: two digits, no single culprit
    total = ["Total", str(sum(100 + i for i in range(12))), str(sum(200 + i for i in range(12)))]
    out = check_grid(_grid([["ARTICLES", "1910-11.", "1911-12."], *items, total]))
    assert (out["passed"], out["failed"]) == (1, 1)
    assert out["suspects"] == [[13, 2]]


def test_a_confirmed_misprint_stops_counting_until_its_numbers_change():
    """The 1913 print gets a sum wrong (Jeddah: 62,031 printed, 62,081 in the totals). Once the
    misprint is confirmed on the scan, the transcription stays as printed and the sum no longer
    counts as an error; if someone then touches one of its numbers, it has to be checked again."""
    rows = [r[:] for r in COUNTRIES]
    rows[2][3] = "258,493"
    grid = _grid(rows)
    first = check_grid(grid)
    row_check = next(c for c in first["checks"] if not c["ok"] and c["kind"] == "row")
    assert row_check["key"] == "row:258,493=250,123+8,280"

    acknowledged = check_grid({**grid, "misprints": [row_check["key"]]})
    assert (acknowledged["failed"], acknowledged["misprints"]) == (1, 1)
    assert (
        next(c for c in acknowledged["checks"] if c["key"] == row_check["key"])["misprint"] is True
    )

    rows[2][1] = "250,124"
    edited = check_grid({**_grid(rows), "misprints": [row_check["key"]]})
    assert edited["misprints"] == 0


def test_quantities_in_another_unit_are_converted_into_the_total():
    """Calcutta p. 6: flour is in pounds inside a total in hundredweight (112 lbs = 1 cwt), and
    the ditto mark of "Other sorts" under the flour goes back to Cwt. — the totals say so.
    Without the conversion five correct sums came out wrong."""
    rows = [
        ["ARTICLES.", "", "5—QUANTITIES.", "", "", "", "", "5a—VALUE."],
        ["", "", "1908-09", "1909-10", "1910-11", "1911-12", "1912-13", "1908-09"],
        ["C.—GRAIN—", "", "", "", "", "", "", ""],
        ["1. Barley", "Cwt.", "1,348", "2,026½", "4,050¼", "3,651", "17,468", "421"],
        ["2. Wheat", "„", "13,801", "11,510½", "11,237", "14,934½", "13,376", "7,929"],
        [
            "3. „ flour",
            "Lbs.",
            "13,045,690",
            "12,405,344",
            "11,252,067",
            "14,783,524",
            "25,588,640",
            "72,939",
        ],
        ["4. Other sorts", "„", "5,422½", "4,576", "5,296½", "15,981", "10,083", "2,219"],
        ["Total, Grain", "Cwt.", "137,051", "128,875", "121,049", "166,562", "269,397", "83,508"],
    ]
    out = check_grid(_grid(rows))
    assert (out["passed"], out["failed"]) == (6, 0)
    # the value in pounds sterling is not converted: there the flour counts as it is
    value = next(c for c in out["checks"] if c["total"] == [7, 7])
    assert value["cells"] == [[3, 7], [4, 7], [5, 7], [6, 7]]


def test_endpoint_checks_a_grid_without_saving_it():
    rows = [r[:] for r in COUNTRIES]
    rows[2][3] = "258,493"
    with TestClient(app) as client:
        r = client.post("/api/tables/checks", json={**_grid(rows), "phantom_cols": []})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["suspects"] == [[2, 3]]
    wrong = next(c for c in body["checks"] if not c["ok"] and c["total"] == [2, 3])
    assert (wrong["kind"], wrong["cells"]) == ("row", [[2, 1], [2, 2]])


def test_page_list_counts_failing_sums_and_follows_the_fix(tmp_path):
    """The list of pages knows which pages have wrong sums; once the digit is corrected, the
    count drops to zero (the cached outcome follows the content)."""
    from PIL import Image

    archive = tmp_path / "archive"
    archive.mkdir()
    Image.new("RGB", (800, 1000), (200, 200, 200)).save(archive / "p01.png")
    rows = [r[:] for r in COUNTRIES]
    rows[2][3] = "258,493"
    with TestClient(app) as client:
        pid = client.post("/api/projects", json={"name": "S", "archive_dir": str(archive)}).json()[
            "id"
        ]
        client.post(f"/api/projects/{pid}/scan")
        page = client.get(f"/api/projects/{pid}/pages").json()["items"][0]["id"]
        client.put(
            f"/api/pages/{page}/annotations",
            json={
                "items": [
                    {
                        "label": "Table",
                        "kind": "rect",
                        "points": [[10, 10], [700, 900]],
                        "content": "",
                        "order_idx": 1,
                    }
                ]
            },
        )
        block = client.get(f"/api/pages/{page}/annotations").json()["items"][0]["id"]

        assert (
            client.put(
                f"/api/blocks/{block}/table", json={**_grid(rows), "phantom_cols": []}
            ).status_code
            == 200
        )
        sums = client.get(f"/api/projects/{pid}/sum-failures").json()["pages"]
        # three sums along the rows (Merchandise + Treasure = Total) and three along the columns
        # (the entries that add up to the "Total" row)
        assert sums == {str(page): {"checks": 6, "failed": 2, "rows": 3, "cols": 3}}

        # Confirmed misprints: saved with the grid, they leave the count.
        keys = [c["key"] for c in check_grid(_grid(rows))["checks"] if not c["ok"]]
        assert (
            client.put(
                f"/api/blocks/{block}/table",
                json={**_grid(rows), "phantom_cols": [], "misprints": keys},
            ).status_code
            == 200
        )
        assert client.get(f"/api/blocks/{block}/table").json()["grid"]["misprints"] == keys
        sums = client.get(f"/api/projects/{pid}/sum-failures").json()["pages"]
        assert sums[str(page)]["failed"] == 0

        rows[2][3] = "258,403"
        client.put(f"/api/blocks/{block}/table", json={**_grid(rows), "phantom_cols": []})
        sums = client.get(f"/api/projects/{pid}/sum-failures").json()["pages"]
        assert sums == {str(page): {"checks": 6, "failed": 0, "rows": 3, "cols": 3}}


def test_a_cell_holding_only_a_fraction_is_a_number():
    """`⁹⁄₂₀` or `9/20` alone was read as "not a number", so every sum through that
    cell failed and the cell was flagged as unreadable."""
    from fractions import Fraction

    from app.services import table_checks

    assert table_checks.number("⁹⁄₂₀") == Fraction(9, 20)
    assert table_checks.number("9/20") == Fraction(9, 20)
    assert table_checks.number("9/0") is None


def test_sum_results_survive_a_restart_without_recomputing(tmp_path, monkeypatch):
    """After a restart the results are read back from disk: recomputing them
    all kept the server busy for seconds on the first Studio opening."""
    from app.api import pages as pages_api
    from PIL import Image

    archive = tmp_path / "archive"
    archive.mkdir()
    Image.new("RGB", (800, 1000), (200, 200, 200)).save(archive / "p01.png")
    rows = [r[:] for r in COUNTRIES]
    rows[2][3] = "258,493"
    with TestClient(app) as client:
        pid = client.post("/api/projects", json={"name": "R", "archive_dir": str(archive)}).json()[
            "id"
        ]
        client.post(f"/api/projects/{pid}/scan")
        page = client.get(f"/api/projects/{pid}/pages").json()["items"][0]["id"]
        client.put(
            f"/api/pages/{page}/annotations",
            json={
                "items": [
                    {
                        "label": "Table",
                        "kind": "rect",
                        "points": [[10, 10], [700, 900]],
                        "content": "",
                        "order_idx": 1,
                    }
                ]
            },
        )
        block = client.get(f"/api/pages/{page}/annotations").json()["items"][0]["id"]
        client.put(f"/api/blocks/{block}/table", json={**_grid(rows), "phantom_cols": []})
        first = client.get(f"/api/projects/{pid}/sum-failures").json()["pages"]
        assert first[str(page)]["failed"] == 2
        assert pages_api._sums_file().exists()

        # "Restart": empty memory, and no recomputation allowed.
        monkeypatch.setattr(pages_api, "_SUMS_CACHE", {})
        monkeypatch.setitem(pages_api._SUMS_STATE, "loaded", False)

        def no_recompute(_grid):
            raise AssertionError("recomputed instead of read back from disk")

        monkeypatch.setattr(pages_api.table_checks, "check_grid", no_recompute)
        assert client.get(f"/api/projects/{pid}/sum-failures").json()["pages"] == first


def _articles_60x15_grid(with_ditto: bool = True) -> dict:
    """Build a 60x15 ARTICLES table with 4 sections, 5 quantity columns, and 8 plain columns."""
    rows = [
        [
            "ARTICLES.",
            "",
            "5—QUANTITIES.",
            "",
            "",
            "",
            "",
            "5a—VALUE.",
            "",
            "",
            "",
            "",
            "5b—OTHER.",
            "",
            "",
        ],
        [
            "",
            "",
            "1908-09",
            "1909-10",
            "1910-11",
            "1911-12",
            "1912-13",
            "1908-09",
            "1909-10",
            "1910-11",
            "1911-12",
            "1912-13",
            "A",
            "B",
            "C",
        ],
    ]
    for sec in range(4):
        rows.append([f"{chr(65 + sec)}.—SECTION {sec}—"] + [""] * 14)
        q_sums = [0] * 5
        v_sums = [0] * 8
        for i in range(12):
            if with_ditto and i in (2, 5, 8, 11):
                unit = "„"
            elif with_ditto and i in (1, 4, 7, 10):
                unit = "Lbs."
            else:
                unit = "Cwt."
            q_vals = [100 + sec * 10 + i + c for c in range(5)]
            v_vals = [500 + sec * 20 + i + c for c in range(8)]
            q_row = [str(v * 112) for v in q_vals] if unit == "Lbs." else [f"{v:,}" for v in q_vals]
            for c in range(5):
                q_sums[c] += q_vals[c]
            for c in range(8):
                v_sums[c] += v_vals[c]
            rows.append([f"{i + 1}. Item {sec}-{i}", unit, *q_row, *[f"{v:,}" for v in v_vals]])
        rows.append(
            [
                f"Total, Section {sec}",
                "Cwt.",
                *[f"{v:,}" for v in q_sums],
                *[f"{v:,}" for v in v_sums],
            ]
        )
    while len(rows) < 60:
        rows.append(["Note"] + [""] * 14)
    return {
        "rows": len(rows),
        "cols": len(rows[0]),
        "header_rows": 2,
        "cells": [
            {"r": r, "c": c, "text": t} for r, row in enumerate(rows) for c, t in enumerate(row)
        ],
    }


def test_articles_60x15_with_and_without_ditto_checks_all_columns():
    """A 60x15 ARTICLES table with ditto-unit ambiguities and without them checks all 52 section totals."""
    out_ditto = check_grid(_articles_60x15_grid(with_ditto=True))
    out_plain = check_grid(_articles_60x15_grid(with_ditto=False))

    assert (out_ditto["passed"], out_ditto["failed"], out_ditto["suspects"]) == (52, 0, [])
    assert (out_plain["passed"], out_plain["failed"], out_plain["suspects"]) == (52, 0, [])
    # Structural check: same cells and totals are checked in both tables
    assert [(c["kind"], c["cells"], c["total"], c["ok"]) for c in out_ditto["checks"]] == [
        (c["kind"], c["cells"], c["total"], c["ok"]) for c in out_plain["checks"]
    ]


def test_check_grid_parses_each_cell_at_most_once_and_builds_dense_once(monkeypatch):
    """Cell parsing and dense matrix construction stay bounded to a single pass per check_grid call."""
    from app.services import table_checks

    grid = _articles_60x15_grid(with_ditto=True)
    orig_number = table_checks.number
    orig_dense = table_checks.dense
    number_calls = 0
    dense_calls = 0

    def counted_number(text):
        nonlocal number_calls
        number_calls += 1
        return orig_number(text)

    def counted_dense(g):
        nonlocal dense_calls
        dense_calls += 1
        return orig_dense(g)

    monkeypatch.setattr(table_checks, "number", counted_number)
    monkeypatch.setattr(table_checks, "dense", counted_dense)

    out = table_checks.check_grid(grid)
    assert (out["passed"], out["failed"]) == (52, 0)
    assert dense_calls == 1
    assert number_calls <= grid["rows"] * grid["cols"]


def test_empty_and_spanned_grids_handle_edge_cases():
    """Empty grids return empty results without error, and spanned cells (None) are excluded from addends."""
    empty_expected = {"checks": [], "passed": 0, "failed": 0, "misprints": 0, "suspects": []}
    assert check_grid({"rows": 0, "cols": 0, "cells": []}) == empty_expected
    assert check_grid({"rows": 3, "cols": 0, "cells": []}) == empty_expected
    assert check_grid({"rows": 0, "cols": 4, "cells": []}) == empty_expected

    # Spanned cell at (2, 1) is omitted (None in dense matrix), while (2, 2) is numeric so row 2
    # enters the candidate members list and column 1 must still exclude (2, 1) from its addends.
    spanned_grid = {
        "rows": 5,
        "cols": 3,
        "header_rows": 1,
        "cells": [
            {"r": 0, "c": 0, "text": "ARTICLES"},
            {"r": 0, "c": 1, "text": "1910-11"},
            {"r": 0, "c": 2, "text": "1911-12"},
            {"r": 1, "c": 0, "text": "Item A"},
            {"r": 1, "c": 1, "text": "100"},
            {"r": 1, "c": 2, "text": "10"},
            {"r": 2, "c": 0, "text": "Item B"},
            # (2, 1) intentionally omitted (covered by span -> None in dense matrix)
            {"r": 2, "c": 2, "text": "20"},
            {"r": 3, "c": 0, "text": "Item C"},
            {"r": 3, "c": 1, "text": "50"},
            {"r": 3, "c": 2, "text": "30"},
            {"r": 4, "c": 0, "text": "Total"},
            {"r": 4, "c": 1, "text": "150"},
            {"r": 4, "c": 2, "text": "60"},
        ],
    }
    out = check_grid(spanned_grid)
    assert (out["passed"], out["failed"]) == (2, 0)
    col1 = next(c for c in out["checks"] if c["total"] == [4, 1])
    col2 = next(c for c in out["checks"] if c["total"] == [4, 2])
    assert col1["cells"] == [[1, 1], [3, 1]]
    assert col2["cells"] == [[1, 2], [2, 2], [3, 2]]


def test_all_table_write_sites_populate_grid_hash():
    """All four SQL write sites write matching `grid_hash` alongside `grid_json`."""
    import json

    from app import db
    from app.adapters import annotations as annotationstore
    from app.adapters import blocks as blockstore
    from app.adapters import pages as pagestore

    db.init_db()
    with db.connect() as conn:
        pid = conn.execute("INSERT INTO projects(name, root_dir) VALUES ('H', '/h')").lastrowid
        page_id = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height) VALUES (?, 'p.png', '/h/p.png', 100, 100)",
            (pid,),
        ).lastrowid
        b1 = conn.execute(
            "INSERT INTO blocks(page_id, label, points, content) VALUES (?, 'Table', '[]', '')",
            (page_id,),
        ).lastrowid
        b2 = conn.execute(
            "INSERT INTO blocks(page_id, label, points, content) VALUES (?, 'Table', '[]', '')",
            (page_id,),
        ).lastrowid
        b3 = conn.execute(
            "INSERT INTO blocks(page_id, label, points, content) VALUES (?, 'Table', '[]', '')",
            (page_id,),
        ).lastrowid
        b3_row = dict(conn.execute("SELECT * FROM blocks WHERE id=?", (b3,)).fetchone())
        conn.execute("DELETE FROM blocks WHERE id=?", (b3,))

    g1 = _grid(COUNTRIES)
    rows_bad = [r[:] for r in COUNTRIES]
    rows_bad[2][3] = "258,493"
    g2 = _grid(rows_bad)

    # 1. blockstore.PageWriter.upsert_grid (insert + conflict update)
    with blockstore.writing() as writer:
        writer.upsert_grid(b1, g1)
    with db.connect() as conn:
        row = conn.execute(
            "SELECT grid_json, grid_hash FROM tables WHERE block_id=?", (b1,)
        ).fetchone()
        assert row["grid_hash"] == pagestore.grid_hash(row["grid_json"])

    with blockstore.writing() as writer:
        writer.upsert_grid(b1, g2)
    with db.connect() as conn:
        row = conn.execute(
            "SELECT grid_json, grid_hash FROM tables WHERE block_id=?", (b1,)
        ).fetchone()
        assert row["grid_hash"] == pagestore.grid_hash(row["grid_json"])

    # 2. pagestore.set_table_grid
    raw_g1 = json.dumps(g1)
    with db.connect() as conn:
        pagestore.set_table_grid(b1, raw_g1, conn)
        row = conn.execute(
            "SELECT grid_json, grid_hash FROM tables WHERE block_id=?", (b1,)
        ).fetchone()
        assert row["grid_hash"] == pagestore.grid_hash(raw_g1)

    # 3. annotationstore.AnnotationWriter.upsert_table (insert + conflict update)
    with annotationstore.writing() as writer:
        writer.upsert_table(b2, g1)
    with db.connect() as conn:
        row = conn.execute(
            "SELECT grid_json, grid_hash FROM tables WHERE block_id=?", (b2,)
        ).fetchone()
        assert row["grid_hash"] == pagestore.grid_hash(row["grid_json"])

    with annotationstore.writing() as writer:
        writer.upsert_table(b2, g2)
    with db.connect() as conn:
        row = conn.execute(
            "SELECT grid_json, grid_hash FROM tables WHERE block_id=?", (b2,)
        ).fetchone()
        assert row["grid_hash"] == pagestore.grid_hash(row["grid_json"])

    # 4. annotationstore.AnnotationWriter.restore_block
    raw_g2 = json.dumps(g2)
    with annotationstore.writing() as writer:
        writer.restore_block(b3_row, raw_g2)
    with db.connect() as conn:
        row = conn.execute(
            "SELECT grid_json, grid_hash FROM tables WHERE block_id=?", (b3,)
        ).fetchone()
        assert row["grid_hash"] == pagestore.grid_hash(raw_g2)


def test_cache_hit_reads_zero_grid_json_and_calls_zero_crc32(tmp_path, monkeypatch):
    """Cache-hit /sum-failures and /review-queue read zero `grid_json` blobs and run zero CRC32."""
    import zlib

    from app import db
    from app.adapters import pages as pagestore
    from app.api import pages as pages_api
    from PIL import Image

    archive = tmp_path / "archive"
    archive.mkdir()
    Image.new("RGB", (800, 1000), (200, 200, 200)).save(archive / "p01.png")
    rows = [r[:] for r in COUNTRIES]
    rows[2][3] = "258,493"

    with TestClient(app) as client:
        pid = client.post(
            "/api/projects", json={"name": "Hit", "archive_dir": str(archive)}
        ).json()["id"]
        client.post(f"/api/projects/{pid}/scan")
        page = client.get(f"/api/projects/{pid}/pages").json()["items"][0]["id"]
        client.put(
            f"/api/pages/{page}/annotations",
            json={
                "items": [
                    {
                        "label": "Table",
                        "kind": "rect",
                        "points": [[10, 10], [700, 900]],
                        "content": "",
                        "order_idx": 1,
                    },
                ]
            },
        )
        block = client.get(f"/api/pages/{page}/annotations").json()["items"][0]["id"]
        assert (
            client.put(
                f"/api/blocks/{block}/table", json={**_grid(rows), "phantom_cols": []}
            ).status_code
            == 200
        )

        expected_sums = client.get(f"/api/projects/{pid}/sum-failures").json()
        expected_queue = client.get(f"/api/projects/{pid}/review-queue").json()

        traced_sql: list[str] = []
        real_connect = db.connect

        def tracing_connect():
            conn = real_connect()
            conn.set_trace_callback(traced_sql.append)
            return conn

        def forbid_crc32(*_args, **_kwargs):
            raise AssertionError("zlib.crc32 must not run on cache hit")

        def forbid_check_grid(*_args, **_kwargs):
            raise AssertionError("table_checks.check_grid must not run on cache hit")

        monkeypatch.setattr(pagestore, "connect", tracing_connect)
        monkeypatch.setattr(zlib, "crc32", forbid_crc32)
        monkeypatch.setattr(pages_api.table_checks, "check_grid", forbid_check_grid)

        assert client.get(f"/api/projects/{pid}/sum-failures").json() == expected_sums
        assert client.get(f"/api/projects/{pid}/review-queue").json() == expected_queue
        assert not any("grid_json" in sql.lower() for sql in traced_sql), traced_sql


def test_editing_one_table_in_300_table_project_checks_only_that_block(monkeypatch):
    """Editing one table in a 300-table project fetches `grid_json` and runs `check_grid` for only that block."""
    import json

    from app import db
    from app.adapters import pages as pagestore
    from app.api import pages as pages_api

    db.init_db()
    good_grid = _grid(COUNTRIES)
    good_json = json.dumps(good_grid)
    good_hash = pagestore.grid_hash(good_json)
    block_ids: list[int] = []
    page_ids: list[int] = []

    with db.connect() as conn:
        pid = conn.execute("INSERT INTO projects(name, root_dir) VALUES ('300', '/300')").lastrowid
        for i in range(300):
            page_id = conn.execute(
                "INSERT INTO pages(project_id, rel_path, abs_path, width, height, status) "
                "VALUES (?, ?, ?, 800, 1000, 'annotated')",
                (pid, f"p{i:03d}.png", f"/300/p{i:03d}.png"),
            ).lastrowid
            block_id = conn.execute(
                "INSERT INTO blocks(page_id, label, points, content, order_idx, confirmed) "
                "VALUES (?, 'Table', '[[0,0],[700,900]]', '', 1, 0)",
                (page_id,),
            ).lastrowid
            conn.execute(
                "INSERT INTO tables(block_id, grid_json, grid_hash) VALUES (?, ?, ?)",
                (block_id, good_json, good_hash),
            )
            page_ids.append(page_id)
            block_ids.append(block_id)

    with TestClient(app) as client:
        initial = client.get(f"/api/projects/{pid}/sum-failures").json()["pages"]
        assert len(initial) == 300
        assert all(v["failed"] == 0 for v in initial.values())

        target_idx = 142
        target_block = block_ids[target_idx]
        target_page = page_ids[target_idx]
        bad_rows = [r[:] for r in COUNTRIES]
        bad_rows[2][3] = "258,493"
        assert (
            client.put(
                f"/api/blocks/{target_block}/table", json={**_grid(bad_rows), "phantom_cols": []}
            ).status_code
            == 200
        )

        fetched_batches: list[list[int]] = []
        checked_count = 0
        orig_fetch = pagestore.table_grids_by_block_ids
        orig_check = pages_api.table_checks.check_grid

        def spy_fetch(ids: list[int]) -> dict[int, str]:
            fetched_batches.append(list(ids))
            return orig_fetch(ids)

        def spy_check(g: dict) -> dict:
            nonlocal checked_count
            checked_count += 1
            return orig_check(g)

        monkeypatch.setattr(pagestore, "table_grids_by_block_ids", spy_fetch)
        monkeypatch.setattr(pages_api.table_checks, "check_grid", spy_check)

        updated = client.get(f"/api/projects/{pid}/sum-failures").json()["pages"]
        assert fetched_batches == [[target_block]]
        assert checked_count == 1
        assert updated[str(target_page)]["failed"] == 2
        assert sum(v["failed"] for v in updated.values()) == 2


def test_null_or_empty_grid_hash_rows_backfill_on_first_read(monkeypatch):
    """Rows inserted directly without `grid_hash` return accurate sums and backfill `grid_hash`."""
    import json
    import zlib

    from app import db
    from app.adapters import pages as pagestore
    from app.api import pages as pages_api

    db.init_db()
    bad_rows = [r[:] for r in COUNTRIES]
    bad_rows[2][3] = "258,493"
    bad_json = json.dumps(_grid(bad_rows))
    good_json = json.dumps(_grid(COUNTRIES))

    with db.connect() as conn:
        pid = conn.execute(
            "INSERT INTO projects(name, root_dir) VALUES ('Legacy', '/leg')"
        ).lastrowid
        p1 = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height) VALUES (?, 'a.png', '/leg/a.png', 100, 100)",
            (pid,),
        ).lastrowid
        p2 = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height) VALUES (?, 'b.png', '/leg/b.png', 100, 100)",
            (pid,),
        ).lastrowid
        b1 = conn.execute(
            "INSERT INTO blocks(page_id, label, points, content) VALUES (?, 'Table', '[]', '')",
            (p1,),
        ).lastrowid
        b2 = conn.execute(
            "INSERT INTO blocks(page_id, label, points, content) VALUES (?, 'Table', '[]', '')",
            (p2,),
        ).lastrowid
        # NULL grid_hash and empty-string grid_hash
        conn.execute("INSERT INTO tables(block_id, grid_json) VALUES (?, ?)", (b1, bad_json))
        conn.execute(
            "INSERT INTO tables(block_id, grid_json, grid_hash) VALUES (?, ?, '')", (b2, good_json)
        )

    with TestClient(app) as client:
        first = client.get(f"/api/projects/{pid}/sum-failures").json()["pages"]
        assert first == {
            str(p1): {"checks": 6, "failed": 2, "rows": 3, "cols": 3},
            str(p2): {"checks": 6, "failed": 0, "rows": 3, "cols": 3},
        }

        with db.connect() as conn:
            h1 = conn.execute("SELECT grid_hash FROM tables WHERE block_id=?", (b1,)).fetchone()[
                "grid_hash"
            ]
            h2 = conn.execute("SELECT grid_hash FROM tables WHERE block_id=?", (b2,)).fetchone()[
                "grid_hash"
            ]
        assert h1 == pagestore.grid_hash(bad_json)
        assert h2 == pagestore.grid_hash(good_json)

        # Second read is a pure cache hit: no CRC32, no check_grid.
        monkeypatch.setattr(
            zlib, "crc32", lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("crc32 called"))
        )
        monkeypatch.setattr(
            pages_api.table_checks,
            "check_grid",
            lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("check_grid called")),
        )
        assert client.get(f"/api/projects/{pid}/sum-failures").json()["pages"] == first


def test_table_grids_by_block_ids_chunks_queries(monkeypatch):
    """Batched grid fetches chunk block IDs to stay within SQLite bind parameter limits."""
    from app import db
    from app.adapters import pages as pagestore

    db.init_db()
    block_ids: list[int] = []
    with db.connect() as conn:
        pid = conn.execute("INSERT INTO projects(name, root_dir) VALUES ('Chunk', '/c')").lastrowid
        page_id = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height) VALUES (?, 'c.png', '/c/c.png', 100, 100)",
            (pid,),
        ).lastrowid
        for i in range(5):
            bid = conn.execute(
                "INSERT INTO blocks(page_id, label, points, content) VALUES (?, 'Table', '[]', '')",
                (page_id,),
            ).lastrowid
            conn.execute(
                "INSERT INTO tables(block_id, grid_json) VALUES (?, ?)", (bid, f'{{"rows": {i}}}')
            )
            block_ids.append(bid)

    monkeypatch.setattr(pagestore, "_SQLITE_BIND_CHUNK", 2)
    grids = pagestore.table_grids_by_block_ids(block_ids)
    assert grids == {bid: f'{{"rows": {i}}}' for i, bid in enumerate(block_ids)}
