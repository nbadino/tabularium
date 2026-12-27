"""Full-text search in a project: index what changed, look up, cut the passages to show."""

from __future__ import annotations

from typing import Any

from ..adapters import search as index
from ..domain import search_text


def search(project_id: int, query: str, *, fuzzy: bool, limit: int, offset: int) -> dict[str, Any]:
    index.refresh()
    terms = search_text.parse_query(query, index.similar_words if fuzzy else None)
    if not terms:
        return {"items": [], "blocks": 0, "pages": 0}
    rows, blocks, pages = index.find(
        project_id, search_text.expression(terms), limit=limit, offset=offset
    )
    items = []
    for row in rows:
        grid = row.pop("grid")
        found, count = search_text.passages(row.pop("content"), grid, terms)
        points = row.pop("points")
        box = None
        if points:
            xs, ys = [float(p[0]) for p in points], [float(p[1]) for p in points]
            box = [min(xs), min(ys), max(xs), max(ys)]
        items.append(
            {
                **row,
                "draft": bool(row.pop("prefill_source")) and not row["confirmed"],
                "passages": [
                    {**p, "box": search_text.row_box(box, grid, p["row"]) if box else None}
                    for p in found
                ],
                "passage_count": count,
            }
        )
    return {"items": items, "blocks": blocks, "pages": pages}
