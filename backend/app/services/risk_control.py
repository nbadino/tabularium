"""Selective risk control service: 3-channel page scoring, LTT calibration, and deposit metadata.

Calibration never auto-approves pages or blocks. Thresholds come strictly from a closed blind
quality audit using exact binomial Clopper-Pearson bounds and Holm-Bonferroni FWER control.

A certificate covers the pages the audit drew cells from that were open and checked at the draw,
with the scores they had then (``draw_snapshot``). Pages of other series, approved pages and pages
changed since are outside it.
"""

from __future__ import annotations

import json
import math
from collections import defaultdict
from collections.abc import Collection, Sequence
from typing import Any

from ..adapters import audits as auditstore
from ..adapters import pages as pagestore
from ..adapters import risk_control as riskstore
from ..domain import risk_control as domain
from ..domain.audit import EMPTY_STRATUM
from ..errors import AppError
from . import consensus, table_checks, table_series, value_layer

DONE_STATUSES = frozenset({"approved", "exported"})
_AGREED = {"digits": 0, "text": 0, "missing": 0}


def _compute_page_sums(project_id: int) -> dict[int, dict[str, int]]:
    """Compute per-page sum check counts when caller does not supply cached sums."""
    rows = pagestore.sum_failures_inputs(project_id)
    if not rows:
        return {}
    grids = pagestore.table_grids_by_block_ids([int(block_id) for _pid, block_id, _gh in rows])
    out: dict[int, dict[str, int]] = {}
    for raw_page_id, raw_block_id, _grid_hash in rows:
        page_id = int(raw_page_id)
        raw_grid = grids.get(int(raw_block_id))
        if not raw_grid:
            continue
        try:
            grid = json.loads(raw_grid)
        except (TypeError, ValueError):
            continue
        if not isinstance(grid, dict):
            continue
        checked_info = table_checks.check_grid(grid)
        total = int(checked_info.get("passed", 0)) + int(checked_info.get("failed", 0))
        if total <= 0:
            continue
        failed = int(checked_info.get("failed", 0))
        bucket = out.setdefault(page_id, {"checks": 0, "failed": 0})
        bucket["checks"] += total
        bucket["failed"] += failed
    return out


def _extract_sums_pair(entry: Any) -> tuple[int, int] | None:
    if entry is None:
        return None
    if isinstance(entry, dict):
        return (int(entry.get("checks", 0)), int(entry.get("failed", 0)))
    checks = int(getattr(entry, "checks", 0))
    failed = int(getattr(entry, "failed", 0))
    return (checks, failed)


def _value_parse_failures_by_page(project_id: int) -> dict[int, int]:
    """Count cells whose configured value rule fails to parse (``rule == 'unread'``) per page."""
    all_rules = value_layer.load_project_rules(project_id)
    if not all_rules:
        return {}
    found_series, table_meta = table_series.read(project_id, False)
    if not found_series:
        return {}
    failures: dict[int, int] = defaultdict(int)
    for series in found_series:
        columns = table_series._columns(series)
        active_rules = {col: all_rules[col] for col in columns if col in all_rules}
        if not active_rules:
            continue
        cont_ids = {shape.block_id for shape in series.continuations}
        selected = [
            (table_meta[shape.block_id], shape)
            for shape in [*series.tables, *series.continuations]
            if shape.block_id in table_meta
        ]
        if not selected:
            continue
        rows, evaluated = value_layer.evaluate_series_rows(
            columns,
            active_rules,
            selected,
            continuation_ids=cont_ids,
        )
        for row, ev_map in zip(rows, evaluated):
            page_id = row.get("page_id")
            if page_id is None:
                continue
            for ev in ev_map.values():
                if ev.rule == "unread":
                    failures[int(page_id)] += 1
    return dict(failures)


def _aggregate_page_confidence(
    summaries: Sequence[dict[str, Any]] | None,
) -> tuple[float | None, float | None]:
    if not summaries:
        return (None, None)
    entropies: list[float] = []
    margins: list[float] = []
    for item in summaries:
        ent = item.get("mean_entropy")
        if not isinstance(ent, bool) and isinstance(ent, (int, float)) and math.isfinite(ent):
            entropies.append(float(ent))
        mar = item.get("min_margin")
        if not isinstance(mar, bool) and isinstance(mar, (int, float)) and math.isfinite(mar):
            margins.append(float(mar))
    mean_ent = (sum(entropies) / len(entropies)) if entropies else None
    min_mar = min(margins) if margins else None
    return (mean_ent, min_mar)


