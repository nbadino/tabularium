"""Reproducible statistics of the imported corpus."""
from __future__ import annotations

from collections import Counter

from ..adapters import pages as pagestore


def corpus_map(project_id: int) -> dict:
    rows = pagestore.all_for_project(project_id)
    years = Counter((str(r["issue_date"] or "")[:4] or "unknown") for r in rows)
    page_types = Counter(str(r["page_type"] or "unclassified") for r in rows)
    statuses = Counter(str(r["status"] or "new") for r in rows)
    # Pages of the same PDF are distinct, so they must not be taken for duplicates: the source
    # counts only for images without a page index.
    sources = Counter(str(r["abs_path"]) for r in rows if r["source_kind"] == "image")
    exact_duplicates = sum(max(0, count - 1) for count in sources.values())
    dimensions = Counter(f"{r['width']}x{r['height']}" for r in rows)
    # Multi-page PDFs and scans with the same source stay distinct, but the metric shows at once
    # repeated imports of the same file.
    return {
        "project_id": project_id,
        "pages": len(rows),
        "by_year": dict(sorted(years.items())),
        "by_page_type": dict(page_types),
        "by_status": dict(statuses),
        "by_source": dict(sources),
        "by_dimensions": dict(dimensions),
        "exact_duplicate_pages": exact_duplicates,
        "warnings": (["alcune pagine non hanno anno/data"] if years.get("unknown") else []),
    }
