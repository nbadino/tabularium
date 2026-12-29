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


def _replace(pid: int, body: dict, *, status: int = 200, headers: dict | None = None) -> dict:
    with TestClient(app) as client:
        r = client.post(f"/api/projects/{pid}/search/replace", json=body, headers=headers or {})
    assert r.status_code == status, r.text
    return r.json()


def test_replace_dry_run_preview_and_filters_without_mutating(project):
    pid, page1 = project
    with connect() as conn:
        col_id = conn.execute(
            "INSERT INTO collections(project_id, name) VALUES (?, 'Cronaca')", (pid,)
        ).lastrowid
        conn.execute("UPDATE pages SET collection_id=? WHERE id=?", (col_id, page1))
        page2 = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height) VALUES (?, 'b.png', ?, 1000, 2000)",
            (pid, f"/s/{pid}/b.png"),
        ).lastrowid

    b1 = _block(
        page1, "Camera di comrnercio e comrnercio marittimo", confirmed=0, prefill_source="model"
    )
    b2 = _block(page1, "Comrnercio locale", confirmed=1)
    b3 = _block(page2, "Il comrnercioesteri non è parola intera", confirmed=1)

    # Case-insensitive, whole-word dry run across whole project
    out = _replace(
        pid,
        {
            "find": "comrnercio",
            "replace": "commercio",
            "case_sensitive": False,
            "whole_word": True,
            "dry_run": True,
        },
    )
    assert out["dry_run"] is True
    assert (out["blocks"], out["pages"], out["replacements"]) == (2, 1, 3)
    assert [i["block_id"] for i in out["items"]] == [b1, b2]
    assert out["items"][0]["draft"] is True
    assert out["items"][0]["annotation_revision"] == 0
    assert out["items"][0]["replacement_count"] == 2
    hits = [s for s in out["items"][0]["passages"][0]["segments"] if s["hit"]]
    assert all(s["text"] == "comrnercio" and s["replacement"] == "commercio" for s in hits)

    # Case-sensitive matches only lowercase b1
    cs = _replace(
        pid,
        {
            "find": "comrnercio",
            "replace": "commercio",
            "case_sensitive": True,
            "whole_word": True,
            "dry_run": True,
        },
    )
    assert [i["block_id"] for i in cs["items"]] == [b1]

    # Collection & status filters
    only_unassigned = _replace(
        pid,
        {
            "find": "comrnercio",
            "replace": "commercio",
            "collection_id": "none",
            "whole_word": False,
            "dry_run": True,
        },
    )
    assert [i["block_id"] for i in only_unassigned["items"]] == [b3]

    only_confirmed = _replace(
        pid,
        {
            "find": "comrnercio",
            "replace": "commercio",
            "collection_id": col_id,
            "status": "confirmed",
            "dry_run": True,
        },
    )
    assert [i["block_id"] for i in only_confirmed["items"]] == [b2]

    # Dry run must not mutate blocks, revisions, or audit_events
    with connect() as conn:
        assert conn.execute("SELECT content, edited FROM blocks WHERE id=?", (b1,)).fetchone()[
            :
        ] == (
            "Camera di comrnercio e comrnercio marittimo",
            0,
        )
        assert (
            conn.execute("SELECT annotation_revision FROM pages WHERE id=?", (page1,)).fetchone()[0]
            == 0
        )
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM audit_events WHERE action='search.bulk_replace' AND resource_id=?",
                (pid,),
            ).fetchone()[0]
            == 0
        )


