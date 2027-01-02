"""Persistence for consensus runs: several models on the same pages.

`services/consensus.py` decides which profiles run, when a model failed and how the
run's state is derived; this module owns `consensus_runs` and `consensus_outputs`.
Nothing here touches `blocks` or `tables`: a comparison never edits the annotations.
"""

from __future__ import annotations

import json
from typing import Any

from ..db import connect


class MissingPages(RuntimeError):
    def __init__(self, ids: list[int]) -> None:
        super().__init__(f"pages not in project: {ids}")
        self.ids = ids


def create(
    project_id: int,
    page_ids: list[int],
    models: list[dict[str, Any]],
    *,
    owner_id: int | None,
) -> int:
    """Insert a queued run and one queued output per page and model."""
    with connect() as conn:
        placeholders = ",".join("?" for _ in page_ids)
        found = {
            int(row["id"])
            for row in conn.execute(
                f"SELECT id FROM pages WHERE project_id=? AND deleted_at IS NULL AND id IN ({placeholders})",
                (project_id, *page_ids),
            )
        }
        missing = [pid for pid in page_ids if pid not in found]
        if missing:
            raise MissingPages(missing)
        cursor = conn.execute(
            "INSERT INTO consensus_runs (project_id, owner_id, state, models_json) "
            "VALUES (?,?, 'queued', ?)",
            (project_id, owner_id, json.dumps(models, ensure_ascii=False)),
        )
        run_id = int(cursor.lastrowid or 0)
        conn.executemany(
            "INSERT INTO consensus_outputs (run_id, page_id, model_key, state) "
            "VALUES (?,?,?, 'queued')",
            [(run_id, pid, model["key"]) for pid in page_ids for model in models],
        )
        conn.commit()
    return run_id


def create_finished(
    project_id: int,
    models: list[dict[str, Any]],
    *,
    owner_id: int | None,
    at: str,
) -> int:
    """A run whose readings were made elsewhere: finished from the start, no queue.

    Its outputs are added with `add_finished_outputs`. It is never `queued` or
    `running`, so a restart has nothing to resume and no model is ever called for it.
    """
    with connect() as conn:
        cursor = conn.execute(
            "INSERT INTO consensus_runs (project_id, owner_id, state, models_json, started_at, ended_at) "
            "VALUES (?,?, 'finished', ?, ?, ?)",
            (project_id, owner_id, json.dumps(models, ensure_ascii=False), at, at),
        )
        conn.commit()
        return int(cursor.lastrowid or 0)


def add_finished_outputs(
    run_id: int,
    page_id: int,
    blocks_by_model: dict[str, list[dict[str, Any]]],
    *,
    at: str,
    confidences_by_model: dict[str, dict[str, Any] | None] | None = None,
) -> None:
    """Every model's reading of one page, in one transaction: a page is compared or absent."""
    confs = confidences_by_model or {}
    with connect() as conn:
        conn.executemany(
            "INSERT INTO consensus_outputs "
            "(run_id, page_id, model_key, state, blocks_json, confidence_json, started_at, ended_at) "
            "VALUES (?,?,?, 'finished', ?, ?, ?, ?)",
            [
                (
                    run_id,
                    page_id,
                    key,
                    json.dumps(blocks, ensure_ascii=False),
                    json.dumps(confs[key], ensure_ascii=False)
                    if isinstance(confs.get(key), dict)
                    else None,
                    at,
                    at,
                )
                for key, blocks in blocks_by_model.items()
            ],
        )
        conn.execute("UPDATE consensus_runs SET ended_at=? WHERE id=?", (at, run_id))
        conn.commit()


