"""Unit tests for the pure Value Layer domain module (Phases A, B, and C)."""

from __future__ import annotations

from fractions import Fraction

from app.domain import values as v
from app.services import table_checks


def _row(
    block_id: int,
    table_row: int,
    cells: list[str],
    *,
    issue_date: str | None = None,
    is_continuation: bool = False,
    page_id: int = 1,
    coords: list[tuple[int, int]] | None = None,
    raw_cells: list[str] | None = None,
) -> v.RowInput:
    return v.RowInput(
        block_id=block_id,
        page_id=page_id,
        table_row=table_row,
        issue_date=issue_date,
        is_continuation=is_continuation,
        cells=tuple(cells),
        coords=tuple(coords or [(table_row - 1, i) for i in range(len(cells))]),
        raw_cells=tuple(raw_cells) if raw_cells is not None else None,
    )


def test_table_checks_delegates_to_single_domain_owner():
    assert table_checks.is_nil is v.is_nil
    assert table_checks.number is v.number
    assert table_checks._factor is v.unit_factor
    assert table_checks._IN_LBS is v.IN_LBS
    assert table_checks._UNIT_NAMES is v.UNIT_NAMES


def test_phase_a_number_parsing_and_thousands_separators():
    assert v.parse_number("1,200") == Fraction(1200)
    assert v.parse_number("3,72,958") == Fraction(372958)
    assert v.parse_number("12½") == Fraction(25, 2)
    assert v.parse_number("13 12/20") == Fraction(68, 5)
    assert v.parse_number("13¹²⁄₂₀") == Fraction(68, 5)
    assert v.parse_number("9/20") == Fraction(9, 20)
    assert v.parse_number("1,200.50", thousands_sep="comma") == Fraction(2401, 2)
    assert v.parse_number("-42½") == Fraction(-85, 2)
    assert v.parse_number("l5O") is None

    assert v.parse_number("1.200", thousands_sep="dot") == Fraction(1200)
    assert v.parse_number("1.200,50", thousands_sep="dot") == Fraction(2401, 2)
    assert v.parse_number("12,5", thousands_sep="dot") == Fraction(25, 2)
    assert v.parse_number("1.20", thousands_sep="dot") is None

    # auto infers cautiously and never guesses ambiguous "1.200"
    assert v.parse_number("1.200", thousands_sep="auto") is None
    assert v.parse_number("1.200.000", thousands_sep="auto") == Fraction(1200000)
    assert v.parse_number("1.200,50", thousands_sep="auto") == Fraction(2401, 2)
    assert v.parse_number("1,200.50", thousands_sep="auto") == Fraction(2401, 2)
    assert v.parse_number("12,5", thousands_sep="auto") == Fraction(25, 2)
    assert v.parse_number("0.125", thousands_sep="auto") == Fraction(1, 8)
    assert v.parse_number("1,200", thousands_sep="auto") == Fraction(1200)


def test_phase_a_nil_has_no_default():
    rows = [_row(1, 2, ["—"]), _row(1, 3, [".."]), _row(1, 4, ["nil"]), _row(1, 5, [""])]

    unset = v.evaluate_rows(["Tons"], {"Tons": v.ColumnRule(type="number")}, rows)
    assert [(r["Tons"].value, r["Tons"].rule) for r in unset] == [(None, "unread")] * 4

    as_zero = v.evaluate_rows(
        ["Tons"], {"Tons": v.ColumnRule(type="number", nil_meaning="zero")}, rows
    )
    assert [(r["Tons"].value, r["Tons"].rule) for r in as_zero] == [(Fraction(0), "nil: zero")] * 4

    as_missing = v.evaluate_rows(
        ["Tons"], {"Tons": v.ColumnRule(type="number", nil_meaning="missing")}, rows
    )
    assert [(r["Tons"].value, r["Tons"].rule) for r in as_missing] == [(None, "nil: missing")] * 4