def test_replace_apply_updates_selected_blocks_revisions_index_audit_and_live(project, monkeypatch):
    from app.services import live as livesvc

    pid, page1 = project
    with connect() as conn:
        page2 = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height) VALUES (?, 'b.png', ?, 1000, 2000)",
            (pid, f"/s/{pid}/b.png"),
        ).lastrowid

    b1 = _block(page1, "Camera di comrnercio", confirmed=0, prefill_source="model")
    b2 = _block(page1, "Ufficio del comrnercio", confirmed=1)
    b3 = _block(page2, "Trattato di comrnercio", confirmed=1)

    published: list[tuple[int, dict]] = []
    monkeypatch.setattr(
        livesvc.hub, "publish", lambda page_id, message: published.append((page_id, message))
    )

    preview = _replace(pid, {"find": "comrnercio", "replace": "commercio", "dry_run": True})
    expected_revisions = {
        str(item["page_id"]): item["annotation_revision"] for item in preview["items"]
    }

    # Deselect b2, apply only b1 and b3
    applied = _replace(
        pid,
        {
            "find": "comrnercio",
            "replace": "commercio",
            "dry_run": False,
            "block_ids": [b1, b3],
            "expected_revisions": expected_revisions,
        },
    )
    assert applied["dry_run"] is False
    assert (applied["blocks"], applied["pages"], applied["replacements"]) == (2, 2, 2)

    with connect() as conn:
        assert conn.execute("SELECT content, edited FROM blocks WHERE id=?", (b1,)).fetchone()[
            :
        ] == ("Camera di commercio", 1)
        assert conn.execute("SELECT content, edited FROM blocks WHERE id=?", (b2,)).fetchone()[
            :
        ] == ("Ufficio del comrnercio", 0)
        assert conn.execute("SELECT content, edited FROM blocks WHERE id=?", (b3,)).fetchone()[
            :
        ] == ("Trattato di commercio", 1)
        assert (
            conn.execute("SELECT annotation_revision FROM pages WHERE id=?", (page1,)).fetchone()[0]
            == 1
        )
        assert (
            conn.execute("SELECT annotation_revision FROM pages WHERE id=?", (page2,)).fetchone()[0]
            == 1
        )
        audit_row = conn.execute(
            "SELECT resource_type, resource_id, payload_json FROM audit_events WHERE action='search.bulk_replace'"
        ).fetchone()
        assert audit_row is not None
        assert audit_row["resource_type"] == "project" and audit_row["resource_id"] == pid
        payload = json.loads(audit_row["payload_json"])
        assert payload["find"] == "comrnercio" and payload["replace"] == "commercio"
        assert payload["blocks"] == 2 and payload["pages"] == 2 and payload["replacements"] == 2

    # FTS5 index immediately reflects replaced text
    assert _ids(_search(pid, "commercio")) == [b1, b3]
    assert _ids(_search(pid, "comrnercio")) == [b2]

    # Live updates emitted for both affected pages
    assert sorted(
        (pid_pub, msg["revision"], msg["action"]) for pid_pub, msg in published
    ) == sorted(
        [
            (page1, 1, "bulk_replace"),
            (page2, 1, "bulk_replace"),
        ]
    )


def test_replace_table_cells_preserves_metadata_and_opt_in(project):
    pid, page = project
    grid = {
        "rows": 2,
        "cols": 2,
        "hlines": [0.0, 0.5, 1.0],
        "vlines": [0.0, 0.5, 1.0],
        "cells": [
            {"r": 0, "c": 0, "text": "Port", "verified": True, "row_span": 1, "col_span": 1},
            {"r": 0, "c": 1, "text": "Ship", "verified": True, "row_span": 1, "col_span": 1},
            {
                "r": 1,
                "c": 0,
                "text": "Dunkirh",
                "verified": False,
                "prefill_source": "model",
                "row_span": 1,
                "col_span": 2,
            },
        ],
    }
    table_block = _block(page, grid=grid)

    # Default include_tables=False skips table blocks
    skipped = _replace(pid, {"find": "Dunkirh", "replace": "Dunkirk", "dry_run": True})
    assert skipped["blocks"] == 0

    # include_tables=True previews and replaces cell text while preserving cell/grid metadata
    preview = _replace(
        pid, {"find": "Dunkirh", "replace": "Dunkirk", "include_tables": True, "dry_run": True}
    )
    assert preview["blocks"] == 1 and preview["items"][0]["is_table"] is True
    assert preview["items"][0]["passages"][0]["row"] == 1

    applied = _replace(
        pid,
        {
            "find": "Dunkirh",
            "replace": "Dunkirk",
            "include_tables": True,
            "dry_run": False,
            "expected_revisions": {str(page): 0},
        },
    )
    assert applied["blocks"] == 1
    with connect() as conn:
        saved = json.loads(
            conn.execute(
                "SELECT grid_json FROM tables WHERE block_id=?", (table_block,)
            ).fetchone()[0]
        )
        assert saved["hlines"] == [0.0, 0.5, 1.0]
        assert saved["vlines"] == [0.0, 0.5, 1.0]
        cell = [c for c in saved["cells"] if c["r"] == 1 and c["c"] == 0][0]
        assert cell["text"] == "Dunkirk"
        assert (
            cell["verified"] is False
            and cell["prefill_source"] == "model"
            and cell["col_span"] == 2
        )
        assert (
            conn.execute("SELECT edited FROM blocks WHERE id=?", (table_block,)).fetchone()[0] == 1
        )
    assert _ids(_search(pid, "Dunkirk")) == [table_block]


