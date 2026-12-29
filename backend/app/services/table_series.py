"""One dataset out of the tables of the same structure spread over a project.

`domain/table_series.py` decides which tables go together. Here they are read, listed and
written to Excel, Parquet or CSV. Every row keeps where it comes from: file, page, table and row, and
a link that opens it in the Studio. The cells are written as transcribed, never converted: what
"1,234" or "12 1/2" is worth is the researcher's decision.
"""

from __future__ import annotations

import csv
import json
import re
from collections.abc import Iterator
from fractions import Fraction
from pathlib import Path
from typing import Any

from ..adapters import pages as pagestore
from ..domain import entities as entity_domain
from ..domain import table_series as domain
from ..domain import values as value_domain
from ..errors import AppError
from . import entities as entity_service
from . import value_layer
from .table_checks import number

FORMATS = {
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "parquet": "application/vnd.apache.parquet",
    "csv": "text/csv; charset=utf-8",
}
# Origin columns, before those of the table. Fixed names in every language: scripts read them.
ORIGIN = ("source_file", "source_page", "issue_date", "table_id", "table_row", "verified", "link")
EXCEL_MAX_ROWS = 1_048_576
PREVIEW_ROWS = 50
_GRID_CHUNK = 500
_PARQUET_BATCH = 20_000
# Characters XML 1.0 cannot hold, which would make the workbook unreadable.
_NOT_XML = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]")
_NUMERIC_RULE_TYPES = frozenset({"number", "money", "quantity"})


def read_grid(raw: str | None) -> dict:
    try:
        grid = json.loads(raw or "{}")
    except ValueError:
        return {}
    return grid if isinstance(grid, dict) else {}


def iter_table_grids(tables: list[dict[str, Any]]) -> Iterator[tuple[dict[str, Any], str]]:
    """Yield `(table, grid_json)` in the given order, fetching grids in bounded chunks."""
    for start in range(0, len(tables), _GRID_CHUNK):
        chunk = tables[start : start + _GRID_CHUNK]
        grids = pagestore.table_grids_by_block_ids([int(table["block_id"]) for table in chunk])
        for table in chunk:
            raw = grids.get(int(table["block_id"]))
            if raw is not None:
                yield table, raw


def read(
    project_id: int, verified_only: bool
) -> tuple[list[domain.Series], dict[int, dict[str, Any]]]:
    """The series of the project, and per table its archive-ordered metadata without `grid_json`."""
    shapes, tables = [], {}
    for row in pagestore.project_tables(project_id, verified_only=verified_only):
        shape = domain.shape(
            row["block_id"], read_grid(row.pop("grid_json")), lambda t: number(t) is not None
        )
        if shape is not None:
            shapes.append(shape)
            tables[row["block_id"]] = row
    return domain.group(shapes), tables


def _columns(series: domain.Series) -> list[str]:
    return domain.column_names(series.titles, series.tables[0].cols, ORIGIN)


def _selected_tables(
    series: domain.Series,
    tables: dict[int, dict[str, Any]],
    continuations: bool,
) -> list[tuple[dict[str, Any], domain.Shape]]:
    taken = {
        shape.block_id: shape
        for shape in series.tables + (series.continuations if continuations else [])
    }
    return [(table, taken[block_id]) for block_id, table in tables.items() if block_id in taken]


