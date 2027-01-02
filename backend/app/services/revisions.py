"""Page revision snapshots: capture, coalescing, retention, listing, and atomic restore."""

from __future__ import annotations

import json
import sqlite3
from datetime import UTC, datetime
from typing import Any

from .. import config
from ..adapters import annotations as annotationstore
from ..adapters import revisions as revstore
from ..errors import AppError
from . import audit as auditsvc
from . import blocks as blockssvc

# Only `'autosave'` coalesces within the window and is subject to the autosave retention cap.
# Milestones (`submit`, `review`, `approve`, `clear`, `delete_block`, `restore`, `bulk_replace`)
# are always stored as distinct rows and never pruned.
COALESCEABLE_TRIGGERS = frozenset({"autosave"})


def _actor_fields(actor: dict | None) -> tuple[int | None, str]:
    if not actor:
        return None, "local"
    raw_id = actor.get("id")
    actor_id = int(raw_id) if raw_id is not None else None
    username = str(actor.get("username") or "").strip() or "local"
    return actor_id, username


def _parse_utc(value: str | None) -> datetime | None:
    if not value:
        return None
    text = value.strip()
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M:%S.%f"):
        try:
            return datetime.strptime(text.rstrip("Z"), fmt).replace(tzinfo=UTC)
        except ValueError:
            continue
    return None


def _block_signature(block: dict[str, Any]) -> str:
    """Stable content fingerprint of a block (text, label, geometry, confirmed, grid)."""
    return json.dumps(
        {
            "label": block.get("label"),
            "kind": block.get("kind"),
            "points": block.get("points"),
            "content": block.get("content"),
            "order_idx": block.get("order_idx"),
            "confirmed": bool(block.get("confirmed")),
            "grid": block.get("grid"),
        },
        sort_keys=True,
        ensure_ascii=False,
    )