def test_replace_conflict_returns_409_and_rolls_back_cleanly(project):
    pid, page1 = project
    with connect() as conn:
        page2 = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height) VALUES (?, 'b.png', ?, 1000, 2000)",
            (pid, f"/s/{pid}/b.png"),
        ).lastrowid
    b1 = _block(page1, "comrnercio 1")
    b2 = _block(page2, "comrnercio 2")

    # Simulate concurrent edit on page2 after preview
    with connect() as conn:
        conn.execute("UPDATE pages SET annotation_revision = 5 WHERE id=?", (page2,))

    out = _replace(
        pid,
        {
            "find": "comrnercio",
            "replace": "commercio",
            "dry_run": False,
            "expected_revisions": {str(page1): 0, str(page2): 0},
        },
        status=409,
    )
    assert out["code"] == "search_replace_conflict"

    # Neither page1 nor page2 should have been modified (atomic rollback)
    with connect() as conn:
        assert (
            conn.execute("SELECT content FROM blocks WHERE id=?", (b1,)).fetchone()[0]
            == "comrnercio 1"
        )
        assert (
            conn.execute("SELECT content FROM blocks WHERE id=?", (b2,)).fetchone()[0]
            == "comrnercio 2"
        )
        assert (
            conn.execute("SELECT annotation_revision FROM pages WHERE id=?", (page1,)).fetchone()[0]
            == 0
        )
        assert (
            conn.execute("SELECT annotation_revision FROM pages WHERE id=?", (page2,)).fetchone()[0]
            == 5
        )
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM audit_events WHERE action='search.bulk_replace' AND resource_id=?",
                (pid,),
            ).fetchone()[0]
            == 0
        )


def test_replace_guardrails_empty_find_and_scope_limit(project, monkeypatch):
    from app.services import search as searchsvc

    pid, page = project
    _block(page, "alpha 1")
    _block(page, "alpha 2")
    _block(page, "alpha 3")

    empty = _replace(pid, {"find": "", "replace": "beta", "dry_run": True}, status=400)
    assert empty["code"] == "search_replace_empty_find"

    monkeypatch.setattr(searchsvc, "MAX_REPLACE_BLOCKS", 2)
    preview = _replace(pid, {"find": "alpha", "replace": "beta", "dry_run": True})
    assert preview["truncated"] is True and preview["blocks"] == 3 and len(preview["items"]) == 2

    too_many = _replace(pid, {"find": "alpha", "replace": "beta", "dry_run": False}, status=400)
    assert too_many["code"] == "search_replace_too_many"


def test_replace_forbidden_for_viewer(project, monkeypatch):
    from app import config
    from app.services import auth as authsvc

    pid, page = project
    _block(page, "comrnercio")

    monkeypatch.setattr(config, "AUTH_MODE", "on")
    with connect() as conn:
        owner_id = conn.execute(
            "INSERT INTO users(username, password_hash, salt, role, active) VALUES ('owner_sr', 'h', 's', 'editor', 1)"
        ).lastrowid
        viewer_id = conn.execute(
            "INSERT INTO users(username, password_hash, salt, role, active) VALUES ('viewer_sr', 'h', 's', 'viewer', 1)"
        ).lastrowid
        conn.execute("UPDATE projects SET owner_id=? WHERE id=?", (owner_id, pid))
        conn.execute(
            "INSERT INTO project_members(project_id, user_id, role) VALUES (?, ?, 'viewer')",
            (pid, viewer_id),
        )
    token, _ = authsvc.create_session(viewer_id)
    with TestClient(app) as client:
        client.cookies[config.SESSION_COOKIE] = token
        r = client.post(
            f"/api/projects/{pid}/search/replace",
            json={"find": "comrnercio", "replace": "commercio", "dry_run": True},
        )
    assert r.status_code == 403, r.text


