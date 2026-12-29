"""Page lookups shared by the HTTP layer (P7.1 of `docs/architecture/program.md`).

The API needs to know which project a page or a block belongs to before it can
authorize the request; that is a read, and it belongs here rather than in a router.
"""

from __future__ import annotations

import json
import zlib
from collections.abc import Callable, Iterator
from contextlib import closing
from typing import Any

from ..db import connect
from . import page_tags as page_tag_store


def get(page_id: int, *, include_deleted: bool = False) -> dict[str, Any] | None:
    clause = "" if include_deleted else " AND deleted_at IS NULL"
    with connect() as conn:
        row = conn.execute(f"SELECT * FROM pages WHERE id=?{clause}", (page_id,)).fetchone()
    return dict(row) if row is not None else None


def get_many(page_ids: list[int], *, include_deleted: bool = False) -> dict[int, dict[str, Any]]:
    """Fetch `{page_id: row_dict}` for the requested page ids in bounded chunks."""
    unique_ids = list(dict.fromkeys(int(pid) for pid in page_ids))
    if not unique_ids:
        return {}
    clause = "" if include_deleted else " AND deleted_at IS NULL"
    out: dict[int, dict[str, Any]] = {}
    with connect() as conn:
        for i in range(0, len(unique_ids), _SQLITE_BIND_CHUNK):
            chunk = unique_ids[i : i + _SQLITE_BIND_CHUNK]
            marks = ",".join("?" for _ in chunk)
            rows = conn.execute(
                f"SELECT * FROM pages WHERE id IN ({marks}){clause}",
                tuple(chunk),
            ).fetchall()
            for row in rows:
                out[int(row["id"])] = dict(row)
    return out


_LIST_COLUMNS = ", ".join(
    f"pages.{c}"
    for c in (
        "id",
        "project_id",
        "rel_path",
        "source_kind",
        "pdf_page",
        "width",
        "height",
        "issue_date",
        "issue_no",
        "page_no",
        "page_type",
        "status",
        "annotation_revision",
        "created_at",
        "collection_id",
        "sort_order",
    )
)

_ORDER_BY_PAGE = "COALESCE(sort_order, 2147483647), rel_path, pdf_page, id"
_ORDER_BY_MP = "COALESCE(mp.sort_order, 2147483647), mp.rel_path, mp.pdf_page, mp.id"
_ORDER_BY_P = "COALESCE(p.sort_order, 2147483647), p.rel_path, p.pdf_page, p.id"
_NEXT_SORT_ORDER_SQL = (
    "(SELECT MAX(sort_order) + 1 FROM pages WHERE project_id=? AND deleted_at IS NULL)"
)


def _list_for_project_sql(where: str, newer: str) -> str:
    """SQL for `list_for_project`, scoped to matched page IDs before aggregating `blocks`."""
    return (
        "WITH matched_pages AS MATERIALIZED ("
        f"SELECT {_LIST_COLUMNS} FROM pages WHERE {where}{newer} "
        f"ORDER BY {_ORDER_BY_PAGE} LIMIT ?"
        ") "
        "SELECT mp.*, COALESCE(b.blocks, 0) AS blocks, COALESCE(b.drafts, 0) AS drafts "
        "FROM matched_pages mp "
        "LEFT JOIN ("
        "SELECT page_id, COUNT(*) AS blocks, "
        "SUM(CASE WHEN confirmed=0 AND prefill_source IS NOT NULL THEN 1 ELSE 0 END) AS drafts "
        "FROM blocks WHERE page_id IN (SELECT id FROM matched_pages) GROUP BY page_id"
        ") b ON b.page_id = mp.id "
        f"ORDER BY {_ORDER_BY_MP}"
    )