def compared_pages(project_id: int) -> dict[int, set[str]]:
    """Per page of the project, the model keys that have a finished reading in some run."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT DISTINCT o.page_id, o.model_key FROM consensus_outputs o "
            "JOIN consensus_runs r ON r.id = o.run_id "
            "WHERE r.project_id=? AND o.state='finished'",
            (project_id,),
        ).fetchall()
    out: dict[int, set[str]] = {}
    for row in rows:
        out.setdefault(int(row["page_id"]), set()).add(str(row["model_key"]))
    return out


def _run_out(row) -> dict[str, Any]:
    out = dict(row)
    out["models"] = json.loads(out.pop("models_json") or "[]")
    return out


def get(run_id: int) -> dict[str, Any] | None:
    with connect() as conn:
        row = conn.execute("SELECT * FROM consensus_runs WHERE id=?", (run_id,)).fetchone()
    return _run_out(row) if row is not None else None


def list_runs(project_id: int, limit: int = 50) -> list[dict[str, Any]]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT * FROM consensus_runs WHERE project_id=? ORDER BY id DESC LIMIT ?",
            (project_id, limit),
        ).fetchall()
    return [_run_out(row) for row in rows]


def counts(run_id: int) -> dict[str, int]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT state, COUNT(*) AS n FROM consensus_outputs WHERE run_id=? GROUP BY state",
            (run_id,),
        ).fetchall()
    return {str(row["state"]): int(row["n"]) for row in rows}


# Stay comfortably below SQLite's SQLITE_MAX_VARIABLE_NUMBER (999 on older builds).
_SQL_PARAM_CHUNK = 500


def counts_for_runs(run_ids: list[int]) -> dict[int, dict[str, int]]:
    """Output state counts for multiple runs in a single SQLite connection."""
    unique_ids = list(dict.fromkeys(int(rid) for rid in run_ids))
    if not unique_ids:
        return {}
    out: dict[int, dict[str, int]] = {rid: {} for rid in unique_ids}
    with connect() as conn:
        for start in range(0, len(unique_ids), _SQL_PARAM_CHUNK):
            chunk = unique_ids[start : start + _SQL_PARAM_CHUNK]
            placeholders = ",".join("?" for _ in chunk)
            rows = conn.execute(
                f"SELECT run_id, state, COUNT(*) AS n FROM consensus_outputs "
                f"WHERE run_id IN ({placeholders}) GROUP BY run_id, state",
                chunk,
            ).fetchall()
            for row in rows:
                out[int(row["run_id"])][str(row["state"])] = int(row["n"])
    return out


def outputs_for_model(run_id: int, model_key: str) -> list[dict[str, Any]]:
    """The queued work of one model, in page order."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT id, page_id, state FROM consensus_outputs "
            "WHERE run_id=? AND model_key=? ORDER BY id",
            (run_id, model_key),
        ).fetchall()
    return [dict(row) for row in rows]


def set_state(
    run_id: int,
    state: str,
    *,
    started: str | None = None,
    ended: str | None = None,
    error: str | None = None,
) -> None:
    with connect() as conn:
        conn.execute(
            "UPDATE consensus_runs SET state=?, started_at=COALESCE(?, started_at), "
            "ended_at=COALESCE(?, ended_at), error=COALESCE(?, error) WHERE id=?",
            (state, started, ended, error, run_id),
        )
        conn.commit()


def mark_output(output_id: int, state: str, **values: Any) -> None:
    allowed = {"blocks_json", "confidence_json", "error", "started_at", "ended_at"}
    fields = {key: value for key, value in values.items() if key in allowed}
    assignments = "".join(f", {key}=?" for key in fields)
    with connect() as conn:
        conn.execute(
            f"UPDATE consensus_outputs SET state=?{assignments} WHERE id=?",
            (state, *fields.values(), output_id),
        )
        conn.commit()


def requeue_failed(run_id: int) -> int:
    """Put the failed and cancelled outputs back in the queue; how many there were."""
    with connect() as conn:
        cursor = conn.execute(
            "UPDATE consensus_outputs SET state='queued', error=NULL, started_at=NULL, "
            "ended_at=NULL WHERE run_id=? AND state IN ('failed','cancelled')",
            (run_id,),
        )
        count = int(cursor.rowcount or 0)
        if count:
            conn.execute(
                "UPDATE consensus_runs SET state='queued', error=NULL, ended_at=NULL WHERE id=?",
                (run_id,),
            )
        conn.commit()
    return count


