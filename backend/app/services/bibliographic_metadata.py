"""Project-level bibliographic metadata stored in `projects.settings_json`.

One owner for the schema shape, IIIF/METS extraction mapping, and non-destructive merge rules.
"""

from __future__ import annotations

import json
import re
from typing import Any

from ..adapters import projects as projectstore
from ..schemas import MetadataPair, ProjectMetadataIn, ProjectMetadataOut

SETTINGS_KEY = "bibliographic_metadata"

STANDARD_FIELDS: tuple[str, ...] = (
    "author",
    "date",
    "language",
    "script",
    "read_direction",
    "repository",
    "shelfmark",
    "rights",
    "attribution",
    "description",
)

_VALID_READ_DIRECTIONS = {"", "ltr", "rtl", "ttb"}

_IIIF_LABEL_MAP: dict[str, str] = {
    "author": "author",
    "authors": "author",
    "creator": "author",
    "creators": "author",
    "auteur": "author",
    "autore": "author",
    "date": "date",
    "date of publication": "date",
    "publication date": "date",
    "year": "date",
    "date d'édition": "date",
    "data": "date",
    "language": "language",
    "languages": "language",
    "langue": "language",
    "lingua": "language",
    "script": "script",
    "main script": "script",
    "writing": "script",
    "écriture": "script",
    "scrittura": "script",
    "read direction": "read_direction",
    "reading direction": "read_direction",
    "viewing direction": "read_direction",
    "direction": "read_direction",
    "repository": "repository",
    "institution": "repository",
    "holding institution": "repository",
    "source": "repository",
    "conservation": "repository",
    "conservazione": "repository",
    "provider": "repository",
    "publisher": "repository",
    "shelfmark": "shelfmark",
    "call number": "shelfmark",
    "cote": "shelfmark",
    "segnatura": "shelfmark",
    "identifier": "shelfmark",
    "catalogue number": "shelfmark",
    "rights": "rights",
    "license": "rights",
    "licence": "rights",
    "droits": "rights",
    "diritti": "rights",
    "attribution": "attribution",
    "credit": "attribution",
    "description": "description",
    "summary": "description",
    "abstract": "description",
}


def normalize_read_direction(value: str) -> str:
    """Normalize a read direction label or code into `ltr`, `rtl`, `ttb`, or `""`."""
    cleaned = re.sub(r"[\s_\-]+", " ", (value or "").strip().lower())
    if cleaned in ("ltr", "left to right", "left-to-right"):
        return "ltr"
    if cleaned in ("rtl", "right to left", "right-to-left"):
        return "rtl"
    if cleaned in ("ttb", "top to bottom", "top-to-bottom"):
        return "ttb"
    return ""


def _clean_text(value: Any, *, max_len: int) -> str:
    if value is None:
        return ""
    return str(value).strip()[:max_len]


def _clean_custom(raw: Any) -> list[dict[str, str]]:
    if not isinstance(raw, list):
        return []
    pairs: list[dict[str, str]] = []
    for item in raw:
        if isinstance(item, MetadataPair):
            key = item.key.strip()[:200]
            val = item.value.strip()[:2000]
        elif isinstance(item, dict):
            key = _clean_text(item.get("key"), max_len=200)
            val = _clean_text(item.get("value"), max_len=2000)
        elif isinstance(item, (list, tuple)) and len(item) == 2:
            key = _clean_text(item[0], max_len=200)
            val = _clean_text(item[1], max_len=2000)
        else:
            continue
        if key:
            pairs.append({"key": key, "value": val})
        if len(pairs) >= 200:
            break
    return pairs


def load_metadata(settings: dict[str, Any] | None) -> ProjectMetadataOut:
    """Load and normalize bibliographic metadata from a decoded `settings_json` dict."""
    raw = (settings or {}).get(SETTINGS_KEY)
    if not isinstance(raw, dict):
        return ProjectMetadataOut()
    read_dir = normalize_read_direction(_clean_text(raw.get("read_direction"), max_len=50))
    return ProjectMetadataOut(
        author=_clean_text(raw.get("author"), max_len=500),
        date=_clean_text(raw.get("date"), max_len=200),
        language=_clean_text(raw.get("language"), max_len=200),
        script=_clean_text(raw.get("script"), max_len=200),
        read_direction=read_dir if read_dir in _VALID_READ_DIRECTIONS else "",  # type: ignore[arg-type]
        repository=_clean_text(raw.get("repository"), max_len=500),
        shelfmark=_clean_text(raw.get("shelfmark"), max_len=300),
        rights=_clean_text(raw.get("rights"), max_len=500),
        attribution=_clean_text(raw.get("attribution"), max_len=500),
        description=_clean_text(raw.get("description"), max_len=4000),
        custom=[MetadataPair(**pair) for pair in _clean_custom(raw.get("custom"))],
    )


def load_metadata_from_project_row(project: dict[str, Any] | None) -> dict[str, Any]:
    """Decode `projects.settings_json` from a project row and return a normalized metadata dict."""
    if not project:
        return ProjectMetadataOut().model_dump()
    raw_settings = project.get("settings_json")
    if isinstance(raw_settings, str):
        try:
            settings = json.loads(raw_settings or "{}")
        except (TypeError, ValueError):
            settings = {}
    elif isinstance(raw_settings, dict):
        settings = raw_settings
    else:
        settings = {}
    return load_metadata(settings if isinstance(settings, dict) else {}).model_dump()


