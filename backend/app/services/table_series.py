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
from pathlib import Path
from typing import Any

from ..adapters import pages as pagestore
from ..domain import table_series as domain
from ..errors import AppError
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
        out["preview"] = {"columns": _columns(first), "rows": _preview_rows(selected)}
    return out


def _select(
    project_id: int, series_id: str, continuations: bool, verified_only: bool, lang: str | None
) -> tuple[list[str], list[tuple[dict[str, Any], domain.Shape]]]:
    found, tables = read(project_id, verified_only)
    series = next((s for s in found if s.id == series_id), None)
    if series is None:
        raise AppError(404, "table_series_gone")
    return _columns(series), _selected_tables(series, tables, continuations)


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
    lang: str | None = None,
) -> dict[str, Any]:
    columns, selected = _select(project_id, series_id, continuations, verified_only, lang)
    return {"columns": columns, "rows": _preview_rows(selected)}


def export(
    project_id: int,
    series_id: str,
    fmt: str,
    path: Path,
    *,
    continuations: bool,
    verified_only: bool,
    base_url: str,
    lang: str | None = None,
) -> None:
    """Write the assembled table to `path`."""
    columns, selected = _select(project_id, series_id, continuations, verified_only, lang)
    total = sum(shape.data_rows for _, shape in selected)
    if fmt == "xlsx" and total + 1 > EXCEL_MAX_ROWS:
        raise AppError(
            409, "table_series_too_long", params={"rows": total, "max": EXCEL_MAX_ROWS - 1}
        )

    def records() -> Iterator[list[Any]]:
        for row in _rows(selected):
            page = row["pdf_page"] + 1 if row["pdf_page"] is not None else None
            link = (
                f"{base_url.rstrip('/')}/progetti/{project_id}/studio"
                f"?page={row['page_id']}&block={row['block_id']}"
            )
            yield [
                row["rel_path"],
                str(page) if page is not None else row["page_no"],
                row["issue_date"],
                row["block_id"],
                row["table_row"],
                row["verified"],
                link,
                *row["cells"],
            ]

    writers = {"xlsx": _write_xlsx, "parquet": _write_parquet, "csv": _write_csv}
    writers[fmt](path, [*ORIGIN, *columns], records())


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


def _write_parquet(path: Path, names: list[str], records: Iterator[list[Any]]) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    types = {"table_id": pa.int64(), "table_row": pa.int64(), "verified": pa.bool_()}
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