def latest_run_for_page(page_id: int) -> int | None:
    """The most recent non-superseded run that has at least one finished output for the page."""
    with connect() as conn:
        row = conn.execute(
            "SELECT MAX(o.run_id) AS run_id "
            "FROM consensus_outputs o "
            "JOIN pages p ON p.id = o.page_id "
            "WHERE o.page_id=? AND o.state='finished' "
            "  AND o.run_id > p.consensus_cleared_through",
            (page_id,),
        ).fetchone()
    return int(row["run_id"]) if row is not None and row["run_id"] is not None else None


def latest_finished(project_id: int) -> dict[int, tuple[int, list[tuple[str, str | None]]]]:
    """Per page: its most recent non-superseded run with a finished output, and the models that
    finished in it with when they did."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT o.page_id, o.run_id, o.model_key, o.ended_at FROM consensus_outputs o "
            "JOIN pages p ON p.id = o.page_id "
            "WHERE p.project_id=? AND o.state='finished' AND o.run_id > p.consensus_cleared_through "
            "ORDER BY o.run_id",
            (project_id,),
        ).fetchall()
    out: dict[int, tuple[int, list[tuple[str, str | None]]]] = {}
    for row in rows:
        page_id, run_id = int(row["page_id"]), int(row["run_id"])
        if page_id not in out or out[page_id][0] != run_id:
            out[page_id] = (run_id, [])
        out[page_id][1].append((row["model_key"], row["ended_at"]))
    return out


def _decode_confidence(raw: Any) -> dict[str, Any] | None:
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return None
    return parsed if isinstance(parsed, dict) else None


def latest_confidences_for_project(project_id: int) -> dict[int, list[dict[str, Any]]]:
    """Per page, decoded non-null token logprob summaries from its latest non-superseded run."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT o.page_id, o.run_id, o.confidence_json FROM consensus_outputs o "
            "JOIN pages p ON p.id = o.page_id "
            "WHERE p.project_id=? AND p.deleted_at IS NULL AND o.state='finished' "
            "  AND o.run_id > p.consensus_cleared_through "
            "ORDER BY o.run_id ASC, o.id ASC",
            (project_id,),
        ).fetchall()
    latest_run: dict[int, int] = {}
    out: dict[int, list[dict[str, Any]]] = {}
    for row in rows:
        page_id, run_id = int(row["page_id"]), int(row["run_id"])
        if latest_run.get(page_id) != run_id:
            latest_run[page_id] = run_id
            out[page_id] = []
        decoded = _decode_confidence(row["confidence_json"])
        if decoded is not None:
            out[page_id].append(decoded)
    return {pid: items for pid, items in out.items() if items}


def page_outputs(run_id: int, page_id: int) -> list[dict[str, Any]]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT model_key, state, blocks_json, confidence_json, error FROM consensus_outputs "
            "WHERE run_id=? AND page_id=? ORDER BY id",
            (run_id, page_id),
        ).fetchall()
    out = []
    for row in rows:
        item = dict(row)
        item["blocks"] = json.loads(item.pop("blocks_json") or "[]")
        item["confidence"] = _decode_confidence(item.pop("confidence_json", None))
        out.append(item)
    return out


