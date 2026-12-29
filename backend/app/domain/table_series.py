"""Tables of the same structure spread over many pages, put back into one.

Pure: grids in, rows out. A *series* is the set of tables with the same number of columns and
the same column titles, tolerating reading errors in the titles. A table without titles that
follows one of the series in the archive is its continuation on the next page: the reader
decides whether to take it in.
"""

from __future__ import annotations

import hashlib
import re
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, field

from rapidfuzz import fuzz

from .search_text import tokens

# How alike the titles of two tables must be, averaged over the columns. "Merchandise." read as
# "Merchandlse" stays well above; two tables that share only some titles stay below.
SAME_TITLES = 0.8
# Rows looked at to find where the data begin.
_HEAD = 6
_YEAR = re.compile(r"^\s*1[4-9]\d\d\s*\.?\s*$")


@dataclass
class Shape:
    """What decides the series of a table."""

    block_id: int
    cols: int
    # Column titles from the header; empty when the table has none.
    titles: tuple[str, ...]
    header_rows: int
    data_rows: int
    # The first row was taken as a header with nothing but text below to prove it.
    guessed: bool = False


@dataclass
class Series:
    id: str
    titles: tuple[str, ...]
    tables: list[Shape] = field(default_factory=list)
    # Tables without titles that continue one of `tables`.
    continuations: list[Shape] = field(default_factory=list)


def matrix(grid: dict) -> list[list[str]]:
    """Rows × columns, without the phantom columns. A cell spanning rows repeats on each of
    them, so that every row can be read alone; one spanning columns stays in the first."""
    rows, cols = int(grid.get("rows") or 0), int(grid.get("cols") or 0)
    phantom = {int(c) for c in grid.get("phantom_cols") or []}
    keep = [c for c in range(cols) if c not in phantom]
    out = [[""] * cols for _ in range(rows)]
    for cell in grid.get("cells") or []:
        r, c = int(cell.get("r") or 0), int(cell.get("c") or 0)
        text = " ".join(str(cell.get("text") or "").split())
        if text and 0 <= c < cols:
            for row in range(max(0, r), min(rows, r + max(1, int(cell.get("rowspan") or 1)))):
                out[row][c] = text
    return [[row[c] for c in keep] for row in out]


def _header_rows(
    grid: dict, rows: list[list[str]], is_number: Callable[[str], bool]
) -> tuple[int, bool]:
    """Where the data begin, and whether that is only a guess. The count the annotator declared
    wins; otherwise the data begin at the first row that holds a number."""
    declared = int(grid.get("header_rows") or 0)
    if declared:
        return min(declared, len(rows)), False
    first = [c for c in grid.get("cells") or [] if int(c.get("r") or 0) == 0]
    spanned = max((int(c.get("rowspan") or 1) for c in first), default=1)
    grouped = any(int(c.get("colspan") or 1) > 1 for c in first)
    least = spanned if spanned > 1 else 2 if grouped else 0
    if spanned >= len(rows):
        least = 0  # a cell as tall as the table is a label, not a title
    for r, row in enumerate(rows[:_HEAD]):
        if any(is_number(text) and not _YEAR.match(text) for text in row[1:]):
            return max(r, least), False
    return max(1, least), least == 0


def _titles(grid: dict, rows: list[list[str]], header: int) -> tuple[str, ...]:
    """The title of each column, a group title above it included ("1908-1909 / Total")."""
    width = len(rows[0]) if rows else 0
    phantom = {int(c) for c in grid.get("phantom_cols") or []}
    keep = [c for c in range(int(grid.get("cols") or 0)) if c not in phantom]
    names: list[list[str]] = [[] for _ in range(width)]
    cells = sorted(grid.get("cells") or [], key=lambda c: int(c.get("r") or 0))
    for cell in cells:
        text = " ".join(str(cell.get("text") or "").split())
        if not text or int(cell.get("r") or 0) >= header:
            continue
        start = int(cell.get("c") or 0)
        for c in range(start, start + max(1, int(cell.get("colspan") or 1))):
            if c in keep and text not in names[keep.index(c)]:
                names[keep.index(c)].append(text)
    return tuple(" / ".join(parts) for parts in names)


def shape(block_id: int, grid: dict, is_number: Callable[[str], bool]) -> Shape | None:
    """The shape of a table, None when it holds no text."""
    rows = matrix(grid)
    if not any(text for row in rows for text in row):
        return None
    header, guessed = _header_rows(grid, rows, is_number)
    titles = _titles(grid, rows, header) if header else ()
    if not any(titles):
        titles, header = (), 0
    data = sum(any(row) for row in rows[header:])
    return Shape(block_id, len(rows[0]), titles, header, data, guessed and bool(titles))


def _untitled(item: Shape) -> Shape:
    """A guessed header that turned out to be a row of data."""
    return Shape(item.block_id, item.cols, (), 0, item.data_rows + item.header_rows)