def list_for_project(
    project_id: int,
    *,
    page_type: str | None = None,
    status: str | None = None,
    collection: int | str | None = None,
    tag_ids: list[int] | None = None,
    limit: int | None = None,
    after_id: int | None = None,
) -> tuple[list[dict[str, Any]], int]:
    """A project's pages with their block/draft counts, and the total before the limit.

    `collection` is a collection id, `"none"` for the pages without one, or `None`
    for every page. `tag_ids` filters by project page tags with AND semantics.
    `after_id` keeps only the pages created after that id (the
    list polled during an import asks only for the new ones); `total` still
    counts every matching page.

    Only the columns the list shows: `SELECT pages.*` also dragged `meta_json`
    and two absolute paths through the sort, and on a 15,000-page project that
    tripled the query time.
    """
    where = "project_id=? AND deleted_at IS NULL"
    params: list = [project_id]
    if collection == "none":
        where += " AND collection_id IS NULL"
    elif collection is not None:
        where += " AND collection_id=?"
        params.append(int(collection))
    if page_type:
        where += " AND page_type=?"
        params.append(page_type)
    if status:
        where += " AND status=?"
        params.append(status)
    else:
        # A new scan marks removed sources as missing: they keep their annotations
        # and results but do not appear in the active work.
        where += " AND status != 'missing'"
    unique_tags = list(dict.fromkeys(int(tid) for tid in (tag_ids or [])))
    if unique_tags:
        marks = ",".join("?" for _ in unique_tags)
        where += (
            " AND pages.id IN ("
            "SELECT pta.page_id "
            "FROM page_tag_assignments pta "
            "JOIN page_tags pt ON pt.id = pta.tag_id "
            f"WHERE pt.project_id = ? AND pta.tag_id IN ({marks}) "
            "GROUP BY pta.page_id "
            "HAVING COUNT(DISTINCT pta.tag_id) = ?"
            ")"
        )
        params.extend([project_id, *unique_tags, len(unique_tags)])
    with connect() as conn:
        total = conn.execute(f"SELECT COUNT(*) FROM pages WHERE {where}", params).fetchone()[0]
        newer = ""
        newer_params: list = []
        if after_id is not None:
            newer = " AND pages.id > ?"
            newer_params.append(after_id)
        # Plain tuples, zipped once with the column names: building a
        # `sqlite3.Row` and then a dict per page cost more than the query itself.
        cur = conn.cursor()
        cur.row_factory = None
        cur.execute(
            _list_for_project_sql(where, newer),
            (*params, *newer_params, -1 if limit is None else limit),
        )
        names = [d[0] for d in cur.description]
        rows = [dict(zip(names, row)) for row in cur.fetchall()]
        if rows:
            tag_map = page_tag_store.tags_by_page_ids(
                project_id, [int(r["id"]) for r in rows], conn=conn
            )
            for r in rows:
                r["tag_ids"] = tag_map.get(int(r["id"]), [])
    return rows, int(total)


_SQLITE_BIND_CHUNK = 500


def grid_hash(grid_json: str | None) -> str:
    """Stable content fingerprint of a serialized table grid (UTF-8 length + CRC32)."""
    raw = (grid_json or "").encode()
    return f"{len(raw)}:{zlib.crc32(raw):08x}"


def sum_failures_inputs(project_id: int) -> list[tuple[int, int, str | None]]:
    """`(page_id, block_id, grid_hash)` for every table of the project."""
    with connect() as conn:
        cur = conn.cursor()
        cur.row_factory = None
        return cur.execute(
            "SELECT b.page_id, t.block_id, t.grid_hash "
            "FROM tables t INDEXED BY idx_tables_block_hash "
            "JOIN blocks b ON b.id = t.block_id JOIN pages p ON p.id = b.page_id "
            "WHERE p.project_id = ? AND p.deleted_at IS NULL",
            (project_id,),
        ).fetchall()


def table_grids_by_block_ids(block_ids: list[int]) -> dict[int, str]:
    """Fetch `{block_id: grid_json}` for the requested block ids in bounded chunks."""
    if not block_ids:
        return {}
    out: dict[int, str] = {}
    with connect() as conn:
        for i in range(0, len(block_ids), _SQLITE_BIND_CHUNK):
            chunk = block_ids[i : i + _SQLITE_BIND_CHUNK]
            marks = ",".join("?" for _ in chunk)
            rows = conn.execute(
                f"SELECT block_id, grid_json FROM tables WHERE block_id IN ({marks})",
                tuple(chunk),
            ).fetchall()
            for row in rows:
                out[int(row["block_id"])] = row["grid_json"]
    return out


