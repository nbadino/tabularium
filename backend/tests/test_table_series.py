"""Tables of the same structure assembled into one, each row with its origin."""

from __future__ import annotations

import io
import json

import openpyxl
import pyarrow.parquet as pq
import pytest
from app import db
from app.db import connect
from app.domain import table_series as domain
from app.main import app
from app.services import table_series
from app.services.table_checks import number
from fastapi.testclient import TestClient

HEAD = ["Port", "Ship", "Tons"]


def _grid(rows, **extra):
    return {
        "rows": len(rows),
        "cols": len(rows[0]),
        **extra,
        "cells": [
            {"r": r, "c": c, "text": t} for r, row in enumerate(rows) for c, t in enumerate(row)
        ],
    }


def _shape(n, grid):
    return domain.shape(n, grid, lambda t: number(t) is not None)


@pytest.fixture
def project():
    db.init_db()
    with connect() as conn:
        return conn.execute("INSERT INTO projects(name, root_dir) VALUES ('T', '/t')").lastrowid


def _table(pid, name, grid, *, confirmed=1, status="new", pdf_page=None):
    with connect() as conn:
        page = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, pdf_page, status) VALUES (?, ?, ?, ?, ?)",
            (pid, name, f"/t/{pid}/{name}", pdf_page, status),
        ).lastrowid
        block = conn.execute(
            "INSERT INTO blocks(page_id, label, prefill_source, confirmed) VALUES (?, 'Table', 'model', ?)",
            (page, confirmed),
        ).lastrowid
        conn.execute(
            "INSERT INTO tables(block_id, grid_json) VALUES (?, ?)", (block, json.dumps(grid))
        )
    return page, block


def _get(path, **params):
    with TestClient(app) as client:
        return client.get(path, params=params)


def _series(pid, **params):
    r = _get(f"/api/projects/{pid}/table-series", **params)
    assert r.status_code == 200, r.text
    return r.json()["items"]


def test_misread_titles_and_untitled_continuations_join_the_series(project):
    _table(project, "a.png", _grid([HEAD, ["Havre", "Oregon", "1,200"]]))
    _table(
        project, "b.png", _grid([["Port.", "Shlp", "Tons"], ["Genoa", "Orion", "900"]]), confirmed=0
    )
    _table(project, "c.png", _grid([["Bremen", "Elbe", "700"], ["", "", ""]]))
    _table(project, "d.png", _grid([["Name", "Rank", "Age"], ["Smith", "Mate", "31"]]))
    first, second = _series(project)
    assert first["columns"] == HEAD
    assert (first["tables"], first["pages"], first["rows"], first["verified_tables"]) == (
        2,
        2,
        2,
        1,
    )
    assert (first["continuations"], first["continuation_rows"]) == (1, 1)
    assert second["columns"] == ["Name", "Rank", "Age"]
    assert _series(project, verified_only=True)[0]["tables"] == 1


def test_a_two_level_header_names_its_columns():
    grid = {
        "rows": 3,
        "cols": 4,
        "cells": [
            {"r": 0, "c": 0, "rowspan": 2, "text": "Country"},
            {"r": 0, "c": 1, "colspan": 2, "text": "1908"},
            {"r": 0, "c": 3, "text": "1909"},
            {"r": 1, "c": 1, "text": "Merch."},
            {"r": 1, "c": 2, "text": "Total"},
            {"r": 1, "c": 3, "text": "Total"},
            {"r": 2, "c": 0, "text": "France"},
            {"r": 2, "c": 1, "text": "20"},
        ],
    }
    shape = _shape(1, grid)
    assert shape.titles == ("Country", "1908 / Merch.", "1908 / Total", "1909 / Total")
    assert (shape.header_rows, shape.data_rows) == (2, 1)


def test_the_declared_header_wins():
    assert _shape(1, _grid([["1", "2"], ["3", "4"]], header_rows=1)).titles == ("1", "2")


