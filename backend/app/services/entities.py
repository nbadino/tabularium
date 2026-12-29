"""Entity Layer service: project entity registry, column mapping, mention review, and resolution."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from ..adapters import entities as entitystore
from ..adapters import projects as projectstore
from ..domain import entities as domain
from ..errors import AppError

_ENTITY_KINDS = frozenset(domain.ENTITY_KINDS)
_AUTHORITIES = frozenset(domain.AUTHORITIES)


def _require_project(project_id: int) -> None:
    if projectstore.get(project_id) is None:
        raise AppError(404, "project_not_found")


def _clean_optional_text(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip()
    return cleaned or None


def _validate_kind(kind: str) -> str:
    cleaned = kind.strip().lower()
    if cleaned not in _ENTITY_KINDS:
        raise AppError(400, "entity_invalid_kind", params={"kind": kind})
    return cleaned


def _validate_authority(authority: str | None) -> str | None:
    cleaned = _clean_optional_text(authority)
    if cleaned is None:
        return None
    lower = cleaned.lower()
    if lower not in _AUTHORITIES:
        raise AppError(400, "entity_invalid_authority", params={"authority": cleaned})
    return lower


def _validate_canonical_name(name: str) -> str:
    cleaned = " ".join(name.strip().split())
    if not cleaned:
        raise AppError(400, "entity_name_empty")
    return cleaned


def _serialize_entity(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": int(row["id"]),
        "project_id": int(row["project_id"]),
        "kind": str(row["kind"]),
        "canonical_name": str(row["canonical_name"]),
        "external_id": row.get("external_id"),
        "authority": row.get("authority"),
        "notes": row.get("notes"),
        "entity_ref": domain.entity_ref(row),
        "created_by": int(row["created_by"]) if row.get("created_by") is not None else None,
        "created_at": str(row["created_at"]),
    }


def load_project_entity_columns(project_id: int) -> dict[str, str]:
    """Load validated ``settings_json['entity_columns']`` mapping ``{column_name: kind}``."""
    raw = projectstore.settings_json(project_id).get("entity_columns")
    if not isinstance(raw, dict):
        return {}
    out: dict[str, str] = {}
    for col, kind in raw.items():
        if isinstance(col, str) and isinstance(kind, str) and kind in _ENTITY_KINDS:
            out[col] = kind
    return out


def entity_columns_for_series(project_id: int, columns: Sequence[str]) -> dict[str, str]:
    """Return configured entity columns restricted to ``columns``."""
    all_cols = load_project_entity_columns(project_id)
    return {col: all_cols[col] for col in columns if col in all_cols}


def load_resolution_context(
    project_id: int,
) -> tuple[dict[tuple[str, str], dict[str, Any]], dict[int, dict[str, Any]]]:
    """Load ``(confirmed_links, entities_by_id)`` for fast row-level resolution."""
    entities = entitystore.list_entities(project_id)
    entities_by_id = {int(e["id"]): e for e in entities}
    confirmed_links: dict[tuple[str, str], dict[str, Any]] = {}
    for link in entitystore.list_mentions(project_id):
        if (
            link.get("status") == "confirmed"
            and link.get("entity_id") is not None
            and int(link["entity_id"]) in entities_by_id
        ):
            confirmed_links[(str(link["column_name"]), str(link["mention_norm"]))] = link
    return confirmed_links, entities_by_id


def resolve_row_entities(
    cells: Sequence[str],
    columns: Sequence[str],
    active_entity_columns: Mapping[str, str],
    confirmed_links: Mapping[tuple[str, str], Mapping[str, Any]],
    entities_by_id: Mapping[int, Mapping[str, Any]],
) -> tuple[list[str], list[str]]:
    """Return ``(entity_names, entity_ids)`` aligned to ``columns`` (``""`` where unconfirmed)."""
    names: list[str] = []
    refs: list[str] = []
    for idx, col in enumerate(columns):
        if col not in active_entity_columns:
            names.append("")
            refs.append("")
            continue
        text = cells[idx] if idx < len(cells) else ""
        canon, ref = domain.resolve_cell_entity(text, col, confirmed_links, entities_by_id)
        names.append(canon or "")
        refs.append(ref or "")
    return names, refs


def resolve_series_columns(
    project_id: int,
    columns: Sequence[str],
) -> tuple[dict[str, str], dict[tuple[str, str], dict[str, Any]], dict[int, dict[str, Any]]]:
    """Load active entity columns plus resolution lookup maps (empty when none configured)."""
    active = entity_columns_for_series(project_id, columns)
    if not active:
        return {}, {}, {}
    confirmed_links, entities_by_id = load_resolution_context(project_id)
    return active, confirmed_links, entities_by_id


def list_entities(project_id: int, *, kind: str | None = None) -> dict[str, Any]:
    _require_project(project_id)
    validated_kind = _validate_kind(kind) if kind is not None and kind.strip() else None
    rows = entitystore.list_entities(project_id, kind=validated_kind)
    return {"items": [_serialize_entity(row) for row in rows]}


def create_entity(
    project_id: int,
    *,
    kind: str,
    canonical_name: str,
    external_id: str | None = None,
    authority: str | None = None,
    notes: str | None = None,
    user_id: int | None = None,
) -> dict[str, Any]:
    _require_project(project_id)
    validated_kind = _validate_kind(kind)
    validated_name = _validate_canonical_name(canonical_name)
    cleaned_ext = _clean_optional_text(external_id)
    validated_auth = _validate_authority(authority)
    cleaned_notes = _clean_optional_text(notes)
    row = entitystore.create_entity(
        project_id,
        kind=validated_kind,
        canonical_name=validated_name,
        external_id=cleaned_ext,
        authority=validated_auth,
        notes=cleaned_notes,
        created_by=user_id,
    )
    return _serialize_entity(row)


def update_entity(
    project_id: int,
    entity_id: int,
    payload: Mapping[str, Any],
) -> dict[str, Any]:
    _require_project(project_id)
    if entitystore.get_entity(project_id, entity_id) is None:
        raise AppError(404, "entity_not_found")
    updates: dict[str, Any] = {}
    if "kind" in payload:
        if payload["kind"] is None:
            raise AppError(400, "entity_invalid_kind", params={"kind": ""})
        updates["kind"] = _validate_kind(str(payload["kind"]))
    if "canonical_name" in payload:
        if payload["canonical_name"] is None:
            raise AppError(400, "entity_name_empty")
        updates["canonical_name"] = _validate_canonical_name(str(payload["canonical_name"]))
    if "external_id" in payload:
        updates["external_id"] = _clean_optional_text(
            str(payload["external_id"]) if payload["external_id"] is not None else None
        )
    if "authority" in payload:
        updates["authority"] = _validate_authority(
            str(payload["authority"]) if payload["authority"] is not None else None
        )
    if "notes" in payload:
        updates["notes"] = _clean_optional_text(
            str(payload["notes"]) if payload["notes"] is not None else None
        )
    row = entitystore.update_entity(project_id, entity_id, updates)
    if row is None:
        raise AppError(404, "entity_not_found")
    return _serialize_entity(row)


def delete_entity(project_id: int, entity_id: int) -> dict[str, Any]:
    _require_project(project_id)
    deleted = entitystore.delete_entity(project_id, entity_id)
    if not deleted:
        raise AppError(404, "entity_not_found")
    return {"deleted": True, "id": entity_id}


def get_series_entities(
    project_id: int,
    series_id: str,
    *,
    continuations: bool = True,
    verified_only: bool = False,
) -> dict[str, Any]:
    """Return entity column settings, project entities, and grouped mentions for a series."""
    from . import table_series, value_layer

    columns, selected, cont_ids = table_series.select_series(
        project_id, series_id, continuations=continuations, verified_only=verified_only
    )
    active_cols = entity_columns_for_series(project_id, columns)
    raw_entities = entitystore.list_entities(project_id)
    serialized_entities = [_serialize_entity(e) for e in raw_entities]

    mentions: list[dict[str, Any]] = []
    if active_cols:
        rows, _ = value_layer.evaluate_series_rows(columns, {}, selected, continuation_ids=cont_ids)
        links = entitystore.list_mentions(project_id)
        mentions = domain.summarize_mentions(rows, columns, active_cols, raw_entities, links)

    confirmed_count = sum(1 for m in mentions if m["status"] == "confirmed")
    pending_count = sum(1 for m in mentions if m["status"] in ("suggested", "unresolved"))
    return {
        "series_id": series_id,
        "columns": columns,
        "entity_columns": active_cols,
        "entities": serialized_entities,
        "mentions": mentions,
        "confirmed_count": confirmed_count,
        "pending_count": pending_count,
    }


def save_series_entity_columns(
    project_id: int,
    series_id: str,
    columns_payload: Mapping[str, str],
    *,
    continuations: bool = True,
    verified_only: bool = False,
) -> dict[str, Any]:
    """Validate and save ``settings_json['entity_columns']`` entries for ``series_id``."""
    from . import table_series

    columns, _, _ = table_series.select_series(
        project_id, series_id, continuations=continuations, verified_only=verified_only
    )
    col_set = set(columns)
    validated: dict[str, str] = {}
    for col, raw_kind in columns_payload.items():
        if col not in col_set:
            continue
        cleaned = raw_kind.strip().lower()
        if not cleaned or cleaned == "none":
            continue
        validated[col] = _validate_kind(cleaned)

    with projectstore.editing_settings(project_id) as settings:
        if settings is None:
            raise AppError(404, "project_not_found")
        existing = settings.get("entity_columns")
        merged: dict[str, str] = (
            {
                k: v
                for k, v in existing.items()
                if isinstance(k, str) and isinstance(v, str) and v in _ENTITY_KINDS
            }
            if isinstance(existing, dict)
            else {}
        )
        for col in columns:
            merged.pop(col, None)
        merged.update(validated)
        if merged:
            settings["entity_columns"] = merged
        else:
            settings.pop("entity_columns", None)

    return get_series_entities(
        project_id,
        series_id,
        continuations=continuations,
        verified_only=verified_only,
    )


def decide_mention(
    project_id: int,
    series_id: str,
    *,
    column_name: str,
    mention_raw: str,
    action: str,
    entity_id: int | None,
    user_id: int | None,
    continuations: bool = True,
    verified_only: bool = False,
) -> dict[str, Any]:
    """Explicitly confirm, reject, or clear a mention link decision for a series column."""
    from . import table_series

    columns, _, _ = table_series.select_series(
        project_id, series_id, continuations=continuations, verified_only=verified_only
    )
    if column_name not in columns:
        raise AppError(400, "entity_invalid_column", params={"column": column_name})
    norm = domain.normalize_mention(mention_raw)
    if not norm:
        raise AppError(400, "entity_mention_empty")

    if action == "confirm":
        if entity_id is None:
            raise AppError(400, "entity_confirm_requires_entity")
        if entitystore.get_entity(project_id, entity_id) is None:
            raise AppError(404, "entity_not_found")
        entitystore.upsert_mention(
            project_id,
            column_name=column_name,
            mention_norm=norm,
            mention_raw=mention_raw.strip(),
            entity_id=entity_id,
            status="confirmed",
            decided_by=user_id,
        )
    elif action == "reject":
        entitystore.upsert_mention(
            project_id,
            column_name=column_name,
            mention_norm=norm,
            mention_raw=mention_raw.strip(),
            entity_id=None,
            status="rejected",
            decided_by=user_id,
        )
    elif action == "clear":
        entitystore.delete_mention(project_id, column_name=column_name, mention_norm=norm)
    else:
        raise AppError(400, "entity_invalid_status", params={"status": action})

    return get_series_entities(
        project_id,
        series_id,
        continuations=continuations,
        verified_only=verified_only,
    )
