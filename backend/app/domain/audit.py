"""Quality audit statistics: sampling, comparison, Wilson intervals, and weighted reports.

Pure domain module: values in, values out. No SQL, no HTTP, no I/O.
Empty cells are isolated in their own stratum so sparse tables do not flatter the headline
non-empty error rate. Unclosed audits never expose partial error rates.
"""

from __future__ import annotations

import math
import random
import re
from collections import defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

Z_95 = 1.959963984540054
STRATIFY_MODES = ("none", "column", "decade")
VERDICTS = ("match", "dataset_wrong", "auditor_misread", "ambiguous")
SETTLEMENT_VERDICTS = ("dataset_wrong", "auditor_misread", "ambiguous")
EMPTY_STRATUM = "__empty__"
NONEMPTY_STRATUM = "__nonempty__"
PRECISION_SIZES = (100, 300, 750)
UNRECOGNIZED_ROWS_NOTE = (
    "Rows that were never recognized are outside this audit: it measures what is "
    "in the dataset, not what is missing from it."
)

_QUOTE_TABLE = str.maketrans(
    {
        "\u2018": "'",
        "\u2019": "'",
        "\u201a": "'",
        "\u201c": '"',
        "\u201d": '"',
        "\u201e": '"',
    }
)
_YEAR_RE = re.compile(r"^(\d{4})")
_DIGITS_RE = re.compile(r"\d+")


@dataclass(frozen=True)
class AuditCandidate:
    """One data cell eligible to be drawn into a quality audit."""

    block_id: int
    page_id: int
    r: int
    c: int
    column_name: str
    issue_date: str | None
    text: str


@dataclass(frozen=True)
class DrawnCell:
    """One cell sampled into a quality audit, frozen with its text at draw time."""

    stratum: str
    block_id: int
    page_id: int
    r: int
    c: int
    column_name: str
    issue_date: str | None
    text_at_draw: str


@dataclass(frozen=True)
class Comparison:
    """Result of comparing a dataset transcription against a blind reading."""

    matches: bool
    digits_differ: bool
    normalized_dataset: str
    normalized_reading: str


@dataclass(frozen=True)
class DrawResult:
    """Deterministic stratified cell sample and its population metadata."""

    cells: list[DrawnCell]
    population: int
    nonempty_population: int
    empty_population: int
    strata_counts: dict[str, dict[str, Any]]


def _wilson_from_rate(p: float, total: float, z: float = Z_95) -> tuple[float, float]:
    if total <= 0.0:
        return (0.0, 0.0)
    p = max(0.0, min(1.0, p))
    z2 = z * z
    denom = 1.0 + z2 / total
    center = (p + z2 / (2.0 * total)) / denom
    half = z * math.sqrt((p * (1.0 - p) + z2 / (4.0 * total)) / total) / denom
    return (max(0.0, center - half), min(1.0, center + half))


def wilson_ci(errors: int, total: int, z: float = Z_95) -> tuple[float, float]:
    """Exact Wilson score confidence interval clamped to ``[0.0, 1.0]``.

    Returns ``(0.0, 0.0)`` when ``total <= 0``; callers report ``performed=False`` or
    ``rate=None`` when no readable cells exist.
    """
    if total <= 0:
        return (0.0, 0.0)
    clamped = max(0, min(errors, total))
    return _wilson_from_rate(clamped / total, float(total), z=z)


def what_size_buys(sizes: tuple[int, ...] = PRECISION_SIZES) -> list[dict[str, Any]]:
    """Wilson 95% intervals at 0% and ~2% errors for each candidate sample size."""
    out: list[dict[str, Any]] = []
    for n in sizes:
        lo0, hi0 = wilson_ci(0, n)
        k2 = round(n * 0.02)
        lo2, hi2 = wilson_ci(k2, n)
        out.append(
            {
                "size": n,
                "zero_errors_ci_95": [round(lo0, 6), round(hi0, 6)],
                "two_pct_errors": k2,
                "two_pct_ci_95": [round(lo2, 6), round(hi2, 6)],
            }
        )
    return out


