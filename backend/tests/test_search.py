"""Full-text search: what matches, where it is, and an index that follows every write."""

from __future__ import annotations

import json

import pytest
from app import db
from app.db import connect
from app.domain import search_text
from app.main import app
from fastapi.testclient import TestClient


def _grid(rows: list[list[str]], **extra) -> dict:
    return {
        "rows": len(rows),
        "cols": len(rows[0]),
        **extra,
        "cells": [
            {"r": r, "c": c, "text": t} for r, row in enumerate(rows) for c, t in enumerate(row)
        ],
    }


TABLE = [["Port", "Ship", "Date"], ["Dunkirk", "Oregon", "Mar 15"], ["Havre", "Orleans", "Mar 16"]]


@pytest.fixture
def project():
    db.init_db()
    with connect() as conn:
        pid = conn.execute("INSERT INTO projects(name, root_dir) VALUES ('S', '/s')").lastrowid
        page = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height) VALUES (?, 'a.png', ?, 1000, 2000)",
            (pid, f"/s/{pid}/a.png"),
        ).lastrowid
    return pid, page


def _block(page: int, content: str = "", grid: dict | None = None, **extra) -> int:
    values = {
        "label": "Table" if grid else "Text",
        "points": "[[100,200],[500,600]]",
        "confirmed": 1,
        **extra,
    }
    with connect() as conn:
        block = conn.execute(
            f"INSERT INTO blocks(page_id, content, {', '.join(values)}) VALUES (?, ?{', ?' * len(values)})",
            (page, content, *values.values()),
        ).lastrowid
        if grid:
            conn.execute(
                "INSERT INTO tables(block_id, grid_json) VALUES (?, ?)", (block, json.dumps(grid))
            )
    return block


def _search(pid: int, q: str, **params) -> dict:
    with TestClient(app) as client:
        r = client.get(f"/api/projects/{pid}/search", params={"q": q, **params})
    assert r.status_code == 200, r.text
    return r.json()


def _ids(out: dict) -> list[int]:
    return [item["block_id"] for item in out["items"]]


def _marked(item: dict) -> list[str]:
    return [s["text"] for p in item["passages"] for s in p["segments"] if s["hit"]]


def test_accents_case_and_word_beginnings(project):
    pid, page = project
    block = _block(page, "Arrivées à Marseille, mer-\nchandise générale")
    for query in ("arrivees", "MARSEILLE", "génér", "merchandise"):
        assert _ids(_search(pid, query)) == [block], query
    assert _marked(_search(pid, "arrivees merchandise")["items"][0]) == [
        "Arrivées",
        "mer-\nchandise",
    ]
    # The end of a word is not its beginning, and every term must be there.
    assert _ids(_search(pid, "seille")) == []
    assert _ids(_search(pid, "marseille bordeaux")) == []


def test_a_table_answers_with_the_row_and_its_place(project):
    pid, page = project
    block = _block(page, grid=_grid(TABLE, hlines=[0, 0.25, 0.5, 1]))
    item = _search(pid, "oregon mar")["items"][0]
    assert item["block_id"] == block
    # "Mar" is in two rows, "Oregon" in one: the row with both is the answer.
    assert [p["row"] for p in item["passages"]] == [1]
    assert item["passages"][0]["box"] == [100, 300, 500, 400]
    assert _marked(item) == ["Oregon", "Mar"]


def test_a_phrase_stays_in_one_row(project):
    pid, page = project
    block = _block(page, grid=_grid(TABLE))
    assert _ids(_search(pid, '"Dunkirk Oregon"')) == [block]
    assert _ids(_search(pid, '"15 Havre"')) == []


def test_without_row_lines_the_whole_table_is_marked(project):
    pid, page = project
    _block(page, grid=_grid(TABLE))
    assert _search(pid, "havre")["items"][0]["passages"][0]["box"] == [100, 200, 500, 600]


