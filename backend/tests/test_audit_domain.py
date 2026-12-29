"""Pure domain tests for quality audit statistics (Phases A and B)."""

from __future__ import annotations

import random

import pytest
from app.domain import audit


def test_wilson_ci_matches_proposal_precision_table():
    rows = {entry["size"]: entry for entry in audit.what_size_buys()}
    assert set(rows) == {100, 300, 750}

    assert rows[100]["zero_errors_ci_95"][0] == 0.0
    assert rows[100]["zero_errors_ci_95"][1] == pytest.approx(0.037, abs=0.001)
    assert rows[100]["two_pct_ci_95"][0] == pytest.approx(0.006, abs=0.001)
    assert rows[100]["two_pct_ci_95"][1] == pytest.approx(0.070, abs=0.001)

    assert rows[300]["zero_errors_ci_95"][1] == pytest.approx(0.013, abs=0.001)
    assert rows[300]["two_pct_ci_95"][0] == pytest.approx(0.009, abs=0.001)
    assert rows[300]["two_pct_ci_95"][1] == pytest.approx(0.043, abs=0.001)

    assert rows[750]["zero_errors_ci_95"][1] == pytest.approx(0.005, abs=0.001)
    assert rows[750]["two_pct_ci_95"][0] == pytest.approx(0.012, abs=0.001)
    assert rows[750]["two_pct_ci_95"][1] == pytest.approx(0.033, abs=0.001)

    assert audit.wilson_ci(0, 0) == (0.0, 0.0)


def test_phase_a_wilson_coverage_on_planted_error_rate_over_1000_seeds():
    """Phase A acceptance test: ~95% of Wilson 95% CIs contain the true planted rate."""
    true_rate = 0.08
    population_size = 5000
    n_wrong = round(population_size * true_rate)
    sample_size = 200

    wrong_indices = set(random.Random(12345).sample(range(population_size), n_wrong))
    candidates = [
        audit.AuditCandidate(
            block_id=idx // 20 + 1,
            page_id=idx // 40 + 1,
            r=(idx % 20) // 4,
            c=idx % 4,
            column_name=f"col_{idx % 4}",
            issue_date="1912-05-01",
            text="100" if idx not in wrong_indices else "109",
        )
        for idx in range(population_size)
    ]

    covered = 0
    trials = 1000
    for seed in range(trials):
        draw = audit.draw_sample(candidates, size=sample_size, seed=seed, stratify="none")
        assert len(draw.cells) == sample_size
        evaluated = [
            {
                "stratum": cell.stratum,
                "block_id": cell.block_id,
                "page_id": cell.page_id,
                "r": cell.r,
                "c": cell.c,
                "column_name": cell.column_name,
                "issue_date": cell.issue_date,
                "text_at_draw": cell.text_at_draw,
                "reading": "100",
                "illegible": False,
                "verdict": "match" if cell.text_at_draw == "100" else "dataset_wrong",
            }
            for cell in draw.cells
        ]
        report = audit.compute_report(evaluated, draw.strata_counts, closed=True)
        lo, hi = report["ci_95"]
        if lo <= true_rate <= hi:
            covered += 1

    coverage = covered / trials
    assert 0.92 <= coverage <= 0.98, f"Expected ~95% coverage, got {coverage:.3f}"


def test_phase_b_unequal_strata_give_population_weighted_rate_not_mean():
    """Phase B acceptance test: 900 cells at 1% error + 100 cells at 20% error -> 2.9%, not 10.5%."""
    strata_counts = {
        "Port": {"population": 900, "drawn": 100, "is_empty": False},
        "Tons": {"population": 100, "drawn": 100, "is_empty": False},
    }
    cells = []
    # Port: 1/100 wrong (1%)
    for i in range(100):
        wrong = i < 1
        cells.append(
            {
                "id": i + 1,
                "stratum": "Port",
                "block_id": 1,
                "page_id": 1,
                "r": i,
                "c": 0,
                "column_name": "Port",
                "issue_date": "1905-01-01",
                "text_at_draw": "Havre" if not wrong else "Harve",
                "reading": "Havre",
                "illegible": False,
                "verdict": "dataset_wrong" if wrong else "match",
            }
        )
    # Tons: 20/100 wrong (20%)
    for i in range(100):
        wrong = i < 20
        cells.append(
            {
                "id": 101 + i,
                "stratum": "Tons",
                "block_id": 1,
                "page_id": 1,
                "r": i,
                "c": 1,
                "column_name": "Tons",
                "issue_date": "1915-01-01",
                "text_at_draw": "120" if not wrong else "128",
                "reading": "120",
                "illegible": False,
                "verdict": "dataset_wrong" if wrong else "match",
            }
        )

    report = audit.compute_report(cells, strata_counts, closed=True)
    assert report["performed"] is True
    assert report["rate"] == pytest.approx(0.029, abs=1e-9)
    assert report["digits_error_rate"] == pytest.approx(0.02, abs=1e-9)
    assert report["rate"] != pytest.approx(0.105, abs=0.01)

    by_col = {row["column"]: row for row in report["by_column"]}
    assert by_col["Port"]["rate"] == pytest.approx(0.01)
    assert by_col["Tons"]["rate"] == pytest.approx(0.20)
    by_period = {row["period"]: row for row in report["by_period"]}
    assert by_period["1900s"]["rate"] == pytest.approx(0.01)
    assert by_period["1910s"]["rate"] == pytest.approx(0.20)
    assert "weighted rate 2.9 %" in report["headline"]