def active_table_grids_by_block_ids(block_ids: list[int]) -> dict[int, str]:
    """Fetch `{block_id: grid_json}` only for blocks on non-deleted pages."""
    if not block_ids:
        return {}
    out: dict[int, str] = {}
    with connect() as conn:
        for i in range(0, len(block_ids), _SQLITE_BIND_CHUNK):
            chunk = block_ids[i : i + _SQLITE_BIND_CHUNK]
            marks = ",".join("?" for _ in chunk)
            rows = conn.execute(
                "SELECT t.block_id, t.grid_json "
                "FROM tables t "
                "JOIN blocks b ON b.id = t.block_id "
                "JOIN pages p ON p.id = b.page_id "
                f"WHERE t.block_id IN ({marks}) AND p.deleted_at IS NULL",
                tuple(chunk),
            ).fetchall()
            for row in rows:
                out[int(row["block_id"])] = row["grid_json"]
    return out


def backfill_grid_hashes(pairs: list[tuple[str, int]]) -> None:
    """Backfill `grid_hash` for rows whose stored hash is NULL or empty."""
    if not pairs:
        return
    with connect() as conn:
        conn.executemany(
            "UPDATE tables SET grid_hash=? WHERE block_id=? AND (grid_hash IS NULL OR grid_hash = '')",
            pairs,
        )


def project_tables(project_id: int, *, verified_only: bool = False) -> Iterator[dict[str, Any]]:
    """Every table of the project with its page, in archive order, one at a time.

    On an approved page the drafts nobody verified are left out, as in the datasets.
    """
    with closing(connect()) as conn:
        for row in conn.execute(
            "SELECT b.id AS block_id, b.confirmed, b.prefill_source, b.recognition_run_id, t.grid_json, "
            "p.id AS page_id, p.rel_path, "
            "p.pdf_page, p.page_no, p.issue_date FROM tables t JOIN blocks b ON b.id = t.block_id "
            "JOIN pages p ON p.id = b.page_id WHERE p.project_id = ? AND p.deleted_at IS NULL AND p.status != 'missing' "
            "AND (b.confirmed = 1 OR (? = 0 AND p.status NOT IN ('approved', 'exported'))) "
            f"ORDER BY {_ORDER_BY_P}, b.order_idx, b.id",
            (project_id, int(verified_only)),
        ):
            yield dict(row)


def update_fields(page_id: int, updates: dict[str, Any]) -> None:
    assignments = ", ".join(f"{key}=?" for key in updates)
    with connect() as conn:
        conn.execute(f"UPDATE pages SET {assignments} WHERE id=?", (*updates.values(), page_id))


def project_of_page(page_id: int) -> int | None:
    with connect() as conn:
        row = conn.execute("SELECT project_id FROM pages WHERE id=?", (page_id,)).fetchone()
    return int(row["project_id"]) if row is not None else None


def project_of_block(block_id: int) -> int | None:
    with connect() as conn:
        row = conn.execute(
            "SELECT p.project_id FROM blocks b JOIN pages p ON p.id=b.page_id WHERE b.id=?",
            (block_id,),
        ).fetchone()
    return int(row["project_id"]) if row is not None else None


def reviews(page_id: int) -> list[dict[str, Any]]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT * FROM page_reviews WHERE page_id=? ORDER BY id DESC", (page_id,)
        ).fetchall()
    return [dict(row) for row in rows]