def test_tolerance_finds_misread_words_but_never_another_number(project):
    pid, page = project
    block = _block(page, "Dunkirh 34,356 tons")
    assert _ids(_search(pid, "Dunkirk")) == []
    out = _search(pid, "Dunkirk", fuzzy=True)
    assert _ids(out) == [block] and _marked(out["items"][0]) == ["Dunkirh"]
    assert _ids(_search(pid, "34,356")) == [block]
    assert _ids(_search(pid, "34,357", fuzzy=True)) == []
    # Between quotation marks the words are exact, tolerance or not.
    assert _ids(_search(pid, '"Dunkirk"', fuzzy=True)) == []


def test_the_index_follows_every_write(project):
    pid, page = project
    block = _block(page, "Rotterdam")
    assert _ids(_search(pid, "rotterdam")) == [block]
    with connect() as conn:
        conn.execute("UPDATE blocks SET content='Antwerp' WHERE id=?", (block,))
    assert _ids(_search(pid, "rotterdam")) == [] and _ids(_search(pid, "antwerp")) == [block]
    with connect() as conn:
        # The upsert the grid editor uses: twice, so both of its branches run.
        for text in ("Bremen", "Hamburg"):
            conn.execute(
                "INSERT INTO tables(block_id, grid_json) VALUES (?, ?) "
                "ON CONFLICT(block_id) DO UPDATE SET grid_json=excluded.grid_json",
                (block, json.dumps(_grid([[text]]))),
            )
    assert _ids(_search(pid, "bremen")) == [] and _ids(_search(pid, "hamburg")) == [block]
    with connect() as conn:
        conn.execute("DELETE FROM pages WHERE id=?", (page,))
    assert _search(pid, "hamburg") == {"items": [], "blocks": 0, "pages": 0}
    with connect() as conn:
        assert (
            conn.execute("SELECT COUNT(*) FROM search_index WHERE rowid=?", (block,)).fetchone()[0]
            == 0
        )


def test_only_the_project_and_its_present_pages(project):
    pid, page = project
    _block(page, "Liverpool")
    with connect() as conn:
        other = conn.execute("INSERT INTO projects(name, root_dir) VALUES ('O', '/o')").lastrowid
    assert _ids(_search(other, "liverpool")) == []
    with connect() as conn:
        conn.execute("UPDATE pages SET status='missing' WHERE id=?", (page,))
    assert _ids(_search(pid, "liverpool")) == []


def test_totals_go_beyond_the_page_of_results(project):
    pid, page = project
    blocks = [_block(page, f"London {n}", order_idx=n) for n in range(5)]
    out = _search(pid, "london", limit=2, offset=2)
    assert _ids(out) == blocks[2:4] and (out["blocks"], out["pages"]) == (5, 1)


@pytest.mark.parametrize(
    "query", ["", "   ", '"', "--", "*", "AND", 'a" OR "b', "NEAR(a b)", "words:x", "(", "^"]
)
def test_no_query_is_a_syntax_error(project, query):
    _search(project[0], query)
    _search(project[0], query, fuzzy=True)


def test_drafts_are_found_and_said_to_be_drafts(project):
    pid, page = project
    _block(page, "Genoa", confirmed=0, prefill_source="model")
    assert _search(pid, "genoa")["items"][0]["draft"] is True


def test_an_existing_database_is_indexed_on_upgrade(project):
    pid, page = project
    block = _block(page, "Trieste")
    with connect() as conn:
        for name in (
            "block_insert",
            "block_update",
            "block_delete",
            "table_insert",
            "table_update",
            "table_delete",
        ):
            conn.execute(f"DROP TRIGGER search_{name}")
        for name in ("search_words", "search_index", "search_dirty"):
            conn.execute(f"DROP TABLE {name}")
        conn.execute("UPDATE meta SET value='29' WHERE key='schema_version'")
    db.init_db()
    assert _ids(_search(pid, "trieste")) == [block]


def test_long_text_is_cut_at_whole_words():
    text = "alpha " * 60 + "Oregon " + "omega " * 60
    [passage], count = search_text.passages(text, None, search_text.parse_query("oregon"))
    line = "".join(s["text"] for s in passage["segments"])
    assert (
        count == 1 and line.startswith("… alpha ") and line.endswith(" omega …") and len(line) < 170
    )