def test_phase_a_ditto_after_values_nils_unread_and_table_boundaries():
    rule = v.ColumnRule(type="number", nil_meaning="missing", ditto=True)
    rows = [
        _row(1, 2, ["do."]),  # nothing above -> unread
        _row(1, 3, ["12½"]),
        _row(1, 4, ["do."]),
        _row(1, 5, ['"']),
        _row(1, 6, ["—"]),
        _row(1, 7, ["ditto"]),
        _row(1, 8, ["l5O"]),
        _row(1, 9, ["id."]),  # points at unread -> unread
        _row(1, 10, ["idem"]),  # chained from unread -> unread
        _row(2, 1, ["„"], is_continuation=True),  # blocked across tables by default
    ]
    res = v.evaluate_rows(["Tons"], {"Tons": rule}, rows)
    assert [(r["Tons"].value, r["Tons"].rule) for r in res] == [
        (None, "unread"),
        (Fraction(25, 2), "number"),
        (Fraction(25, 2), "ditto: row 3"),
        (Fraction(25, 2), "ditto: row 4"),
        (None, "nil: missing"),
        (None, "ditto: row 6"),
        (None, "unread"),
        (None, "unread"),
        (None, "unread"),
        (None, "unread"),
    ]

    # When ditto_across_continuations=True, a continuation inherits from the previous table.
    cont_rule = v.ColumnRule(
        type="number", nil_meaning="missing", ditto=True, ditto_across_continuations=True
    )
    cont_rows = [
        _row(1, 2, ["1,200"]),
        _row(2, 1, ["do."], is_continuation=True),
        _row(3, 1, ["do."], is_continuation=False),  # non-continuation resets
    ]
    cont_res = v.evaluate_rows(["Tons"], {"Tons": cont_rule}, cont_rows)
    assert [(r["Tons"].value, r["Tons"].rule) for r in cont_res] == [
        (Fraction(1200), "number"),
        (Fraction(1200), "ditto: row 2"),
        (None, "unread"),
    ]

    # Ditto disabled by default never copies.
    no_ditto = v.evaluate_rows(
        ["Tons"],
        {"Tons": v.ColumnRule(type="number")},
        [_row(1, 2, ["12"]), _row(1, 3, ["do."])],
    )
    assert (no_ditto[1]["Tons"].value, no_ditto[1]["Tons"].rule) == (None, "unread")


def test_phase_b_money_lsd_exact_fractions():
    assert v.parse_money("£1 2s. 6d.") == (Fraction(9, 8), "unit: gbp")
    assert v.fraction_to_decimal_str(Fraction(9, 8)) == "1.125"
    assert v.parse_money("2s. 6d.") == (Fraction(1, 8), "unit: gbp")
    assert v.parse_money("6d.") == (Fraction(1, 40), "unit: gbp")
    assert v.parse_money("£1,200 5s. 6½d.") == (
        Fraction(1200) + Fraction(5, 20) + Fraction(13, 480),
        "unit: gbp",
    )
    assert v.parse_money("2s. 6d.", target_unit="s") == (Fraction(5, 2), "unit: s")
    assert v.parse_money("2s. 6d.", target_unit="d") == (Fraction(30), "unit: d")
    assert v.parse_money("45") == (Fraction(45), "number")
    assert v.parse_money("l5O") == (None, None)


def test_phase_b_quantities_exact_conversion_and_explicit_target_unit():
    assert v.parse_quantity("3 cwt. 2 qrs. 14 lbs.", target_unit="cwt") == (
        Fraction(29, 8),
        "unit: cwt",
    )
    assert v.fraction_to_decimal_str(Fraction(29, 8)) == "3.625"
    assert v.parse_quantity("3 cwt. 2 qrs. 14 lbs.", target_unit="lb") == (
        Fraction(406),
        "unit: lb",
    )
    assert v.parse_quantity("2 tons", target_unit="cwt") == (Fraction(40), "unit: cwt")
    assert v.parse_quantity("14 lbs.", target_unit="cwt") == (Fraction(1, 8), "unit: cwt")
    assert v.parse_quantity("3 cwt.", target_unit=None) == (None, None)  # R5: no silent unit
    assert v.parse_quantity("5 barrels", target_unit="cwt") == (None, None)
    assert v.parse_quantity("12½", target_unit="cwt") == (Fraction(25, 2), "number")


def test_phase_b_dates_iso_and_issue_date_year():
    assert v.parse_date("3 Jan. 1912") == ("1912-01-03", "date")
    assert v.parse_date("Jan. 3rd, 1912") == ("1912-01-03", "date")
    assert v.parse_date("1912-01-03") == ("1912-01-03", "date")
    assert v.parse_date("3/1/1912") == ("1912-01-03", "date")
    assert v.parse_date("30 Feb. 1912") == (None, None)
    assert v.parse_date("3 Jan.") == (None, None)
    assert v.parse_date("3 Jan.", issue_date="1912-01-10", date_year_source="issue_date") == (
        "1912-01-03",
        "date: issue_date",
    )
    assert v.parse_date("29 Feb.", issue_date="1911-03-01", date_year_source="issue_date") == (
        None,
        None,
    )
    assert v.parse_date("3 Jan.", issue_date=None, date_year_source="issue_date") == (None, None)


