"""Certified Selective Risk Control (Learn-Then-Test, Clopper-Pearson, Holm-Bonferroni).

Pure domain module: values in, values out. Zero SQL, zero HTTP, zero PyTorch.
Implements finite-sample distribution-free calibration over a fixed threshold grid using exact
binomial tail probabilities in log-space, Holm-Bonferroni FWER step-down, and Mondrian
per-stratum delta/G allocation with empty-cell isolation via ``domain.audit.EMPTY_STRATUM``.

The binomial test is valid because the audit draws cells at random from a fixed set of tables:
errors may cluster on pages, the draw does not. It therefore says something about the pages that
were drawn from, with the scores they had at the draw, and about no other page.
"""

from __future__ import annotations

import math
from collections import defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from .audit import EMPTY_STRATUM

DEFAULT_THRESHOLD_GRID: tuple[float, ...] = tuple(round(i * 0.05, 2) for i in range(20))
UNCHECKED_RISK_FLOOR = 0.55


@dataclass(frozen=True)
class RiskSignals:
    """Interpretable 3-channel risk signals for one page or document item."""

    sums_failed: int = 0
    sums_checked: int = 0
    digits_doubts: int = 0
    text_doubts: int = 0
    missing_doubts: int = 0
    value_parse_failed: int = 0
    block_count: int = 0
    drafts: int = 0
    checked: bool = False
    mean_entropy: float | None = None
    min_margin: float | None = None


@dataclass(frozen=True)
class RiskObservation:
    """One audited calibration item paired with its pre-audit risk score and error label."""

    item_id: str
    stratum: str
    score: float
    is_error: bool


@dataclass(frozen=True)
class LttPoint:
    """Evaluation summary for one candidate threshold ``lambda_j`` on the fixed grid."""

    threshold: float
    n: int
    k: int
    empirical_risk: float | None
    upper_bound: float
    p_value: float
    rejected: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "threshold": self.threshold,
            "n": self.n,
            "k": self.k,
            "empirical_risk": self.empirical_risk,
            "upper_bound": self.upper_bound,
            "p_value": self.p_value,
            "rejected": self.rejected,
        }


@dataclass(frozen=True)
class LttResult:
    """Result of Learn-Then-Test calibration over a fixed grid with Holm-Bonferroni step-down."""

    alpha: float
    delta: float
    certified: bool
    threshold: float | None
    selected_n: int
    selected_k: int
    empirical_risk: float | None
    upper_bound: float | None
    p_value: float | None
    reason: str | None
    grid: tuple[LttPoint, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "alpha": self.alpha,
            "delta": self.delta,
            "certified": self.certified,
            "threshold": self.threshold,
            "selected_n": self.selected_n,
            "selected_k": self.selected_k,
            "empirical_risk": self.empirical_risk,
            "upper_bound": self.upper_bound,
            "p_value": self.p_value,
            "reason": self.reason,
            "grid": [pt.to_dict() for pt in self.grid],
        }


@dataclass(frozen=True)
class MondrianLttResult:
    """Mondrian per-stratum LTT calibration isolating ``EMPTY_STRATUM``."""

    alpha: float
    delta: float
    delta_per_stratum: float | None
    certified: bool
    all_strata_certified: bool
    global_threshold: float | None
    overall: LttResult
    strata: dict[str, LttResult]
    empty_stratum: LttResult | None
    active_strata_count: int
    reason: str | None

    def to_dict(self) -> dict[str, Any]:
        return {
            "alpha": self.alpha,
            "delta": self.delta,
            "delta_per_stratum": self.delta_per_stratum,
            "certified": self.certified,
            "all_strata_certified": self.all_strata_certified,
            "global_threshold": self.global_threshold,
            "overall": self.overall.to_dict(),
            "strata": {key: val.to_dict() for key, val in self.strata.items()},
            "empty_stratum": self.empty_stratum.to_dict()
            if self.empty_stratum is not None
            else None,
            "active_strata_count": self.active_strata_count,
            "reason": self.reason,
        }