def _tier_for_page(score: float, *, checked: bool, certified: bool, in_certificate: bool) -> str:
    if not certified:
        return "uncalibrated"
    if not checked:
        return "high"
    if in_certificate:
        return "certified_low"
    if score < domain.UNCHECKED_RISK_FLOOR:
        return "medium"
    return "high"


def _certified_pages(calibration: dict[str, Any] | None) -> dict[int, int] | None:
    """``{page_id: revision at the draw}`` of a valid certificate, ``None`` without one.

    A row saved without the list comes from a build that certified pages it had not audited.
    """
    if calibration is None or not calibration["certified"] or calibration["threshold"] is None:
        return None
    pages = (calibration.get("summary") or {}).get("certified_pages")
    if not isinstance(pages, dict):
        return None
    return {int(page_id): int(revision) for page_id, revision in pages.items()}


def draw_snapshot(project_id: int, page_ids: Collection[int]) -> dict[str, dict[str, Any]]:
    """Freeze score, check state and revision of the open pages among ``page_ids``.

    Taken when an audit is drawn: a score read later has seen the audit's own corrections.
    """
    scored = score_pages(project_id, include_done=False)["pages"]
    return {
        str(page_id): {
            "score": info["risk_score"],
            "checked": info["checked"],
            "revision": info["revision"],
        }
        for page_id, info in scored.items()
        if page_id in page_ids
    }


def score_pages(
    project_id: int,
    sums: dict[int, Any] | None = None,
    *,
    include_done: bool = False,
) -> dict[str, Any]:
    """Compute interpretable 3-channel risk scores and tiers for pages in ``project_id``.

    Read-only: never modifies page status, block confirmations, or approvals.
    """
    pages, _ = pagestore.list_for_project(project_id)
    selected = (
        [p for p in pages if p["blocks"]]
        if include_done
        else [p for p in pages if p["blocks"] and p["status"] not in DONE_STATUSES]
    )
    resolved_sums = sums if sums is not None else _compute_page_sums(project_id)
    disagreements, _pending = consensus.open_disagreements(project_id)
    confidences_by_page = riskstore.latest_consensus_confidences(project_id)
    parse_failures = _value_parse_failures_by_page(project_id)
    latest = riskstore.latest_calibration(project_id)
    certified_pages = _certified_pages(latest)
    certified = certified_pages is not None
    threshold = latest["threshold"] if (certified and latest is not None) else None

    page_map: dict[int, dict[str, Any]] = {}
    tier_counts = {"certified_low": 0, "medium": 0, "high": 0, "uncalibrated": 0}
    has_logprobs = bool(confidences_by_page)

    for page in selected:
        page_id = int(page["id"])
        compared = page_id in disagreements
        found = disagreements.get(page_id, _AGREED) if page["drafts"] else _AGREED
        sum_pair = _extract_sums_pair(resolved_sums.get(page_id))
        sums_checked = sum_pair[0] if sum_pair is not None else 0
        sums_failed = sum_pair[1] if sum_pair is not None else 0
        checked = compared or sum_pair is not None
        mean_entropy, min_margin = _aggregate_page_confidence(confidences_by_page.get(page_id))

        signals = domain.RiskSignals(
            sums_failed=sums_failed,
            sums_checked=sums_checked,
            digits_doubts=int(found.get("digits", 0)),
            text_doubts=int(found.get("text", 0)),
            missing_doubts=int(found.get("missing", 0)),
            value_parse_failed=int(parse_failures.get(page_id, 0)),
            block_count=int(page["blocks"]),
            drafts=int(page["drafts"]),
            checked=checked,
            mean_entropy=mean_entropy,
            min_margin=min_margin,
        )
        score = round(domain.score_item_risk(signals), 6)
        revision = int(page["annotation_revision"])
        tier = _tier_for_page(
            score,
            checked=checked,
            certified=certified,
            in_certificate=(certified_pages or {}).get(page_id) == revision,
        )
        tier_counts[tier] += 1
        page_map[page_id] = {
            "page_id": page_id,
            "risk_score": score,
            "risk_tier": tier,
            "checked": checked,
            "revision": revision,
            "has_logprobs": mean_entropy is not None or min_margin is not None,
            "signals": {
                "sums_failed": signals.sums_failed,
                "sums_checked": signals.sums_checked,
                "digits_doubts": signals.digits_doubts,
                "text_doubts": signals.text_doubts,
                "missing_doubts": signals.missing_doubts,
                "value_parse_failed": signals.value_parse_failed,
                "block_count": signals.block_count,
                "drafts": signals.drafts,
                "checked": signals.checked,
                "mean_entropy": signals.mean_entropy,
                "min_margin": signals.min_margin,
            },
        }

    return {
        "pages": page_map,
        "tier_counts": tier_counts,
        "population_pages": len(selected),
        "has_logprobs": has_logprobs,
        "certified": certified,
        "threshold": threshold,
    }