def compute_summary(
    prev_snapshot: dict[str, Any] | None,
    next_snapshot: dict[str, Any],
    *,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    next_blocks = next_snapshot.get("blocks") or []
    table_count = sum(1 for b in next_blocks if b.get("label") == "Table" or b.get("grid"))
    if prev_snapshot is None:
        summary: dict[str, Any] = {
            "block_count": len(next_blocks),
            "changed_blocks": len(next_blocks),
            "added_blocks": len(next_blocks),
            "removed_blocks": 0,
            "table_count": table_count,
        }
    else:
        prev_blocks = prev_snapshot.get("blocks") or []
        prev_by_id = {b["id"]: b for b in prev_blocks if b.get("id") is not None}
        next_by_id = {b["id"]: b for b in next_blocks if b.get("id") is not None}
        added = sum(1 for bid in next_by_id if bid not in prev_by_id)
        removed = sum(1 for bid in prev_by_id if bid not in next_by_id)
        modified = sum(
            1
            for bid, nb in next_by_id.items()
            if bid in prev_by_id and _block_signature(prev_by_id[bid]) != _block_signature(nb)
        )
        summary = {
            "block_count": len(next_blocks),
            "changed_blocks": added + removed + modified,
            "added_blocks": added,
            "removed_blocks": removed,
            "table_count": table_count,
        }
    if extra:
        for k, v in extra.items():
            if v is not None:
                summary[k] = v
    return summary


def _parse_json_dict(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else {}
    except (TypeError, ValueError):
        return {}


def _parse_snapshot_strict(raw: str | None) -> dict[str, Any]:
    """Parse a revision snapshot JSON strictly so corrupt data never wipes existing blocks."""
    if not raw:
        raise AppError(409, "revision_snapshot_corrupt")
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError) as exc:
        raise AppError(409, "revision_snapshot_corrupt") from exc
    if not isinstance(parsed, dict) or not isinstance(parsed.get("blocks"), list):
        raise AppError(409, "revision_snapshot_corrupt")
    return parsed


def record_snapshot(
    conn: sqlite3.Connection,
    page_id: int,
    *,
    revision: int,
    actor: dict | None,
    trigger: str,
    extra_summary: dict[str, Any] | None = None,
    now: datetime | None = None,
) -> int:
    """Capture and persist a snapshot inside the caller's write transaction.

    Rapid `'autosave'` writes by the same author within `config.REVISION_COALESCE_SECONDS`
    update the latest autosave row in place; milestones always insert a new row.
    """
    actor_id, actor_name = _actor_fields(actor)
    snapshot = revstore.capture_page_snapshot(conn, page_id)
    snapshot_json = json.dumps(snapshot, ensure_ascii=False)

    recent = revstore.latest_revisions(conn, page_id, limit=2)
    latest = recent[0] if recent else None
    before_latest = recent[1] if len(recent) > 1 else None

    window = max(0, int(config.REVISION_COALESCE_SECONDS))
    current_utc = now or datetime.now(UTC)
    can_coalesce = False
    if (
        trigger in COALESCEABLE_TRIGGERS
        and latest is not None
        and latest["trigger"] in COALESCEABLE_TRIGGERS
        and latest["actor_id"] == actor_id
        and str(latest.get("actor_name") or "local") == actor_name
        and window > 0
    ):
        last_ts = _parse_utc(latest.get("created_at"))
        if last_ts is not None:
            elapsed = (current_utc - last_ts).total_seconds()
            if -5 <= elapsed <= window:
                can_coalesce = True

    created_str = current_utc.strftime("%Y-%m-%d %H:%M:%S")
    if can_coalesce and latest is not None:
        base_snapshot = _parse_json_dict(before_latest["snapshot_json"]) if before_latest else None
        summary = compute_summary(base_snapshot, snapshot, extra=extra_summary)
        revstore.update_revision(
            conn,
            int(latest["id"]),
            revision=int(revision),
            summary_json=json.dumps(summary, ensure_ascii=False),
            snapshot_json=snapshot_json,
            created_at=created_str,
        )
        return int(latest["id"])

    prev_snapshot = _parse_json_dict(latest["snapshot_json"]) if latest else None
    summary = compute_summary(prev_snapshot, snapshot, extra=extra_summary)
    rev_id = revstore.insert_revision(
        conn,
        page_id=page_id,
        revision=int(revision),
        actor_id=actor_id,
        actor_name=actor_name,
        trigger=trigger,
        summary_json=json.dumps(summary, ensure_ascii=False),
        snapshot_json=snapshot_json,
        created_at=created_str,
    )
    if trigger in COALESCEABLE_TRIGGERS:
        revstore.prune_autosaves(conn, page_id, max(1, int(config.REVISION_AUTOSAVE_LIMIT)))
    return rev_id


def _revision_out(row: dict[str, Any]):
    from ..schemas import PageRevisionOut, PageRevisionSummary  # noqa: PLC0415

    summary = _parse_json_dict(row.get("summary_json"))
    return PageRevisionOut(
        id=int(row["id"]),
        page_id=int(row["page_id"]),
        revision=int(row["revision"]),
        actor_id=int(row["actor_id"]) if row.get("actor_id") is not None else None,
        actor_name=str(row.get("actor_name") or "local"),
        trigger=str(row["trigger"]),
        summary=PageRevisionSummary.model_validate(summary),
        created_at=str(row["created_at"]),
    )


def list_page_revisions(page_id: int, *, limit: int = 200, offset: int = 0):
    from ..schemas import PageRevisionListOut  # noqa: PLC0415

    with annotationstore.writing() as writer:
        current = revstore.page_current_revision(writer.conn, page_id)
        if current is None:
            raise AppError(404, "page_not_found")
        rows = revstore.list_revisions(writer.conn, page_id, limit=limit, offset=offset)
        return PageRevisionListOut(
            page_id=page_id,
            current_revision=current,
            items=[_revision_out(row) for row in rows],
        )


def get_page_revision(page_id: int, revision_id: int):
    from ..schemas import PageRevisionDetailOut, PageRevisionSnapshot  # noqa: PLC0415

    with annotationstore.writing() as writer:
        if revstore.page_current_revision(writer.conn, page_id) is None:
            raise AppError(404, "page_not_found")
        row = revstore.get_revision(writer.conn, page_id, revision_id)
        if row is None:
            raise AppError(404, "revision_not_found")
        snap_data = _parse_json_dict(row.get("snapshot_json"))
        base = _revision_out(row)
        return PageRevisionDetailOut(
            **base.model_dump(),
            snapshot=PageRevisionSnapshot.model_validate(snap_data),
        )


def restore_page_revision(
    page_id: int,
    revision_id: int,
    *,
    expected_revision: int | None,
    actor: dict | None,
):
    """Atomically restore `revision_id` as a new top revision with optimistic locking."""
    from ..schemas import PageRevisionRestoreOut  # noqa: PLC0415

    with annotationstore.writing() as writer:
        page = writer.page(page_id)
        if page is None:
            raise AppError(404, "page_not_found")
        target = revstore.get_revision(writer.conn, page_id, revision_id)
        if target is None:
            raise AppError(404, "revision_not_found")
        target_snapshot = _parse_snapshot_strict(target.get("snapshot_json"))

        pre_revision = int(page["annotation_revision"])
        if expected_revision is not None:
            if writer.bump_revision(page_id, expected_revision) != 1:
                raise AppError(
                    409,
                    "work_revision_changed",
                    extra={"current_revision": pre_revision, "page_id": page_id},
                )
        else:
            writer.bump_revision(page_id)

        # Ensure the pre-restore state is preserved as a prior revision even if no snapshot was
        # recorded yet for `pre_revision` (e.g. blocks seeded before revisions were enabled).
        recent = revstore.latest_revisions(writer.conn, page_id, limit=1)
        if not recent or int(recent[0]["revision"]) != pre_revision:
            record_snapshot(
                writer.conn,
                page_id,
                revision=pre_revision,
                actor=actor,
                trigger="autosave",
            )

        revstore.apply_snapshot(writer.conn, page_id, target_snapshot)

        new_revision = writer.revision(page_id)
        new_rev_id = record_snapshot(
            writer.conn,
            page_id,
            revision=new_revision,
            actor=actor,
            trigger="restore",
            extra_summary={
                "restored_from_id": int(target["id"]),
                "restored_from_revision": int(target["revision"]),
            },
        )
        auditsvc.record(
            writer.conn,
            actor,
            "page.revision_restored",
            resource_type="page",
            resource_id=page_id,
            payload={
                "revision": new_revision,
                "restored_from_id": int(target["id"]),
                "restored_from_revision": int(target["revision"]),
            },
        )
        new_row = revstore.get_revision(writer.conn, page_id, new_rev_id)
        tags_by_block = writer.tags_for_page(page_id)
        comments_by_block = writer.comments_for_page(page_id)
        items = [
            blockssvc._block_out(
                row,
                tags=tags_by_block.get(int(row["id"])),
                comments=comments_by_block.get(int(row["id"])),
            )
            for row in writer.blocks(page_id)
        ]
        return PageRevisionRestoreOut(
            page_id=page_id,
            annotation_revision=new_revision,
            restored_from_id=int(target["id"]),
            restored_from_revision=int(target["revision"]),
            revision=_revision_out(new_row),
            items=items,
        )