def add_review(page_id: int, *, reviewer: str, status: str, errors: list, notes: str | None) -> int:
    with connect() as conn:
        cursor = conn.execute(
            "INSERT INTO page_reviews (page_id, reviewer, status, errors_json, notes) "
            "VALUES (?,?,?,?,?)",
            (page_id, reviewer, status, json.dumps(errors, ensure_ascii=False), notes),
        )
        if status == "pass":
            conn.execute(
                "UPDATE pages SET status='qa' WHERE id=? AND status IN ('annotated','review')",
                (page_id,),
            )
        elif status == "fail":
            conn.execute(
                "UPDATE pages SET status='review' WHERE id=? AND status != 'approved'",
                (page_id,),
            )
        return int(cursor.lastrowid or 0)


def all_for_project(project_id: int) -> list[dict[str, Any]]:
    """Every active page of a project, in reading order."""
    with connect() as conn:
        rows = conn.execute(
            f"SELECT * FROM pages WHERE project_id=? AND deleted_at IS NULL ORDER BY {_ORDER_BY_PAGE}",
            (project_id,),
        ).fetchall()
    return [dict(row) for row in rows]


def existing_paths(project_id: int) -> list[dict[str, Any]]:
    """Pages that are still available, with their source path (for the missing check)."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT id, abs_path FROM pages WHERE project_id=? AND deleted_at IS NULL AND status != 'missing'",
            (project_id,),
        ).fetchall()
    return [dict(row) for row in rows]


def mark_missing(page_ids: list[int], conn=None) -> int:
    if not page_ids:
        return 0
    statement = "UPDATE pages SET status='missing' WHERE id=?"
    if conn is not None:
        conn.executemany(statement, ((page_id,) for page_id in page_ids))
        return len(page_ids)
    with connect() as own:
        own.executemany(statement, ((page_id,) for page_id in page_ids))
    return len(page_ids)


def insert_image_page(
    conn,
    *,
    project_id: int,
    rel_path: str,
    abs_path: str,
    width: int,
    height: int,
    issue_no: str | None,
    page_no: str | None,
    page_type: str | None,
    meta_json: str,
    collection_id: int | None = None,
    content_sha256: str | None = None,
    file_size: int | None = None,
) -> int | None:
    """Insert an image page; `None` when the path is already there.

    An existing row whose status is missing is reactivated instead: a file restored
    after a mistaken deletion gets its annotations back, which is the whole reason the
    missing status exists.
    """
    cursor = conn.execute(
        "INSERT OR IGNORE INTO pages "
        "(project_id, rel_path, abs_path, source_kind, width, height, "
        "issue_no, page_no, page_type, meta_json, collection_id, content_sha256, file_size, sort_order) "
        f"VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,{_NEXT_SORT_ORDER_SQL})",
        (
            project_id,
            rel_path,
            abs_path,
            "image",
            width,
            height,
            issue_no,
            page_no,
            page_type,
            meta_json,
            collection_id,
            content_sha256,
            file_size,
            project_id,
        ),
    )
    if cursor.rowcount == 0:
        conn.execute(
            "UPDATE pages SET status='new' WHERE project_id=? AND abs_path=? AND status='missing' AND deleted_at IS NULL",
            (project_id, abs_path),
        )
        return None
    return int(cursor.lastrowid or 0)


def sources(project_id: int, page_ids: set[int]) -> list[dict[str, Any]]:
    """What identifies the source of each of these pages, in archive order."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT id, rel_path, pdf_page, page_no, issue_date, status, width, height, content_sha256, meta_json "
            f"FROM pages WHERE project_id=? AND deleted_at IS NULL ORDER BY {_ORDER_BY_PAGE}",
            (project_id,),
        )
        return [dict(row) for row in rows if row["id"] in page_ids]


def iiif_canvases(project_id: int) -> set[str]:
    """The library pages (IIIF canvas ids) the project already has."""
    with connect() as conn:
        return {
            row[0]
            for row in conn.execute(
                "SELECT json_extract(meta_json, '$.iiif.canvas') FROM pages "
                "WHERE project_id=? AND deleted_at IS NULL AND status != 'missing' AND meta_json LIKE '%\"iiif\"%' "
                "AND json_valid(meta_json)",
                (project_id,),
            )
            if row[0]
        }


