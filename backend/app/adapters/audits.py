"""SQLite adapter for quality audits (`quality_audits` and `quality_audit_cells`).

`quality_audit_cells` intentionally omits foreign keys on `block_id` and `page_id` so deleting
a table or page never destroys recorded audit evidence.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Any

from ..db import connect

_CHUNK = 500


def _now_iso() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def _decode_audit(row: Any) -> dict[str, Any]:
    item = dict(row)
    for src, dst, default in (
        ("columns_json", "columns", []),
        ("scope_json", "scope", {}),
        ("strata_counts_json", "strata_counts", {}),
    ):
        try:
            parsed = json.loads(item.pop(src) or json.dumps(default))
        except (TypeError, ValueError):
            parsed = default
        item[dst] = parsed
    # NULL: drawn before page risk was frozen at the draw (migration v44).
    raw_snapshot = item.pop("risk_snapshot_json")
    item["risk_snapshot"] = json.loads(raw_snapshot) if raw_snapshot else None
    return item


def list_for_project(project_id: int, series_key: str | None = None) -> list[dict[str, Any]]:
    """Return quality audits for ``project_id``, newest first."""
    with connect() as conn:
        if series_key:
            rows = conn.execute(
                "SELECT * FROM quality_audits WHERE project_id=? AND series_key=? "
                "ORDER BY created_at DESC, id DESC",
                (project_id, series_key),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM quality_audits WHERE project_id=? ORDER BY created_at DESC, id DESC",
                (project_id,),
            ).fetchall()
    return [_decode_audit(row) for row in rows]


def get(project_id: int, audit_id: int) -> dict[str, Any] | None:
    """Fetch one quality audit scoped strictly to ``project_id``."""
    with connect() as conn:
        row = conn.execute(
            "SELECT * FROM quality_audits WHERE id=? AND project_id=?",
            (audit_id, project_id),
        ).fetchone()
    return _decode_audit(row) if row is not None else None


def get_cell(audit_id: int, cell_id: int) -> dict[str, Any] | None:
    """Fetch one sampled cell belonging to ``audit_id``."""
    with connect() as conn:
        row = conn.execute(
            "SELECT * FROM quality_audit_cells WHERE id=? AND audit_id=?",
            (cell_id, audit_id),
        ).fetchone()
    if row is None:
        return None
    item = dict(row)
    item["illegible"] = bool(item["illegible"])
    return item


def list_cells(audit_id: int) -> list[dict[str, Any]]:
    """Fetch all sampled cells for ``audit_id`` in deterministic draw order."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT * FROM quality_audit_cells WHERE audit_id=? ORDER BY id ASC",
            (audit_id,),
        ).fetchall()
    out: list[dict[str, Any]] = []
    for row in rows:
        item = dict(row)
        item["illegible"] = bool(item["illegible"])
        out.append(item)
    return out


def create_audit_with_cells(
    *,
    project_id: int,
    series_key: str,
    columns: Sequence[str],
    scope: dict[str, Any],
    seed: int,
    size: int,
    population: int,
    strata_counts: dict[str, dict[str, Any]],
    created_by: int | None,
    cells: Sequence[dict[str, Any]],
    risk_snapshot: dict[str, Any],
) -> dict[str, Any]:
    """Insert a quality audit header and all frozen sampled cells in one transaction."""
    created_at = _now_iso()
    with connect() as conn:
        cursor = conn.execute(
            "INSERT INTO quality_audits ("
            "project_id, series_key, columns_json, scope_json, seed, size, population, "
            "strata_counts_json, created_by, created_at, closed_at, risk_snapshot_json"
            ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)",
            (
                project_id,
                series_key,
                json.dumps(list(columns), ensure_ascii=False),
                json.dumps(scope, ensure_ascii=False),
                int(seed),
                int(size),
                int(population),
                json.dumps(strata_counts, ensure_ascii=False),
                created_by,
                created_at,
                json.dumps(risk_snapshot, ensure_ascii=False),
            ),
        )
        audit_id = int(cursor.lastrowid or 0)
        if cells:
            conn.executemany(
                "INSERT INTO quality_audit_cells ("
                "audit_id, stratum, block_id, page_id, r, c, column_name, issue_date, "
                "text_at_draw, reading, illegible, verdict, reader_id, read_at"
                ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, NULL, NULL)",
                [
                    (
                        audit_id,
                        str(cell["stratum"]),
                        int(cell["block_id"]),
                        int(cell["page_id"]),
                        int(cell["r"]),
                        int(cell["c"]),
                        str(cell["column_name"]),
                        cell.get("issue_date"),
                        str(cell["text_at_draw"]),
                    )
                    for cell in cells
                ],
            )
        row = conn.execute("SELECT * FROM quality_audits WHERE id=?", (audit_id,)).fetchone()
    assert row is not None
    return _decode_audit(row)


def record_reading(
    cell_id: int,
    audit_id: int,
    *,
    reading: str | None,
    illegible: bool,
    verdict: str | None,
    reader_id: int | None,
) -> dict[str, Any] | None:
    """Persist a blind reading (or illegible mark) and optional auto-match verdict."""
    read_at = _now_iso()
    with connect() as conn:
        cursor = conn.execute(
            "UPDATE quality_audit_cells "
            "SET reading=?, illegible=?, verdict=?, reader_id=?, read_at=? "
            "WHERE id=? AND audit_id=? AND reading IS NULL AND illegible=0",
            (reading, 1 if illegible else 0, verdict, reader_id, read_at, cell_id, audit_id),
        )
        if cursor.rowcount == 0:
            return None
        row = conn.execute(
            "SELECT * FROM quality_audit_cells WHERE id=? AND audit_id=?",
            (cell_id, audit_id),
        ).fetchone()
    if row is None:
        return None
    item = dict(row)
    item["illegible"] = bool(item["illegible"])
    return item


