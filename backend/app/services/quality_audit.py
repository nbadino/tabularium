"""Quality audit service: stratified cell draws, blind reading, settling, crops, and deposit data."""

from __future__ import annotations

import secrets
from collections.abc import Sequence
from io import BytesIO
from typing import Any

from ..adapters import annotations as annotationstore
from ..adapters import audits as auditstore
from ..adapters import pages as pagestore
from ..domain import audit as domain
from ..domain import table_series as series_domain
from ..errors import AppError
from . import audit as auditsvc
from . import dataset_builder, risk_control, table_series
from . import live as livesvc
from . import pages as pagesvc
from . import revisions as revisionsvc


def _user_id(actor: dict[str, Any] | None) -> int | None:
    if not isinstance(actor, dict):
        return None
    raw = actor.get("id")
    return int(raw) if raw is not None else None


def _notify_live(
    page_id: int | None, revision: int | None, action: str, actor: dict[str, Any] | None
) -> None:
    """Publish a live annotation update so open Studio tabs resync after an audit correction."""
    if page_id is None or revision is None:
        return
    try:
        livesvc.hub.publish(
            int(page_id),
            {
                "type": "annotations_changed",
                "page_id": int(page_id),
                "revision": int(revision),
                "action": action,
                "author": {
                    "id": (actor or {}).get("id"),
                    "username": (actor or {}).get("username"),
                },
            },
        )
    except Exception:  # noqa: BLE001
        pass


def _cell_text_from_grid(grid: dict[str, Any], r: int, c: int) -> str:
    for cell in grid.get("cells") or []:
        if int(cell.get("r") or 0) == r and int(cell.get("c") or 0) == c:
            return str(cell.get("text") or "")
    return ""


def _count_changed_since_draw(cells: Sequence[dict[str, Any]]) -> int:
    block_ids = sorted({int(c["block_id"]) for c in cells})
    if not block_ids:
        return 0
    raw_grids = pagestore.active_table_grids_by_block_ids(block_ids)
    parsed = {bid: table_series.read_grid(raw) for bid, raw in raw_grids.items()}
    changed = 0
    for cell in cells:
        bid = int(cell["block_id"])
        grid = parsed.get(bid)
        if grid is None:
            changed += 1
            continue
        current = _cell_text_from_grid(grid, int(cell["r"]), int(cell["c"]))
        if not domain.compare_readings(str(cell["text_at_draw"]), current).matches:
            changed += 1
    return changed


def _serialize_cell(cell: dict[str, Any]) -> dict[str, Any]:
    """Serialize one sampled cell while strictly enforcing the blindness invariant.

    Unread cells return ``text_at_draw=None``, ``stratum=None``, ``is_empty=None``, and omit
    comparison fields so neither the dataset text nor stratum/emptiness leaks before reading.
    """
    illegible = bool(cell["illegible"])
    reading = cell["reading"]
    is_read = reading is not None or illegible
    base: dict[str, Any] = {
        "id": int(cell["id"]),
        "audit_id": int(cell["audit_id"]),
        "stratum": str(cell["stratum"]) if is_read else None,
        "is_empty": (str(cell["stratum"]) == domain.EMPTY_STRATUM) if is_read else None,
        "block_id": int(cell["block_id"]),
        "page_id": int(cell["page_id"]),
        "r": int(cell["r"]),
        "c": int(cell["c"]),
        "column_name": str(cell["column_name"]),
        "issue_date": cell.get("issue_date"),
        "reading": reading,
        "illegible": illegible,
        "verdict": cell.get("verdict") if is_read else None,
        "reader_id": cell.get("reader_id"),
        "read_at": cell.get("read_at"),
        "is_read": is_read,
    }
    if not is_read:
        base["text_at_draw"] = None
        return base

    text_at_draw = str(cell["text_at_draw"])
    base["text_at_draw"] = text_at_draw
    if illegible:
        base["matches"] = None
        base["digits_differ"] = None
        base["disagreement"] = False
    else:
        comp = domain.compare_readings(text_at_draw, str(reading or ""))
        base["matches"] = comp.matches
        base["digits_differ"] = comp.digits_differ
        base["disagreement"] = not comp.matches
    return base


def _summarize_audit(audit: dict[str, Any]) -> dict[str, Any]:
    cells = auditstore.list_cells(int(audit["id"]))
    closed = bool(audit.get("closed_at"))
    report = domain.compute_report(cells, audit.get("strata_counts") or {}, closed=closed)
    return {
        "id": int(audit["id"]),
        "project_id": int(audit["project_id"]),
        "series_key": str(audit["series_key"]),
        "columns": list(audit.get("columns") or []),
        "scope": dict(audit.get("scope") or {}),
        "seed": int(audit["seed"]),
        "size": int(audit["size"]),
        "population": int(audit["population"]),
        "strata_counts": dict(audit.get("strata_counts") or {}),
        "created_by": audit.get("created_by"),
        "created_at": audit.get("created_at"),
        "closed_at": audit.get("closed_at"),
        "closed": closed,
        "read_count": report["read_count"],
        "total_drawn": report["total_drawn"],
        "report": report,
    }