def save_metadata(settings: dict[str, Any], payload: ProjectMetadataIn) -> ProjectMetadataOut:
    """Clean and persist bibliographic metadata into `settings` in place."""
    cleaned = ProjectMetadataOut(
        author=payload.author.strip()[:500],
        date=payload.date.strip()[:200],
        language=payload.language.strip()[:200],
        script=payload.script.strip()[:200],
        read_direction=payload.read_direction,
        repository=payload.repository.strip()[:500],
        shelfmark=payload.shelfmark.strip()[:300],
        rights=payload.rights.strip()[:500],
        attribution=payload.attribution.strip()[:500],
        description=payload.description.strip()[:4000],
        custom=[MetadataPair(**pair) for pair in _clean_custom(payload.custom)],
    )
    settings[SETTINGS_KEY] = cleaned.model_dump()
    return cleaned


def has_metadata(metadata: dict[str, Any] | None) -> bool:
    """Return True if any standard field or custom key-value pair is non-empty."""
    if not isinstance(metadata, dict):
        return False
    for key in STANDARD_FIELDS:
        if str(metadata.get(key) or "").strip():
            return True
    for pair in metadata.get("custom") or []:
        if isinstance(pair, dict) and (
            str(pair.get("key") or "").strip() or str(pair.get("value") or "").strip()
        ):
            return True
    return False


def merge_into_settings(
    settings: dict[str, Any],
    *,
    fields: dict[str, str] | None = None,
    custom: list[tuple[str, str]] | None = None,
) -> bool:
    """Populate empty standard fields and append non-duplicate custom pairs in place.

    Never overwrites existing non-empty user-entered standard fields.
    Returns True if `settings` was modified.
    """
    current = load_metadata(settings).model_dump()
    changed = False

    for field_name, raw_val in (fields or {}).items():
        if field_name not in STANDARD_FIELDS:
            continue
        incoming = str(raw_val or "").strip()
        if field_name == "read_direction":
            incoming = normalize_read_direction(incoming)
        if not incoming:
            continue
        if not str(current.get(field_name) or "").strip():
            current[field_name] = incoming
            changed = True

    existing_pairs: list[dict[str, str]] = list(current.get("custom") or [])
    seen = {
        (p["key"].strip().casefold(), p["value"].strip().casefold())
        for p in existing_pairs
        if isinstance(p, dict)
    }
    for raw_key, raw_val in custom or []:
        key = str(raw_key or "").strip()[:200]
        val = str(raw_val or "").strip()[:2000]
        if not key or not val:
            continue
        sig = (key.casefold(), val.casefold())
        if sig in seen or len(existing_pairs) >= 200:
            continue
        seen.add(sig)
        existing_pairs.append({"key": key, "value": val})
        changed = True

    if changed:
        current["custom"] = existing_pairs
        settings[SETTINGS_KEY] = load_metadata({SETTINGS_KEY: current}).model_dump()
    return changed


def merge_project_metadata(
    project_id: int,
    *,
    fields: dict[str, str] | None = None,
    custom: list[tuple[str, str]] | None = None,
) -> bool:
    """Atomically merge extracted metadata into a project's `settings_json`."""
    if not fields and not custom:
        return False
    with projectstore.editing_settings(project_id) as settings:
        if settings is None:
            return False
        return merge_into_settings(settings, fields=fields, custom=custom)


def map_iiif_metadata(
    *,
    rights: str = "",
    attribution: str = "",
    metadata: tuple[tuple[str, str], ...] | list[tuple[str, str]] = (),
) -> tuple[dict[str, str], list[tuple[str, str]]]:
    """Map IIIF manifest top-level fields and metadata pairs into standard fields and custom pairs."""
    fields: dict[str, str] = {}
    custom: list[tuple[str, str]] = []

    if rights.strip():
        fields["rights"] = rights.strip()
    if attribution.strip():
        fields["attribution"] = attribution.strip()

    for label, value in metadata:
        clean_label = label.strip()
        clean_value = value.strip()
        if not clean_label or not clean_value:
            continue
        norm_label = re.sub(r"[:\s]+$", "", clean_label.casefold())
        target = _IIIF_LABEL_MAP.get(norm_label)
        if target == "read_direction":
            normalized = normalize_read_direction(clean_value)
            if normalized and target not in fields:
                fields[target] = normalized
            else:
                custom.append((clean_label, clean_value))
        elif target and target not in fields:
            fields[target] = clean_value
        else:
            custom.append((clean_label, clean_value))

    return fields, custom


def merge_from_iiif(project_id: int, manifest: Any) -> bool:
    """Extract metadata from a parsed `iiif.Manifest` and merge into the project."""
    fields, custom = map_iiif_metadata(
        rights=getattr(manifest, "rights", "") or "",
        attribution=getattr(manifest, "attribution", "") or "",
        metadata=getattr(manifest, "metadata", ()) or (),
    )
    return merge_project_metadata(project_id, fields=fields, custom=custom)