def decade_label(issue_date: str | None) -> str:
    """Map an issue date string to a decade bucket (e.g. ``1900s``), or ``unknown``."""
    if not issue_date:
        return "unknown"
    match = _YEAR_RE.match(issue_date.strip())
    if not match:
        return "unknown"
    year = int(match.group(1))
    return f"{(year // 10) * 10}s"


def is_empty_text(text: str | None) -> bool:
    """True when a cell holds only whitespace or nothing at all."""
    return not (text or "").strip()


def stratum_for_cell(text: str, column_name: str, issue_date: str | None, stratify: str) -> str:
    """Assign a candidate cell to its sampling stratum."""
    if stratify not in STRATIFY_MODES:
        raise ValueError(f"Unsupported stratify mode: {stratify}")
    if is_empty_text(text):
        return EMPTY_STRATUM
    if stratify == "none":
        return NONEMPTY_STRATUM
    if stratify == "column":
        return column_name
    return decade_label(issue_date)


def _allocate_strata(populations: Mapping[str, int], target: int) -> dict[str, int]:
    """Proportional largest-remainder allocation clamped to each stratum's population."""
    total = sum(populations.values())
    if target <= 0 or total <= 0:
        return {k: 0 for k in populations}
    if target >= total:
        return dict(populations)

    quotas = {k: (target * pop) / total for k, pop in populations.items()}
    alloc = {k: min(populations[k], math.floor(quotas[k])) for k in populations}
    remaining = target - sum(alloc.values())
    while remaining > 0:
        eligible = [k for k in populations if alloc[k] < populations[k]]
        if not eligible:
            break
        eligible.sort(key=lambda k: (-(quotas[k] - math.floor(quotas[k])), -populations[k], k))
        for key in eligible:
            if remaining <= 0:
                break
            alloc[key] += 1
            remaining -= 1
    return alloc


def draw_sample(
    candidates: Sequence[AuditCandidate],
    size: int,
    seed: int,
    stratify: str = "none",
) -> DrawResult:
    """Draw a deterministic stratified random sample without replacement at cell granularity.

    Empty cells always form a separate ``__empty__`` stratum so sparse tables never dilute
    the headline non-empty error rate.
    """
    if stratify not in STRATIFY_MODES:
        raise ValueError(f"Unsupported stratify mode: {stratify}")
    if size < 1:
        raise ValueError("Sample size must be at least 1")

    ordered = sorted(
        candidates,
        key=lambda c: (c.block_id, c.r, c.c, c.column_name, c.page_id),
    )
    by_stratum: dict[str, list[AuditCandidate]] = defaultdict(list)
    nonempty_pop = 0
    empty_pop = 0
    for cand in ordered:
        stratum = stratum_for_cell(cand.text, cand.column_name, cand.issue_date, stratify)
        by_stratum[stratum].append(cand)
        if stratum == EMPTY_STRATUM:
            empty_pop += 1
        else:
            nonempty_pop += 1

    populations = {k: len(by_stratum[k]) for k in sorted(by_stratum)}
    allocations = _allocate_strata(populations, size)

    rng = random.Random(seed)
    drawn: list[DrawnCell] = []
    strata_counts: dict[str, dict[str, Any]] = {}
    for stratum in sorted(by_stratum):
        pool = by_stratum[stratum]
        k = allocations[stratum]
        picked = rng.sample(pool, k) if k < len(pool) else list(pool)
        strata_counts[stratum] = {
            "population": len(pool),
            "drawn": len(picked),
            "is_empty": stratum == EMPTY_STRATUM,
        }
        for cand in picked:
            drawn.append(
                DrawnCell(
                    stratum=stratum,
                    block_id=cand.block_id,
                    page_id=cand.page_id,
                    r=cand.r,
                    c=cand.c,
                    column_name=cand.column_name,
                    issue_date=cand.issue_date,
                    text_at_draw=cand.text,
                )
            )
    rng.shuffle(drawn)
    return DrawResult(
        cells=drawn,
        population=len(ordered),
        nonempty_population=nonempty_pop,
        empty_population=empty_pop,
        strata_counts=strata_counts,
    )


def _normalize_text(text: str) -> str:
    return " ".join(text.translate(_QUOTE_TABLE).split())