def _validate_probability(name: str, value: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be strictly between 0 and 1")
    fval = float(value)
    if not math.isfinite(fval) or fval <= 0.0 or fval >= 1.0:
        raise ValueError(f"{name} must be strictly between 0 and 1")
    return fval


def binomial_cdf_le(k: int, n: int, p: float) -> float:
    """Exact ``Pr[Bin(n, p) <= k]`` computed in log-space with log-sum-exp."""
    if n < 0:
        raise ValueError("n must be non-negative")
    if n == 0:
        return 1.0 if k >= 0 else 0.0
    if k < 0:
        return 0.0
    if k >= n:
        return 1.0
    if p <= 0.0:
        return 1.0
    if p >= 1.0:
        return 0.0

    log_p = math.log(p)
    log_q = math.log1p(-p)
    lg_n1 = math.lgamma(n + 1)

    log_terms = [
        lg_n1 - math.lgamma(i + 1) - math.lgamma(n - i + 1) + i * log_p + (n - i) * log_q
        for i in range(k + 1)
    ]
    max_log = max(log_terms)
    total = math.exp(max_log) * math.fsum(math.exp(lt - max_log) for lt in log_terms)
    return max(0.0, min(1.0, total))


def clopper_pearson_upper(k: int, n: int, delta: float) -> float:
    """Exact ``(1 - delta)`` upper confidence bound on the Bernoulli error rate.

    Uses 60-step deterministic bisection over ``[0, 1]`` on ``binomial_cdf_le``.
    Returns ``1.0`` when ``n <= 0`` or ``k >= n``.
    """
    d = _validate_probability("delta", delta)
    if n <= 0 or k >= n:
        return 1.0
    clamped_k = max(0, int(k))
    lo = 0.0
    hi = 1.0
    for _ in range(60):
        mid = 0.5 * (lo + hi)
        if binomial_cdf_le(clamped_k, n, mid) > d:
            lo = mid
        else:
            hi = mid
    return max(0.0, min(1.0, hi))


def clopper_pearson_p_value(k: int, n: int, alpha: float) -> float:
    """Exact p-value ``Pr[Bin(n, alpha) <= k]`` for testing ``H0: R > alpha``."""
    a = _validate_probability("alpha", alpha)
    if n <= 0:
        return 1.0
    clamped_k = max(0, min(int(k), int(n)))
    return binomial_cdf_le(clamped_k, n, a)


def score_item_risk(signals: RiskSignals) -> float:
    """Compute a transparent 3-channel risk score in ``[0.0, 1.0]``.

    Channels:
    - Validation: arithmetic sum failures, value parse failures, and consensus doubts.
    - Perception: optional token-level normalized entropy and top-2 margin uncertainty.
    - Coverage: unconfirmed draft ratio and an explicit ``>= 0.55`` unchecked floor so
      items without automated checks never enter a certified low-risk batch.
    """
    denom = max(1, int(signals.block_count))

    raw_validation = (
        2.0 * max(0, int(signals.sums_failed))
        + 1.5 * max(0, int(signals.value_parse_failed))
        + 1.5 * max(0, int(signals.digits_doubts))
        + 0.75 * max(0, int(signals.text_doubts))
        + 1.0 * max(0, int(signals.missing_doubts))
    )
    validation_score = 1.0 - math.exp(-raw_validation / denom)

    perc_terms: list[float] = []
    if signals.mean_entropy is not None and math.isfinite(signals.mean_entropy):
        perc_terms.append(max(0.0, min(1.0, float(signals.mean_entropy))))
    if signals.min_margin is not None and math.isfinite(signals.min_margin):
        margin_val = max(0.0, float(signals.min_margin))
        perc_terms.append(max(0.0, min(1.0, math.exp(-margin_val))))

    draft_ratio = max(0.0, min(1.0, max(0, int(signals.drafts)) / denom))

    if perc_terms:
        perception_score = sum(perc_terms) / len(perc_terms)
        combined = 0.65 * validation_score + 0.25 * perception_score + 0.10 * draft_ratio
    else:
        combined = 0.85 * validation_score + 0.15 * draft_ratio

    if not signals.checked:
        combined = max(UNCHECKED_RISK_FLOOR, combined)
    return max(0.0, min(1.0, combined))


def calibrate_ltt(
    observations: Sequence[RiskObservation],
    *,
    alpha: float = 0.02,
    delta: float = 0.05,
    grid: Sequence[float] | None = None,
) -> LttResult:
    """Calibrate the largest risk threshold certified by Learn-Then-Test + Holm-Bonferroni."""
    a = _validate_probability("alpha", alpha)
    d = _validate_probability("delta", delta)

    if not observations:
        return LttResult(
            alpha=a,
            delta=d,
            certified=False,
            threshold=None,
            selected_n=0,
            selected_k=0,
            empirical_risk=None,
            upper_bound=None,
            p_value=None,
            reason="no_observations",
            grid=(),
        )

    raw_grid = DEFAULT_THRESHOLD_GRID if grid is None else grid
    lambdas = tuple(sorted({float(lam) for lam in raw_grid}))
    if not lambdas:
        raise ValueError("threshold grid must not be empty")

    raw_points: list[tuple[float, int, int, float | None, float, float]] = []
    for lam in lambdas:
        subset = [obs for obs in observations if obs.score <= lam]
        n_j = len(subset)
        k_j = sum(1 for obs in subset if obs.is_error)
        emp = (k_j / n_j) if n_j > 0 else None
        ub = clopper_pearson_upper(k_j, n_j, d)
        pval = clopper_pearson_p_value(k_j, n_j, a)
        raw_points.append((lam, n_j, k_j, emp, ub, pval))

    total_hyp = len(raw_points)
    order = sorted(range(total_hyp), key=lambda idx: (raw_points[idx][5], -raw_points[idx][0]))
    rejected = [False] * total_hyp
    for rank, idx in enumerate(order, start=1):
        cutoff = d / (total_hyp - rank + 1)
        if raw_points[idx][1] > 0 and raw_points[idx][5] <= cutoff:
            rejected[idx] = True
        else:
            break

    grid_points = tuple(
        LttPoint(
            threshold=lam,
            n=n_j,
            k=k_j,
            empirical_risk=emp,
            upper_bound=ub,
            p_value=pval,
            rejected=rejected[idx],
        )
        for idx, (lam, n_j, k_j, emp, ub, pval) in enumerate(raw_points)
    )

    rejected_points = [pt for pt in grid_points if pt.rejected]
    if not rejected_points:
        return LttResult(
            alpha=a,
            delta=d,
            certified=False,
            threshold=None,
            selected_n=0,
            selected_k=0,
            empirical_risk=None,
            upper_bound=None,
            p_value=None,
            reason="no_threshold_certified",
            grid=grid_points,
        )

    best = max(rejected_points, key=lambda pt: pt.threshold)
    return LttResult(
        alpha=a,
        delta=d,
        certified=True,
        threshold=best.threshold,
        selected_n=best.n,
        selected_k=best.k,
        empirical_risk=best.empirical_risk,
        upper_bound=best.upper_bound,
        p_value=best.p_value,
        reason=None,
        grid=grid_points,
    )


def calibrate_mondrian_ltt(
    observations: Sequence[RiskObservation],
    *,
    alpha: float = 0.02,
    delta: float = 0.05,
    grid: Sequence[float] | None = None,
    required_strata: Sequence[str] = (),
) -> MondrianLttResult:
    """Run Mondrian LTT calibration across active non-empty strata with ``delta / G`` budget.

    The global threshold is the largest one certified in *every* stratum. The error rate below a
    threshold is not monotone, so the smallest of the strata's own thresholds proves nothing about
    the other strata. ``required_strata`` names the strata of the population: one that received no
    audited cell blocks the certificate instead of being forgotten.

    Empty cells (``EMPTY_STRATUM``) are isolated from the non-empty strata and evaluated
    separately so sparse tables never dilute the headline risk guarantee.
    """
    a = _validate_probability("alpha", alpha)
    d = _validate_probability("delta", delta)

    non_empty: list[RiskObservation] = []
    empty_obs: list[RiskObservation] = []
    by_stratum: dict[str, list[RiskObservation]] = defaultdict(list)

    for obs in observations:
        if obs.stratum == EMPTY_STRATUM:
            empty_obs.append(obs)
        else:
            non_empty.append(obs)
            by_stratum[obs.stratum].append(obs)

    overall = calibrate_ltt(non_empty, alpha=a, delta=d, grid=grid)
    empty_res = calibrate_ltt(empty_obs, alpha=a, delta=d, grid=grid) if empty_obs else None

    active_names = sorted(set(by_stratum) | (set(required_strata) - {EMPTY_STRATUM}))
    num_strata = len(active_names)
    if num_strata == 0:
        return MondrianLttResult(
            alpha=a,
            delta=d,
            delta_per_stratum=None,
            certified=False,
            all_strata_certified=False,
            global_threshold=None,
            overall=overall,
            strata={},
            empty_stratum=empty_res,
            active_strata_count=0,
            reason="no_nonempty_strata",
        )

    delta_g = d / num_strata
    strata_results = {
        name: calibrate_ltt(by_stratum.get(name, []), alpha=a, delta=delta_g, grid=grid)
        for name in active_names
    }
    all_certified = all(res.certified for res in strata_results.values())
    common = set.intersection(
        *({pt.threshold for pt in res.grid if pt.rejected} for res in strata_results.values())
    )
    global_threshold = max(common) if common else None
    reason: str | None = None
    if not all_certified:
        reason = "some_strata_uncertified"
    elif global_threshold is None:
        reason = "no_common_threshold"

    return MondrianLttResult(
        alpha=a,
        delta=d,
        delta_per_stratum=delta_g,
        certified=global_threshold is not None,
        all_strata_certified=all_certified,
        global_threshold=global_threshold,
        overall=overall,
        strata=strata_results,
        empty_stratum=empty_res,
        active_strata_count=num_strata,
        reason=reason,
    )


def citable_risk_sentence(summary: Mapping[str, Any]) -> str:
    """Format a publication-ready sentence summarizing selective risk control calibration."""
    alpha_pct = float(summary.get("alpha") or 0.0) * 100.0
    conf_pct = (1.0 - float(summary.get("delta") or 0.0)) * 100.0
    n_cells = int(summary.get("calibration_cells") or 0)
    if not summary.get("certified") or summary.get("threshold") is None:
        return (
            f"Selective risk control (Learn-Then-Test, Clopper-Pearson exact binomial bounds, "
            f"Holm-Bonferroni step-down) did not certify a threshold at target error rate "
            f"{alpha_pct:.1f}% and {conf_pct:.0f}% confidence across {n_cells} audited cells."
        )
    threshold = float(summary["threshold"])
    low_risk = int(summary.get("low_risk_pages") or 0)
    population = int(summary.get("population_pages") or 0)
    share = (low_risk / population * 100.0) if population > 0 else 0.0
    return (
        f"Selective risk control (Learn-Then-Test, Clopper-Pearson exact binomial bounds, "
        f"Holm-Bonferroni step-down) places {low_risk} of the {population} pages of the audited "
        f"series that were awaiting review when the audit was drawn ({share:.1f}%) below risk "
        f"threshold {threshold:.2f}; at that time at most {alpha_pct:.1f}% of the legible, "
        f"non-empty table cells on them were wrong ({conf_pct:.0f}% confidence, {n_cells} "
        f"audited cells)."
    )