def run_page_states(run_id: int) -> list[dict[str, Any]]:
    """Every output of a run without its blocks: page, file, model, state, error, end."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT o.page_id, p.rel_path, o.model_key, o.state, o.error, o.ended_at "
            "FROM consensus_outputs o JOIN pages p ON p.id = o.page_id "
            "WHERE o.run_id=? ORDER BY COALESCE(p.sort_order, 2147483647), p.rel_path, p.pdf_page, o.page_id, o.id",
            (run_id,),
        ).fetchall()
    return [dict(row) for row in rows]


def finished_outputs(
    run_id: int, model_key: str, page_ids: list[int] | None = None
) -> list[dict[str, Any]]:
    """One model's finished pages of a run (all, or those in `page_ids`), with their blocks."""
    query = (
        "SELECT page_id, blocks_json FROM consensus_outputs "
        "WHERE run_id=? AND model_key=? AND state='finished'"
    )
    params: list[Any] = [run_id, model_key]
    if page_ids is not None:
        query += f" AND page_id IN ({','.join('?' for _ in page_ids)})"
        params.extend(page_ids)
    with connect() as conn:
        rows = conn.execute(query + " ORDER BY page_id", params).fetchall()
    return [
        {"page_id": int(row["page_id"]), "blocks": json.loads(row["blocks_json"] or "[]")}
        for row in rows
    ]


def block_geometry(block_id: int) -> dict[str, Any] | None:
    """Page and rectangle of an annotation block (read only)."""
    with connect() as conn:
        row = conn.execute("SELECT page_id, points FROM blocks WHERE id=?", (block_id,)).fetchone()
    if row is None:
        return None
    return {"page_id": int(row["page_id"]), "points": json.loads(row["points"] or "[]")}


def interrupted(active_ids: set[int]) -> list[dict[str, Any]]:
    """After a restart, the runs no thread is working on any more, put back in the queue.

    The outputs a dead thread left `running` go back to `queued` (their request was lost
    with the process); the finished and failed ones are kept. Returns each run's id and
    owner, so the caller can start it again.
    """
    with connect() as conn:
        rows = conn.execute(
            "SELECT id, owner_id FROM consensus_runs WHERE state IN ('queued','running')"
        ).fetchall()
        runs = [dict(row) for row in rows if int(row["id"]) not in active_ids]
        for run in runs:
            conn.execute(
                "UPDATE consensus_outputs SET state='queued', started_at=NULL "
                "WHERE run_id=? AND state='running'",
                (int(run["id"]),),
            )
            conn.execute(
                "UPDATE consensus_runs SET state='queued', ended_at=NULL WHERE id=?",
                (int(run["id"]),),
            )
        conn.commit()
    return runs


# --- decisions --------------------------------------------------------------------
# `consensus_decisions`: what people settled in a comparison, shared by the project.
# The writes take the caller's connection, so a revert changes the annotations and
# records itself in one transaction (`services/consensus_decisions.py` decides).

_DECISION_COLUMNS = (
    "d.id, d.run_id, d.page_id, d.cluster_id, d.block_id, d.kind, d.model_key, "
    "d.before_json, d.after_json, d.comment, d.user_id, u.username, d.created_at, "
    "d.about_id, d.reverted_by"
)


def _decision_out(row) -> dict[str, Any]:
    out = dict(row)
    out["before"] = json.loads(out.pop("before_json") or "null")
    out["after"] = json.loads(out.pop("after_json") or "null")
    return out


def insert_decision(conn, values: dict[str, Any]) -> int:
    cursor = conn.execute(
        "INSERT INTO consensus_decisions (run_id, page_id, cluster_id, block_id, kind, model_key, "
        "before_json, after_json, comment, user_id, about_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        (
            values["run_id"],
            values["page_id"],
            values.get("cluster_id"),
            values.get("block_id"),
            values["kind"],
            values.get("model_key"),
            json.dumps(values.get("before"), ensure_ascii=False),
            json.dumps(values.get("after"), ensure_ascii=False),
            values.get("comment"),
            values.get("user_id"),
            values.get("about_id"),
        ),
    )
    return int(cursor.lastrowid or 0)


