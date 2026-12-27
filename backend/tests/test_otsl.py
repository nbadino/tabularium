"""OTSL test: generation + round trip with the official algorithm.

`otsl_to_grid` replicates the logic of `core_runner.py::otsl_to_html`; for every grid we
generate the OTSL and check that pouring it back gives the same grid.
"""

from __future__ import annotations

import pytest
from app.domain.otsl import grid_to_otsl, looks_like_otsl, normalize_cells, otsl_to_grid


def test_otsl_trailing_newline_does_not_create_phantom_row():
    grid = otsl_to_grid("<fcel>A<fcel>B<nl>")
    assert grid["rows"] == 1
    assert grid["cols"] == 2


def test_looks_like_otsl_detects_paddle_native_output():
    raw = "<fcel>VESSEL<lcel><fcel>Fig<nl><fcel>A.E.S.<fcel>Da"
    assert looks_like_otsl(raw)


def _g(rows: int, cols: int, cells: list[dict]) -> dict:
    return {"rows": rows, "cols": cols, "cells": cells}


def _roundtrip(grid: dict) -> dict:
    parsed = otsl_to_grid(grid_to_otsl(grid))
    return {
        "rows": parsed["rows"],
        "cols": parsed["cols"],
        "cells": normalize_cells(parsed["cells"]),
    }


def test_single_cell():
    grid = _g(1, 1, [{"r": 0, "c": 0, "rowspan": 1, "colspan": 1, "text": "A"}])
    assert grid_to_otsl(grid) == "<fcel>A"
    assert _roundtrip(grid) == grid


def test_empty_cell():
    grid = _g(
        1,
        2,
        [
            {"r": 0, "c": 0, "rowspan": 1, "colspan": 1, "text": ""},
            {"r": 0, "c": 1, "rowspan": 1, "colspan": 1, "text": ""},
        ],
    )
    assert grid_to_otsl(grid) == "<ecel><ecel>"
    assert _roundtrip(grid) == grid


def test_full_row_span():
    grid = _g(1, 4, [{"r": 0, "c": 0, "rowspan": 1, "colspan": 4, "text": "Header"}])
    assert grid_to_otsl(grid) == "<fcel>Header<lcel><lcel><lcel>"
    assert _roundtrip(grid) == grid


def test_mixed_grid():
    grid = _g(
        2,
        4,
        [
            {"r": 0, "c": 0, "rowspan": 1, "colspan": 4, "text": "Header"},
            {"r": 1, "c": 0, "rowspan": 1, "colspan": 1, "text": "B1"},
            {"r": 1, "c": 1, "rowspan": 1, "colspan": 3, "text": "B234"},
        ],
    )
    assert _roundtrip(grid) == {
        "rows": 2,
        "cols": 4,
        "cells": normalize_cells(grid["cells"]),
    }


def test_twod_merge():
    """2D merge (rowspan+colspan) with inner xcel cells."""
    grid = _g(
        3,
        2,
        [
            {"r": 0, "c": 0, "rowspan": 2, "colspan": 2, "text": "X"},
            {"r": 2, "c": 0, "rowspan": 1, "colspan": 1, "text": "Y"},
            {"r": 2, "c": 1, "rowspan": 1, "colspan": 1, "text": "Z"},
        ],
    )
    otsl_str = grid_to_otsl(grid)
    assert "<ucel><xcel>" in otsl_str
    assert _roundtrip(grid) == {
        "rows": 3,
        "cols": 2,
        "cells": normalize_cells(grid["cells"]),
    }


def test_out_of_bounds_not_allowed():
    grid = _g(2, 2, [{"r": 1, "c": 1, "rowspan": 2, "colspan": 1, "text": "x"}])
    with pytest.raises(ValueError):
        grid_to_otsl(grid)


def test_a_short_row_keeps_the_rowspan_in_its_column():
    from app.domain.otsl import html_to_otsl, otsl_to_grid

    grid = otsl_to_grid(
        html_to_otsl("<table><tr><td>a</td><td rowspan=2>b</td></tr><tr></tr></table>")
    )
    cells = {c["text"]: c for c in grid["cells"]}
    assert grid["rows"] == 2 and grid["cols"] == 2
    assert cells["b"]["rowspan"] == 2 and cells["a"]["rowspan"] == 1