def _build_preview(
    project_id: int,
    columns: list[str],
    selected: list[tuple[dict[str, Any], domain.Shape]],
    cont_ids: set[int],
) -> dict[str, Any]:
    active_rules = value_layer.rules_for_columns(project_id, columns)
    active_entity_cols, confirmed_links, entities_by_id = entity_service.resolve_series_columns(
        project_id, columns
    )
    if not active_rules and not active_entity_cols:
        return {"columns": columns, "rows": _preview_rows(selected)}
    if not active_rules:
        raw_rows = _preview_rows(selected)
        out_rows: list[dict[str, Any]] = []
        for row in raw_rows:
            ent_names, ent_ids = entity_service.resolve_row_entities(
                row["cells"], columns, active_entity_cols, confirmed_links, entities_by_id
            )
            out_rows.append({**row, "entities": ent_names, "entity_ids": ent_ids})
        return {
            "columns": columns,
            "rows": out_rows,
            "entity_columns": active_entity_cols,
        }
    rows, evaluated = value_layer.evaluate_series_rows(
        columns, active_rules, selected, continuation_ids=cont_ids, row_limit=PREVIEW_ROWS
    )
    out_rows = []
    for row, eval_row in zip(rows, evaluated):
        values_list = [
            value_domain.format_value(eval_row[col].value) if col in eval_row else ""
            for col in columns
        ]
        rules_list = [eval_row[col].rule if col in eval_row else "" for col in columns]
        row_entry: dict[str, Any] = {
            **{k: v for k, v in row.items() if k not in ("coords", "raw_cells")},
            "values": values_list,
            "rules": rules_list,
        }
        if active_entity_cols:
            ent_names, ent_ids = entity_service.resolve_row_entities(
                row["cells"], columns, active_entity_cols, confirmed_links, entities_by_id
            )
            row_entry["entities"] = ent_names
            row_entry["entity_ids"] = ent_ids
        out_rows.append(row_entry)
    result: dict[str, Any] = {
        "columns": columns,
        "rows": out_rows,
        "value_columns": [col for col in columns if col in active_rules],
        "value_rules": {col: value_domain.rule_to_dict(rule) for col, rule in active_rules.items()},
    }
    if active_entity_cols:
        result["entity_columns"] = active_entity_cols
    return result


def list_series(
    project_id: int,
    *,
    verified_only: bool,
    include_preview: bool = False,
    continuations: bool = True,
) -> dict[str, Any]:
    found, tables = read(project_id, verified_only)
    out: dict[str, Any] = {
        "items": [
            {
                "id": series.id,
                "columns": _columns(series),
                "titled": bool(series.titles),
                "tables": len(series.tables),
                "pages": len({tables[t.block_id]["page_id"] for t in series.tables}),
                "rows": sum(t.data_rows for t in series.tables),
                "verified_tables": sum(
                    bool(tables[t.block_id]["confirmed"]) for t in series.tables
                ),
                "continuations": len(series.continuations),
                "continuation_rows": sum(t.data_rows for t in series.continuations),
            }
            for series in found
        ]
    }
    if include_preview and found:
        first = found[0]
        selected = _selected_tables(first, tables, continuations)
        cont_ids = {s.block_id for s in first.continuations}
        out["preview"] = _build_preview(project_id, _columns(first), selected, cont_ids)
    return out


def select_series(
    project_id: int,
    series_id: str,
    *,
    continuations: bool,
    verified_only: bool,
) -> tuple[list[str], list[tuple[dict[str, Any], domain.Shape]], set[int]]:
    found, tables = read(project_id, verified_only)
    series = next((s for s in found if s.id == series_id), None)
    if series is None:
        raise AppError(404, "table_series_gone")
    cont_ids = {s.block_id for s in series.continuations}
    return _columns(series), _selected_tables(series, tables, continuations), cont_ids


def _select(
    project_id: int, series_id: str, continuations: bool, verified_only: bool
) -> tuple[list[str], list[tuple[dict[str, Any], domain.Shape]]]:
    columns, selected, _ = select_series(
        project_id, series_id, continuations=continuations, verified_only=verified_only
    )
    return columns, selected


def _rows(
    selected: list[tuple[dict[str, Any], domain.Shape]],
) -> Iterator[dict[str, Any]]:
    """The rows of the chosen tables in archive order, reading grids in bounded chunks."""
    shapes = {int(table["block_id"]): shape for table, shape in selected}
    for table, raw in iter_table_grids([table for table, _ in selected]):
        shape = shapes[int(table["block_id"])]
        meta = (
            {k: v for k, v in table.items() if k != "grid_json"} if "grid_json" in table else table
        )
        for number_, cells in domain.data_rows(shape, read_grid(raw)):
            # A table edited since the selection may have another width.
            cells = (cells + [""] * shape.cols)[: shape.cols]
            yield {
                **meta,
                "table_row": number_,
                "verified": bool(meta["confirmed"]),
                "cells": cells,
            }


def _preview_rows(
    selected: list[tuple[dict[str, Any], domain.Shape]],
    limit: int = PREVIEW_ROWS,
) -> list[dict[str, Any]]:
    """Fetch grids only for the minimal archive-ordered prefix needed to yield `limit` rows."""
    rows: list[dict[str, Any]] = []
    index = 0
    while index < len(selected) and len(rows) < limit:
        remaining = limit - len(rows)
        batch: list[tuple[dict[str, Any], domain.Shape]] = []
        expected = 0
        while index < len(selected) and expected < remaining and len(batch) < _GRID_CHUNK:
            table, shape = selected[index]
            index += 1
            if shape.data_rows == 0:
                continue
            batch.append((table, shape))
            expected += shape.data_rows
        if not batch:
            break
        for row in _rows(batch):
            rows.append(row)
            if len(rows) == limit:
                break
    return rows