def insert_pdf_page(
    conn,
    *,
    project_id: int,
    rel_path: str,
    abs_path: str,
    pdf_page: int,
    width: int,
    height: int,
    issue_no: str | None,
    page_no: str | None,
    page_type: str | None,
    meta_json: str,
    collection_id: int | None = None,
    content_sha256: str | None = None,
    file_size: int | None = None,
) -> int | None:
    cursor = conn.execute(
        "INSERT OR IGNORE INTO pages "
        "(project_id, rel_path, abs_path, source_kind, pdf_page, width, height, "
        "issue_no, page_no, page_type, meta_json, collection_id, content_sha256, file_size, sort_order) "
        f"VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,{_NEXT_SORT_ORDER_SQL})",
        (
            project_id,
            rel_path,
            abs_path,
            "pdf",
            pdf_page,
            width,
            height,
            issue_no,
            page_no,
            page_type,
            meta_json,
            collection_id,
            content_sha256,
            file_size,
            project_id,
        ),
    )
    if cursor.rowcount == 0:
        conn.execute(
            "UPDATE pages SET status='new' WHERE project_id=? AND abs_path=? "
            "AND pdf_page=? AND status='missing' AND deleted_at IS NULL",
            (project_id, abs_path, pdf_page),
        )
        return None
    return int(cursor.lastrowid or 0)


def content_rows(conn, project_id: int) -> list[Any]:
    """Source files of a project's available pages, with their hash and size (content dedup)."""
    return conn.execute(
        "SELECT DISTINCT abs_path, rel_path, content_sha256, file_size FROM pages "
        "WHERE project_id=? AND deleted_at IS NULL AND status != 'missing'",
        (project_id,),
    ).fetchall()


def set_content(conn, project_id: int, abs_path: str, sha: str, size: int) -> None:
    """Record the hash and size of a source file on every page that comes from it."""
    conn.execute(
        "UPDATE pages SET content_sha256=?, file_size=? WHERE project_id=? AND abs_path=?",
        (sha, size, project_id, abs_path),
    )


def next_unhashed(conn, skip: set[str]) -> Any | None:
    """One page source with no content hash yet, other than the paths in `skip`."""
    marks = ",".join("?" * len(skip))
    return conn.execute(
        "SELECT project_id, abs_path FROM pages WHERE content_sha256 IS NULL "
        + (f"AND abs_path NOT IN ({marks}) " if skip else "")
        + "LIMIT 1",
        tuple(skip),
    ).fetchone()


def path_registered(conn, project_id: int, abs_path: str) -> bool:
    """True when an active page of the project already comes from this source path."""
    return (
        conn.execute(
            "SELECT 1 FROM pages WHERE project_id=? AND abs_path=? AND deleted_at IS NULL LIMIT 1",
            (project_id, abs_path),
        ).fetchone()
        is not None
    )


def registered_pdf_pages(conn, project_id: int, abs_path: str) -> set[int]:
    rows = conn.execute(
        "SELECT pdf_page FROM pages WHERE project_id=? AND abs_path=? "
        "AND pdf_page IS NOT NULL AND deleted_at IS NULL",
        (project_id, abs_path),
    ).fetchall()
    return {int(row["pdf_page"]) for row in rows}


def revive_pdf_pages(conn, project_id: int, abs_path: str) -> None:
    """A PDF found again: its pages marked missing come back, as `insert_pdf_page` does."""
    conn.execute(
        "UPDATE pages SET status='new' WHERE project_id=? AND abs_path=? "
        "AND pdf_page IS NOT NULL AND status='missing' AND deleted_at IS NULL",
        (project_id, abs_path),
    )


def set_thumb(conn, page_id: int, thumb: str) -> None:
    conn.execute("UPDATE pages SET thumb_path=? WHERE id=?", (str(thumb), page_id))


def set_meta(conn, page_id: int, meta_json: str) -> None:
    conn.execute("UPDATE pages SET meta_json=? WHERE id=?", (meta_json, page_id))


