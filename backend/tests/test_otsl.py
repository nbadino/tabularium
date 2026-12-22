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
    grid = _g(1, 2, [
        {"r": 0, "c": 0, "rowspan": 1, "colspan": 1, "text": ""},
        {"r": 0, "c": 1, "rowspan": 1, "colspan": 1, "text": ""},
    ])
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

    grid = otsl_to_grid(html_to_otsl("<table><tr><td>a</td><td rowspan=2>b</td></tr><tr></tr></table>"))
    cells = {c["text"]: c for c in grid["cells"]}
    assert grid["rows"] == 2 and grid["cols"] == 2
    assert cells["b"]["rowspan"] == 2 and cells["a"]["rowspan"] == 1
