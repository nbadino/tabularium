"""The full-text index of the transcriptions (`search_index`, SQLite FTS5).

One row per block, keyed by the block id. Triggers on `blocks` and `tables` note in
`search_dirty` every block that changes, whoever writes it; `refresh` indexes those before a
search. The index is derived: deleting it and marking every block dirty rebuilds it.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from rapidfuzz import process
from rapidfuzz.distance import Levenshtein

from ..db import connect
from ..domain import search_text

# Blocks indexed per transaction: a first indexing must not hold the write lock for seconds.
BATCH = 500
# Closest words kept for one word of the query.
MAX_SIMILAR = 200


def _grid(raw: str | None) -> dict | None:
    try:
        grid = json.loads(raw) if raw else None
    except ValueError:
        return None
    return grid if isinstance(grid, dict) else None


def refresh() -> int:
    """Index the blocks written since the last call; how many there were."""
    done = 0
    while True:
        with connect() as conn:
            if conn.execute("SELECT 1 FROM search_dirty LIMIT 1").fetchone() is None:
                return done
            conn.execute("BEGIN IMMEDIATE")
            rows = conn.execute(
                "SELECT d.block_id, b.id, b.content, t.grid_json FROM "
                "(SELECT block_id FROM search_dirty ORDER BY block_id LIMIT ?) d "
                "LEFT JOIN blocks b ON b.id = d.block_id LEFT JOIN tables t ON t.block_id = b.id",
                (BATCH,),
            ).fetchall()
            ids = [(row["block_id"],) for row in rows]
            conn.executemany("DELETE FROM search_index WHERE rowid=?", ids)
            conn.executemany("DELETE FROM search_trigram WHERE rowid=?", ids)
            word_texts: list[tuple[int, str]] = []
            trigram_texts: list[tuple[int, str]] = []
            for row in rows:
                if row["id"] is None:
                    continue
                block_id = row["id"]
                content = row["content"] or ""
                grid = _grid(row["grid_json"])
                words = search_text.indexed_text(content, grid)
                if words:
                    word_texts.append((block_id, words))
                raw = search_text.trigram_text(content, grid)
                if raw:
                    trigram_texts.append((block_id, raw))
            if word_texts:
                conn.executemany("INSERT INTO search_index(rowid, words) VALUES (?, ?)", word_texts)
            if trigram_texts:
                conn.executemany(
                    "INSERT INTO search_trigram(rowid, raw_text) VALUES (?, ?)", trigram_texts
                )
            conn.executemany("DELETE FROM search_dirty WHERE block_id=?", ids)
            conn.commit()
            done += len(rows)


def similar_words(word: str) -> set[str]:
    """The indexed words within the allowed number of letters from `word`."""
    errors = search_text.allowed_errors(word)
    if not errors:
        return set()
    with connect() as conn:
        words = [
            row[0]
            for row in conn.execute(
                "SELECT term FROM search_words WHERE length(term) BETWEEN ? AND ?",
                (len(word) - errors, len(word) + errors),
            )
        ]
    close = process.extract(
        word, words, scorer=Levenshtein.distance, score_cutoff=errors, limit=MAX_SIMILAR
    )
    return {found for found, _, _ in close} - {word}


def find(
    project_id: int,
    expression: str,
    *,
    limit: int,
    offset: int,
    collection_id: int | str | None = None,
    status: str = "all",
    label: str | None = None,
    content_type: str = "all",
) -> tuple[list[dict[str, Any]], int, int]:
    """Matching blocks in page order, with how many blocks and pages match in all."""
    clauses = [
        "search_index MATCH ?",
        "p.project_id = ?",
        "p.deleted_at IS NULL",
        "p.status != 'missing'",
    ]
    params: list[Any] = [expression, project_id]
    if collection_id == "none":
        clauses.append("p.collection_id IS NULL")
    elif isinstance(collection_id, int):
        clauses.append("p.collection_id = ?")
        params.append(collection_id)
    if status == "draft":
        clauses.append("b.confirmed = 0")
    elif status == "confirmed":
        clauses.append("b.confirmed = 1")
    if label:
        clauses.append("b.label = ?")
        params.append(label)
    if content_type == "text":
        clauses.append("t.block_id IS NULL")
    elif content_type == "table":
        clauses.append("t.block_id IS NOT NULL")

    from_where = (
        "FROM search_index JOIN blocks b ON b.id = search_index.rowid "
        "JOIN pages p ON p.id = b.page_id "
        "LEFT JOIN tables t ON t.block_id = b.id "
        f"WHERE {' AND '.join(clauses)}"
    )
    with connect() as conn:
        blocks, pages = conn.execute(
            f"SELECT COUNT(*), COUNT(DISTINCT p.id) {from_where}", params
        ).fetchone()
        rows = conn.execute(
            "SELECT b.id AS block_id, b.page_id, b.label, b.points, b.content, b.confirmed, "
            "b.prefill_source, t.grid_json, "
            f"p.rel_path, p.pdf_page, p.page_no, p.status, p.width, p.height {from_where} "
            "ORDER BY COALESCE(p.sort_order, 2147483647), p.rel_path, p.pdf_page, p.id, "
            "b.order_idx, b.id LIMIT ? OFFSET ?",
            [*params, limit, offset],
        ).fetchall()
    items = []
    for row in rows:
        item = dict(row)
        item["grid"] = _grid(item.pop("grid_json"))
        item["points"] = json.loads(item["points"] or "[]")
        items.append(item)
    return items, int(blocks), int(pages)


def _use_trigram(find: str | None, block_ids: list[int] | None) -> bool:
    return block_ids is None and find is not None and len(find) >= 3 and "\x00" not in find


def _candidates_for_replace_query(
    project_id: int,
    *,
    collection_id: int | str | None = None,
    status: str = "all",
    include_tables: bool = False,
    block_ids: list[int] | None = None,
    find: str | None = None,
) -> tuple[str, list[Any]]:
    use_trigram = _use_trigram(find, block_ids)
    clauses: list[str] = []
    params: list[Any] = []
    if use_trigram:
        assert find is not None
        from_clause = (
            "FROM search_trigram "
            "JOIN blocks b ON b.id = search_trigram.rowid "
            "JOIN pages p ON p.id = b.page_id "
            "LEFT JOIN tables t ON t.block_id = b.id "
        )
        clauses.append("search_trigram MATCH ?")
        params.append(search_text.trigram_query(find))
    else:
        from_clause = "FROM blocks b JOIN pages p ON p.id = b.page_id LEFT JOIN tables t ON t.block_id = b.id "
    clauses.extend(["p.project_id = ?", "p.status != 'missing'", "p.deleted_at IS NULL"])
    params.append(project_id)
    if collection_id == "none":
        clauses.append("p.collection_id IS NULL")
    elif isinstance(collection_id, int):
        clauses.append("p.collection_id = ?")
        params.append(collection_id)
    if status == "draft":
        clauses.append("b.confirmed = 0")
    elif status == "confirmed":
        clauses.append("b.confirmed = 1")
    if not include_tables:
        clauses.append("t.block_id IS NULL")
    if block_ids is not None:
        placeholders = ",".join("?" for _ in block_ids)
        clauses.append(f"b.id IN ({placeholders})")
        params.extend(int(bid) for bid in block_ids)
    sql = (
        "SELECT b.id AS block_id, b.page_id, b.label, b.points, b.content, b.confirmed, "
        "b.prefill_source, t.grid_json, "
        "p.rel_path, p.pdf_page, p.page_no, p.status, p.width, p.height, p.annotation_revision "
        f"{from_clause}"
        f"WHERE {' AND '.join(clauses)} "
        "ORDER BY COALESCE(p.sort_order, 2147483647), p.rel_path, p.pdf_page, p.id, b.order_idx, b.id"
    )
    return sql, params


def _row_to_candidate(row: Any) -> dict[str, Any]:
    item = dict(row)
    raw_grid = item.pop("grid_json")
    item["grid"] = _grid(raw_grid) if raw_grid else None
    return item


@contextmanager
def iter_candidates_for_replace(
    project_id: int,
    *,
    collection_id: int | str | None = None,
    status: str = "all",
    include_tables: bool = False,
    block_ids: list[int] | None = None,
    find: str | None = None,
    conn=None,
) -> Iterator[Iterator[dict[str, Any]]]:
    """Stream candidate blocks for project-wide find & replace, deferring `points` JSON decoding."""
    if block_ids is not None and len(block_ids) == 0:
        yield iter(())
        return
    sql, params = _candidates_for_replace_query(
        project_id,
        collection_id=collection_id,
        status=status,
        include_tables=include_tables,
        block_ids=block_ids,
        find=find,
    )
    if conn is not None:
        cursor = conn.execute(sql, params)
        yield (_row_to_candidate(row) for row in cursor)
    else:
        with connect() as own:
            cursor = own.execute(sql, params)
            yield (_row_to_candidate(row) for row in cursor)


def candidates_for_replace(
    project_id: int,
    *,
    collection_id: int | str | None = None,
    status: str = "all",
    include_tables: bool = False,
    block_ids: list[int] | None = None,
    find: str | None = None,
    conn=None,
) -> list[dict[str, Any]]:
    """Candidate blocks for project-wide find & replace, in page and reading order."""
    with iter_candidates_for_replace(
        project_id,
        collection_id=collection_id,
        status=status,
        include_tables=include_tables,
        block_ids=block_ids,
        find=find,
        conn=conn,
    ) as rows:
        return list(rows)