def preview(
    project_id: int,
    series_id: str,
    *,
    continuations: bool,
    verified_only: bool,
) -> dict[str, Any]:
    columns, selected, cont_ids = select_series(
        project_id, series_id, continuations=continuations, verified_only=verified_only
    )
    return _build_preview(project_id, columns, selected, cont_ids)


def _export_columns(
    columns: list[str],
    active_rules: dict[str, value_domain.ColumnRule],
    active_entity_cols: dict[str, str],
    *,
    include_rules: bool,
) -> tuple[list[str], dict[str, str]]:
    """Return ``(header_names, col_kinds)`` expanding ruled and entity columns inline."""
    names = [*ORIGIN]
    col_kinds: dict[str, str] = {}
    for col in columns:
        names.append(col)
        col_kinds[col] = "string"
        rule = active_rules.get(col)
        if rule is not None:
            val_name = f"{col}_value"
            names.append(val_name)
            col_kinds[val_name] = "float64" if rule.type in _NUMERIC_RULE_TYPES else "string"
            if include_rules:
                rule_name = f"{col}_rule"
                names.append(rule_name)
                col_kinds[rule_name] = "string"
        if col in active_entity_cols:
            ent_name = f"{col}_entity"
            ent_id = f"{col}_entity_id"
            names.append(ent_name)
            names.append(ent_id)
            col_kinds[ent_name] = "string"
            col_kinds[ent_id] = "string"
    return names, col_kinds


def _format_cell_for_export(
    value: Fraction | str | None,
    *,
    fmt: str,
    is_numeric_col: bool,
) -> Any:
    if value is None:
        return None if fmt in ("parquet", "xlsx") else ""
    if isinstance(value, Fraction):
        if fmt in ("parquet", "xlsx"):
            return float(value)
        return value_domain.fraction_to_decimal_str(value)
    if fmt == "parquet" and is_numeric_col:
        return None
    return value


def export(
    project_id: int,
    series_id: str,
    fmt: str,
    path: Path,
    *,
    continuations: bool,
    verified_only: bool,
    base_url: str,
    include_rules: bool = True,
) -> None:
    """Write the assembled table to `path`."""
    columns, selected, cont_ids = select_series(
        project_id, series_id, continuations=continuations, verified_only=verified_only
    )
    total = sum(shape.data_rows for _, shape in selected)
    if fmt == "xlsx" and total + 1 > EXCEL_MAX_ROWS:
        raise AppError(
            409, "table_series_too_long", params={"rows": total, "max": EXCEL_MAX_ROWS - 1}
        )

    active_rules = value_layer.rules_for_columns(project_id, columns)
    active_entity_cols, confirmed_links, entities_by_id = entity_service.resolve_series_columns(
        project_id, columns
    )

    def _origin(row: dict[str, Any]) -> list[Any]:
        page = row["pdf_page"] + 1 if row["pdf_page"] is not None else None
        link = (
            f"{base_url.rstrip('/')}/progetti/{project_id}/studio"
            f"?page={row['page_id']}&block={row['block_id']}"
        )
        return [
            row["rel_path"],
            str(page) if page is not None else row["page_no"],
            row["issue_date"],
            row["block_id"],
            row["table_row"],
            row["verified"],
            link,
        ]

    if not active_rules and not active_entity_cols:

        def records() -> Iterator[list[Any]]:
            for row in _rows(selected):
                yield [*_origin(row), *row["cells"]]

        writers = {"xlsx": _write_xlsx, "parquet": _write_parquet, "csv": _write_csv}
        writers[fmt](path, [*ORIGIN, *columns], records())
        return

    emit_rules = True if fmt != "xlsx" else include_rules
    names, col_kinds = _export_columns(
        columns, active_rules, active_entity_cols, include_rules=emit_rules
    )

    if active_rules:
        rows, evaluated = value_layer.evaluate_series_rows(
            columns, active_rules, selected, continuation_ids=cont_ids
        )

        def derived_records() -> Iterator[list[Any]]:
            for row, eval_row in zip(rows, evaluated):
                out = _origin(row)
                for idx, col in enumerate(columns):
                    cell_text = row["cells"][idx]
                    out.append(cell_text)
                    rule = active_rules.get(col)
                    if rule is not None:
                        cell = eval_row[col]
                        is_num = rule.type in _NUMERIC_RULE_TYPES
                        out.append(
                            _format_cell_for_export(cell.value, fmt=fmt, is_numeric_col=is_num)
                        )
                        if emit_rules:
                            out.append(cell.rule)
                    if col in active_entity_cols:
                        ent_name, ent_id = entity_domain.resolve_cell_entity(
                            cell_text, col, confirmed_links, entities_by_id
                        )
                        out.append(_format_cell_for_export(ent_name, fmt=fmt, is_numeric_col=False))
                        out.append(_format_cell_for_export(ent_id, fmt=fmt, is_numeric_col=False))
                yield out

        out_iter = derived_records()
    else:

        def entity_records() -> Iterator[list[Any]]:
            for row in _rows(selected):
                out = _origin(row)
                for idx, col in enumerate(columns):
                    cell_text = row["cells"][idx]
                    out.append(cell_text)
                    if col in active_entity_cols:
                        ent_name, ent_id = entity_domain.resolve_cell_entity(
                            cell_text, col, confirmed_links, entities_by_id
                        )
                        out.append(_format_cell_for_export(ent_name, fmt=fmt, is_numeric_col=False))
                        out.append(_format_cell_for_export(ent_id, fmt=fmt, is_numeric_col=False))
                yield out

        out_iter = entity_records()

    if fmt == "csv":
        _write_csv(path, names, out_iter)
    elif fmt == "xlsx":
        _write_xlsx(path, names, out_iter)
    else:
        _write_parquet(path, names, out_iter, col_kinds=col_kinds)