def record_verdict(cell_id: int, audit_id: int, *, verdict: str) -> dict[str, Any] | None:
    """Record the settlement verdict for a disagreeing cell."""
    with connect() as conn:
        cursor = conn.execute(
            "UPDATE quality_audit_cells SET verdict=? WHERE id=? AND audit_id=?",
            (verdict, cell_id, audit_id),
        )
        if cursor.rowcount == 0:
            return None
        row = conn.execute(
            "SELECT * FROM quality_audit_cells WHERE id=? AND audit_id=?",
            (cell_id, audit_id),
        ).fetchone()
    if row is None:
        return None
    item = dict(row)
    item["illegible"] = bool(item["illegible"])
    return item


def close_audit(audit_id: int, project_id: int) -> dict[str, Any] | None:
    """Seal an audit with ``closed_at`` once every cell is read and settled."""
    closed_at = _now_iso()
    with connect() as conn:
        cursor = conn.execute(
            "UPDATE quality_audits SET closed_at=? WHERE id=? AND project_id=? AND closed_at IS NULL",
            (closed_at, audit_id, project_id),
        )
        if cursor.rowcount == 0:
            return None
        row = conn.execute(
            "SELECT * FROM quality_audits WHERE id=? AND project_id=?",
            (audit_id, project_id),
        ).fetchone()
    return _decode_audit(row) if row is not None else None


def audited_page_ids(project_id: int) -> set[int]:
    """Return every page ID ever drawn into a quality audit for ``project_id``."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT DISTINCT c.page_id "
            "FROM quality_audit_cells c "
            "JOIN quality_audits a ON a.id = c.audit_id "
            "WHERE a.project_id=?",
            (project_id,),
        ).fetchall()
    return {int(row["page_id"]) for row in rows}


def latest_closed_for_series(
    project_id: int, series_keys: Sequence[str]
) -> dict[str, dict[str, Any]]:
    """Return the most recently closed quality audit for each matching key in ``series_keys``."""
    keys = list(dict.fromkeys(k for k in series_keys if k))
    if not keys:
        return {}
    placeholders = ",".join("?" for _ in keys)
    out: dict[str, dict[str, Any]] = {}
    with connect() as conn:
        rows = conn.execute(
            "SELECT * FROM quality_audits "
            f"WHERE project_id=? AND closed_at IS NOT NULL AND series_key IN ({placeholders}) "
            "ORDER BY closed_at DESC, id DESC",
            (project_id, *keys),
        ).fetchall()
    for row in rows:
        decoded = _decode_audit(row)
        key = str(decoded["series_key"])
        if key not in out:
            out[key] = decoded
    return out


def user_touched_pages(project_id: int, user_id: int, page_ids: Sequence[int]) -> set[int]:
    """Return subset of ``page_ids`` where ``user_id`` recorded revisions or edits."""
    unique_ids = list(dict.fromkeys(int(pid) for pid in page_ids))
    if not unique_ids:
        return set()
    touched: set[int] = set()
    with connect() as conn:
        for start in range(0, len(unique_ids), _CHUNK):
            chunk = unique_ids[start : start + _CHUNK]
            marks = ",".join("?" for _ in chunk)
            rev_rows = conn.execute(
                "SELECT DISTINCT pr.page_id FROM page_revisions pr "
                "JOIN pages p ON p.id = pr.page_id "
                f"WHERE p.project_id=? AND pr.actor_id=? AND pr.page_id IN ({marks})",
                (project_id, user_id, *chunk),
            ).fetchall()
            touched.update(int(r["page_id"]) for r in rev_rows)
            ev_rows = conn.execute(
                "SELECT DISTINCT a.resource_id AS page_id FROM audit_events a "
                "JOIN pages p ON p.id = a.resource_id "
                f"WHERE p.project_id=? AND a.actor_id=? AND a.resource_type='page' "
                f"AND a.resource_id IN ({marks})",
                (project_id, user_id, *chunk),
            ).fetchall()
            touched.update(int(r["page_id"]) for r in ev_rows)
            blk_rows = conn.execute(
                "SELECT DISTINCT b.page_id FROM audit_events a "
                "JOIN blocks b ON b.id = a.resource_id "
                "JOIN pages p ON p.id = b.page_id "
                f"WHERE p.project_id=? AND a.actor_id=? AND a.resource_type='block' "
                f"AND b.page_id IN ({marks})",
                (project_id, user_id, *chunk),
            ).fetchall()
            touched.update(int(r["page_id"]) for r in blk_rows)
    return touched


def block_context(block_id: int, project_id: int) -> dict[str, Any] | None:
    """Return page + block + table grid context needed to crop an audited cell."""
    with connect() as conn:
        row = conn.execute(
            "SELECT b.id AS block_id, b.points, t.grid_json, "
            "p.id, p.project_id, p.abs_path, p.source_kind, p.pdf_page, "
            "p.width, p.height, p.meta_json "
            "FROM blocks b "
            "JOIN pages p ON p.id = b.page_id "
            "LEFT JOIN tables t ON t.block_id = b.id "
            "WHERE b.id=? AND p.project_id=? AND p.deleted_at IS NULL",
            (block_id, project_id),
        ).fetchone()
    return dict(row) if row is not None else None