def compare_readings(dataset_text: str, blind_reading: str) -> Comparison:
    """Compare dataset transcription to blind reading ignoring whitespace and typographic quotes."""
    norm_a = _normalize_text(dataset_text)
    norm_b = _normalize_text(blind_reading)
    digits_a = " ".join(_DIGITS_RE.findall(norm_a))
    digits_b = " ".join(_DIGITS_RE.findall(norm_b))
    return Comparison(
        matches=(norm_a == norm_b),
        digits_differ=(digits_a != digits_b),
        normalized_dataset=norm_a,
        normalized_reading=norm_b,
    )


def _stratum_population(entry: Any, fallback: int) -> int:
    if isinstance(entry, Mapping):
        raw = entry.get("population")
        if raw is not None:
            return int(raw)
    elif isinstance(entry, int):
        return entry
    return fallback


def _group_breakdown(
    rows: Sequence[Mapping[str, Any]],
    *,
    key_name: str,
    key_fn: Any,
) -> list[dict[str, Any]]:
    groups: dict[str, dict[str, Any]] = {}
    for cell in rows:
        label = str(key_fn(cell))
        bucket = groups.setdefault(
            label,
            {
                key_name: label,
                "drawn": 0,
                "checked": 0,
                "wrong": 0,
                "digits_wrong": 0,
                "illegible": 0,
                "ambiguous": 0,
            },
        )
        bucket["drawn"] += 1
        if bool(cell.get("illegible")):
            bucket["illegible"] += 1
            continue
        reading = cell.get("reading")
        if reading is None:
            continue
        bucket["checked"] += 1
        verdict = cell.get("verdict")
        if verdict == "ambiguous":
            bucket["ambiguous"] += 1
        if verdict == "dataset_wrong":
            bucket["wrong"] += 1
            if compare_readings(str(cell.get("text_at_draw") or ""), str(reading)).digits_differ:
                bucket["digits_wrong"] += 1

    out: list[dict[str, Any]] = []
    for label in sorted(groups):
        b = groups[label]
        checked = b["checked"]
        if checked > 0:
            rate = b["wrong"] / checked
            digits_rate = b["digits_wrong"] / checked
            ci_lo, ci_hi = wilson_ci(b["wrong"], checked)
            d_lo, d_hi = wilson_ci(b["digits_wrong"], checked)
            out.append(
                {
                    **b,
                    "rate": rate,
                    "ci_95": [ci_lo, ci_hi],
                    "digits_rate": digits_rate,
                    "digits_ci_95": [d_lo, d_hi],
                }
            )
        else:
            out.append(
                {
                    **b,
                    "rate": None,
                    "ci_95": None,
                    "digits_rate": None,
                    "digits_ci_95": None,
                }
            )
    return out


def format_headline(report: Mapping[str, Any]) -> str | None:
    """Render a concise, citable headline sentence for a closed audit report."""
    if not report.get("performed"):
        return None
    checked = int(report.get("checked_nonempty") or 0)
    wrong = int(report.get("wrong_nonempty") or 0)
    rate = float(report.get("rate") or 0.0)
    ci = report.get("ci_95") or [0.0, 0.0]
    lo, hi = float(ci[0]) * 100.0, float(ci[1]) * 100.0
    if checked > 0 and abs(rate * checked - wrong) > 0.5:
        return (
            f"{checked} non-empty cells audited, {wrong} wrong "
            f"(weighted rate {rate * 100.0:.1f} %, 95 % interval {lo:.1f}\u2013{hi:.1f} %)."
        )
    return (
        f"{checked} cells drawn at random, {wrong} wrong: "
        f"{rate * 100.0:.1f} %, 95 % interval {lo:.1f}\u2013{hi:.1f} %."
    )


