"""The pages left to review, the most doubtful first.

A doubt is something the software noticed and a person has to look at: a sum that does not add
up, or a place where two models read something different. Their number orders the queue; between
equals the numbers come first, because a wrong digit is the error a reader does not see.

A page no model comparison covers and whose tables have no sums has no doubts because nothing
was checked. It is not a page without errors: it comes after the doubtful pages and before those
that passed the checks.
"""

from __future__ import annotations

from typing import Any

from ..adapters import assignment as workstore
from ..adapters import pages as pagestore
from . import consensus, risk_control

DONE = {"approved", "exported"}
_AGREED = {"digits": 0, "text": 0, "missing": 0}


def _matches_doubt(item: dict[str, Any], doubt_kind: str) -> bool:
    if doubt_kind == "sums_failed":
        return item["sums_failed"] > 0
    if doubt_kind == "digits":
        return item["digits"] > 0
    if doubt_kind == "text":
        return item["text"] > 0
    if doubt_kind == "missing":
        return item["missing"] > 0
    if doubt_kind == "any":
        return item["doubts"] > 0
    if doubt_kind == "none":
        return item["doubts"] == 0
    return True


def build(
    project_id: int,
    sums: dict[int, Any],
    *,
    assignee_id: int | None = None,
    reviewer_id: int | None = None,
    work_state: str | None = None,
    collection: str | None = None,
    doubt_kind: str | None = None,
    unassigned_only: bool = False,
    sort: str = "doubts",
) -> dict[str, Any]:
    """`sums`: per page, the sums found in its tables (`checks`) and how many fail (`failed`)."""
    if sort not in ("doubts", "risk"):
        raise ValueError(f"Unsupported review queue sort: {sort}")
    pages, _ = pagestore.list_for_project(project_id)
    open_pages = [page for page in pages if page["status"] not in DONE]
    disagreements, pending = consensus.open_disagreements(project_id)
    work_by_page = {row["page_id"]: row for row in workstore.work_rows(project_id)}
    scored = risk_control.score_pages(project_id, sums=sums, include_done=False)["pages"]
    collection_id_filter = (
        int(collection) if collection is not None and collection != "none" else None
    )
    items = []
    for page in open_pages:
        if not page["blocks"]:
            continue
        compared = page["id"] in disagreements
        # Once a person verified every block, what the models disagreed on has been looked at.
        found = disagreements.get(page["id"], _AGREED) if page["drafts"] else _AGREED
        checks = sums.get(page["id"])
        failed = checks.failed if checks else 0
        work = work_by_page.get(page["id"])
        risk_info = scored.get(page["id"])
        item = {
            "page_id": page["id"],
            **{key: page[key] for key in ("rel_path", "pdf_page", "page_no", "status", "drafts")},
            **found,
            "doubts": failed + sum(found.values()),
            "sums_failed": failed,
            "sums_checked": checks.checks if checks else 0,
            "compared": compared,
            "checked": compared or checks is not None,
            "collection_id": page.get("collection_id"),
            "assignee_id": work["assignee_id"] if work else None,
            "assignee_name": work["assignee_name"] if work else None,
            "reviewer_id": work["reviewer_id"] if work else None,
            "reviewer_name": work["reviewer_name"] if work else None,
            "work_state": work["state"] if work else "annotation",
            "work_version": work["version"] if work else 0,
            "risk_score": float(risk_info["risk_score"]) if risk_info is not None else 0.55,
            "risk_tier": str(risk_info["risk_tier"]) if risk_info is not None else "uncalibrated",
        }
        if collection == "none" and item["collection_id"] is not None:
            continue
        if collection_id_filter is not None and item["collection_id"] != collection_id_filter:
            continue
        if unassigned_only and (item["assignee_id"] is not None or item["reviewer_id"] is not None):
            continue
        if assignee_id is not None and item["assignee_id"] != assignee_id:
            continue
        if reviewer_id is not None and item["reviewer_id"] != reviewer_id:
            continue
        if work_state is not None and item["work_state"] != work_state:
            continue
        if doubt_kind is not None and not _matches_doubt(item, doubt_kind):
            continue
        items.append(item)
    # The sort is stable: equal pages stay in the order of the archive.
    if sort == "risk":
        items.sort(
            key=lambda item: (
                -item["risk_score"],
                -item["doubts"],
                -(item["sums_failed"] + item["digits"]),
                item["checked"],
                -item["drafts"],
            )
        )
    else:
        items.sort(
            key=lambda item: (
                -item["doubts"],
                -(item["sums_failed"] + item["digits"]),
                item["checked"],
                -item["drafts"],
            )
        )
    return {
        "items": items,
        "unread": sum(not page["blocks"] for page in open_pages),
        # Pages whose comparison is still to be computed: they move up on a later call.
        "comparing": sum(page["id"] in pending for page in open_pages),
        "done": len(pages) - len(open_pages),
    }
