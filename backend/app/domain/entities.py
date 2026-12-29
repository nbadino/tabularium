"""Entity layer: pure normalization, candidate suggestion, mention grouping, and resolution.

Pure domain module: values in, values out. No SQL, no HTTP, no I/O.
Transcriptions are never modified. Ambiguous or unconfirmed mentions are never auto-confirmed:
``resolve_cell_entity`` returns ``(None, None)`` unless an explicit ``"confirmed"`` link exists
pointing to an existing entity (R5).
"""

from __future__ import annotations

import unicodedata
from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from typing import Any

from rapidfuzz import fuzz

ENTITY_KINDS = ("place", "person", "vessel", "organization", "commodity", "other")
AUTHORITIES = ("wikidata", "geonames", "viaf", "custom")
MENTION_DECISION_STATUSES = ("confirmed", "rejected")
SUGGEST_MIN_SCORE = 82.0


def normalize_mention(text: str) -> str:
    """Fold accents (NFKD), collapse whitespace, trim outer punctuation, and casefold."""
    if not text:
        return ""
    decomposed = unicodedata.normalize("NFKD", text)
    without_marks = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    collapsed = " ".join(without_marks.replace("\xa0", " ").split())
    start = 0
    end = len(collapsed)
    while start < end and (
        collapsed[start].isspace() or unicodedata.category(collapsed[start]).startswith("P")
    ):
        start += 1
    while end > start and (
        collapsed[end - 1].isspace() or unicodedata.category(collapsed[end - 1]).startswith("P")
    ):
        end -= 1
    return collapsed[start:end].casefold()


def entity_ref(entity: Mapping[str, Any]) -> str:
    """Return ``authority:external_id`` when ``external_id`` is set, else ``entity:<id>``."""
    external_id = str(entity.get("external_id") or "").strip()
    if external_id:
        authority = str(entity.get("authority") or "").strip().lower() or "custom"
        return f"{authority}:{external_id}"
    return f"entity:{entity['id']}"


def suggest_candidates(
    mention_norm: str,
    entities: Sequence[Mapping[str, Any]],
    limit: int = 3,
    *,
    kind: str | None = None,
) -> list[dict[str, Any]]:
    """Rank project entities matching ``mention_norm`` (exact = 1.0, fuzzy >= 0.82)."""
    query = normalize_mention(mention_norm)
    if not query or limit <= 0:
        return []
    scored: list[tuple[float, str, int, dict[str, Any]]] = []
    for entity in entities:
        if kind is not None and str(entity.get("kind") or "") != kind:
            continue
        canon = str(entity.get("canonical_name") or "")
        canon_norm = normalize_mention(canon)
        if not canon_norm:
            continue
        if canon_norm == query:
            score = 1.0
            exact = True
        else:
            ratio_score = float(fuzz.ratio(query, canon_norm))
            # Avoid partial-ratio false positives on 1-2 character mentions (e.g. "la" vs "malaga").
            if len(query) >= 3 and len(canon_norm) >= 3:
                raw_score = max(ratio_score, float(fuzz.WRatio(query, canon_norm)))
            else:
                raw_score = ratio_score
            if raw_score < SUGGEST_MIN_SCORE:
                continue
            score = round(min(1.0, raw_score / 100.0), 4)
            exact = False
        entity_id = int(entity["id"])
        scored.append(
            (
                score,
                canon_norm,
                entity_id,
                {
                    "entity_id": entity_id,
                    "canonical_name": canon,
                    "kind": str(entity.get("kind") or ""),
                    "entity_ref": entity_ref(entity),
                    "score": score,
                    "exact": exact,
                },
            )
        )
    scored.sort(key=lambda item: (-item[0], item[1], item[2]))
    return [item[3] for item in scored[:limit]]