def test_replace_trigram_query_plan_and_candidate_count(project):
    from app.adapters import search as searchstore

    pid, page = project
    matched_text = _block(page, "Rare token xyzzy_needle in paragraph")
    matched_table = _block(page, grid=_grid([["Port", "xyzzy_needle"], ["Havre", "Orleans"]]))
    for idx in range(60):
        _block(page, f"Filler paragraph number {idx} without target term")
    searchstore.refresh()

    sql, params = searchstore._candidates_for_replace_query(
        pid, include_tables=True, find="xyzzy_needle"
    )
    with connect() as conn:
        plan_details = [
            row["detail"] for row in conn.execute(f"EXPLAIN QUERY PLAN {sql}", params).fetchall()
        ]
    assert any("search_trigram" in detail for detail in plan_details), plan_details

    candidates = searchstore.candidates_for_replace(pid, include_tables=True, find="xyzzy_needle")
    assert [row["block_id"] for row in candidates] == [matched_text, matched_table]
    # Points remain unparsed strings until a block actually matches in services/search.py.
    assert all(isinstance(row["points"], str) for row in candidates)


def test_replace_trigram_parity_with_direct_scan_edge_cases(project):
    from app.adapters import search as searchstore
    from app.schemas import SearchReplaceIn
    from app.services import search as searchsvc

    pid, page = project
    b_midword = _block(page, "precomrnercio_post and another ComRnerCio")
    b_accent = _block(page, "Arrivées d'Été à L'ÉTÉ, café et CAFÉ")
    b_html = _block(page, "Price <b>12.50</b> and <i>note</i>")
    b_quotes = _block(page, 'Captain said "Bon voyage!" (a*b^c) AND OR')
    b_short = _block(page, "a; b; -- ok")
    b_table = _block(
        page,
        grid=_grid(
            [
                ["Port", "Ship"],
                ["alpha", "beta"],
                ['"Quoted"', "Été <b>tag</b>"],
            ]
        ),
    )
    b_filler = _block(page, "Completely unrelated archival entry")
    all_block_ids = [b_midword, b_accent, b_html, b_quotes, b_short, b_table, b_filler]

    cases = [
        # Mid-word substring
        {"find": "rnerc", "replace": "merc", "case_sensitive": False, "include_tables": True},
        # Accented characters with case_sensitive=False
        {"find": "été", "replace": "hiver", "case_sensitive": False, "include_tables": True},
        {"find": "CAFÉ", "replace": "thé", "case_sensitive": False, "include_tables": True},
        # HTML tags
        {"find": "<b>", "replace": "<strong>", "case_sensitive": True, "include_tables": True},
        {"find": "</b>", "replace": "</strong>", "case_sensitive": True, "include_tables": True},
        # Double quotes and FTS5 metacharacters / punctuation
        {"find": '"Bon', "replace": '"Good', "case_sensitive": True, "include_tables": True},
        {"find": '"Quoted"', "replace": '"Cited"', "case_sensitive": True, "include_tables": True},
        {"find": "(a*b^c)", "replace": "[ok]", "case_sensitive": True, "include_tables": True},
        {"find": "AND OR", "replace": "AND", "case_sensitive": True, "include_tables": True},
        # Cross-cell boundary must NOT match ("alpha" + "beta" in separate cells)
        {"find": "phabe", "replace": "X", "case_sensitive": False, "include_tables": True},
        # 1-char and 2-char fallback queries
        {"find": ";", "replace": ",", "case_sensitive": True, "include_tables": True},
        {"find": "--", "replace": "—", "case_sensitive": True, "include_tables": True},
    ]

    for kwargs in cases:
        prefiltered = searchsvc.replace(pid, SearchReplaceIn(dry_run=True, **kwargs))
        # Passing all_block_ids bypasses search_trigram and executes direct verification.
        direct = searchsvc.replace(
            pid, SearchReplaceIn(dry_run=True, block_ids=all_block_ids, **kwargs)
        )
        assert prefiltered == direct, f"parity mismatch for {kwargs}"

    # Also verify cross-cell boundary explicitly returns 0 matches.
    cross_cell = searchsvc.replace(
        pid,
        SearchReplaceIn(find="phabe", replace="X", include_tables=True, dry_run=True),
    )
    assert cross_cell["blocks"] == 0
    # Verify search_trigram follows block deletion.
    with connect() as conn:
        conn.execute("DELETE FROM blocks WHERE id=?", (b_filler,))
    searchstore.refresh()
    with connect() as conn:
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM search_trigram WHERE rowid=?", (b_filler,)
            ).fetchone()[0]
            == 0
        )