def _key(titles: tuple[str, ...]) -> tuple[str, ...]:
    return tuple(" ".join(tokens(title)) for title in titles)


def _alike(a: tuple[str, ...], b: tuple[str, ...]) -> float:
    return sum(1.0 if x == y else fuzz.ratio(x, y) / 100 for x, y in zip(a, b)) / len(a)


def _id(cols: int, key: tuple[str, ...]) -> str:
    return hashlib.blake2b(repr((cols, key)).encode(), digest_size=6).hexdigest()


def group(shapes: list[Shape]) -> list[Series]:
    """The series of a project, the largest first. `shapes` is in archive order."""
    counts = Counter((item.cols, _key(item.titles)) for item in shapes if item.titles)
    # The most frequent titles name the series: a reading error is rarer than the right word.
    heads: list[tuple[int, tuple[str, ...]]] = []
    belongs: dict[tuple[int, tuple[str, ...]], tuple[int, tuple[str, ...]]] = {}
    for cols, key in sorted(counts, key=lambda k: (-counts[k], k)):
        close = [(_alike(key, head), head) for n, head in heads if n == cols]
        score, best = max(close, default=(0.0, ()))
        if score >= SAME_TITLES:
            belongs[cols, key] = (cols, best)
        else:
            heads.append((cols, key))
            belongs[cols, key] = (cols, key)
    sizes = Counter(belongs[item.cols, _key(item.titles)] for item in shapes if item.titles)
    widths = Counter(item.cols for item in shapes)

    found: dict[tuple[int, tuple[str, ...]], Series] = {}
    latest: dict[int, Series] = {}
    for item in shapes:
        head = belongs[item.cols, _key(item.titles)] if item.titles else None
        # A first row of text that no other table repeats, among tables just as wide, is data.
        if head and item.guessed and sizes[head] == 1 and widths[item.cols] > 1:
            item, head = _untitled(item), None
        if head is None and item.cols in latest:
            latest[item.cols].continuations.append(item)
            continue
        series_key = head or (item.cols, ())
        if series_key not in found:
            found[series_key] = Series(_id(*series_key), ())
        found[series_key].tables.append(item)
        if head:
            latest[item.cols] = found[series_key]
    for (_, key), series in found.items():
        series.titles = next((t.titles for t in series.tables if _key(t.titles) == key), ())
    return sorted(found.values(), key=lambda s: (-len(s.tables) - len(s.continuations), s.id))


def column_names(titles: tuple[str, ...], cols: int, reserved: tuple[str, ...] = ()) -> list[str]:
    """One distinct name per column: `column_3` without a title, `Total (2)` for a repeated one."""
    used = {name.casefold() for name in reserved}
    out = []
    for i in range(cols):
        base = (titles[i] if i < len(titles) else "") or f"column_{i + 1}"
        name, n = base, 2
        while name.casefold() in used:
            name, n = f"{base} ({n})", n + 1
        used.add(name.casefold())
        out.append(name)
    return out


def data_rows(item: Shape, grid: dict) -> list[tuple[int, list[str]]]:
    """The rows below the header that hold text: (row number in the table, from 1; cells)."""
    return [
        (r + 1, row) for r, row in enumerate(matrix(grid)) if r >= item.header_rows and any(row)
    ]


def data_rows_with_coords(
    item: Shape, grid: dict
) -> list[tuple[int, list[str], list[tuple[int, int]], list[str]]]:
    """Like ``data_rows``, also returning each cell's physical origin ``(r, c)`` and raw text.

    Accounts for ``phantom_cols`` and ``rowspan`` so manual cell overrides attach to the real
    cell stored in ``tables.grid_json``.
    """
    rows, cols = int(grid.get("rows") or 0), int(grid.get("cols") or 0)
    phantom = {int(c) for c in grid.get("phantom_cols") or []}
    keep = [c for c in range(cols) if c not in phantom]
    texts = [[""] * cols for _ in range(rows)]
    raws = [[""] * cols for _ in range(rows)]
    coords = [[(r, c) for c in range(cols)] for r in range(rows)]
    for cell in grid.get("cells") or []:
        r, c = int(cell.get("r") or 0), int(cell.get("c") or 0)
        raw_text = str(cell.get("text") or "")
        text = " ".join(raw_text.split())
        if text and 0 <= c < cols:
            for row in range(max(0, r), min(rows, r + max(1, int(cell.get("rowspan") or 1)))):
                texts[row][c] = text
                raws[row][c] = raw_text
                coords[row][c] = (r, c)
    out: list[tuple[int, list[str], list[tuple[int, int]], list[str]]] = []
    for r in range(rows):
        if r < item.header_rows:
            continue
        vis = [texts[r][c] for c in keep]
        if any(vis):
            out.append((r + 1, vis, [coords[r][c] for c in keep], [raws[r][c] for c in keep]))
    return out