def test_a_text_only_first_row_is_data_unless_repeated():
    text = [
        _shape(n, _grid([[f"Port {n}x", f"Ship {'abc'[n]}"], ["Genoa", "Orion"]])) for n in range(1)
    ]
    titled = [_shape(n, _grid([["Port", "Ship"], ["Genoa", "Orion"]])) for n in (5, 6)]
    odd = _shape(7, _grid([["Bremen", "Elbe"], ["Havre", "Oregon"]]))
    [series] = domain.group([*titled, odd])
    assert [t.block_id for t in series.tables] == [5, 6]
    assert series.continuations[0].data_rows == 2
    # Alone, there is nothing to say it is not a header.
    assert domain.group(text)[0].titles


def test_spanning_rows_repeat_and_phantom_columns_go():
    grid = {
        "rows": 2,
        "cols": 3,
        "phantom_cols": [1],
        "cells": [
            {"r": 0, "c": 0, "rowspan": 2, "text": "Havre"},
            {"r": 0, "c": 1, "text": "x"},
            {"r": 0, "c": 2, "text": "A"},
            {"r": 1, "c": 2, "text": "B"},
        ],
    }
    assert domain.matrix(grid) == [["Havre", "A"], ["Havre", "B"]]


def test_column_names_are_distinct():
    assert domain.column_names(("Total", "", "total", "link"), 4, ("link",)) == [
        "Total",
        "column_2",
        "total (2)",
        "link (2)",
    ]


def test_excel_and_parquet_hold_the_same_rows_with_their_origin(project):
    page, block = _table(
        project,
        "a.pdf",
        _grid([HEAD, ["Havre", "=1+1", "1,200"], ["Genoa", "Orion\x07", "900"]]),
        pdf_page=4,
    )
    _table(project, "b.png", _grid([["Bremen", "Elbe", "700"]]))
    sid = _series(project)[0]["id"]
    url = f"/api/projects/{project}/table-series/{sid}"

    preview = _get(url).json()
    assert [row["cells"][0] for row in preview["rows"]] == ["Havre", "Genoa", "Bremen"]
    assert (preview["rows"][1]["page_id"], preview["rows"][1]["table_row"]) == (page, 3)

    r = _get(f"{url}/export", format="xlsx")
    assert r.status_code == 200, r.text
    rows = list(openpyxl.load_workbook(io.BytesIO(r.content)).active.iter_rows())
    assert [c.value for c in rows[0]] == [*table_series.ORIGIN, *HEAD]
    assert [c.value for c in rows[1]][:6] == ["a.pdf", "5", None, block, 2, True]
    assert f"/progetti/{project}/studio?page={page}&block={block}" in rows[1][6].value
    # Text stays text: nothing on a page is a formula, and no control character breaks the file.
    assert (rows[1][8].value, rows[1][8].data_type) == ("=1+1", "s")
    assert rows[2][8].value == "Orion" and len(rows) == 4

    table = pq.read_table(io.BytesIO(_get(f"{url}/export", format="parquet").content)).to_pydict()
    assert table["Port"] == ["Havre", "Genoa", "Bremen"] and table["Tons"][0] == "1,200"
    assert table["table_row"] == [2, 3, 1]
    without = pq.read_table(
        io.BytesIO(_get(f"{url}/export", format="parquet", continuations=False).content)
    )
    assert without.num_rows == 2


def test_an_approved_page_leaves_its_unverified_drafts_out(project):
    _table(
        project, "a.png", _grid([HEAD, ["Havre", "Oregon", "1"]]), confirmed=0, status="approved"
    )
    assert _series(project) == []


def test_a_series_that_is_gone_and_a_sheet_too_long(project, monkeypatch):
    assert _get(f"/api/projects/{project}/table-series/nope").status_code == 404
    _table(project, "a.png", _grid([HEAD, ["Havre", "Oregon", "1"]]))
    sid = _series(project)[0]["id"]
    monkeypatch.setattr(table_series, "EXCEL_MAX_ROWS", 1)
    assert (
        _get(f"/api/projects/{project}/table-series/{sid}/export", format="xlsx").status_code == 409
    )
    assert (
        _get(f"/api/projects/{project}/table-series/{sid}/export", format="parquet").status_code
        == 200
    )