def ordered_blocks(page_id: int, conn=None) -> list[dict[str, Any]]:
    statement = "SELECT * FROM blocks WHERE page_id=? ORDER BY id"
    if conn is not None:
        rows = conn.execute(statement, (page_id,)).fetchall()
    else:
        with connect() as own:
            rows = own.execute(statement, (page_id,)).fetchall()
    return [dict(row) for row in rows]


def confirm_blocks(page_id: int, conn) -> int:
    """Accept every unconfirmed block of the page; returns how many."""
    return conn.execute(
        "UPDATE blocks SET confirmed=1 WHERE page_id=? AND confirmed=0", (page_id,)
    ).rowcount


def confirmed_tables(page_id: int, conn) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT b.id, b.prefill_source, t.grid_json FROM blocks b "
        "JOIN tables t ON t.block_id=b.id "
        "WHERE b.page_id=? AND b.label='Table' AND b.confirmed=1",
        (page_id,),
    ).fetchall()
    return [dict(row) for row in rows]


def table_grid(block_id: int, conn=None) -> str | None:
    statement = "SELECT grid_json FROM tables WHERE block_id=?"
    if conn is not None:
        row = conn.execute(statement, (block_id,)).fetchone()
    else:
        with connect() as own:
            row = own.execute(statement, (block_id,)).fetchone()
    return row["grid_json"] if row is not None else None


def set_table_grid(block_id: int, grid_json: str, conn) -> None:
    conn.execute(
        "UPDATE tables SET grid_json=?, grid_hash=?, updated_at=datetime('now') WHERE block_id=?",
        (grid_json, grid_hash(grid_json), block_id),
    )


def bump_revision(page_id: int, conn) -> int:
    conn.execute(
        "UPDATE pages SET annotation_revision=annotation_revision+1 WHERE id=?", (page_id,)
    )
    return revision(page_id, conn)


def revision(page_id: int, conn=None) -> int:
    statement = "SELECT annotation_revision FROM pages WHERE id=?"
    if conn is not None:
        row = conn.execute(statement, (page_id,)).fetchone()
    else:
        with connect() as own:
            row = own.execute(statement, (page_id,)).fetchone()
    return int(row[0]) if row is not None else 0


def has_passing_review(page_id: int, conn) -> bool:
    return (
        conn.execute(
            "SELECT 1 FROM page_reviews WHERE page_id=? AND status='pass' LIMIT 1", (page_id,)
        ).fetchone()
        is not None
    )


def set_status(page_id: int, status: str, conn) -> None:
    conn.execute("UPDATE pages SET status=? WHERE id=?", (status, page_id))


def ids_of_project(project_id: int, conn) -> list[int]:
    rows = conn.execute(
        f"SELECT id FROM pages WHERE project_id=? AND deleted_at IS NULL AND status != 'missing' ORDER BY {_ORDER_BY_PAGE}",
        (project_id,),
    ).fetchall()
    return [int(row["id"]) for row in rows]


def in_active_recognition(page_ids: list[int]) -> bool:
    """Whether a queued or running recognition is working on one of the pages."""
    if not page_ids:
        return False
    marks = ",".join("?" * len(page_ids))
    with connect() as conn:
        row = conn.execute(
            "SELECT 1 FROM recognition_run_items i JOIN recognition_runs r ON r.id=i.run_id "
            f"WHERE r.state IN ('queued','running') AND i.page_id IN ({marks}) LIMIT 1",
            tuple(page_ids),
        ).fetchone()
    return row is not None


def path_in_use(conn, abs_path: str) -> bool:
    return (
        conn.execute("SELECT 1 FROM pages WHERE abs_path=? LIMIT 1", (abs_path,)).fetchone()
        is not None
    )