def test_draw_is_deterministic_without_replacement_and_separates_empty_cells():
    candidates = [
        audit.AuditCandidate(1, 1, r, 0, "Port", "1903-01-01", f"P{r}") for r in range(10)
    ] + [
        audit.AuditCandidate(1, 1, r, 1, "Tons", "1918-06-01", "" if r < 8 else f"{r}0")
        for r in range(10)
    ]
    d1 = audit.draw_sample(candidates, size=10, seed=42, stratify="column")
    d2 = audit.draw_sample(list(reversed(candidates)), size=10, seed=42, stratify="column")
    assert d1 == d2
    assert len(d1.cells) == 10
    assert len({(c.block_id, c.r, c.c) for c in d1.cells}) == 10
    assert d1.strata_counts[audit.EMPTY_STRATUM]["is_empty"] is True
    assert d1.strata_counts[audit.EMPTY_STRATUM]["population"] == 8
    assert d1.nonempty_population == 12
    assert d1.empty_population == 8

    small = audit.draw_sample(candidates, size=100, seed=1, stratify="decade")
    assert len(small.cells) == len(candidates)
    assert set(small.strata_counts) == {"1900s", "1910s", audit.EMPTY_STRATUM}


def test_compare_readings_whitespace_quotes_and_digits():
    c1 = audit.compare_readings("  “O’Brien”  ", '"O\'Brien"')
    assert c1.matches is True
    assert c1.digits_differ is False

    c2 = audit.compare_readings("Havre", "Harve")
    assert c2.matches is False
    assert c2.digits_differ is False

    c3 = audit.compare_readings("1,200 tons", "1,300 tons")
    assert c3.matches is False
    assert c3.digits_differ is True

    c4 = audit.compare_readings("12", "12 3")
    assert c4.matches is False
    assert c4.digits_differ is True


def test_unclosed_audit_hides_rates_and_illegible_leaves_denominator():
    cells = [
        {
            "id": 1,
            "stratum": audit.NONEMPTY_STRATUM,
            "block_id": 1,
            "page_id": 1,
            "r": 0,
            "c": 0,
            "column_name": "Port",
            "issue_date": "1902-01-01",
            "text_at_draw": "Havre",
            "reading": "Brest",
            "illegible": False,
            "verdict": "dataset_wrong",
        },
        {
            "id": 2,
            "stratum": audit.NONEMPTY_STRATUM,
            "block_id": 1,
            "page_id": 1,
            "r": 1,
            "c": 0,
            "column_name": "Port",
            "issue_date": "1902-01-01",
            "text_at_draw": "Genoa",
            "reading": None,
            "illegible": True,
            "verdict": None,
        },
        {
            "id": 3,
            "stratum": audit.NONEMPTY_STRATUM,
            "block_id": 1,
            "page_id": 1,
            "r": 2,
            "c": 0,
            "column_name": "Port",
            "issue_date": "1902-01-01",
            "text_at_draw": "Pisa",
            "reading": None,
            "illegible": False,
            "verdict": None,
        },
        {
            "id": 4,
            "stratum": audit.EMPTY_STRATUM,
            "block_id": 1,
            "page_id": 1,
            "r": 3,
            "c": 0,
            "column_name": "Port",
            "issue_date": "1902-01-01",
            "text_at_draw": "",
            "reading": "99",
            "illegible": False,
            "verdict": "dataset_wrong",
        },
    ]
    strata = {
        audit.NONEMPTY_STRATUM: {"population": 3, "drawn": 3, "is_empty": False},
        audit.EMPTY_STRATUM: {"population": 1, "drawn": 1, "is_empty": True},
    }

    open_report = audit.compute_report(cells, strata, closed=False)
    assert open_report["performed"] is False
    assert open_report["closed"] is False
    assert open_report["reason"] == "audit_not_closed"
    assert open_report["rate"] is None
    assert open_report["ci_95"] is None
    assert open_report["disagreements_total"] is None
    assert open_report["illegible_share"] is None

    # Mark cell 3 read as ambiguous: not counted as dataset error.
    cells[2]["reading"] = "Pise"
    cells[2]["verdict"] = "ambiguous"
    closed_report = audit.compute_report(cells, strata, closed=True)
    assert closed_report["performed"] is True
    assert closed_report["checked_nonempty"] == 2  # cell 2 illegible excluded
    assert closed_report["wrong_nonempty"] == 1
    assert closed_report["rate"] == pytest.approx(0.5)
    assert closed_report["illegible_count"] == 1
    assert closed_report["illegible_share"] == pytest.approx(0.25)
    assert closed_report["ambiguous_count"] == 1
    assert closed_report["empty_checked"] == 1
    assert closed_report["empty_missed"] == 1
    assert closed_report["empty_missed_rate"] == pytest.approx(1.0)
    assert "2 cells drawn at random, 1 wrong: 50.0 %" in closed_report["headline"]


def test_closed_audit_with_all_illegible_reports_not_performed():
    cells = [
        {
            "id": 1,
            "stratum": audit.NONEMPTY_STRATUM,
            "block_id": 1,
            "page_id": 1,
            "r": 0,
            "c": 0,
            "column_name": "Port",
            "issue_date": "1902-01-01",
            "text_at_draw": "Havre",
            "reading": None,
            "illegible": True,
            "verdict": None,
        }
    ]
    report = audit.compute_report(
        cells,
        {audit.NONEMPTY_STRATUM: {"population": 1, "drawn": 1, "is_empty": False}},
        closed=True,
    )
    assert report["performed"] is False
    assert report["reason"] == "no_readable_cells"
    assert report["rate"] is None
    assert report["illegible_count"] == 1
    assert report["illegible_share"] == pytest.approx(1.0)
