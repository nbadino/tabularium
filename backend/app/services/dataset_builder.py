"""Dataset builder: annotations → ms-swift JSONL dataset (3 families).

Rules (from docs/spec/50-datasets.md and docs/spec/10-official-conventions.md):
- TRAIN/VAL split **per page** (deterministic, fixed seed)
- bbox coordinates normalised to [0, 1000] per axis
- ms-swift JSONL row format, ABSOLUTE image paths
- families: layout (whole page), text_rec (crops with transcription), table (crops with OTSL),
  formula (optional)
"""

from __future__ import annotations

import hashlib
import json
import random
import shutil
import sqlite3
import tempfile
from datetime import UTC, datetime
from pathlib import Path

from .. import config
from ..adapters import exports as exportstore
from ..adapters import projects as projectstore
from ..domain import otsl as otslmod
from ..models.types import CANONICAL_TRAIN_PROMPTS
from . import labeling, train_recipes
from . import pages as pagesvc
from .i18n import msg
from .model_adapters import get_adapter
from .table_provenance import with_cell_provenance

LAYOUT_PROMPT = CANONICAL_TRAIN_PROMPTS["layout"]
TEXT_PROMPT = CANONICAL_TRAIN_PROMPTS["text_rec"]
TABLE_PROMPT = CANONICAL_TRAIN_PROMPTS["table"]
FORMULA_PROMPT = CANONICAL_TRAIN_PROMPTS["formula"]


def _training_prompt(recipe, adapter, task: str, label: str | None = None) -> str:
    """Training prompts: recipe → adapter → canonical.

    Some adapters are end-to-end only (`unlimited-ocr-2`, `dots.mocr`) and raise on
    a per-task prompt: they used to make the whole dataset build fail. The
    recipe's prompts are the model-specific truth; the canonical prompts keep
    the builder usable when a model has none. Inference prompts are a separate
    concern and are not silently reused for training.
    """
    # The prompt keys are the families (`text_rec`), the tasks are `text`: two names for the
    # same thing, already confused once.
    key = "text_rec" if task == "text" else task
    if recipe is not None and recipe.prompts and key in recipe.prompts:
        return recipe.prompts[key]
    try:
        prompt = adapter.prompt_for(task, label)
    except NotImplementedError:
        prompt = None
    return (
        prompt
        or {
            "layout": LAYOUT_PROMPT,
            "text": TEXT_PROMPT,
            "table": TABLE_PROMPT,
            "formula": FORMULA_PROMPT,
        }[task]
    )


def _project_label_info(project_id: int) -> dict:
    """Info per label of **the project's** classes (default + custom).

    The custom ones live in `settings_json["labels"]`; without this, a class created by the
    researcher would be silently skipped in text_rec.
    """
    settings = projectstore.settings_json(project_id)
    return {label.name: label for label in labeling.project_schema(settings).labels}


def _sample(image_path: str, prompt: str, content: str) -> dict:
    return {
        "messages": [
            {"role": "user", "content": f"<image>{prompt}"},
            {"role": "assistant", "content": content},
        ],
        "images": [image_path],
    }


def _clamp(value: float, lo: float, hi: float) -> int:
    return int(round(max(lo, min(value, hi))))


def _normalize_bbox(points: list, page_w: int, page_h: int) -> list[int]:
    """bbox [x1,y1,x2,y2] in page pixels → 0..1000 scale."""
    if page_w <= 0 or page_h <= 0:
        raise ValueError(f"invalid page size: {page_w}x{page_h}")
    if len(points) < 2:
        raise ValueError("bbox without enough points")
    xs = [float(p[0]) for p in points]
    ys = [float(p[1]) for p in points]
    bbox = [
        _clamp(min(xs) / page_w * 1000, 0, 1000),
        _clamp(min(ys) / page_h * 1000, 0, 1000),
        _clamp(max(xs) / page_w * 1000, 0, 1000),
        _clamp(max(ys) / page_h * 1000, 0, 1000),
    ]
    if bbox[0] >= bbox[2] or bbox[1] >= bbox[3]:
        raise ValueError(f"degenerate bbox after normalisation: {bbox}")
    return bbox


def parse_points(raw: str) -> list:
    try:
        points = json.loads(raw or "[]")
    except (TypeError, ValueError):
        return []
    return points if isinstance(points, list) else []


