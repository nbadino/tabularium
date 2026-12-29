"""Value Layer service: per-column rules, evaluation, unread summary, and manual overrides."""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from typing import Any

from ..adapters import cell_values as cellvaluestore
from ..adapters import pages as pagestore
from ..adapters import projects as projectstore
from ..domain import table_series as series_domain
from ..domain import values as domain
from ..errors import AppError
from ..schemas import ColumnValueRule

_GRID_CHUNK = 500


def _read_grid(raw: str | None) -> dict[str, Any]:
    try:
        grid = json.loads(raw or "{}")
    except ValueError:
        return {}
    return grid if isinstance(grid, dict) else {}


def _iter_grids(tables: Sequence[dict[str, Any]]):
    for start in range(0, len(tables), _GRID_CHUNK):
        chunk = tables[start : start + _GRID_CHUNK]
        grids = pagestore.table_grids_by_block_ids([int(t["block_id"]) for t in chunk])
        for table in chunk:
            raw = grids.get(int(table["block_id"]))
            if raw is not None:
                yield table, raw


def load_project_rules(project_id: int) -> dict[str, domain.ColumnRule]:
    """Load and validate saved ``settings_json.value_rules`` for ``project_id``."""
    raw = projectstore.settings_json(project_id).get("value_rules")
    if not isinstance(raw, dict):
        return {}
    out: dict[str, domain.ColumnRule] = {}
    for col, entry in raw.items():
        if not isinstance(col, str) or not isinstance(entry, dict):
            continue
        try:
            out[col] = domain.rule_from_dict(entry)
        except ValueError:
            continue
    return out


def rules_for_columns(project_id: int, columns: Sequence[str]) -> dict[str, domain.ColumnRule]:
    """Return saved value rules restricted to ``columns`` (empty when none apply)."""
    all_rules = load_project_rules(project_id)
    return {col: all_rules[col] for col in columns if col in all_rules}


def evaluate_series_rows(
    columns: Sequence[str],
    rules: Mapping[str, domain.ColumnRule],
    selected: Sequence[tuple[dict[str, Any], series_domain.Shape]],
    *,
    continuation_ids: set[int] | None = None,
    row_limit: int | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, domain.EvaluatedCell]]]:
    """Read grids for ``selected`` and evaluate ``rules`` across archive-ordered rows.

    Returns ``(rows, evaluated)`` where ``rows[i]`` holds table metadata, ``table_row``,
    ``verified``, ``cells``, ``coords``, and ``raw_cells``, and ``evaluated[i]`` maps each
    ruled column name to its ``EvaluatedCell``.
    """
    cont = continuation_ids or set()
    shapes = {int(table["block_id"]): shape for table, shape in selected}
    block_ids = [int(table["block_id"]) for table, _ in selected]
    manual = cellvaluestore.get_for_blocks(block_ids) if rules and block_ids else {}

    rows: list[dict[str, Any]] = []
    row_inputs: list[domain.RowInput] = []
    stop = False
    for table, raw_grid in _iter_grids([table for table, _ in selected]):
        if stop:
            break
        block_id = int(table["block_id"])
        shape = shapes[block_id]
        meta = {k: v for k, v in table.items() if k != "grid_json"}
        grid = _read_grid(raw_grid)
        for row_no, cells, coords, raw_cells in series_domain.data_rows_with_coords(shape, grid):
            padded_cells = (cells + [""] * shape.cols)[: shape.cols]
            padded_coords = (coords + [(row_no - 1, idx) for idx in range(shape.cols)])[
                : shape.cols
            ]
            padded_raw = (raw_cells + [""] * shape.cols)[: shape.cols]
            rows.append(
                {
                    **meta,
                    "table_row": row_no,
                    "verified": bool(meta["confirmed"]),
                    "cells": padded_cells,
                    "coords": padded_coords,
                    "raw_cells": padded_raw,
                }
            )
            row_inputs.append(
                domain.RowInput(
                    block_id=block_id,
                    page_id=int(meta["page_id"]) if meta.get("page_id") is not None else None,
                    table_row=row_no,
                    issue_date=meta.get("issue_date"),
                    is_continuation=block_id in cont,
                    cells=tuple(padded_cells),
                    coords=tuple(padded_coords),
                    raw_cells=tuple(padded_raw),
                )
            )
            if row_limit is not None and len(rows) >= row_limit:
                stop = True
                break

    evaluated = (
        domain.evaluate_rows(columns, rules, row_inputs, manual) if rules else [{} for _ in rows]
    )
    return rows, evaluated


def get_series_value_rules(
    project_id: int,
    series_id: str,
    *,
    continuations: bool = True,
    verified_only: bool = False,
) -> dict[str, Any]:
    """Return active rules, column type suggestions, and unread cell groups for a series."""
    from . import table_series

    columns, selected, cont_ids = table_series.select_series(
        project_id, series_id, continuations=continuations, verified_only=verified_only
    )
    active_rules = rules_for_columns(project_id, columns)
    rows, evaluated = evaluate_series_rows(
        columns, active_rules, selected, continuation_ids=cont_ids
    )
    suggestions = domain.suggest_column_types(columns, [row["cells"] for row in rows])
    unread = domain.summarize_unread(evaluated) if active_rules else []
    unread_total = sum(group["count"] for group in unread)
    return {
        "series_id": series_id,
        "columns": columns,
        "rules": {col: domain.rule_to_dict(rule) for col, rule in active_rules.items()},
        "suggestions": suggestions,
        "unread": unread,
        "unread_total": unread_total,
    }