def list_audits(project_id: int, series_id: str | None = None) -> dict[str, Any]:
    """List quality audits for a project alongside the Wilson precision guide."""
    items = [_summarize_audit(a) for a in auditstore.list_for_project(project_id, series_id)]
    return {"items": items, "what_size_buys": domain.what_size_buys()}


def _collect_candidates(
    selected: Sequence[tuple[dict[str, Any], series_domain.Shape]],
    columns: Sequence[str],
) -> list[domain.AuditCandidate]:
    shapes = {int(table["block_id"]): shape for table, shape in selected}
    seen_coords: set[tuple[int, int, int]] = set()
    candidates: list[domain.AuditCandidate] = []
    for table, raw_grid in table_series.iter_table_grids([table for table, _ in selected]):
        block_id = int(table["block_id"])
        page_id = int(table["page_id"])
        issue_date = table.get("issue_date")
        shape = shapes[block_id]
        grid = table_series.read_grid(raw_grid)
        for row_no, cells, coords, _raw_cells in series_domain.data_rows_with_coords(shape, grid):
            for idx, col_name in enumerate(columns):
                text = cells[idx] if idx < len(cells) else ""
                r, c = coords[idx] if idx < len(coords) else (row_no - 1, idx)
                key = (block_id, int(r), int(c))
                if key in seen_coords:
                    continue
                seen_coords.add(key)
                candidates.append(
                    domain.AuditCandidate(
                        block_id=block_id,
                        page_id=page_id,
                        r=int(r),
                        c=int(c),
                        column_name=str(col_name),
                        issue_date=str(issue_date) if issue_date else None,
                        text=str(text),
                    )
                )
    return candidates


