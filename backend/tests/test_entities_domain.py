"""Unit tests for the pure entity layer domain module (`app/domain/entities.py`)."""

from __future__ import annotations

from app.domain import entities as domain


def test_normalize_mention_folds_accents_whitespace_punctuation_and_case() -> None:
    assert domain.normalize_mention("  «Gênes».\n") == "genes"
    assert domain.normalize_mention("Le   Havre, ") == "le havre"
    assert domain.normalize_mention("St. John's.") == "st. john's"
    assert domain.normalize_mention("LIVORNO\xa0") == "livorno"
    assert domain.normalize_mention(" — ... ") == ""
    assert domain.normalize_mention("") == ""


def test_entity_ref_formats_external_or_local_fallback() -> None:
    assert domain.entity_ref({"id": 7, "authority": "Wikidata", "external_id": "Q1449"}) == (
        "wikidata:Q1449"
    )
    assert domain.entity_ref({"id": 8, "authority": None, "external_id": "PORT-1"}) == (
        "custom:PORT-1"
    )
    assert domain.entity_ref({"id": 9, "authority": "geonames", "external_id": "  "}) == (
        "entity:9"
    )
    assert domain.entity_ref({"id": 10}) == "entity:10"


def test_suggest_candidates_exact_fuzzy_kind_filter_and_short_guard() -> None:
    entities = [
        {
            "id": 1,
            "kind": "place",
            "canonical_name": "Genova",
            "authority": "wikidata",
            "external_id": "Q1449",
        },
        {
            "id": 2,
            "kind": "place",
            "canonical_name": "Genoa",
            "authority": "geonames",
            "external_id": "3176219",
        },
        {
            "id": 3,
            "kind": "place",
            "canonical_name": "Le Havre",
            "authority": "wikidata",
            "external_id": "Q42810",
        },
        {
            "id": 4,
            "kind": "place",
            "canonical_name": "Malaga",
            "authority": "wikidata",
            "external_id": "Q8851",
        },
        {
            "id": 5,
            "kind": "vessel",
            "canonical_name": "Genoa",
            "authority": None,
            "external_id": None,
        },
    ]

    exact = domain.suggest_candidates("genoa", entities, limit=3, kind="place")
    assert [c["entity_id"] for c in exact] == [2, 1]
    assert exact[0]["score"] == 1.0
    assert exact[0]["exact"] is True
    assert exact[1]["score"] >= 0.82
    assert exact[1]["exact"] is False

    # Short 2-char token must not trigger WRatio partial-ratio match on "Malaga".
    assert domain.suggest_candidates("la", entities, limit=3, kind="place") == []

    # Compound name match via WRatio when both sides have length >= 3.
    havre = domain.suggest_candidates("havre", entities, limit=3, kind="place")
    assert len(havre) == 1
    assert havre[0]["entity_id"] == 3
    assert havre[0]["score"] >= 0.82

    # Kind filter excludes place entities when asking for vessel.
    vessel = domain.suggest_candidates("genoa", entities, limit=3, kind="vessel")
    assert [c["entity_id"] for c in vessel] == [5]


