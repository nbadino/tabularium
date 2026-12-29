"""SQLite adapter for Selective Risk Control (`risk_calibrations` and read helpers).

All SQL for risk calibration persistence and auxiliary risk signals lives here so
`services/risk_control.py` stays free of direct database queries.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Any

from ..db import connect
from . import consensus as consensusstore

_CHUNK = 500


def _now_iso() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def _decode_calibration(row: Any) -> dict[str, Any]:
    item = dict(row)
    item["id"] = int(item["id"])
    item["project_id"] = int(item["project_id"])
    item["audit_id"] = int(item["audit_id"]) if item["audit_id"] is not None else None
    item["alpha"] = float(item["alpha"])
    item["delta"] = float(item["delta"])
    item["certified"] = bool(item["certified"])
    item["threshold"] = float(item["threshold"]) if item["threshold"] is not None else None
    item["calibration_cells"] = int(item["calibration_cells"])
    item["low_risk_pages"] = int(item["low_risk_pages"])
    item["population_pages"] = int(item["population_pages"])
    for src, dst in (("strata_json", "strata"), ("summary_json", "summary")):
        try:
            parsed = json.loads(item.pop(src) or "{}")
        except (TypeError, ValueError):
            parsed = {}
        item[dst] = parsed if isinstance(parsed, dict) else {}
    return item


def insert_calibration(
    *,
    project_id: int,
    audit_id: int | None,
    alpha: float,
    delta: float,
    certified: bool,
    threshold: float | None,
    calibration_cells: int,
    low_risk_pages: int,
    population_pages: int,
    strata: dict[str, Any],
    summary: dict[str, Any],
    created_by: int | None,
) -> dict[str, Any]:
    """Persist a new selective risk control calibration snapshot and return the decoded row."""
    created_at = _now_iso()
    with connect() as conn:
        cursor = conn.execute(
            "INSERT INTO risk_calibrations ("
            "project_id, audit_id, alpha, delta, certified, threshold, "
            "calibration_cells, low_risk_pages, population_pages, "
            "strata_json, summary_json, created_by, created_at"
            ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                int(project_id),
                int(audit_id) if audit_id is not None else None,
                float(alpha),
                float(delta),
                1 if certified else 0,
                float(threshold) if (certified and threshold is not None) else None,
                int(calibration_cells),
                int(low_risk_pages),
                int(population_pages),
                json.dumps(strata, ensure_ascii=False),
                json.dumps(summary, ensure_ascii=False),
                created_by,
                created_at,
            ),
        )
        cal_id = int(cursor.lastrowid or 0)
        row = conn.execute("SELECT * FROM risk_calibrations WHERE id=?", (cal_id,)).fetchone()
    assert row is not None
    return _decode_calibration(row)


def latest_calibration(project_id: int) -> dict[str, Any] | None:
    """Return the most recent calibration snapshot for ``project_id``, or ``None``."""
    with connect() as conn:
        row = conn.execute(
            "SELECT * FROM risk_calibrations WHERE project_id=? ORDER BY id DESC LIMIT 1",
            (int(project_id),),
        ).fetchone()
    return _decode_calibration(row) if row is not None else None


def latest_certified_for_audits(
    project_id: int,
    audit_ids: Sequence[int],
) -> dict[str, Any] | None:
    """Return the latest certified calibration matching any ``audit_id`` in ``audit_ids``."""
    unique_ids = list(dict.fromkeys(int(aid) for aid in audit_ids))
    if not unique_ids:
        return None
    best: dict[str, Any] | None = None
    with connect() as conn:
        for start in range(0, len(unique_ids), _CHUNK):
            chunk = unique_ids[start : start + _CHUNK]
            marks = ",".join("?" for _ in chunk)
            row = conn.execute(
                "SELECT * FROM risk_calibrations "
                f"WHERE project_id=? AND certified=1 AND audit_id IN ({marks}) "
                "ORDER BY id DESC LIMIT 1",
                (int(project_id), *chunk),
            ).fetchone()
            if row is not None:
                decoded = _decode_calibration(row)
                if best is None or decoded["id"] > best["id"]:
                    best = decoded
    return best


def list_calibrations(project_id: int, limit: int = 20) -> list[dict[str, Any]]:
    """Return recent calibration snapshots for ``project_id``, newest first."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT * FROM risk_calibrations WHERE project_id=? ORDER BY id DESC LIMIT ?",
            (int(project_id), int(limit)),
        ).fetchall()
    return [_decode_calibration(row) for row in rows]


def latest_consensus_confidences(project_id: int) -> dict[int, list[dict[str, Any]]]:
    """Read optional token logprob summaries from ``consensus_outputs.confidence_json``."""
    return consensusstore.latest_confidences_for_project(project_id)