def active_with_block_counts(project_id: int) -> list[dict[str, Any]]:
    """Active pages of a project with total, draft, and human block counts."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT p.id, p.rel_path, p.abs_path, p.status, p.page_no, "
            "COALESCE(b.total, 0) AS total_blocks, "
            "COALESCE(b.drafts, 0) AS draft_blocks, "
            "COALESCE(b.human, 0) AS human_blocks "
            "FROM pages p "
            "LEFT JOIN ("
            "  SELECT page_id, "
            "    COUNT(*) AS total, "
            "    SUM(CASE WHEN prefill_source IS NOT NULL AND confirmed=0 AND edited=0 THEN 1 ELSE 0 END) AS drafts, "
            "    SUM(CASE WHEN prefill_source IS NULL OR confirmed=1 OR edited=1 THEN 1 ELSE 0 END) AS human "
            "  FROM blocks GROUP BY page_id"
            ") b ON b.page_id = p.id "
            "WHERE p.project_id=? AND p.deleted_at IS NULL AND p.status != 'missing' "
            f"ORDER BY {_ORDER_BY_P}",
            (project_id,),
        ).fetchall()
    return [dict(row) for row in rows]


def soft_delete_rows(
    conn,
    project_id: int,
    page_ids: list[int],
    *,
    deleted_at: str,
    deleted_by: int | None,
) -> list[dict[str, Any]]:
    """Soft-delete active pages by setting deleted_at/deleted_by; returns the trashed rows."""
    if not page_ids:
        return []
    marks = ",".join("?" * len(page_ids))
    rows = conn.execute(
        f"SELECT id, abs_path, source_kind, rel_path FROM pages "
        f"WHERE project_id=? AND deleted_at IS NULL AND id IN ({marks})",
        (project_id, *page_ids),
    ).fetchall()
    if not rows:
        return []
    found_ids = [int(r["id"]) for r in rows]
    found_marks = ",".join("?" * len(found_ids))
    conn.execute(
        f"UPDATE collections SET cover_page_id=NULL WHERE project_id=? AND cover_page_id IN ({found_marks})",
        (project_id, *found_ids),
    )
    conn.execute(
        f"UPDATE pages SET deleted_at=?, deleted_by=? WHERE project_id=? AND id IN ({found_marks})",
        (deleted_at, deleted_by, project_id, *found_ids),
    )
    return [dict(row) for row in rows]


def list_trashed_for_project(project_id: int) -> list[dict[str, Any]]:
    """Soft-deleted pages of an active project, newest deleted first."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT p.id, p.project_id, p.rel_path, p.source_kind, p.pdf_page, p.width, p.height, "
            "p.status, p.deleted_at, p.deleted_by, u.username AS deleted_by_name, "
            "COALESCE(b.blocks, 0) AS blocks "
            "FROM pages p "
            "LEFT JOIN users u ON u.id = p.deleted_by "
            "LEFT JOIN (SELECT page_id, COUNT(*) AS blocks FROM blocks GROUP BY page_id) b "
            "  ON b.page_id = p.id "
            "WHERE p.project_id=? AND p.deleted_at IS NOT NULL "
            "ORDER BY p.deleted_at DESC, p.id DESC",
            (project_id,),
        ).fetchall()
    return [dict(row) for row in rows]


def get_trashed_for_project(conn, project_id: int, page_ids: list[int]) -> list[dict[str, Any]]:
    if not page_ids:
        return []
    marks = ",".join("?" * len(page_ids))
    rows = conn.execute(
        f"SELECT id, project_id, rel_path, abs_path, source_kind, pdf_page, deleted_at "
        f"FROM pages WHERE project_id=? AND deleted_at IS NOT NULL AND id IN ({marks})",
        (project_id, *page_ids),
    ).fetchall()
    return [dict(row) for row in rows]


def has_active_path_conflict(conn, project_id: int, abs_path: str, pdf_page: int | None) -> bool:
    row = conn.execute(
        "SELECT 1 FROM pages WHERE project_id=? AND abs_path=? "
        "AND COALESCE(pdf_page, -1)=COALESCE(?, -1) AND deleted_at IS NULL LIMIT 1",
        (project_id, abs_path, pdf_page),
    ).fetchone()
    return row is not None