def compute_report(
    cells: Sequence[Mapping[str, Any]],
    strata_populations: Mapping[str, Any],
    *,
    closed: bool,
) -> dict[str, Any]:
    """Compute population-weighted quality audit metrics.

    When ``closed`` is False, no partial error rate or illegible share is ever returned so
    auditors cannot stop early when results look favorable. Disagreement counts stay hidden
    until every sampled cell has been read blind.
    """
    total_drawn = len(cells)
    read_count = sum(1 for c in cells if c.get("reading") is not None or bool(c.get("illegible")))
    all_read = total_drawn > 0 and read_count == total_drawn

    if not closed:
        disagreements_total: int | None = None
        disagreements_settled: int | None = None
        if all_read:
            d_total = 0
            d_settled = 0
            for c in cells:
                if bool(c.get("illegible")) or c.get("reading") is None:
                    continue
                if not compare_readings(
                    str(c.get("text_at_draw") or ""), str(c.get("reading") or "")
                ).matches:
                    d_total += 1
                    if c.get("verdict") is not None:
                        d_settled += 1
            disagreements_total = d_total
            disagreements_settled = d_settled
        return {
            "performed": False,
            "closed": False,
            "reason": "audit_not_closed",
            "rate": None,
            "ci_95": None,
            "digits_error_rate": None,
            "digits_ci_95": None,
            "total_drawn": total_drawn,
            "read_count": read_count,
            "disagreements_total": disagreements_total,
            "disagreements_settled": disagreements_settled,
            "illegible_count": 0,
            "illegible_share": None,
            "checked_nonempty": 0,
            "wrong_nonempty": 0,
            "digits_wrong_nonempty": 0,
            "ambiguous_count": 0,
            "empty_checked": 0,
            "empty_missed": 0,
            "empty_missed_rate": None,
            "by_column": [],
            "by_period": [],
            "errors": [],
            "headline": None,
            "unrecognized_rows_note": UNRECOGNIZED_ROWS_NOTE,
        }

    illegible_count = sum(1 for c in cells if bool(c.get("illegible")))
    illegible_share = (illegible_count / total_drawn) if total_drawn > 0 else None

    nonempty_cells = [c for c in cells if str(c.get("stratum") or "") != EMPTY_STRATUM]
    empty_cells = [c for c in cells if str(c.get("stratum") or "") == EMPTY_STRATUM]

    strata_checked: dict[str, int] = defaultdict(int)
    strata_wrong: dict[str, int] = defaultdict(int)
    strata_digits_wrong: dict[str, int] = defaultdict(int)
    strata_drawn: dict[str, int] = defaultdict(int)

    checked_nonempty = 0
    wrong_nonempty = 0
    digits_wrong_nonempty = 0
    ambiguous_count = 0
    errors: list[dict[str, Any]] = []

    disagreements_total_closed = 0
    disagreements_settled_closed = 0

    for c in cells:
        is_empty = str(c.get("stratum") or "") == EMPTY_STRATUM
        if bool(c.get("illegible")):
            continue
        reading = c.get("reading")
        if reading is None:
            continue
        comp = compare_readings(str(c.get("text_at_draw") or ""), str(reading))
        if not comp.matches:
            disagreements_total_closed += 1
            if c.get("verdict") is not None:
                disagreements_settled_closed += 1
        verdict = c.get("verdict")
        if verdict == "ambiguous":
            ambiguous_count += 1
        if verdict == "dataset_wrong":
            errors.append(
                {
                    "id": c.get("id"),
                    "stratum": c.get("stratum"),
                    "is_empty": is_empty,
                    "block_id": c.get("block_id"),
                    "page_id": c.get("page_id"),
                    "r": c.get("r"),
                    "c": c.get("c"),
                    "column_name": c.get("column_name"),
                    "issue_date": c.get("issue_date"),
                    "text_at_draw": c.get("text_at_draw"),
                    "reading": reading,
                    "digits_differ": comp.digits_differ,
                }
            )

    for c in nonempty_cells:
        st = str(c.get("stratum") or NONEMPTY_STRATUM)
        strata_drawn[st] += 1
        if bool(c.get("illegible")) or c.get("reading") is None:
            continue
        comp = compare_readings(str(c.get("text_at_draw") or ""), str(c.get("reading") or ""))
        strata_checked[st] += 1
        checked_nonempty += 1
        if c.get("verdict") == "dataset_wrong":
            strata_wrong[st] += 1
            wrong_nonempty += 1
            if comp.digits_differ:
                strata_digits_wrong[st] += 1
                digits_wrong_nonempty += 1

    empty_checked = 0
    empty_missed = 0
    for c in empty_cells:
        if bool(c.get("illegible")) or c.get("reading") is None:
            continue
        empty_checked += 1
        if c.get("verdict") == "dataset_wrong":
            empty_missed += 1
    empty_missed_rate = (empty_missed / empty_checked) if empty_checked > 0 else None

    active_strata = [st for st, n in strata_checked.items() if n > 0]
    by_column = _group_breakdown(
        nonempty_cells, key_name="column", key_fn=lambda c: c.get("column_name") or ""
    )
    by_period = _group_breakdown(
        nonempty_cells, key_name="period", key_fn=lambda c: decade_label(c.get("issue_date"))
    )

    if not active_strata:
        return {
            "performed": False,
            "closed": True,
            "reason": "no_readable_cells",
            "rate": None,
            "ci_95": None,
            "digits_error_rate": None,
            "digits_ci_95": None,
            "total_drawn": total_drawn,
            "read_count": read_count,
            "disagreements_total": disagreements_total_closed,
            "disagreements_settled": disagreements_settled_closed,
            "illegible_count": illegible_count,
            "illegible_share": illegible_share,
            "checked_nonempty": 0,
            "wrong_nonempty": 0,
            "digits_wrong_nonempty": 0,
            "ambiguous_count": ambiguous_count,
            "empty_checked": empty_checked,
            "empty_missed": empty_missed,
            "empty_missed_rate": empty_missed_rate,
            "by_column": by_column,
            "by_period": by_period,
            "errors": errors,
            "headline": None,
            "unrecognized_rows_note": UNRECOGNIZED_ROWS_NOTE,
        }

    if len(active_strata) == 1:
        rate = wrong_nonempty / checked_nonempty
        digits_rate = digits_wrong_nonempty / checked_nonempty
        ci_lo, ci_hi = wilson_ci(wrong_nonempty, checked_nonempty)
        d_lo, d_hi = wilson_ci(digits_wrong_nonempty, checked_nonempty)
    else:
        pops = {
            st: _stratum_population(strata_populations.get(st), strata_drawn[st])
            for st in active_strata
        }
        total_pop = sum(pops.values())
        if total_pop <= 0:
            pops = {st: strata_checked[st] for st in active_strata}
            total_pop = sum(pops.values())
        weights = {st: pops[st] / total_pop for st in active_strata}
        rate = sum(weights[st] * (strata_wrong[st] / strata_checked[st]) for st in active_strata)
        digits_rate = sum(
            weights[st] * (strata_digits_wrong[st] / strata_checked[st]) for st in active_strata
        )
        # Effective sample size for stratified proportion variance: equals sum(n_h) under exact
        # proportional allocation and shrinks when unequal weights inflate variance.
        n_eff = 1.0 / sum((weights[st] ** 2) / strata_checked[st] for st in active_strata)
        ci_lo, ci_hi = _wilson_from_rate(rate, n_eff)
        d_lo, d_hi = _wilson_from_rate(digits_rate, n_eff)

    report: dict[str, Any] = {
        "performed": True,
        "closed": True,
        "reason": None,
        "rate": rate,
        "ci_95": [ci_lo, ci_hi],
        "digits_error_rate": digits_rate,
        "digits_ci_95": [d_lo, d_hi],
        "total_drawn": total_drawn,
        "read_count": read_count,
        "disagreements_total": disagreements_total_closed,
        "disagreements_settled": disagreements_settled_closed,
        "illegible_count": illegible_count,
        "illegible_share": illegible_share,
        "checked_nonempty": checked_nonempty,
        "wrong_nonempty": wrong_nonempty,
        "digits_wrong_nonempty": digits_wrong_nonempty,
        "ambiguous_count": ambiguous_count,
        "empty_checked": empty_checked,
        "empty_missed": empty_missed,
        "empty_missed_rate": empty_missed_rate,
        "by_column": by_column,
        "by_period": by_period,
        "errors": errors,
        "headline": None,
        "unrecognized_rows_note": UNRECOGNIZED_ROWS_NOTE,
    }
    report["headline"] = format_headline(report)
    return report