def _page_image_path(
    page: sqlite3.Row, crops_dir: Path, warnings: list[str], lang: str = "it"
) -> str:
    """Image of the whole page (renders the PDF when needed)."""
    src = Path(page["abs_path"])
    if page["source_kind"] == "image" and src.exists():
        return str(src)
    rendered = pagesvc.load_source_image(page)
    if rendered is None:
        warnings.append(msg("page_image_unavailable_w", lang, id=page["id"]))
        return ""
    out = crops_dir / f"page_{page['id']}.png"
    rendered.convert("RGB").save(out, "PNG")
    return str(out)


def _write_crop(
    page: sqlite3.Row,
    block_id: int,
    points: list,
    crops_dir: Path,
    warnings: list[str],
    lang: str = "it",
) -> str:
    xs = [float(p[0]) for p in points]
    ys = [float(p[1]) for p in points]
    bbox = (int(min(xs)), int(min(ys)), int(max(xs)), int(max(ys)))
    # The digest ties the file to the current geometry and to the source. So a change to the
    # annotation cannot silently reuse a crop generated for an earlier bbox.
    source = Path(page["abs_path"])
    try:
        stat = source.stat()
        source_fingerprint = f"{source.resolve()}:{stat.st_size}:{stat.st_mtime_ns}"
    except OSError:
        source_fingerprint = str(source)
    fingerprint = json.dumps(
        {"page": page["id"], "block": block_id, "bbox": bbox, "source": source_fingerprint},
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    digest = hashlib.sha256(fingerprint).hexdigest()[:16]
    out = crops_dir / f"crop_{block_id}_{digest}.jpg"
    if out.exists():
        return str(out)
    try:
        data = pagesvc.crop_block_jpeg(page, bbox)
    except Exception as exc:  # noqa: BLE001
        warnings.append(msg("crop_failed", lang, id=block_id, exc=exc))
        return ""
    out.write_bytes(data)
    return str(out)


def table_band_windows(
    grid: dict, rows_per_band: int = 15, overlap: int = 2
) -> list[tuple[int, int]]:
    """Windows of logical rows that never cut a rowspan."""
    rows = int(grid.get("rows", 0))
    if rows <= rows_per_band or rows_per_band < 1:
        return []
    unsafe = {
        boundary
        for cell in grid.get("cells", [])
        for boundary in range(
            int(cell.get("r", 0)) + 1,
            int(cell.get("r", 0)) + max(1, int(cell.get("rowspan", 1))),
        )
    }
    safe = [boundary for boundary in range(rows + 1) if boundary not in unsafe]
    windows: list[tuple[int, int]] = []
    start = 0
    while start < rows:
        goal = min(rows, start + rows_per_band)
        before = [boundary for boundary in safe if start < boundary <= goal]
        after = [boundary for boundary in safe if boundary > goal]
        end = max(before) if before else (min(after) if after else rows)
        if end <= start:
            break
        windows.append((start, end))
        if end >= rows:
            break
        target = max(start + 1, end - max(0, overlap))
        candidates = [boundary for boundary in safe if start < boundary < end]
        start = min(candidates, key=lambda value: abs(value - target)) if candidates else end
    return windows


def _slice_table_grid(grid: dict, start: int, end: int) -> dict:
    """Crop logical rows; the boundaries have already been chosen outside the merges."""
    cells = []
    for cell in grid.get("cells", []):
        row = int(cell.get("r", 0))
        rowspan = max(1, int(cell.get("rowspan", 1)))
        if row < start or row + rowspan > end:
            continue
        cells.append({**cell, "r": row - start})
    hlines = [float(value) for value in grid.get("hlines", [])]
    local_hlines: list[float] = []
    if len(hlines) == int(grid.get("rows", 0)) + 1:
        selected = hlines[start : end + 1]
        span = selected[-1] - selected[0]
        if span > 0:
            local_hlines = [(value - selected[0]) / span for value in selected]
    return {
        "rows": end - start,
        "cols": int(grid.get("cols", 0)),
        "cells": cells,
        "phantom_cols": list(grid.get("phantom_cols", [])),
        "header_rows": max(0, min(int(grid.get("header_rows", 0) or 0) - start, end - start)),
        "vlines": list(grid.get("vlines", [])),
        "hlines": local_hlines,
    }


def _write_table_band_crop(
    page: sqlite3.Row,
    block_id: int,
    points: list,
    hlines: list[float],
    start: int,
    end: int,
    crops_dir: Path,
    warnings: list[str],
    lang: str,
) -> str:
    xs = [float(point[0]) for point in points]
    ys = [float(point[1]) for point in points]
    bbox = (int(min(xs)), int(min(ys)), int(max(xs)), int(max(ys)))
    try:
        table_image = pagesvc.crop_block_image(page, bbox)
        top = max(0, min(table_image.height, round(hlines[start] * table_image.height)))
        bottom = max(0, min(table_image.height, round(hlines[end] * table_image.height)))
        if bottom <= top:
            raise ValueError(f"empty band {start}:{end}")
        band = table_image.crop((0, top, table_image.width, bottom)).convert("RGB")
        source = Path(page["abs_path"])
        try:
            stat = source.stat()
            source_mark = f"{source.resolve()}:{stat.st_size}:{stat.st_mtime_ns}"
        except OSError:
            source_mark = str(source)
        digest = hashlib.sha256(
            f"{source_mark}:{block_id}:{bbox}:{start}:{end}:{top}:{bottom}".encode()
        ).hexdigest()[:16]
        out = crops_dir / f"table_{block_id}_rows_{start}_{end}_{digest}.jpg"
        if not out.exists():
            band.save(out, "JPEG", quality=95, subsampling=0)
        return str(out)
    except Exception as exc:  # noqa: BLE001
        warnings.append(msg("table_band_failed", lang, id=block_id, exc=exc))
        return ""


def _project_dir(project_id: int) -> Path:
    return config.DATA_DIR / str(project_id)


def collect_pages_with_blocks(project_id: int) -> dict[int, dict]:
    """Collect the pages with blocks: {page_id: {"page", "blocks", "tables"}}."""
    page_data = exportstore.pages_with_blocks(project_id)
    for entry in page_data.values():
        tables = entry["tables"]
        for block in entry["blocks"]:
            if block["id"] in tables:
                tables[block["id"]] = with_cell_provenance(
                    tables[block["id"]], block["prefill_source"]
                )
    return page_data


def gold_page_ids(project_id: int) -> set[int]:
    """Pages protected by the protocol or drawn into a quality audit."""
    from ..adapters import audits as auditstore  # noqa: PLC0415

    try:
        settings = projectstore.settings_json(project_id)
        gold = {int(value) for value in settings.get("study_protocol", {}).get("gold_pages", [])}
    except (TypeError, ValueError, KeyError):
        gold = set()
    return gold | auditstore.audited_page_ids(project_id)


def snapshot_staleness(project_id: int, report: dict | None) -> dict | None:
    """Whether the pages the snapshot was built from changed after the build.

    Two signals, because a direct approval only flips `pages.status`: an
    approval, review or edit of an eligible page later than `built_at`, and a
    different number of eligible pages than the snapshot counted. "Eligible"
    is the snapshot's own selection rule replayed on today's pages (approved
    only, pilot only, collection scope, gold pages excluded). `None` when the
    snapshot is current or predates `built_at`.
    """
    if not report or not report.get("built_at"):
        return None
    try:
        built = datetime.fromisoformat(str(report["built_at"])).astimezone(UTC)
    except (TypeError, ValueError):
        return None
    eligible = exportstore.eligible_page_status(project_id)
    if report.get("approved_only"):
        eligible = {pid: st for pid, st in eligible.items() if st in {"approved", "exported"}}
    if report.get("pilot_only"):
        pilots = pilot_page_ids(project_id)
        eligible = {pid: st for pid, st in eligible.items() if pid in pilots}
    gold = gold_page_ids(project_id)
    eligible = {pid: st for pid, st in eligible.items() if pid not in gold}
    from . import collections as collectionsvc  # noqa: PLC0415

    in_scope = collectionsvc.scope_pages(project_id, report.get("collection_scope"))
    if in_scope is not None:
        eligible = {pid: st for pid, st in eligible.items() if pid in in_scope}
    since = built.strftime("%Y-%m-%d %H:%M:%S")
    changed = {
        pid: at
        for pid, at in exportstore.page_changes_since(project_id, since).items()
        if pid in eligible
    }
    try:
        snapshot_pages = int((report.get("pages") or {}).get("with_blocks") or 0)
    except (TypeError, ValueError):
        snapshot_pages = 0
    if not changed and len(eligible) == snapshot_pages:
        return None
    return {
        "built_at": built.strftime("%Y-%m-%d %H:%M UTC"),
        "snapshot_id": report.get("snapshot_id"),
        "snapshot_pages": snapshot_pages,
        "eligible_pages": len(eligible),
        "changed_pages": len(changed),
        "latest_change": max(changed.values()) if changed else None,
    }


def pilot_page_ids(project_id: int) -> set[int]:
    """Return the pilot sample saved in the study protocol."""
    try:
        settings = projectstore.settings_json(project_id)
        values = settings.get("study_protocol", {}).get("pilot_pages", [])
        return {int(value) for value in values}
    except (TypeError, ValueError, KeyError):
        return set()


class ManualSplitError(ValueError):
    """A manual validation split that leaves training or validation empty after filtering."""

    def __init__(self, code: str, status: int = 400) -> None:
        super().__init__(code)
        self.code = code
        self.status = status


def compute_split(
    project_id: int,
    split_ratio: float = 0.90,
    seed: int = 42,
    strategy: str = "page",
    approved_only: bool = False,
    page_filter: set[int] | None = None,
    page_data: dict[int, dict] | None = None,
    split_mode: str = "auto",
    validation_page_ids: set[int] | list[int] | None = None,
) -> tuple[set[int], set[int]]:
    """Deterministic split per page or editorial group, or explicit manual validation split.

    ``issue`` groups by number/date of the edition, ``year`` by year and ``source`` by source
    file. The fallback to the page avoids blocking the import when the metadata is not filled in
    yet. In ``manual`` mode, eligible pages present in ``validation_page_ids`` enter validation
    and all remaining eligible pages enter training; ``study_protocol.gold_pages`` are always
    excluded from both splits.
    """
    if page_data is None:
        page_data = collect_pages_with_blocks(project_id)
    if page_filter is not None:
        page_data = {pid: data for pid, data in page_data.items() if pid in page_filter}
    protected_gold = gold_page_ids(project_id)
    page_data = {pid: data for pid, data in page_data.items() if pid not in protected_gold}
    if approved_only:
        page_data = {
            pid: data
            for pid, data in page_data.items()
            if data["page"]["status"] in {"approved", "exported"}
        }
    page_ids = sorted(page_data)
    if not page_ids:
        return set(), set()

    if split_mode == "manual":
        requested_val = {int(pid) for pid in (validation_page_ids or [])}
        eligible = set(page_ids)
        val_ids = eligible & requested_val
        train_ids = eligible - val_ids
        return train_ids, val_ids

    rng = random.Random(seed)

    def group_key(data: dict) -> str:
        page = data["page"]
        if strategy == "issue":
            return str(page["issue_no"] or page["issue_date"] or page["rel_path"])
        if strategy == "year":
            return str(page["issue_date"] or "")[:4] or str(page["rel_path"])
        if strategy == "source":
            return str(page["abs_path"])
        if strategy == "page_type":
            return str(page["page_type"] or "unclassified")
        if strategy == "collection":
            # The real collection; the pages without one form one group.
            cid = page["collection_id"] if "collection_id" in page.keys() else None
            return f"collection:{cid}" if cid is not None else "collection:none"
        if strategy == "scanner":
            try:
                metadata = json.loads(page["meta_json"] or "{}")
            except (TypeError, ValueError):
                metadata = {}
            return str(metadata.get("scanner") or page["abs_path"])
        return str(page["id"])

    groups: dict[str, list[int]] = {}
    for pid in page_ids:
        groups.setdefault(group_key(page_data[pid]), []).append(pid)
    group_ids = sorted(groups)
    rng.shuffle(group_ids)
    if len(group_ids) == 1:
        # With a single group an independent validation cannot be promised; we keep the
        # historical behaviour anyway.
        shuffled = [pid for gid in group_ids for pid in groups[gid]]
        n_train = (
            max(1, min(len(shuffled) - 1, int(len(shuffled) * split_ratio)))
            if len(shuffled) > 1
            else 1
        )
        return set(shuffled[:n_train]), set(shuffled[n_train:])
    n_train = max(1, min(len(group_ids) - 1, int(len(group_ids) * split_ratio)))
    train_groups = set(group_ids[:n_train])
    return (
        {pid for gid, ids in groups.items() if gid in train_groups for pid in ids},
        {pid for gid, ids in groups.items() if gid not in train_groups for pid in ids},
    )


def build_datasets(
    project_id: int,
    split_ratio: float = 0.90,
    seed: int = 42,
    split_strategy: str = "page",
    adapter_id: str = "monkeyocrv2-parsing",
    approved_only: bool = False,
    pilot_only: bool = False,
    table_band_rows: int = 15,
    table_band_overlap: int = 2,
    include_full_tables: bool = True,
    lang: str = "it",
    scope: dict | None = None,
    exclude_unclear_gap: bool = False,
    split_mode: str = "auto",
    validation_page_ids: list[int] | None = None,
    validation_scope: dict | None = None,
) -> dict:
    """Build the project's dataset and write it to disk. Return the report.

    `scope` limits the pages to chosen collections (docs/COLLECTIONS.md); it is
    resolved first, so an invalid scope fails before anything is written, and the
    report records it as `collection_scope`.
    """
    from . import collections as collectionsvc  # noqa: PLC0415

    collection_scope, scope_ids = collectionsvc.resolve_scope(project_id, scope)
    validation_scope_record: dict | None = None
    validation_scope_ids: set[int] | None = None
    if split_mode == "manual" and validation_scope is not None:
        validation_scope_record, validation_scope_ids = collectionsvc.resolve_scope(
            project_id, validation_scope
        )
    warnings: list[str] = []
    try:
        adapter = get_adapter(adapter_id)
    except ValueError as exc:
        raise ValueError(str(exc)) from exc
    recipe = train_recipes.get_recipe(adapter_id)
    label_info = _project_label_info(project_id)
    base_dir = _project_dir(project_id)
    dataset_dir = base_dir / "dataset"
    crops_dir = base_dir / "crops"
    dataset_dir.mkdir(parents=True, exist_ok=True)
    crops_dir.mkdir(parents=True, exist_ok=True)

    # --- data collection ------------------------------------------------------
    page_data = collect_pages_with_blocks(project_id)
    pilot_ids = pilot_page_ids(project_id) if pilot_only else set()
    if pilot_only:
        if not pilot_ids:
            raise ValueError("no pilot sample saved in the protocol")
        page_data = {pid: data for pid, data in page_data.items() if pid in pilot_ids}
    protected_gold = gold_page_ids(project_id)
    page_data = {pid: data for pid, data in page_data.items() if pid not in protected_gold}
    if protected_gold:
        warnings.append(msg("gold_excluded", lang, n=len(protected_gold)))
    if approved_only:
        page_data = {
            pid: data
            for pid, data in page_data.items()
            if data["page"]["status"] in {"approved", "exported"}
        }
    if scope_ids is not None:
        page_data = {pid: data for pid, data in page_data.items() if pid in scope_ids}
    collection_scope["pages"] = len(page_data)
    total_pages = exportstore.page_count(project_id)

    # --- split per page --------------------------------------------------------
    page_filter = pilot_ids if pilot_only else None
    if scope_ids is not None:
        page_filter = scope_ids if page_filter is None else page_filter & scope_ids

    manual_val_ids: set[int] | None = None
    if split_mode == "manual":
        manual_val_ids = {int(pid) for pid in (validation_page_ids or [])}
        if validation_scope is not None:
            if validation_scope_ids is None:
                manual_val_ids |= set(page_data)
            else:
                manual_val_ids |= validation_scope_ids
        gold_requested = manual_val_ids & protected_gold
        if gold_requested:
            warnings.append(msg("manual_val_gold_excluded", lang, n=len(gold_requested)))
        filtered_out = (manual_val_ids - protected_gold) - set(page_data)
        if filtered_out:
            warnings.append(msg("manual_val_filtered_out", lang, n=len(filtered_out)))

    train_ids, val_ids = compute_split(
        project_id,
        split_ratio,
        seed,
        split_strategy,
        approved_only=approved_only,
        page_filter=page_filter,
        page_data=page_data,
        split_mode=split_mode,
        validation_page_ids=manual_val_ids,
    )
    if split_mode == "manual":
        if not val_ids:
            raise ManualSplitError("manual_split_empty_val")
        if not train_ids:
            raise ManualSplitError("manual_split_empty_train")
    page_ids = sorted(page_data)

    # --- famiglie -------------------------------------------------------------
    families: dict[str, dict[str, list[dict]]] = {
        name: {"train": [], "val": []} for name in ("layout", "text_rec", "table", "formula")
    }
    crops_generated = 0
    table_variants = {"full": 0, "bands": 0, "without_boundaries": 0}
    # Provenance of the text in the exported cells: unverified prefill is the part of the
    # dataset a human has not looked at yet, and it must be declared.
    table_cells = {"total": 0, "verified": 0, "prefill_unverified": 0}
    table_exclusions: list[dict] = []
    text_exclusions: list[dict] = []

    for pid in page_ids:
        split = "train" if pid in train_ids else "val"
        data = page_data[pid]
        page = data["page"]

        # LAYOUT: one sample per page, in reading order
        layout_items = []
        for block in data["blocks"]:
            points = parse_points(block["points"])
            if not points:
                warnings.append(msg("points_missing", lang, id=block["id"]))
                continue
            try:
                bbox = _normalize_bbox(points, page["width"], page["height"])
            except (TypeError, ValueError, ZeroDivisionError) as exc:
                warnings.append(msg("bbox_invalid", lang, id=block["id"], exc=exc))
                continue
            layout_items.append({"bbox": bbox, "label": block["label"]})
        if layout_items:
            img = _page_image_path(page, crops_dir, warnings, lang=lang)
            if img:
                content = json.dumps(layout_items, ensure_ascii=False, separators=(",", ":"))
                families["layout"][split].append(
                    _sample(img, _training_prompt(recipe, adapter, "layout"), content)
                )

        # RITAGLI: text_rec / table / formula
        for block in data["blocks"]:
            label = block["label"]
            info = label_info.get(label)
            points = parse_points(block["points"])
            if not points:
                continue

            if info is not None and info.prompt_kind == "text":
                content = (block["content"] or "").strip()
                if not content:
                    warnings.append(
                        msg("empty_transcription_skip", lang, id=block["id"], label=label)
                    )
                    continue
                if exclude_unclear_gap:
                    block_tags = (data.get("tags") or {}).get(block["id"]) or []
                    flagged_types = sorted(
                        {
                            str(t.get("tag_type"))
                            for t in block_tags
                            if t.get("tag_type") in {"unclear", "gap"}
                        }
                    )
                    if flagged_types:
                        text_exclusions.append(
                            {
                                "page_id": pid,
                                "block_id": block["id"],
                                "reason": "unclear_or_gap",
                                "tag_types": flagged_types,
                            }
                        )
                        continue
                img = _write_crop(page, block["id"], points, crops_dir, warnings, lang=lang)
                if img:
                    families["text_rec"][split].append(
                        _sample(img, _training_prompt(recipe, adapter, "text", label), content)
                    )
                    crops_generated += 1

            elif label == "Table":
                grid = data["tables"].get(block["id"])
                if not grid or not grid.get("cells"):
                    table_exclusions.append(
                        {"page_id": pid, "block_id": block["id"], "reason": "missing_grid"}
                    )
                    warnings.append(msg("table_grid_missing_skip", lang, id=block["id"]))
                    continue
                try:
                    otsl_str = otslmod.grid_to_otsl(grid)
                except ValueError as exc:
                    table_exclusions.append(
                        {"page_id": pid, "block_id": block["id"], "reason": "invalid_grid"}
                    )
                    warnings.append(msg("table_error", lang, id=block["id"], exc=exc))
                    continue
                # Count for the report, with a warning when the text proposed by the OCR/model
                # has not been through the annotator yet.
                text_cells = [c for c in grid.get("cells", []) if (c.get("text") or "").strip()]
                unverified = [c for c in text_cells if c.get("verified") is False]
                # On an "approved only" build the target must be what a person verified. A cell
                # with unverified prefill is not ground truth: better to lose that table (and
                # say so) than to train the model on its own output. With approved_only=False
                # the exploratory export remains, but the warning says how many cells were not
                # checked.
                if approved_only and unverified:
                    table_exclusions.append(
                        {
                            "page_id": pid,
                            "block_id": block["id"],
                            "reason": "unverified_cells",
                            "unverified_cells": len(unverified),
                            "text_cells": len(text_cells),
                        }
                    )
                    warnings.append(
                        msg(
                            "table_unverified_skip",
                            lang,
                            id=block["id"],
                            n=len(unverified),
                            total=len(text_cells),
                        )
                    )
                    continue
                table_cells["total"] += len(text_cells)
                table_cells["verified"] += len(text_cells) - len(unverified)
                table_cells["prefill_unverified"] += len(unverified)
                if unverified:
                    warnings.append(
                        msg(
                            "table_unverified_cells",
                            lang,
                            id=block["id"],
                            n=len(unverified),
                            total=len(text_cells),
                        )
                    )
                if include_full_tables:
                    img = _write_crop(page, block["id"], points, crops_dir, warnings, lang=lang)
                    if img:
                        families["table"][split].append(
                            _sample(
                                img, _training_prompt(recipe, adapter, "table", label), otsl_str
                            )
                        )
                        crops_generated += 1
                        table_variants["full"] += 1
                    else:
                        table_exclusions.append(
                            {"page_id": pid, "block_id": block["id"], "reason": "crop_failed"}
                        )

                windows = table_band_windows(
                    grid, rows_per_band=table_band_rows, overlap=table_band_overlap
                )
                hlines = [float(value) for value in grid.get("hlines", [])]
                if windows and len(hlines) != int(grid.get("rows", 0)) + 1:
                    table_variants["without_boundaries"] += 1
                    if not include_full_tables:
                        table_exclusions.append(
                            {
                                "page_id": pid,
                                "block_id": block["id"],
                                "reason": "missing_verified_boundaries",
                            }
                        )
                        warnings.append(msg("table_band_no_boundaries", lang, id=block["id"]))
                    windows = []
                for start, end in windows:
                    band_grid = _slice_table_grid(grid, start, end)
                    if not band_grid["cells"]:
                        continue
                    try:
                        band_otsl = otslmod.grid_to_otsl(band_grid)
                    except ValueError as exc:
                        warnings.append(msg("table_error", lang, id=block["id"], exc=exc))
                        continue
                    band_img = _write_table_band_crop(
                        page,
                        block["id"],
                        points,
                        hlines,
                        start,
                        end,
                        crops_dir,
                        warnings,
                        lang,
                    )
                    if band_img:
                        families["table"][split].append(
                            _sample(
                                band_img,
                                _training_prompt(recipe, adapter, "table", label),
                                band_otsl,
                            )
                        )
                        crops_generated += 1
                        table_variants["bands"] += 1

            elif label == "Formula":
                content = (block["content"] or "").strip()
                if not content:
                    warnings.append(msg("formula_empty", lang, id=block["id"]))
                    continue
                if not content.startswith("$"):
                    content = f"${content}$"
                img = _write_crop(page, block["id"], points, crops_dir, warnings, lang=lang)
                if img:
                    families["formula"][split].append(
                        _sample(img, _training_prompt(recipe, adapter, "formula", label), content)
                    )
                    crops_generated += 1

    # --- atomic write (one file per family and per split) ------------------------
    # All the contents are completed and checked before replacing the public files. A crash does
    # not leave a dataset mixed between two builds.
    staging_dir = Path(tempfile.mkdtemp(prefix="dataset-", dir=str(dataset_dir)))
    counts: dict[str, dict[str, int]] = {}
    sample_lines: dict[str, list[str]] = {}
    files_meta: list[dict] = []
    staged_files: list[tuple[Path, Path]] = []
    for family, splits in families.items():
        counts[family] = {s: len(lines) for s, lines in splits.items()}
        sample_lines[family] = []
        for split in ("train", "val"):
            lines = splits[split]
            filename = f"{family}_{split}.jsonl"
            staging_path = staging_dir / filename
            with staging_path.open("w", encoding="utf-8") as fh:
                for line in lines:
                    fh.write(json.dumps(line, ensure_ascii=False) + "\n")
            out_path = dataset_dir / filename
            staged_files.append((staging_path, out_path))
            files_meta.append(
                {"path": str(out_path), "size": staging_path.stat().st_size, "lines": len(lines)}
            )
            for line in lines[:1]:
                sample_lines[family].append(json.dumps(line, ensure_ascii=False))

    snapshot_id = datetime.now(UTC).strftime("v%Y%m%dT%H%M%S%fZ")
    # An empty export is not a silent success: without this warning the report looks clean and
    # the page declares "built" a dataset that contains not one sample, while training would
    # find out much later. The warning says it where the dataset is born.
    if (
        not any(sum(family.values()) for family in counts.values())
        and (dataset_dir / "report.json").exists()
    ):
        # A choice with nothing approved in it must not wipe the dataset already built.
        shutil.rmtree(staging_dir, ignore_errors=True)
        raise ValueError(msg("dataset_would_be_empty", lang))
    if text_exclusions:
        warnings.append(msg("text_rec_unclear_gap_excluded", lang, n=len(text_exclusions)))
    if len(page_ids) == 0:
        warnings.append(msg("dataset_empty", lang))
    elif sum(sum(family.values()) for family in counts.values()) == 0:
        warnings.append(msg("dataset_no_samples", lang))
    report = _report(
        project_id,
        split_ratio,
        seed,
        counts,
        crops_generated,
        warnings,
        dataset_dir,
        files=files_meta,
        sample_lines=sample_lines,
        pages=total_pages,
        pages_with_blocks=len(page_ids),
        train_pages=len(train_ids),
        val_pages=len(val_ids),
        train_page_ids=sorted(train_ids),
        val_page_ids=sorted(val_ids),
        split_strategy=split_strategy,
        split_mode=split_mode,
        validation_scope=validation_scope_record,
        snapshot_id=snapshot_id,
        adapter_id=adapter_id,
        approved_only=approved_only,
        pilot_only=pilot_only,
        pilot_pages=len(pilot_ids),
        table_variants=table_variants,
        table_cells=table_cells,
        table_exclusions=table_exclusions,
        text_exclusions=text_exclusions,
        exclude_unclear_gap=exclude_unclear_gap,
        table_band_rows=table_band_rows,
        table_band_overlap=table_band_overlap,
        include_full_tables=include_full_tables,
        collection_scope=collection_scope,
    )
    report_staging = staging_dir / "report.json"
    report_staging.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    for staging_path, out_path in staged_files:
        staging_path.replace(out_path)
    report_staging.replace(dataset_dir / "report.json")
    snapshot_dir = dataset_dir / "snapshots" / snapshot_id
    snapshot_dir.mkdir(parents=True, exist_ok=False)
    for _staging_path, out_path in staged_files:
        shutil.copy2(out_path, snapshot_dir / out_path.name)
    shutil.copy2(dataset_dir / "report.json", snapshot_dir / "report.json")
    report["snapshot_dir"] = str(snapshot_dir)
    # Update the public report with the full path of the snapshot after creating it; the JSONL
    # files are already atomic and available.
    (dataset_dir / "report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    (snapshot_dir / "report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    shutil.rmtree(staging_dir, ignore_errors=True)
    return report


def _report(
    project_id: int,
    split_ratio: float,
    seed: int,
    counts: dict,
    crops: int,
    warnings: list[str],
    dataset_dir: Path,
    files: list | None = None,
    sample_lines: dict | None = None,
    pages: int = 0,
    pages_with_blocks: int = 0,
    train_pages: int = 0,
    val_pages: int = 0,
    train_page_ids: list[int] | None = None,
    val_page_ids: list[int] | None = None,
    split_strategy: str = "page",
    split_mode: str = "auto",
    validation_scope: dict | None = None,
    snapshot_id: str | None = None,
    adapter_id: str = "monkeyocrv2-parsing",
    approved_only: bool = False,
    pilot_only: bool = False,
    pilot_pages: int = 0,
    table_variants: dict | None = None,
    table_cells: dict | None = None,
    table_exclusions: list[dict] | None = None,
    text_exclusions: list[dict] | None = None,
    exclude_unclear_gap: bool = False,
    table_band_rows: int = 15,
    table_band_overlap: int = 2,
    include_full_tables: bool = True,
    collection_scope: dict | None = None,
) -> dict:
    return {
        "project_id": project_id,
        # Which pages the dataset was built from: the whole project or chosen
        # collections, with their names at build time.
        "collection_scope": collection_scope
        or {"kind": "project", "collections": [], "include_unassigned": True},
        "built_at": datetime.now(UTC).isoformat(),
        "split": {
            "mode": split_mode,
            "ratio": split_ratio,
            "seed": seed,
            "strategy": split_strategy,
            "validation_scope": validation_scope,
        },
        "pages": {
            "total": pages,
            "with_blocks": pages_with_blocks,
            "train": train_pages,
            "val": val_pages,
            "train_ids": list(train_page_ids or []),
            "val_ids": list(val_page_ids or []),
        },
        "counts": counts,
        "crops_generated": crops,
        "warnings": warnings,
        "files": files or [],
        "sample_lines": sample_lines or {},
        "dataset_dir": str(dataset_dir),
        "snapshot_id": snapshot_id,
        "adapter_id": adapter_id,
        "approved_only": approved_only,
        "pilot_only": pilot_only,
        "pilot_pages": pilot_pages,
        "table_variants": table_variants or {"full": 0, "bands": 0, "without_boundaries": 0},
        "table_exclusions": table_exclusions or [],
        "text_exclusions": text_exclusions or [],
        "exclude_unclear_gap": exclude_unclear_gap,
        "table_cells": table_cells or {"total": 0, "verified": 0, "prefill_unverified": 0},
        "table_strategy": {
            "experimental": True,
            "include_full": include_full_tables,
            "band_rows": table_band_rows,
            "overlap": table_band_overlap,
            "requires_verified_hlines": True,
        },
    }