def restore_rows(conn, project_id: int, page_ids: list[int]) -> list[int]:
    if not page_ids:
        return []
    marks = ",".join("?" * len(page_ids))
    rows = conn.execute(
        f"SELECT id FROM pages WHERE project_id=? AND deleted_at IS NOT NULL AND id IN ({marks})",
        (project_id, *page_ids),
    ).fetchall()
    found_ids = [int(r["id"]) for r in rows]
    if not found_ids:
        return []
    found_marks = ",".join("?" * len(found_ids))
    conn.execute(
        f"UPDATE pages SET deleted_at=NULL, deleted_by=NULL WHERE project_id=? AND id IN ({found_marks})",
        (project_id, *found_ids),
    )
    missing_order = conn.execute(
        f"SELECT id FROM pages WHERE project_id=? AND id IN ({found_marks}) AND sort_order IS NULL "
        f"ORDER BY {_ORDER_BY_PAGE}",
        (project_id, *found_ids),
    ).fetchall()
    next_order = _next_sort_order(conn, project_id)
    if missing_order and next_order is not None:
        conn.executemany(
            "UPDATE pages SET sort_order=? WHERE id=? AND project_id=?",
            [(next_order + idx, int(r["id"]), project_id) for idx, r in enumerate(missing_order)],
        )
    return found_ids


def purge_rows(conn, project_id: int, page_ids: list[int]) -> list[dict[str, Any]]:
    """Permanently delete soft-deleted pages; returns the purged rows."""
    if not page_ids:
        return []
    marks = ",".join("?" * len(page_ids))
    rows = conn.execute(
        f"SELECT id, abs_path, source_kind, rel_path FROM pages "
        f"WHERE project_id=? AND deleted_at IS NOT NULL AND id IN ({marks})",
        (project_id, *page_ids),
    ).fetchall()
    if not rows:
        return []
    found_ids = [int(r["id"]) for r in rows]
    found_marks = ",".join("?" * len(found_ids))
    conn.execute(
        f"DELETE FROM pages WHERE project_id=? AND id IN ({found_marks})",
        (project_id, *found_ids),
    )
    return [dict(row) for row in rows]


def expired_trashed_pages(conn, cutoff_iso: str) -> list[dict[str, Any]]:
    """Soft-deleted pages in active projects older than `cutoff_iso`."""
    rows = conn.execute(
        "SELECT p.id, p.project_id, p.abs_path, p.source_kind "
        "FROM pages p JOIN projects pr ON pr.id = p.project_id "
        "WHERE pr.deleted_at IS NULL AND p.deleted_at IS NOT NULL AND p.deleted_at < ?",
        (cutoff_iso,),
    ).fetchall()
    return [dict(row) for row in rows]


def _next_sort_order(conn, project_id: int) -> int | None:
    """The place after the last page, or `None` while the project has no manual order."""
    row = conn.execute(
        "SELECT MAX(sort_order) + 1 FROM pages WHERE project_id=? AND deleted_at IS NULL",
        (project_id,),
    ).fetchone()
    return row[0]


def reorder_in_transaction(
    project_id: int,
    compute_order: Callable[[list[dict[str, Any]]], list[int]],
) -> list[dict[str, int]]:
    """Atomically read active pages, compute their new order, and re-index `sort_order` 1..N."""
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        rows = [
            dict(row)
            for row in conn.execute(
                "SELECT id, rel_path, pdf_page, sort_order FROM pages "
                f"WHERE project_id=? AND deleted_at IS NULL AND status != 'missing' "
                f"ORDER BY {_ORDER_BY_PAGE}",
                (project_id,),
            ).fetchall()
        ]
        new_ids = compute_order(rows)
        if new_ids:
            conn.executemany(
                "UPDATE pages SET sort_order=? WHERE id=? AND project_id=?",
                [(idx + 1, pid, project_id) for idx, pid in enumerate(new_ids)],
            )
        conn.commit()
    return [{"id": pid, "sort_order": idx + 1} for idx, pid in enumerate(new_ids)]