def summarize_mentions(
    rows: Sequence[Mapping[str, Any]],
    columns: Sequence[str],
    entity_columns: Mapping[str, str],
    entities: Sequence[Mapping[str, Any]],
    links: Sequence[Mapping[str, Any]],
) -> list[dict[str, Any]]:
    """Group non-empty mentions per configured entity column, deduplicated by ``(block_id, r, c)``.

    Mentions are sorted most frequent first, then by normalized mention text and column name.
    Exact and fuzzy candidates never auto-confirm: only an explicit ``"confirmed"`` link pointing
    to an existing entity produces ``status="confirmed"``.
    """
    active_cols = [
        (idx, col, str(entity_columns[col]))
        for idx, col in enumerate(columns)
        if col in entity_columns
    ]
    if not active_cols:
        return []

    entities_by_id: dict[int, Mapping[str, Any]] = {int(e["id"]): e for e in entities}
    links_by_key: dict[tuple[str, str], Mapping[str, Any]] = {
        (str(link["column_name"]), str(link["mention_norm"])): link for link in links
    }

    counts: Counter[tuple[str, str]] = Counter()
    raw_forms: dict[tuple[str, str], Counter[str]] = defaultdict(Counter)
    col_kinds: dict[str, str] = {col: kind for _, col, kind in active_cols}
    seen_coords: set[tuple[int, int, int]] = set()

    for row in rows:
        cells = row.get("cells") or ()
        coords = row.get("coords")
        raw_block_id = row.get("block_id")
        block_id = int(raw_block_id) if raw_block_id is not None else None
        table_row = int(row.get("table_row") or 1)
        for idx, col, _kind in active_cols:
            if idx >= len(cells):
                continue
            raw_text = str(cells[idx] or "").strip()
            if not raw_text:
                continue
            norm = normalize_mention(raw_text)
            if not norm:
                continue
            if block_id is not None:
                if coords is not None and idx < len(coords):
                    r, c = int(coords[idx][0]), int(coords[idx][1])
                else:
                    r, c = table_row - 1, idx
                coord_key = (block_id, r, c)
                if coord_key in seen_coords:
                    continue
                seen_coords.add(coord_key)
            key = (col, norm)
            counts[key] += 1
            raw_forms[key][raw_text] += 1

    out: list[dict[str, Any]] = []
    for (col, norm), count in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0][1], kv[0][0])):
        kind = col_kinds[col]
        best_raw = min(raw_forms[(col, norm)].items(), key=lambda item: (-item[1], item[0]))[0]
        candidates = suggest_candidates(norm, entities, limit=3, kind=kind)
        link = links_by_key.get((col, norm))
        link_status = str(link.get("status") or "") if link is not None else ""
        raw_eid = link.get("entity_id") if link is not None else None
        linked_entity = entities_by_id.get(int(raw_eid)) if raw_eid is not None else None

        if link_status == "confirmed" and linked_entity is not None:
            status = "confirmed"
            resolved_id: int | None = int(linked_entity["id"])
            resolved_name: str | None = str(linked_entity["canonical_name"])
            resolved_ref: str | None = entity_ref(linked_entity)
        elif link_status == "rejected":
            status = "rejected"
            resolved_id = None
            resolved_name = None
            resolved_ref = None
        else:
            status = "suggested" if candidates else "unresolved"
            resolved_id = None
            resolved_name = None
            resolved_ref = None

        out.append(
            {
                "column_name": col,
                "kind": kind,
                "mention_norm": norm,
                "mention_raw": best_raw,
                "count": count,
                "status": status,
                "entity_id": resolved_id,
                "canonical_name": resolved_name,
                "entity_ref": resolved_ref,
                "candidates": candidates,
            }
        )
    return out


def resolve_cell_entity(
    text: str | None,
    column_name: str,
    confirmed_links: Mapping[tuple[str, str], int | Mapping[str, Any]],
    entities_by_id: Mapping[int, Mapping[str, Any]],
) -> tuple[str | None, str | None]:
    """Return ``(canonical_name, entity_ref)`` only when explicitly confirmed; else ``(None, None)``."""
    if not text:
        return None, None
    norm = normalize_mention(text)
    if not norm:
        return None, None
    entry = confirmed_links.get((column_name, norm))
    if entry is None:
        return None, None
    if isinstance(entry, Mapping):
        if str(entry.get("status") or "") != "confirmed" or entry.get("entity_id") is None:
            return None, None
        entity_id = int(entry["entity_id"])
    else:
        entity_id = int(entry)
    entity = entities_by_id.get(entity_id)
    if entity is None:
        return None, None
    return str(entity["canonical_name"]), entity_ref(entity)