def _closed_audit_options(project_id: int) -> list[dict[str, Any]]:
    return [
        {
            "id": int(a["id"]),
            "series_key": str(a["series_key"]),
            "closed_at": a.get("closed_at"),
            "size": int(a["size"]),
            "population": int(a["population"]),
            "scope": dict(a.get("scope") or {}),
        }
        for a in auditstore.list_for_project(project_id)
        if a.get("closed_at")
    ]


def get_status(project_id: int, sums: dict[int, Any] | None = None) -> dict[str, Any]:
    """Return current selective risk control status, eligible closed audits, and live tier counts."""
    latest = riskstore.latest_calibration(project_id)
    closed_audits = _closed_audit_options(project_id)
    scored = score_pages(project_id, sums=sums, include_done=False)

    if latest is None:
        return {
            "calibrated": False,
            "certified": False,
            "reason": "not_calibrated",
            "calibration": None,
            "closed_audits": closed_audits,
            "tier_counts": scored["tier_counts"],
            "population_pages": scored["population_pages"],
            "low_risk_pages": 0,
            "has_logprobs": scored["has_logprobs"],
            "citable_sentence": None,
        }

    summary = latest.get("summary") or {}
    certified = scored["certified"]
    outdated = bool(latest["certified"]) and not certified
    summary.pop("certified_pages", None)  # read above; one entry per page is too much to poll
    return {
        "calibrated": True,
        "certified": certified,
        "reason": "outdated_calibration" if outdated else summary.get("reason"),
        "calibration": {
            **latest,
            "certified": certified,
            "threshold": latest["threshold"] if certified else None,
        },
        "closed_audits": closed_audits,
        "tier_counts": scored["tier_counts"],
        # What the certificate counted at the draw, not today's queue.
        "population_pages": latest["population_pages"] if certified else scored["population_pages"],
        "low_risk_pages": latest["low_risk_pages"] if certified else 0,
        "has_logprobs": scored["has_logprobs"],
        "citable_sentence": None if outdated else domain.citable_risk_sentence(summary),
    }


def _why_not_calibratable(audit: dict[str, Any]) -> str | None:
    """Error code of a closed audit that cannot support a certificate, ``None`` when it can."""
    if (audit.get("scope") or {}).get("verified_only"):
        return "risk_audit_verified_only"
    if audit.get("risk_snapshot") is None:
        return "risk_audit_no_scores"
    return None