def test_duplicate_coordinates_keep_first_match():
    grid = _g(
        2,
        2,
        [
            {"r": 0, "c": 0, "rowspan": 1, "colspan": 1, "text": "first"},
            {"r": 0, "c": 0, "rowspan": 1, "colspan": 1, "text": "second"},
            {"r": 0, "c": 1, "rowspan": 1, "colspan": 1, "text": ""},
            {"r": 0, "c": 1, "rowspan": 1, "colspan": 1, "text": "later"},
            {"r": 1, "c": 0, "rowspan": 1, "colspan": 1, "text": None},
            {"r": 1, "c": 0, "rowspan": 1, "colspan": 1, "text": "ignored"},
            {"r": 1, "c": 1, "rowspan": 1, "colspan": 1, "text": "ok"},
        ],
    )
    assert grid_to_otsl(grid) == "<fcel>first<ecel><nl><ecel><fcel>ok"


def test_none_and_missing_text_emit_ecel():
    grid = _g(
        1,
        3,
        [
            {"r": 0, "c": 0, "rowspan": 1, "colspan": 1, "text": None},
            {"r": 0, "c": 1, "rowspan": 1, "colspan": 1},
            {"r": 0, "c": 2, "rowspan": 1, "colspan": 1, "text": "val"},
        ],
    )
    assert grid_to_otsl(grid) == "<ecel><ecel><fcel>val"


def test_empty_cells_emit_ecel_for_every_position():
    assert grid_to_otsl(_g(2, 3, [])) == "<ecel><ecel><ecel><nl><ecel><ecel><ecel>"
    assert grid_to_otsl({"rows": 1, "cols": 2}) == "<ecel><ecel>"


def test_merged_spans_and_overlapping_cells_preserve_meta_markers():
    merged = _g(
        2,
        3,
        [
            {"r": 0, "c": 0, "rowspan": 2, "colspan": 2, "text": "M"},
            {"r": 0, "c": 2, "rowspan": 2, "colspan": 1, "text": "R"},
        ],
    )
    assert grid_to_otsl(merged) == "<fcel>M<lcel><fcel>R<nl><ucel><xcel><ucel>"

    overlapping = _g(
        1,
        2,
        [
            {"r": 0, "c": 1, "rowspan": 1, "colspan": 1, "text": "covered"},
            {"r": 0, "c": 0, "rowspan": 1, "colspan": 2, "text": "span"},
        ],
    )
    assert grid_to_otsl(overlapping) == "<fcel>span<lcel>"


@pytest.mark.parametrize(
    "grid",
    [
        _g(0, 2, []),
        _g(2, 0, []),
        _g(-1, 2, []),
        _g(2, -1, []),
        _g(65, 64, []),
        _g(1, 4097, []),
        _g(2, 2, [{"r": -1, "c": 0, "rowspan": 1, "colspan": 1, "text": "a"}]),
        _g(2, 2, [{"r": 0, "c": -1, "rowspan": 1, "colspan": 1, "text": "a"}]),
        _g(2, 2, [{"r": 0, "c": 1, "rowspan": 1, "colspan": 2, "text": "a"}]),
        _g(2, 2, [{"r": 1, "c": 0, "rowspan": 2, "colspan": 1, "text": "a"}]),
    ],
)
def test_invalid_grid_and_out_of_bounds_raise_value_error(grid):
    with pytest.raises(ValueError):
        grid_to_otsl(grid)


def test_grid_to_otsl_iterates_cells_once_for_64x64_grid():
    class _CountingList(list):
        def __init__(self, iterable):
            super().__init__(iterable)
            self.iter_count = 0

        def __iter__(self):
            self.iter_count += 1
            return super().__iter__()

    cells = _CountingList(
        {
            "r": r,
            "c": c,
            "rowspan": 1,
            "colspan": 1,
            "text": "" if (r + c) % 5 == 0 else f"c{r}_{c}",
        }
        for r in range(64)
        for c in range(64)
    )
    otsl = grid_to_otsl(_g(64, 64, cells))
    assert cells.iter_count == 1
    rows = otsl.split("<nl>")
    assert len(rows) == 64
    assert rows[0].startswith("<ecel><fcel>c0_1")
    assert rows[-1].endswith("<fcel>c63_63")