@pytest.mark.parametrize("find", ["istanbul", "ISTANBUL", "\u0130stanbul", "\u0131stanbul"])
def test_replace_trigram_finds_turkish_dotted_and_dotless_i(project, find):
    from app.schemas import SearchReplaceIn
    from app.services import search as searchsvc

    pid, page = project
    ids = [_block(page, f"{word} 1914") for word in ("\u0130stanbul", "\u0131stanbul", "Istanbul")]
    ids.append(_block(page, grid=_grid([["Port", "\u0130stanbul"]])))

    def found(block_ids):
        payload = SearchReplaceIn(
            find=find, replace="X", include_tables=True, dry_run=True, block_ids=block_ids
        )
        return [item["block_id"] for item in searchsvc.replace(pid, payload)["items"]]

    # `block_ids` bypasses the index: the prefilter must not lose anything the scan finds.
    assert found(None) == found(ids) == ids


def test_replace_unfiltered_apply_prefilters_outside_writing_and_rolls_back_409(
    project, monkeypatch
):
    from contextlib import contextmanager

    from app.adapters import annotations as annotationstore

    pid, page1 = project
    with connect() as conn:
        page2 = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height) "
            "VALUES (?, 'b.png', ?, 1000, 2000)",
            (pid, f"/s/{pid}/b.png"),
        ).lastrowid

    b1 = _block(page1, "Target comrnercio on page 1")
    b2 = _block(page2, "Target comrnercio on page 2")
    for idx in range(25):
        _block(page1, f"Unrelated block {idx}")

    traced_sql: list[str] = []
    real_writing = annotationstore.writing

    @contextmanager
    def traced_writing():
        with real_writing() as writer:
            writer.conn.set_trace_callback(traced_sql.append)
            try:
                yield writer
            finally:
                writer.conn.set_trace_callback(None)

    monkeypatch.setattr(annotationstore, "writing", traced_writing)

    # 1. Stale expected_revisions on unfiltered dry_run=False must return 409 and roll back cleanly.
    with connect() as conn:
        conn.execute("UPDATE pages SET annotation_revision = 3 WHERE id=?", (page2,))

    conflict = _replace(
        pid,
        {
            "find": "comrnercio",
            "replace": "commercio",
            "dry_run": False,
            "expected_revisions": {str(page1): 0, str(page2): 0},
        },
        status=409,
    )
    assert conflict["code"] == "search_replace_conflict"

    # Inside writing(), candidate selection must be scoped by b.id IN (...) — never a full scan.
    block_selects = [s for s in traced_sql if "FROM blocks b" in s or "FROM search_trigram" in s]
    assert block_selects
    assert all("b.id IN (" in s and "search_trigram" not in s for s in block_selects), block_selects

    with connect() as conn:
        assert (
            conn.execute("SELECT content FROM blocks WHERE id=?", (b1,)).fetchone()[0]
            == "Target comrnercio on page 1"
        )
        assert (
            conn.execute("SELECT content FROM blocks WHERE id=?", (b2,)).fetchone()[0]
            == "Target comrnercio on page 2"
        )
        assert (
            conn.execute("SELECT annotation_revision FROM pages WHERE id=?", (page1,)).fetchone()[0]
            == 0
        )

    # 2. With fresh expected_revisions, unfiltered apply updates only b1 and b2.
    traced_sql.clear()
    applied = _replace(
        pid,
        {
            "find": "comrnercio",
            "replace": "commercio",
            "dry_run": False,
            "expected_revisions": {str(page1): 0, str(page2): 3},
        },
    )
    assert (applied["blocks"], applied["pages"], applied["replacements"]) == (2, 2, 2)
    block_selects = [s for s in traced_sql if "FROM blocks b" in s or "FROM search_trigram" in s]
    assert block_selects
    assert all("b.id IN (" in s and "search_trigram" not in s for s in block_selects), block_selects