def mark_reverted(conn, decision_id: int, by: int) -> bool:
    """Point a decision at its revert; False when someone reverted it first."""
    cursor = conn.execute(
        "UPDATE consensus_decisions SET reverted_by=? WHERE id=? AND reverted_by IS NULL",
        (by, decision_id),
    )
    return bool(cursor.rowcount)


def get_decision(decision_id: int, conn=None) -> dict[str, Any] | None:
    query = (
        f"SELECT {_DECISION_COLUMNS} FROM consensus_decisions d "
        "LEFT JOIN users u ON u.id = d.user_id WHERE d.id=?"
    )
    if conn is not None:
        row = conn.execute(query, (decision_id,)).fetchone()
    else:
        with connect() as own:
            row = own.execute(query, (decision_id,)).fetchone()
    return _decision_out(row) if row is not None else None


def page_decisions(run_id: int, page_id: int, conn=None) -> list[dict[str, Any]]:
    """Every decision of a run on a page, oldest first."""
    query = (
        f"SELECT {_DECISION_COLUMNS} FROM consensus_decisions d "
        "LEFT JOIN users u ON u.id = d.user_id WHERE d.run_id=? AND d.page_id=? ORDER BY d.id"
    )
    if conn is not None:
        rows = conn.execute(query, (run_id, page_id)).fetchall()
    else:
        with connect() as own:
            rows = own.execute(query, (run_id, page_id)).fetchall()
    return [_decision_out(row) for row in rows]


def standing_cluster_decisions(
    pairs: list[tuple[int, int]],
) -> dict[tuple[int, int], list[dict[str, Any]]]:
    """Non-reverted cluster decisions for many (run_id, page_id) pairs in one connection.

    Omits the `users` join and `before_json` because callers only derive settled cluster
    state from `(cluster_id, reverted_by, after["resolved"])`. Chunks by disjoint page id
    sets so `ORDER BY id` preserves decision ordering for every `(run_id, page_id)` while
    staying below SQLite's parameter limit.
    """
    pair_set = {(int(run_id), int(page_id)) for run_id, page_id in pairs}
    if not pair_set:
        return {}
    runs_by_page: dict[int, set[int]] = {}
    for run_id, page_id in pair_set:
        runs_by_page.setdefault(page_id, set()).add(run_id)
    unique_pages = list(runs_by_page)
    out: dict[tuple[int, int], list[dict[str, Any]]] = {}
    with connect() as conn:
        for start in range(0, len(unique_pages), _SQL_PARAM_CHUNK):
            page_chunk = unique_pages[start : start + _SQL_PARAM_CHUNK]
            run_chunk = sorted({rid for pid in page_chunk for rid in runs_by_page[pid]})
            page_ph = ",".join("?" for _ in page_chunk)
            if len(page_chunk) + len(run_chunk) <= _SQL_PARAM_CHUNK:
                run_ph = ",".join("?" for _ in run_chunk)
                query = (
                    "SELECT run_id, page_id, cluster_id, after_json "
                    "FROM consensus_decisions "
                    f"WHERE page_id IN ({page_ph}) AND run_id IN ({run_ph}) "
                    "AND cluster_id IS NOT NULL AND reverted_by IS NULL "
                    "ORDER BY id"
                )
                params: list[int] = [*page_chunk, *run_chunk]
            else:
                query = (
                    "SELECT run_id, page_id, cluster_id, after_json "
                    "FROM consensus_decisions "
                    f"WHERE page_id IN ({page_ph}) "
                    "AND cluster_id IS NOT NULL AND reverted_by IS NULL "
                    "ORDER BY id"
                )
                params = page_chunk
            rows = conn.execute(query, params).fetchall()
            for row in rows:
                key = (int(row["run_id"]), int(row["page_id"]))
                if key not in pair_set:
                    continue
                out.setdefault(key, []).append(
                    {
                        "cluster_id": int(row["cluster_id"]),
                        "reverted_by": None,
                        "after": json.loads(row["after_json"] or "null"),
                    }
                )
    return out