def test_phase_c_manual_override_stale_detection_suggestions_and_unread_summary():
    rule = v.ColumnRule(type="number", ditto=True)
    rows = [
        _row(1, 2, ["l5O"], raw_cells=["l5O"]),
        _row(1, 3, ["do."], raw_cells=["do."]),
        _row(1, 4, ["99x"], raw_cells=["99x"]),
        _row(1, 5, ["l5O"], raw_cells=["l5O"]),
    ]
    manual = {
        (1, 1, 0): {"value": "150", "text_at_decision": "l5O"},
        (1, 3, 0): {"value": "99", "text_at_decision": "99O"},  # stale
    }
    res = v.evaluate_rows(["Tons"], {"Tons": rule}, rows, manual)
    assert (res[0]["Tons"].value, res[0]["Tons"].rule) == (Fraction(150), "manual")
    assert (res[1]["Tons"].value, res[1]["Tons"].rule) == (Fraction(150), "ditto: row 2")
    assert (res[2]["Tons"].value, res[2]["Tons"].rule, res[2]["Tons"].stale_manual) == (
        None,
        "unread",
        True,
    )
    assert (res[3]["Tons"].value, res[3]["Tons"].rule) == (None, "unread")

    # Unread grouping: sorted most frequent first
    more_rows = [
        _row(2, 1, ["abc"]),
        _row(2, 2, ["abc"]),
        _row(2, 3, ["abc"]),
        _row(2, 4, ["abc"]),
        _row(2, 5, ["abc"]),
        _row(2, 6, ["abc"]),
    ]
    all_res = [*res, *v.evaluate_rows(["Tons"], {"Tons": rule}, more_rows)]
    summary = v.summarize_unread(all_res)
    assert summary[0]["text"] == "abc"
    assert summary[0]["count"] == 6
    assert len(summary[0]["samples"]) == 5
    assert any(g["text"] == "99x" and g["samples"][0]["stale_manual"] is True for g in summary)

    # Column type suggestions (never auto-applied)
    suggestions = v.suggest_column_types(
        ["Port", "Tons", "Value", "Weight", "Sailed"],
        [
            ["Havre", "1,200", "£1 2s. 6d.", "3 cwt. 2 qrs.", "3 Jan. 1912"],
            ["Genoa", "12½", "2s. 6d.", "14 lbs.", "4 Jan."],
            ["Bremen", "do.", "£5", "2 tons", "5 Jan. 1912"],
            ["Bordeaux", "—", "6d.", "1 cwt.", "6 Jan. 1912"],
        ],
    )
    assert suggestions == {
        "Tons": "number",
        "Value": "money",
        "Weight": "quantity",
        "Sailed": "date",
    }


def test_review_edge_cases_comma_grouping_manual_parsing_whitespace_and_rowspan():
    # Reject invalid comma grouping under thousands_sep="comma"
    assert v.parse_number("12,5", thousands_sep="comma") is None
    assert v.parse_number("1,20", thousands_sep="comma") is None
    assert v.parse_number("1234,567", thousands_sep="comma") is None
    assert v.parse_number("12,5½", thousands_sep="comma") is None
    assert v.parse_number("1,200½", thousands_sep="comma") == Fraction(2401, 2)
    assert v.parse_number("125,419⁹⁄₂₀", thousands_sep="comma") == Fraction(125419) + Fraction(
        9, 20
    )
    assert v.parse_number("1,200.50", thousands_sep="comma") == Fraction(2401, 2)
    assert v.parse_number("3,72,958", thousands_sep="comma") == Fraction(372958)

    # Manual numeric overrides accept £ s. d. and quantity strings with target unit
    assert v.parse_manual_numeric("£1 2s. 6d.", v.ColumnRule(type="money", unit="gbp")) == Fraction(
        9, 8
    )
    assert v.parse_manual_numeric(
        "3 cwt. 2 qrs.", v.ColumnRule(type="quantity", unit="cwt")
    ) == Fraction(7, 2)
    assert v.parse_manual_numeric("3 cwt.", v.ColumnRule(type="quantity", unit=None)) is None
    assert v.parse_manual_numeric("not-a-number", v.ColumnRule(type="number")) is None
    assert v.parse_manual_numeric(
        "12.5", v.ColumnRule(type="number", thousands_sep="dot")
    ) == Fraction(25, 2)

    # Whitespace-only cells must not trigger false staleness
    rule = v.ColumnRule(type="number")
    ws_rows = [_row(1, 2, [""], raw_cells=[""])]
    ws_res = v.evaluate_rows(
        ["Tons"],
        {"Tons": rule},
        ws_rows,
        {(1, 1, 0): {"value": "0", "text_at_decision": "   "}},
    )
    assert ws_res[0]["Tons"].rule == "manual"
    assert ws_res[0]["Tons"].value == Fraction(0)
    assert ws_res[0]["Tons"].stale_manual is False

    # Rowspan unread cell repeating the same (block_id, r, c) counts once
    span_rows = [
        _row(1, 2, ["bad"], coords=[(1, 0)]),
        _row(1, 3, ["bad"], coords=[(1, 0)]),
    ]
    span_eval = v.evaluate_rows(["Tons"], {"Tons": rule}, span_rows)
    span_summary = v.summarize_unread(span_eval)
    assert len(span_summary) == 1
    assert span_summary[0]["count"] == 1
    assert len(span_summary[0]["samples"]) == 1