def create_audit(
    project_id: int,
    series_id: str,
    *,
    verified_only: bool = False,
    continuations: bool = True,
    size: int = 300,
    seed: int | None = None,
    stratify: str = "none",
    actor: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Draw and persist a frozen random cell sample for ``series_id``."""
    if stratify not in domain.STRATIFY_MODES:
        raise AppError(400, "audit_invalid_stratify")
    columns, selected, _cont_ids = table_series.select_series(
        project_id, series_id, continuations=continuations, verified_only=verified_only
    )
    candidates = _collect_candidates(selected, columns)
    if not candidates:
        raise AppError(409, "audit_empty_series")

    chosen_seed = int(seed) if seed is not None else secrets.randbelow(2_147_483_647)
    draw = domain.draw_sample(candidates, size=size, seed=chosen_seed, stratify=stratify)
    scope = {
        "verified_only": bool(verified_only),
        "continuations": bool(continuations),
        "stratify": stratify,
    }
    # Before any reading or correction: selective risk control calibrates on these scores.
    risk_pages = risk_control.draw_snapshot(project_id, {c.page_id for c in candidates})
    risk_strata = {
        domain.stratum_for_cell(c.text, c.column_name, c.issue_date, stratify)
        for c in candidates
        if risk_pages.get(str(c.page_id), {}).get("checked")
    }
    user_id = _user_id(actor)
    created = auditstore.create_audit_with_cells(
        project_id=project_id,
        series_key=series_id,
        columns=columns,
        scope=scope,
        seed=chosen_seed,
        size=len(draw.cells),
        population=draw.population,
        strata_counts=draw.strata_counts,
        created_by=user_id,
        risk_snapshot={
            "pages": risk_pages,
            "strata": sorted(risk_strata - {domain.EMPTY_STRATUM}),
        },
        cells=[
            {
                "stratum": c.stratum,
                "block_id": c.block_id,
                "page_id": c.page_id,
                "r": c.r,
                "c": c.c,
                "column_name": c.column_name,
                "issue_date": c.issue_date,
                "text_at_draw": c.text_at_draw,
            }
            for c in draw.cells
        ],
    )
    return get_audit(project_id, int(created["id"]), actor=actor)


def get_audit(
    project_id: int,
    audit_id: int,
    *,
    actor: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Fetch one audit with strict blind masking on unread cells and gated reporting."""
    audit = auditstore.get(project_id, audit_id)
    if audit is None:
        raise AppError(404, "audit_not_found")
    cells = auditstore.list_cells(audit_id)
    closed = bool(audit.get("closed_at"))
    changed = _count_changed_since_draw(cells)
    check_user = _user_id(actor)
    if check_user is None and audit.get("created_by") is not None:
        check_user = int(audit["created_by"])
    self_annotated_pages = (
        len(
            auditstore.user_touched_pages(
                project_id, check_user, [int(c["page_id"]) for c in cells]
            )
        )
        if check_user is not None
        else 0
    )
    strata_counts = dict(audit.get("strata_counts") or {})
    report = domain.compute_report(cells, strata_counts, closed=closed)
    return {
        "id": int(audit["id"]),
        "project_id": int(audit["project_id"]),
        "series_key": str(audit["series_key"]),
        "columns": list(audit.get("columns") or []),
        "scope": dict(audit.get("scope") or {}),
        "seed": int(audit["seed"]),
        "size": int(audit["size"]),
        "population": int(audit["population"]),
        "strata_counts": strata_counts,
        "created_by": audit.get("created_by"),
        "created_at": audit.get("created_at"),
        "closed_at": audit.get("closed_at"),
        "closed": closed,
        "changed_since_draw": changed,
        "stale": changed > 0,
        "self_annotated_pages": self_annotated_pages,
        "unrecognized_rows_note": domain.UNRECOGNIZED_ROWS_NOTE,
        "report": report,
        "cells": [_serialize_cell(c) for c in cells],
    }


def crop_cell(project_id: int, audit_id: int, cell_id: int) -> tuple[bytes, str]:
    """Render a JPEG crop for the cell's row (when ``hlines`` are known) or its whole table."""
    audit = auditstore.get(project_id, audit_id)
    if audit is None:
        raise AppError(404, "audit_not_found")
    cell = auditstore.get_cell(audit_id, cell_id)
    if cell is None:
        raise AppError(404, "audit_cell_not_found")
    ctx = auditstore.block_context(int(cell["block_id"]), project_id)
    if ctx is None:
        raise AppError(404, "block_not_found")
    points = dataset_builder.parse_points(ctx.get("points") or "[]")
    if len(points) < 2:
        raise AppError(404, "block_no_points")
    xs = [float(p[0]) for p in points]
    ys = [float(p[1]) for p in points]
    bbox = (int(min(xs)), int(min(ys)), int(max(xs)), int(max(ys)))
    table_img = pagesvc.crop_block_image(ctx, bbox)

    grid = table_series.read_grid(ctx.get("grid_json"))
    hlines = grid.get("hlines")
    rows = int(grid.get("rows") or 0)
    r = int(cell["r"])
    crop_scope = "table"
    out_img = table_img
    if isinstance(hlines, list) and len(hlines) == rows + 1 and 0 <= r < rows:
        try:
            top_f = float(hlines[r])
            bot_f = float(hlines[r + 1])
        except (TypeError, ValueError):
            top_f, bot_f = -1.0, -1.0
        if 0.0 <= top_f < bot_f <= 1.0:
            pad = max(6, round((bot_f - top_f) * table_img.height * 0.4))
            top = max(0, round(top_f * table_img.height) - pad)
            bottom = min(table_img.height, round(bot_f * table_img.height) + pad)
            if bottom > top:
                out_img = table_img.crop((0, top, table_img.width, bottom))
                crop_scope = "row"

    buf = BytesIO()
    out_img.save(buf, "JPEG", quality=90)
    return buf.getvalue(), crop_scope


def record_reading(
    project_id: int,
    audit_id: int,
    cell_id: int,
    *,
    reading: str | None,
    illegible: bool,
    actor: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Record a blind transcription (or illegible flag) for one sampled cell."""
    audit = auditstore.get(project_id, audit_id)
    if audit is None:
        raise AppError(404, "audit_not_found")
    if audit.get("closed_at"):
        raise AppError(409, "audit_already_closed")
    cell = auditstore.get_cell(audit_id, cell_id)
    if cell is None:
        raise AppError(404, "audit_cell_not_found")
    if cell["reading"] is not None or bool(cell["illegible"]):
        raise AppError(409, "audit_cell_already_read")

    if illegible:
        stored_reading: str | None = None
        verdict: str | None = None
    else:
        if reading is None:
            raise AppError(400, "no_fields")
        stored_reading = reading
        comp = domain.compare_readings(str(cell["text_at_draw"]), stored_reading)
        verdict = "match" if comp.matches else None

    saved = auditstore.record_reading(
        cell_id,
        audit_id,
        reading=stored_reading,
        illegible=illegible,
        verdict=verdict,
        reader_id=_user_id(actor),
    )
    if saved is None:
        raise AppError(409, "audit_cell_already_read")
    return get_audit(project_id, audit_id, actor=actor)


def _apply_cell_correction(
    project_id: int,
    block_id: int,
    r: int,
    c: int,
    text_at_draw: str,
    new_text: str,
    *,
    actor: dict[str, Any] | None,
) -> None:
    """Update the table cell text in place without altering the audit's ``text_at_draw``."""
    page_id: int | None = None
    revision: int | None = None
    with annotationstore.writing() as writer:
        block = writer.block(block_id)
        table = writer.table(block_id)
        if block is None or table is None:
            return
        page = writer.page(int(block["page_id"]))
        if page is None or page.get("deleted_at") is not None:
            return
        if int(page["project_id"]) != int(project_id):
            return
        grid = table_series.read_grid(table.get("grid_json"))
        current = _cell_text_from_grid(grid, r, c)
        if not domain.compare_readings(text_at_draw, current).matches:
            # Somebody edited the cell after the draw: their text wins over the old reading.
            raise AppError(409, "audit_cell_changed")
        cells = list(grid.get("cells") or [])
        found = False
        for entry in cells:
            if int(entry.get("r") or 0) == r and int(entry.get("c") or 0) == c:
                entry["text"] = new_text
                entry["source"] = "manual"
                entry["verified"] = True
                found = True
                break
        if not found:
            rows_count = int(grid.get("rows") or 0)
            cols_count = int(grid.get("cols") or 0)
            if 0 <= r < rows_count and 0 <= c < cols_count:
                cells.append(
                    {
                        "r": r,
                        "c": c,
                        "rowspan": 1,
                        "colspan": 1,
                        "text": new_text,
                        "source": "manual",
                        "verified": True,
                    }
                )
        grid["cells"] = cells
        writer.mark_edited(block_id)
        writer.upsert_table(block_id, grid)
        page_id = int(block["page_id"])
        writer.bump_revision(page_id)
        revision = int(writer.revision(page_id))
        revisionsvc.record_snapshot(
            writer.conn,
            page_id,
            revision=revision,
            actor=actor,
            trigger="autosave",
        )
        auditsvc.record(
            writer.conn,
            actor,
            "table.updated",
            resource_type="block",
            resource_id=block_id,
        )
    _notify_live(page_id, revision, "table", actor)


def settle_cell(
    project_id: int,
    audit_id: int,
    cell_id: int,
    *,
    verdict: str,
    apply_correction: bool = False,
    actor: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Settle one disagreement and optionally write the blind reading back to the dataset."""
    audit = auditstore.get(project_id, audit_id)
    if audit is None:
        raise AppError(404, "audit_not_found")
    if audit.get("closed_at"):
        raise AppError(409, "audit_already_closed")
    if verdict not in domain.SETTLEMENT_VERDICTS:
        raise AppError(400, "audit_invalid_verdict")
    cell = auditstore.get_cell(audit_id, cell_id)
    if cell is None:
        raise AppError(404, "audit_cell_not_found")
    if bool(cell["illegible"]) or cell["reading"] is None:
        raise AppError(409, "audit_cell_not_disagreement")
    if domain.compare_readings(str(cell["text_at_draw"]), str(cell["reading"])).matches:
        raise AppError(409, "audit_cell_not_disagreement")

    if apply_correction and verdict == "dataset_wrong":
        _apply_cell_correction(
            project_id,
            int(cell["block_id"]),
            int(cell["r"]),
            int(cell["c"]),
            str(cell["text_at_draw"]),
            str(cell["reading"]),
            actor=actor,
        )
    auditstore.record_verdict(cell_id, audit_id, verdict=verdict)
    return get_audit(project_id, audit_id, actor=actor)


def close_audit(
    project_id: int,
    audit_id: int,
    *,
    actor: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Close an audit once every sampled cell is read and every disagreement is settled."""
    audit = auditstore.get(project_id, audit_id)
    if audit is None:
        raise AppError(404, "audit_not_found")
    if audit.get("closed_at"):
        raise AppError(409, "audit_already_closed")
    cells = auditstore.list_cells(audit_id)
    for cell in cells:
        illegible = bool(cell["illegible"])
        reading = cell["reading"]
        if reading is None and not illegible:
            raise AppError(409, "audit_incomplete")
        if (
            not illegible
            and not domain.compare_readings(str(cell["text_at_draw"]), str(reading or "")).matches
            and cell.get("verdict") is None
        ):
            raise AppError(409, "audit_incomplete")
    auditstore.close_audit(audit_id, project_id)
    return get_audit(project_id, audit_id, actor=actor)


def deposit_summaries(project_id: int, series_ids: Sequence[str]) -> list[dict[str, Any]]:
    """Latest closed audit per matching series in ``series_ids``, with current staleness counts."""
    audits_by_series = auditstore.latest_closed_for_series(project_id, series_ids)
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for series_id in series_ids:
        if series_id in seen or series_id not in audits_by_series:
            continue
        seen.add(series_id)
        audit = audits_by_series[series_id]
        cells = auditstore.list_cells(int(audit["id"]))
        report = domain.compute_report(cells, audit.get("strata_counts") or {}, closed=True)
        changed = _count_changed_since_draw(cells)
        out.append(
            {
                "audit": audit,
                "cells": cells,
                "report": report,
                "changed_since_audit": changed,
            }
        )
    return out