def test_single_scan_targeted_block_reads_no_grid_json_and_bundled_preview(
    project, monkeypatch, tmp_path
):
    from app.adapters import pages as pagestore

    # Seed two series: first has 4 tables (20 data rows each = 80 rows),
    # second has 4 tables (20 data rows each = 80 rows), plus an interleaved continuation.
    first_blocks: list[int] = []
    for i in range(4):
        rows = [HEAD] + [[f"P{i}-{r}", f"S{i}-{r}", str(100 + r)] for r in range(20)]
        _, bid = _table(project, f"a_{i:02d}.png", _grid(rows))
        first_blocks.append(bid)
        if i == 0:
            # Interleaved untitled continuation between a_00 and a_01.
            cont_rows = [[f"C0-{r}", f"CS0-{r}", str(500 + r)] for r in range(5)]
            _, cbid = _table(project, "a_00b.png", _grid(cont_rows))
            first_blocks.append(cbid)

    second_blocks: list[int] = []
    other_head = ["Name", "Rank", "Age"]
    for i in range(4):
        rows = [other_head] + [[f"N{i}-{r}", f"R{i}-{r}", str(20 + r)] for r in range(20)]
        _, bid = _table(project, f"z_{i:02d}.png", _grid(rows))
        second_blocks.append(bid)

    pt_calls = 0
    fetched_id_batches: list[list[int]] = []
    orig_pt = pagestore.project_tables
    orig_bg = pagestore.table_grids_by_block_ids

    def spy_pt(*args, **kwargs):
        nonlocal pt_calls
        pt_calls += 1
        return orig_pt(*args, **kwargs)

    def spy_bg(block_ids):
        fetched_id_batches.append(list(block_ids))
        return orig_bg(block_ids)

    monkeypatch.setattr(pagestore, "project_tables", spy_pt)
    monkeypatch.setattr(pagestore, "table_grids_by_block_ids", spy_bg)

    # 1. Default list endpoint omits preview (backward-compatible shape for DepositDialog).
    default_resp = _get(f"/api/projects/{project}/table-series")
    assert default_resp.status_code == 200
    assert "preview" not in default_resp.json()
    assert pt_calls == 1
    assert fetched_id_batches == []

    # 2. Opt-in include_preview=True returns items + preview in 1 full scan + minimal prefix read.
    pt_calls = 0
    fetched_id_batches.clear()
    bundled_resp = _get(f"/api/projects/{project}/table-series", include_preview=True)
    assert bundled_resp.status_code == 200
    bundled = bundled_resp.json()
    assert pt_calls == 1
    # a_00 (20) + a_00b continuation (5) + a_01 (20) + a_02 (20) = 65 >= 50 -> 4 blocks, not 5.
    assert fetched_id_batches == [first_blocks[:4]]
    assert len(bundled["preview"]["rows"]) == table_series.PREVIEW_ROWS
    # Verify interleaved continuation appears right after a_00 in archive order.
    assert bundled["preview"]["rows"][19]["cells"][0] == "P0-19"
    assert bundled["preview"]["rows"][20]["cells"][0] == "C0-0"
    assert bundled["preview"]["rows"][25]["cells"][0] == "P1-0"

    # 3. Direct service preview & _rows never retain grid_json on yielded row dicts.
    second_id = bundled["items"][1]["id"]
    pt_calls = 0
    fetched_id_batches.clear()
    late_prev = table_series.preview(project, second_id, continuations=True, verified_only=False)
    assert pt_calls == 1
    # 20 + 20 + 20 = 60 >= 50 -> only first 3 blocks of second series.
    assert fetched_id_batches == [second_blocks[:3]]
    assert len(late_prev["rows"]) == table_series.PREVIEW_ROWS
    assert all("grid_json" not in row for row in late_prev["rows"])

    # 4. Export performs 1 full scan + targeted block-ID reads for only the selected series.
    pt_calls = 0
    fetched_id_batches.clear()
    csv_path = tmp_path / "export.csv"
    table_series.export(
        project,
        second_id,
        "csv",
        csv_path,
        continuations=True,
        verified_only=False,
        base_url="http://testserver",
    )
    assert pt_calls == 1
    assert fetched_id_batches == [second_blocks]
    assert len(csv_path.read_text(encoding="utf-8").splitlines()) == 81