def test_summarize_mentions_deduplicates_rowspan_and_never_auto_confirms() -> None:
    entities = [
        {
            "id": 1,
            "kind": "place",
            "canonical_name": "Genova",
            "authority": "wikidata",
            "external_id": "Q1449",
        },
        {
            "id": 2,
            "kind": "place",
            "canonical_name": "Marseille",
            "authority": "wikidata",
            "external_id": "Q23482",
        },
        {
            "id": 3,
            "kind": "place",
            "canonical_name": "Livorno",
            "authority": "wikidata",
            "external_id": "Q6761",
        },
    ]
    rows = [
        # Physical cell (10, 1, 0) repeated by rowspan across rows 1 and 2 must count once.
        {"block_id": 10, "table_row": 1, "coords": [(1, 0), (1, 1)], "cells": ["Genoa", "10"]},
        {"block_id": 10, "table_row": 2, "coords": [(1, 0), (2, 1)], "cells": ["Genoa", "20"]},
        {"block_id": 10, "table_row": 3, "coords": [(3, 0), (3, 1)], "cells": ["genoa.", "30"]},
        # Exact canonical name match without an explicit link must stay "suggested", NEVER "confirmed".
        {"block_id": 10, "table_row": 4, "coords": [(4, 0), (4, 1)], "cells": ["Marseille", "40"]},
        {"block_id": 10, "table_row": 5, "coords": [(5, 0), (5, 1)], "cells": ["Marseille", "50"]},
        {"block_id": 10, "table_row": 6, "coords": [(6, 0), (6, 1)], "cells": ["Livorno", "60"]},
        {"block_id": 10, "table_row": 7, "coords": [(7, 0), (7, 1)], "cells": ["Unknownia", "70"]},
        # Confirmed link whose entity was deleted (entity_id=None) must fall back cleanly.
        {"block_id": 10, "table_row": 8, "coords": [(8, 0), (8, 1)], "cells": ["Zanzibar", "80"]},
        # Empty / punctuation-only cells ignored.
        {"block_id": 10, "table_row": 9, "coords": [(9, 0), (9, 1)], "cells": ["---", "90"]},
    ]
    links = [
        {"column_name": "Port", "mention_norm": "genoa", "status": "confirmed", "entity_id": 1},
        {"column_name": "Port", "mention_norm": "livorno", "status": "rejected", "entity_id": None},
        {
            "column_name": "Port",
            "mention_norm": "zanzibar",
            "status": "confirmed",
            "entity_id": None,
        },
    ]

    summary = domain.summarize_mentions(rows, ["Port", "Tons"], {"Port": "place"}, entities, links)
    by_norm = {item["mention_norm"]: item for item in summary}

    # Sorted most frequent first (count 2 before count 1).
    assert [item["mention_norm"] for item in summary[:2]] == ["genoa", "marseille"]
    assert by_norm["genoa"]["count"] == 2
    assert by_norm["genoa"]["status"] == "confirmed"
    assert by_norm["genoa"]["canonical_name"] == "Genova"
    assert by_norm["genoa"]["entity_ref"] == "wikidata:Q1449"

    # Exact match is ONLY "suggested", never auto-confirmed (R5).
    assert by_norm["marseille"]["status"] == "suggested"
    assert by_norm["marseille"]["entity_id"] is None
    assert by_norm["marseille"]["candidates"][0]["score"] == 1.0

    assert by_norm["livorno"]["status"] == "rejected"
    assert by_norm["livorno"]["entity_id"] is None

    assert by_norm["unknownia"]["status"] == "unresolved"
    assert by_norm["unknownia"]["candidates"] == []

    # Dangling deleted entity link falls back to unresolved (no stale name/id).
    assert by_norm["zanzibar"]["status"] == "unresolved"
    assert by_norm["zanzibar"]["entity_id"] is None
    assert "---" not in by_norm


def test_resolve_cell_entity_returns_values_only_for_confirmed_existing_entity() -> None:
    entities_by_id = {
        1: {
            "id": 1,
            "kind": "place",
            "canonical_name": "Genova",
            "authority": "wikidata",
            "external_id": "Q1449",
        },
    }
    confirmed_links = {
        ("Port", "genoa"): {"status": "confirmed", "entity_id": 1},
        ("Port", "livorno"): {"status": "rejected", "entity_id": None},
        ("Port", "deleted"): {"status": "confirmed", "entity_id": 999},
        ("Port", "marseille"): {"status": "suggested", "entity_id": 1},
    }

    assert domain.resolve_cell_entity("Genoa.", "Port", confirmed_links, entities_by_id) == (
        "Genova",
        "wikidata:Q1449",
    )
    assert domain.resolve_cell_entity("Genoa", "Ship", confirmed_links, entities_by_id) == (
        None,
        None,
    )
    assert domain.resolve_cell_entity("Livorno", "Port", confirmed_links, entities_by_id) == (
        None,
        None,
    )
    assert domain.resolve_cell_entity("Deleted", "Port", confirmed_links, entities_by_id) == (
        None,
        None,
    )
    assert domain.resolve_cell_entity("Marseille", "Port", confirmed_links, entities_by_id) == (
        None,
        None,
    )
    assert domain.resolve_cell_entity("---", "Port", confirmed_links, entities_by_id) == (
        None,
        None,
    )