def _write_csv(path: Path, names: list[str], records: Iterator[list[Any]]) -> None:
    """For scripts, which need no library to read it. The app offers Excel to people."""
    with path.open("w", encoding="utf-8", newline="") as out:
        writer = csv.writer(out)
        writer.writerow(names)
        # "true"/"false" as in the deposit: "True" is not a boolean for R or Frictionless.
        writer.writerows(
            [str(v).lower() if isinstance(v, bool) else v for v in record] for record in records
        )


def _write_xlsx(path: Path, names: list[str], records: Iterator[list[Any]]) -> None:
    from openpyxl import Workbook
    from openpyxl.cell import WriteOnlyCell
    from openpyxl.styles import Font

    book = Workbook(write_only=True)
    sheet = book.create_sheet("Data")
    sheet.freeze_panes = "A2"
    link_at = ORIGIN.index("link")

    def text(value: str, font: Font | None = None) -> WriteOnlyCell:
        # The type is set by hand: a cell printed as "=" or "=12" is text, not a formula.
        cell = WriteOnlyCell(sheet, value=_NOT_XML.sub("", value))
        cell.data_type = "s"
        if font:
            cell.font = font
        return cell

    bold, blue = Font(bold=True), Font(color="0563C1", underline="single")
    sheet.append([text(name, bold) for name in names])
    for record in records:
        row = [text(v) if isinstance(v, str) else v for v in record]
        # A formula, because a sheet holds at most 65,530 real hyperlinks.
        url = record[link_at].replace('"', "%22")
        link = WriteOnlyCell(sheet, value=f'=HYPERLINK("{url}")')
        link.font = blue
        row[link_at] = link
        sheet.append(row)
    book.save(path)


def _write_parquet(
    path: Path,
    names: list[str],
    records: Iterator[list[Any]],
    *,
    col_kinds: dict[str, str] | None = None,
) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    types: dict[str, pa.DataType] = {
        "table_id": pa.int64(),
        "table_row": pa.int64(),
        "verified": pa.bool_(),
    }
    if col_kinds:
        for name, kind in col_kinds.items():
            if name not in types:
                types[name] = pa.float64() if kind == "float64" else pa.string()
    schema = pa.schema([(name, types.get(name, pa.string())) for name in names])

    def write(batch: list[list[Any]]) -> None:
        columns = [pa.array(values, type=f.type) for values, f in zip(zip(*batch), schema)]
        writer.write_table(pa.Table.from_arrays(columns, schema=schema))

    with pq.ParquetWriter(path, schema) as writer:
        batch: list[list[Any]] = []
        for record in records:
            batch.append(record)
            if len(batch) == _PARQUET_BATCH:
                write(batch)
                batch = []
        if batch:
            write(batch)
