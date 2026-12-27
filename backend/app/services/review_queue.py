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

from ..adapters import pages as pagestore
from . import consensus

DONE = {"approved", "exported"}
_AGREED = {"digits": 0, "text": 0, "missing": 0}


def build(project_id: int, sums: dict[int, Any]) -> dict[str, Any]:
    """`sums`: per page, the sums found in its tables (`checks`) and how many fail (`failed`)."""
    pages, _ = pagestore.list_for_project(project_id)
    open_pages = [page for page in pages if page["status"] not in DONE]
    disagreements, pending = consensus.open_disagreements(project_id)
    items = []
    for page in open_pages:
        if not page["blocks"]:
            continue
        compared = page["id"] in disagreements
        # Once a person verified every block, what the models disagreed on has been looked at.
        found = disagreements.get(page["id"], _AGREED) if page["drafts"] else _AGREED
        checks = sums.get(page["id"])
        failed = checks.failed if checks else 0
        items.append(
            {
                "page_id": page["id"],
                **{
                    key: page[key]
                    for key in ("rel_path", "pdf_page", "page_no", "status", "drafts")
                },
                **found,
                "doubts": failed + sum(found.values()),
                "sums_failed": failed,
                "sums_checked": checks.checks if checks else 0,
                "compared": compared,
                "checked": compared or checks is not None,
            }
        )
    # The sort is stable: equal pages stay in the order of the archive.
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