def test_search_faceted_filters_and_pagination_totals(project):
    pid, page1 = project
    with connect() as conn:
        col_a = conn.execute(
            "INSERT INTO collections(project_id, name) VALUES (?, 'Cronaca')", (pid,)
        ).lastrowid
        col_b = conn.execute(
            "INSERT INTO collections(project_id, name) VALUES (?, 'Atti')", (pid,)
        ).lastrowid
        conn.execute("UPDATE pages SET collection_id=? WHERE id=?", (col_a, page1))
        page2 = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height, collection_id) "
            "VALUES (?, 'b.png', ?, 1000, 2000, ?)",
            (pid, f"/s/{pid}/b.png", col_b),
        ).lastrowid
        page3 = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height, collection_id) "
            "VALUES (?, 'c.png', ?, 1000, 2000, NULL)",
            (pid, f"/s/{pid}/c.png"),
        ).lastrowid

    b1 = _block(
        page1,
        "Camera di commercio Milano",
        label="Text",
        confirmed=0,
        prefill_source="model",
        order_idx=1,
    )
    b2 = _block(
        page1,
        grid=_grid([["Ramo", "commercio"]]),
        label="Table",
        confirmed=0,
        prefill_source="model",
        order_idx=2,
    )
    b3 = _block(
        page1,
        "Codice di commercio",
        label="Title",
        confirmed=1,
        order_idx=3,
    )
    b4 = _block(
        page2,
        "Registro commercio Genova",
        label="Text",
        confirmed=1,
        order_idx=1,
    )
    b5 = _block(
        page3,
        "Commercio senza collezione",
        label="Text",
        confirmed=0,
        prefill_source="model",
        order_idx=1,
    )

    # Unfiltered returns all 5 blocks across 3 pages
    all_out = _search(pid, "commercio")
    assert _ids(all_out) == [b1, b2, b3, b4, b5]
    assert (all_out["blocks"], all_out["pages"]) == (5, 3)

    # Collection filter: specific collection ID and unassigned ("none")
    col_out = _search(pid, "commercio", collection_id=col_a)
    assert _ids(col_out) == [b1, b2, b3] and (col_out["blocks"], col_out["pages"]) == (3, 1)

    none_out = _search(pid, "commercio", collection_id="none")
    assert _ids(none_out) == [b5] and (none_out["blocks"], none_out["pages"]) == (1, 1)

    # Status filter: draft vs confirmed
    draft_out = _search(pid, "commercio", status="draft")
    assert _ids(draft_out) == [b1, b2, b5] and (draft_out["blocks"], draft_out["pages"]) == (3, 2)

    conf_out = _search(pid, "commercio", status="confirmed")
    assert _ids(conf_out) == [b3, b4] and (conf_out["blocks"], conf_out["pages"]) == (2, 2)

    # Label filter
    title_out = _search(pid, "commercio", label="Title")
    assert _ids(title_out) == [b3] and (title_out["blocks"], title_out["pages"]) == (1, 1)

    # Content type filter: text vs table
    table_out = _search(pid, "commercio", content_type="table")
    assert _ids(table_out) == [b2] and (table_out["blocks"], table_out["pages"]) == (1, 1)

    text_out = _search(pid, "commercio", content_type="text")
    assert _ids(text_out) == [b1, b3, b4, b5] and (text_out["blocks"], text_out["pages"]) == (4, 3)

    # Combined filters + pagination: totals reflect active filters, not just current page slice
    paged = _search(pid, "commercio", status="draft", content_type="text", limit=1, offset=1)
    assert _ids(paged) == [b5] and (paged["blocks"], paged["pages"]) == (2, 2)

    # Stale / unknown collection ID or label returns empty cleanly
    assert _search(pid, "commercio", collection_id=99999) == {"items": [], "blocks": 0, "pages": 0}
    assert _search(pid, "commercio", label="NonExistent") == {"items": [], "blocks": 0, "pages": 0}


@pytest.mark.parametrize(
    "params",
    [
        {"status": "invalid"},
        {"content_type": "image"},
        {"collection_id": "abc"},
        {"collection_id": "0"},
        {"collection_id": "-5"},
    ],
)
def test_search_rejects_invalid_filter_params(project, params):
    pid, _ = project
    with TestClient(app) as client:
        r = client.get(f"/api/projects/{pid}/search", params={"q": "commercio", **params})
    assert r.status_code == 422, r.text