def calibrate(
    project_id: int,
    *,
    alpha: float,
    delta: float,
    audit_id: int | None = None,
    user_id: int | None = None,
) -> dict[str, Any]:
    """Calibrate selective risk thresholds from a closed blind quality audit and persist snapshot."""
    if audit_id is not None:
        audit = auditstore.get(project_id, audit_id)
        if audit is None:
            raise AppError(404, "audit_not_found")
        if not audit.get("closed_at"):
            raise AppError(409, "risk_audit_not_closed")
        blocked = _why_not_calibratable(audit)
        if blocked:
            raise AppError(409, blocked)
    else:
        closed_list = [a for a in auditstore.list_for_project(project_id) if a.get("closed_at")]
        if not closed_list:
            raise AppError(409, "risk_no_closed_audit")
        usable = [a for a in closed_list if _why_not_calibratable(a) is None]
        newest = max(
            usable or closed_list, key=lambda a: (str(a.get("closed_at") or ""), int(a["id"]))
        )
        blocked = _why_not_calibratable(newest)
        if blocked:
            raise AppError(409, blocked)
        audit = newest

    cells = auditstore.list_cells(int(audit["id"]))
    snapshot = audit["risk_snapshot"]
    # Only checked pages can be certified, so only they may calibrate.
    eligible = {int(pid): info for pid, info in snapshot["pages"].items() if info["checked"]}

    observations: list[domain.RiskObservation] = []
    for cell in cells:
        if bool(cell.get("illegible")) or cell.get("reading") is None:
            continue
        page_info = eligible.get(int(cell["page_id"]))
        if page_info is None:
            continue
        score = float(page_info["score"])
        # Follow domain/audit.py strictly: only verdict == "dataset_wrong" counts as an error.
        is_error = cell.get("verdict") == "dataset_wrong"
        observations.append(
            domain.RiskObservation(
                item_id=str(cell["id"]),
                stratum=str(cell["stratum"]),
                score=score,
                is_error=is_error,
            )
        )

    result = domain.calibrate_mondrian_ltt(
        observations, alpha=alpha, delta=delta, required_strata=snapshot["strata"]
    )
    calibration_cells = sum(1 for obs in observations if obs.stratum != EMPTY_STRATUM)
    population_pages = len(snapshot["pages"])
    certified_pages = {
        str(page_id): int(info["revision"])
        for page_id, info in eligible.items()
        if result.global_threshold is not None and info["score"] <= result.global_threshold
    }
    low_risk_pages = len(certified_pages)

    strata_payload = {name: res.to_dict() for name, res in result.strata.items()}
    summary: dict[str, Any] = {
        "audit_id": int(audit["id"]),
        "series_key": str(audit["series_key"]),
        "audit_scope": dict(audit.get("scope") or {}),
        "alpha": result.alpha,
        "delta": result.delta,
        "delta_per_stratum": result.delta_per_stratum,
        "active_strata_count": result.active_strata_count,
        "certified": result.certified,
        "all_strata_certified": result.all_strata_certified,
        "threshold": result.global_threshold,
        "calibration_cells": calibration_cells,
        "certified_pages": certified_pages,
        "low_risk_pages": low_risk_pages,
        "population_pages": population_pages,
        "overall": result.overall.to_dict(),
        "empty_stratum": (
            result.empty_stratum.to_dict() if result.empty_stratum is not None else None
        ),
        "reason": result.reason,
    }
    summary["citable_sentence"] = domain.citable_risk_sentence(summary)

    riskstore.insert_calibration(
        project_id=project_id,
        audit_id=int(audit["id"]),
        alpha=result.alpha,
        delta=result.delta,
        certified=result.certified,
        threshold=result.global_threshold,
        calibration_cells=calibration_cells,
        low_risk_pages=low_risk_pages,
        population_pages=population_pages,
        strata=strata_payload,
        summary=summary,
        created_by=user_id,
    )
    return get_status(project_id)


def deposit_certificate(
    project_id: int,
    audit_ids: Sequence[int],
    *,
    verified_only: bool,
) -> dict[str, Any] | None:
    """Return certified risk control metadata matching ``audit_ids`` and deposit scope.

    Returns ``None`` when no certified calibration matches any deposited audit or when the
    calibrated audit's ``verified_only`` scope differs from the deposit scope.
    """
    matching_ids: list[int] = []
    target_verified = bool(verified_only)
    for raw_aid in dict.fromkeys(int(aid) for aid in audit_ids):
        audit = auditstore.get(project_id, raw_aid)
        if audit is None:
            continue
        audit_verified_only = bool((audit.get("scope") or {}).get("verified_only", False))
        if audit_verified_only == target_verified:
            matching_ids.append(raw_aid)
    if not matching_ids:
        return None
    cert = riskstore.latest_certified_for_audits(project_id, matching_ids)
    if cert is None or cert["audit_id"] is None or _certified_pages(cert) is None:
        return None
    summary = cert.get("summary") or {}
    return {
        "audit_id": int(cert["audit_id"]),
        "alpha": cert["alpha"],
        "delta": cert["delta"],
        "threshold": cert["threshold"],
        "certified": True,
        "calibration_cells": cert["calibration_cells"],
        "low_risk_pages": cert["low_risk_pages"],
        "population_pages": cert["population_pages"],
        "citable_sentence": domain.citable_risk_sentence(summary),
    }