def save_series_value_rules(
    project_id: int,
    series_id: str,
    rules_payload: Mapping[str, ColumnValueRule],
    *,
    continuations: bool = True,
    verified_only: bool = False,
) -> dict[str, Any]:
    """Validate and persist value rules for columns belonging to ``series_id``."""
    from . import table_series

    columns, _, _ = table_series.select_series(
        project_id, series_id, continuations=continuations, verified_only=verified_only
    )
    col_set = set(columns)
    validated: dict[str, dict[str, Any]] = {}
    for col, model in rules_payload.items():
        if col not in col_set:
            continue
        raw = model.model_dump()
        try:
            parsed = domain.rule_from_dict(raw)
        except ValueError as exc:
            raise AppError(
                400, "value_rule_invalid_unit", params={"unit": str(model.unit or "")}
            ) from exc
        validated[col] = domain.rule_to_dict(parsed)

    with projectstore.editing_settings(project_id) as settings:
        if settings is None:
            raise AppError(404, "project_not_found")
        existing = settings.get("value_rules")
        merged: dict[str, Any] = dict(existing) if isinstance(existing, dict) else {}
        for col in columns:
            merged.pop(col, None)
        merged.update(validated)
        if merged:
            settings["value_rules"] = merged
        else:
            settings.pop("value_rules", None)

    return get_series_value_rules(
        project_id,
        series_id,
        continuations=continuations,
        verified_only=verified_only,
    )


def _require_block_in_project(project_id: int, block_id: int) -> None:
    owner = pagestore.project_of_block(block_id)
    if owner is None or owner != project_id:
        raise AppError(404, "block_not_found")


def _column_rule_for_cell(
    project_id: int, block_id: int, r: int, c: int, grid: dict[str, Any]
) -> tuple[str, domain.ColumnRule] | None:
    project_rules = load_project_rules(project_id)
    if not project_rules:
        return None
    from . import table_series

    found, _ = table_series.read(project_id, verified_only=False)
    for series in found:
        columns = series_domain.column_names(
            series.titles, series.tables[0].cols, table_series.ORIGIN
        )
        for shape in series.tables + series.continuations:
            if shape.block_id != block_id:
                continue
            if r < shape.header_rows:
                return None
            phantom = {int(col) for col in grid.get("phantom_cols") or []}
            if c in phantom:
                return None
            keep = [col for col in range(int(grid.get("cols") or 0)) if col not in phantom]
            if c not in keep:
                return None
            idx = keep.index(c)
            if idx >= len(columns):
                return None
            col_name = columns[idx]
            rule = project_rules.get(col_name)
            return (col_name, rule) if rule is not None else None
    return None


def set_manual_value(
    project_id: int,
    block_id: int,
    *,
    r: int,
    c: int,
    value: str,
    text_at_decision: str | None,
    user_id: int | None,
) -> dict[str, Any]:
    """Store a manual override for cell ``(r, c)`` tied to its transcription text."""
    _require_block_in_project(project_id, block_id)
    grids = pagestore.table_grids_by_block_ids([block_id])
    raw_grid = grids.get(block_id)
    if raw_grid is None:
        raise AppError(404, "block_not_found")
    grid = _read_grid(raw_grid)
    rows_count = int(grid.get("rows") or 0)
    cols_count = int(grid.get("cols") or 0)
    if not (0 <= r < rows_count and 0 <= c < cols_count):
        raise AppError(400, "cell_outside_grid")

    col_rule = _column_rule_for_cell(project_id, block_id, r, c, grid)
    if col_rule is not None:
        col_name, rule = col_rule
        if rule.type in ("number", "money", "quantity"):
            if domain.parse_manual_numeric(value, rule) is None:
                raise AppError(
                    422,
                    "value_manual_not_numeric",
                    params={"column": col_name, "type": rule.type},
                )

    current_text = ""
    for cell in grid.get("cells") or []:
        if int(cell.get("r") or 0) == r and int(cell.get("c") or 0) == c:
            current_text = str(cell.get("text") or "")
            break

    norm_current = " ".join(current_text.split())
    if text_at_decision is None:
        recorded_text = norm_current
    else:
        norm_decision = " ".join(text_at_decision.split())
        recorded_text = norm_current if norm_decision == norm_current else norm_decision

    return cellvaluestore.upsert(block_id, r, c, value, recorded_text, user_id)


def delete_manual_value(project_id: int, block_id: int, *, r: int, c: int) -> dict[str, Any]:
    """Remove a manual cell value override from ``block_id`` at ``(r, c)``."""
    _require_block_in_project(project_id, block_id)
    deleted = cellvaluestore.delete(block_id, r, c)
    return {"deleted": deleted, "block_id": block_id, "r": r, "c": c}