def test_replace_records_pre_and_post_page_revisions_and_restores_cleanly(project):
    pid, page1 = project
    with connect() as conn:
        page2 = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height) VALUES (?, 'p2.png', ?, 1000, 2000)",
            (pid, f"/s/{pid}/p2.png"),
        ).lastrowid
    b1 = _block(page1, "Camera di comrnercio")
    b2 = _block(page2, "Ufficio del comrnercio")

    # Pre-seed an existing snapshot for page2 at revision 0 to verify it is preserved without duplication.
    from app.services import revisions as revisionssvc

    with connect() as conn:
        revisionssvc.record_snapshot(conn, page2, revision=0, actor=None, trigger="autosave")

    out = _replace(
        pid,
        {
            "find": "comrnercio",
            "replace": "commercio",
            "dry_run": False,
            "expected_revisions": {str(page1): 0, str(page2): 0},
        },
    )
    assert out["blocks"] == 2 and out["pages"] == 2

    with connect() as conn:
        p1_revs = conn.execute(
            "SELECT id, revision, trigger, snapshot_json FROM page_revisions WHERE page_id=? ORDER BY id ASC",
            (page1,),
        ).fetchall()
        p2_revs = conn.execute(
            "SELECT id, revision, trigger, snapshot_json FROM page_revisions WHERE page_id=? ORDER BY id ASC",
            (page2,),
        ).fetchall()

    # Both pages have exactly 2 rows: pre-replace (rev 0) and post-replace milestone (rev 1, bulk_replace)
    assert [(r["revision"], r["trigger"]) for r in p1_revs] == [
        (0, "autosave"),
        (1, "bulk_replace"),
    ]
    assert [(r["revision"], r["trigger"]) for r in p2_revs] == [
        (0, "autosave"),
        (1, "bulk_replace"),
    ]
    assert json.loads(p1_revs[0]["snapshot_json"])["blocks"][0]["content"] == "Camera di comrnercio"
    assert json.loads(p1_revs[1]["snapshot_json"])["blocks"][0]["content"] == "Camera di commercio"

    # Restoring page1's pre-replace snapshot reverts the bulk edit.
    with TestClient(app) as client:
        res = client.post(
            f"/api/pages/{page1}/revisions/{p1_revs[0]['id']}/restore",
            json={"expected_revision": 1},
        )
    assert res.status_code == 200, res.text
    with connect() as conn:
        assert (
            conn.execute("SELECT content FROM blocks WHERE id=?", (b1,)).fetchone()[0]
            == "Camera di comrnercio"
        )
        assert (
            conn.execute("SELECT content FROM blocks WHERE id=?", (b2,)).fetchone()[0]
            == "Ufficio del commercio"
        )


def test_replace_conflict_reports_all_conflicting_pages_and_leaves_no_orphan_revisions(project):
    pid, page1 = project
    with connect() as conn:
        page2 = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, pdf_page, width, height) "
            "VALUES (?, '000001_registro_1542.pdf', ?, 13, 1000, 2000)",
            (pid, f"/s/{pid}/registro_1542.pdf"),
        ).lastrowid
        page3 = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, page_no, width, height) "
            "VALUES (?, '000002_catasto_1544.tif', ?, '4r', 1000, 2000)",
            (pid, f"/s/{pid}/catasto_1544.tif"),
        ).lastrowid
    _block(page1, "fiorini 1")
    _block(page2, "fiorini 2")
    _block(page3, "fiorini 3")

    # Simulate concurrent edits on both page2 and page3.
    with connect() as conn:
        conn.execute("UPDATE pages SET annotation_revision = 3 WHERE id=?", (page2,))
        conn.execute("UPDATE pages SET annotation_revision = 9 WHERE id=?", (page3,))

    out = _replace(
        pid,
        {
            "find": "fiorini",
            "replace": "ducati",
            "dry_run": False,
            "expected_revisions": {str(page1): 0, str(page2): 0, str(page3): 1},
        },
        status=409,
    )
    assert out["code"] == "search_replace_conflict"
    assert isinstance(out["detail"], dict)
    assert out["detail"]["conflicting_pages"] == [
        {
            "page_id": page2,
            "label": "registro_1542.pdf · p. 14",
            "expected_revision": 0,
            "current_revision": 3,
        },
        {
            "page_id": page3,
            "label": "catasto_1544.tif · 4r",
            "expected_revision": 1,
            "current_revision": 9,
        },
    ]

    # Zero orphan revisions should exist on any affected page (including non-conflicting page1).
    with connect() as conn:
        count = conn.execute(
            "SELECT COUNT(*) FROM page_revisions WHERE page_id IN (?, ?, ?)",
            (page1, page2, page3),
        ).fetchone()[0]
    assert count == 0
