"""Canonical annotation schema, independent of model and exporter.

The database and this contract keep the rich form; adapters and exporters only produce derived
views (ms-swift JSONL, COCO, PAGE XML, ...).
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any


@dataclass(frozen=True)
class Region:
    id: int
    label: str
    geometry: list[list[float]]
    content: str = ""
    reading_order: int | None = None
    kind: str = "rect"
    confirmed: bool = False
    provenance: str | None = None
    tags: list[dict[str, Any]] = field(default_factory=list)
    comments: list[dict[str, Any]] = field(default_factory=list)


@dataclass(frozen=True)
class TableCell:
    row: int
    column: int
    rowspan: int = 1
    colspan: int = 1
    text: str = ""


@dataclass(frozen=True)
class LogicalTable:
    region_id: int
    rows: int
    columns: int
    cells: list[TableCell]
    phantom_columns: list[int]
    header_rows: int = 0
    vertical_lines: list[float] | None = None
    horizontal_lines: list[float] | None = None
    bent_vertical_lines: list[list[float]] | None = None
    bent_vertical_lines_proven: list[list[bool]] | None = None


@dataclass(frozen=True)
class PageAnnotation:
    page_id: int
    width: int
    height: int
    metadata: dict[str, Any]
    regions: list[Region]
    tables: list[LogicalTable]
    status: str
    schema_version: str = "1.0"

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def validate_page(annotation: PageAnnotation) -> list[str]:
    """Return semantic errors without imposing a model's format."""
    errors: list[str] = []
    if annotation.width <= 0 or annotation.height <= 0:
        errors.append("invalid page size")
    for region in annotation.regions:
        if len(region.geometry) < 2:
            errors.append(f"region {region.id}: not enough geometry")
        for point in region.geometry:
            if len(point) < 2 or not all(isinstance(v, (int, float)) for v in point[:2]):
                errors.append(f"region {region.id}: non-numeric coordinates")
    seen = set()
    for region in annotation.regions:
        if region.reading_order is not None and region.reading_order in seen:
            errors.append(f"duplicate reading order: {region.reading_order}")
        if region.reading_order is not None:
            seen.add(region.reading_order)
    for table in annotation.tables:
        if table.rows < 1 or table.columns < 1:
            errors.append(f"table {table.region_id}: invalid size")
        for cell in table.cells:
            if cell.row < 0 or cell.column < 0 or cell.rowspan < 1 or cell.colspan < 1:
                errors.append(f"table {table.region_id}: invalid cell")
            if cell.row + cell.rowspan > table.rows or cell.column + cell.colspan > table.columns:
                errors.append(f"table {table.region_id}: merge outside the grid")
    return errors


def from_records(
    page: Any,
    blocks: list[Any],
    tables: dict[int, dict],
    tags: dict[int, list[dict[str, Any]]] | None = None,
    comments: dict[int, list[dict[str, Any]]] | None = None,
) -> PageAnnotation:
    """Build the canonical contract from SQLite rows or equivalent mappings."""
    import json

    def get(record: Any, key: str, default: Any = None) -> Any:
        try:
            return record[key]
        except (KeyError, TypeError, IndexError):
            return default

    tags_map = tags or {}
    comments_map = comments or {}
    regions: list[Region] = []
    logical_tables: list[LogicalTable] = []
    for block in blocks:
        try:
            geometry = json.loads(get(block, "points", "[]") or "[]")
        except (TypeError, ValueError):
            geometry = []
        block_id = int(get(block, "id", 0))
        region = Region(
            id=block_id,
            label=str(get(block, "label", "")),
            geometry=geometry,
            content=str(get(block, "content", "") or ""),
            reading_order=get(block, "order_idx"),
            kind=str(get(block, "kind", "rect")),
            confirmed=bool(get(block, "confirmed", False)),
            provenance=get(block, "prefill_source"),
            tags=list(tags_map.get(block_id) or []),
            comments=list(comments_map.get(block_id) or []),
        )
        regions.append(region)
        if region.label == "Table" and region.id in tables:
            grid = tables[region.id]
            logical_tables.append(
                LogicalTable(
                    region_id=region.id,
                    rows=int(grid.get("rows", 0)),
                    columns=int(grid.get("cols", 0)),
                    cells=[
                        TableCell(
                            int(c.get("r", 0)),
                            int(c.get("c", 0)),
                            int(c.get("rowspan", 1)),
                            int(c.get("colspan", 1)),
                            str(c.get("text", "")),
                        )
                        for c in grid.get("cells", [])
                    ],
                    phantom_columns=[int(c) for c in grid.get("phantom_cols", [])],
                    header_rows=int(grid.get("header_rows", 0) or 0),
                    vertical_lines=[float(c) for c in grid.get("vlines", [])] or None,
                    horizontal_lines=[float(c) for c in grid.get("hlines", [])] or None,
                    bent_vertical_lines=[
                        [float(value) for value in row] for row in grid.get("row_columns", [])
                    ]
                    or None,
                    bent_vertical_lines_proven=[
                        [bool(value) for value in row] for row in grid.get("row_columns_proven", [])
                    ]
                    or None,
                )
            )
    metadata = {
        k: page[k]
        for k in ("issue_date", "issue_no", "page_no", "page_type")
        if get(page, k) is not None
    }
    return PageAnnotation(
        int(get(page, "id", 0)),
        int(get(page, "width", 0)),
        int(get(page, "height", 0)),
        metadata,
        regions,
        logical_tables,
        str(get(page, "status", "new")),
    )
