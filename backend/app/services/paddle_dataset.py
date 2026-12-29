"""Exporter of the official Paddle datasets: COCO layout and ERNIEKit VLM.

The annotations stay in Tabularium's canonical format. This module only creates derived views,
with a per-page split, and neither changes nor corrects the gold.
"""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path

from ..models import pp_doclayoutv3 as detector
from . import dataset_builder as builder
from . import pages as pagesvc

# Below this size in pixels there is no line of text to read: the cell is an artifact of the
# grid, not a sample.
_REC_MIN_SIDE = 6


def _grid_lines(grid: dict, axis: str, count: int) -> list[float]:
    """Boundaries normalised 0–1, or uniform spacing when there are none."""
    lines = [float(v) for v in (grid.get(axis) or [])]
    if len(lines) == count + 1:
        return lines
    return [i / count for i in range(count + 1)]


def _cell_samples(grid: dict, bbox: tuple[int, int, int, int]) -> list[dict]:
    """Cells with text → crop in page pixels, text, provenance.

    It is the same cut the line recogniser sees in use
    (``api/blocks.block_table_cell_recognize``): same boundaries, same quarter-step of air
    around the cell. A dataset cut differently from how it is read would teach the model a
    framing it will never meet. The height stays the native one: normalising to 32/48 px is the
    PP-OCR trainer's job, and doing it twice loses ink.
    """
    rows, cols = int(grid.get("rows") or 0), int(grid.get("cols") or 0)
    if rows <= 0 or cols <= 0:
        return []
    x0p, y0p, x1p, y1p = bbox
    width, height = x1p - x0p, y1p - y0p
    if width <= 0 or height <= 0:
        return []
    vlines = _grid_lines(grid, "vlines", cols)
    hlines = _grid_lines(grid, "hlines", rows)
    steps = sorted(b - a for a, b in zip(hlines, hlines[1:]) if b > a)
    pitch = max(8, round((steps[len(steps) // 2] if steps else 1 / rows) * height))
    pad = max(2, int(0.25 * pitch))

    samples: list[dict] = []
    for cell in grid.get("cells", []):
        text = " ".join(str(cell.get("text") or "").split())
        if not text:
            continue
        r0 = int(cell.get("r", 0))
        c0 = int(cell.get("c", 0))
        r1 = min(rows, r0 + int(cell.get("rowspan", 1)))
        c1 = min(cols, c0 + int(cell.get("colspan", 1)))
        if not (0 <= r0 < r1 <= rows and 0 <= c0 < c1 <= cols):
            continue
        left = x0p + round(vlines[c0] * width) - pad
        right = x0p + round(vlines[c1] * width) + pad
        top = y0p + round(hlines[r0] * height) - pad
        bottom = y0p + round(hlines[r1] * height) + pad
        box = (
            max(x0p, left),
            max(y0p, top),
            min(x1p, right),
            min(y1p, bottom),
        )
        if box[2] - box[0] < _REC_MIN_SIDE or box[3] - box[1] < _REC_MIN_SIDE:
            continue
        samples.append(
            {
                "r": r0,
                "c": c0,
                "text": text,
                "bbox": box,
                "verified": bool(cell.get("verified")),
            }
        )
    return samples


def _persisted_split(project_id: int) -> tuple[set[int], set[int]] | None:
    """Return `(train_ids, val_ids)` persisted in `dataset/report.json`, if present."""
    report_path = builder._project_dir(project_id) / "dataset" / "report.json"  # noqa: SLF001
    if not report_path.exists():
        return None
    try:
        rep = json.loads(report_path.read_text(encoding="utf-8"))
        pages_rep = rep.get("pages")
        if (
            isinstance(pages_rep, dict)
            and isinstance(pages_rep.get("train_ids"), list)
            and isinstance(pages_rep.get("val_ids"), list)
        ):
            return (
                {int(pid) for pid in pages_rep["train_ids"]},
                {int(pid) for pid in pages_rep["val_ids"]},
            )
    except (TypeError, ValueError, OSError):
        return None
    return None


def _split(
    project_id: int,
    page_ids: list[int],
    ratio: float,
    seed: int,
    approved_only: bool,
    page_data: dict[int, dict] | None = None,
    split_mode: str = "auto",
    validation_page_ids: list[int] | None = None,
    validation_scope: dict | None = None,
) -> tuple[set[int], set[int]]:
    """The same split as the canonical dataset, not a second rule.

    The PaddleX layout and the PP-OCR cells must see the same training/validation pages as the
    VLM: an export with a different split makes the two models' numbers impossible to compare.
    `compute_split` also excludes the protected gold; those pages enter neither view.
    """
    known = set(page_ids)
    if split_mode == "manual":
        from . import collections as collectionsvc  # noqa: PLC0415

        manual_val_ids = {int(pid) for pid in (validation_page_ids or [])}
        if validation_scope is not None:
            _record, val_scope_ids = collectionsvc.resolve_scope(project_id, validation_scope)
            if val_scope_ids is None:
                manual_val_ids |= known
            else:
                manual_val_ids |= val_scope_ids
        train_ids, val_ids = builder.compute_split(
            project_id,
            ratio,
            seed,
            "page",
            approved_only=approved_only,
            page_data=page_data,
            split_mode="manual",
            validation_page_ids=manual_val_ids,
        )
        if not val_ids:
            raise builder.ManualSplitError("manual_split_empty_val")
        if not train_ids:
            raise builder.ManualSplitError("manual_split_empty_train")
        return train_ids & known, val_ids & known

    persisted = _persisted_split(project_id)
    if persisted is not None:
        protected_gold = builder.gold_page_ids(project_id)
        train_ids, val_ids = persisted
        return (train_ids - protected_gold) & known, (val_ids - protected_gold) & known

    train_ids, val_ids = builder.compute_split(
        project_id, ratio, seed, "page", approved_only=approved_only, page_data=page_data
    )
    return train_ids & known, val_ids & known


def link_layout_image(out: Path, image: Path, name: str) -> str:
    """Hard-link (or copy) a page image into `images/` and `images_mask/` of a PaddleX
    layout dataset and return its `file_name`, which PaddleX resolves against `images/`
    (`layout_analysis/dataset_checker/.../check_dataset.py`). The tutorial's tree has
    `images_mask/` with "the same content as images"; no code reads it, so it costs a link.
    The folder is self-contained and can be moved to the training machine."""
    for folder in ("images", "images_mask"):
        target = out / folder / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.unlink(missing_ok=True)
        try:
            os.link(image, target)  # same disk: no second copy of the scan
        except OSError:
            shutil.copy2(image, target)
    return name


def layout_coco(pages: list[dict]) -> tuple[dict, list[str]]:
    """PaddleX layout annotations (COCOInstSegDataset + `read_order`) for one split.

    `pages`: `{"id", "file_name", "width", "height", "boxes": [(label, [x1, y1, x2, y2])]}`
    with pixel boxes in reading order. Categories are PP-DocLayoutV3's 25 with the class
    index as id, so fine-tuning keeps the pretrained head; a Tabularium label without a
    declared category is left out and returned, for the caller to refuse or report.
    """
    images: list[dict] = []
    annotations: list[dict] = []
    unmapped: set[str] = set()
    for page in pages:
        images.append({key: page[key] for key in ("id", "file_name", "width", "height")})
        order = 0
        for label, (x1, y1, x2, y2) in page["boxes"]:
            category = detector.CATEGORY_FOR_LABEL.get(label)
            if category is None:
                unmapped.add(label)
                continue
            width, height = x2 - x1, y2 - y1
            annotations.append(
                {
                    "id": len(annotations) + 1,
                    "image_id": page["id"],
                    "category_id": detector.CATEGORIES.index(category),
                    "bbox": [x1, y1, width, height],
                    # Tabularium blocks are rectangles: the polygon is the box itself.
                    "segmentation": [[x1, y1, x2, y1, x2, y2, x1, y2]],
                    "area": width * height,
                    "iscrowd": 0,
                    # From 0 and consecutive within the image, as the checker requires.
                    "read_order": order,
                }
            )
            order += 1
    categories = [{"id": index, "name": name} for index, name in enumerate(detector.CATEGORIES)]
    return {"images": images, "annotations": annotations, "categories": categories}, sorted(
        unmapped
    )


def write_layout_split(out: Path, split: str, coco: dict) -> Path:
    """`annotations/instance_{train,val}.json`, the names the PaddleX checker requires."""
    path = out / "annotations" / f"instance_{split}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(coco, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


def build(
    project_id: int,
    split_ratio: float = 0.9,
    seed: int = 42,
    approved_only: bool = True,
    split_mode: str = "auto",
    validation_page_ids: list[int] | None = None,
    validation_scope: dict | None = None,
) -> dict:
    data = builder.collect_pages_with_blocks(project_id)
    if not data:
        raise ValueError("no annotated page in the project")
    train_ids, val_ids = _split(
        project_id,
        list(data),
        split_ratio,
        seed,
        approved_only,
        page_data=data,
        split_mode=split_mode,
        validation_page_ids=validation_page_ids,
        validation_scope=validation_scope,
    )
    out = builder._project_dir(project_id) / "paddle-dataset"
    crops = out / "crops"
    out.mkdir(parents=True, exist_ok=True)
    crops.mkdir(parents=True, exist_ok=True)
    warnings: list[str] = []
    layout: dict[str, list[dict]] = {"train": [], "val": []}
    # Line recogniser (PP-OCR rec): one sample per transcribed cell. It is a different model
    # from the VLM — the one that runs locally inside `table_detect.fill_cells` — and wants its
    # own format: `path\ttext`.
    rec: dict[str, list[tuple[str, str]]] = {"train": [], "val": []}
    rec_cells = {"total": 0, "unverified_skipped": 0}
    cells_dir = out / "cells"
    cells_dir.mkdir(exist_ok=True)
    counts = {
        "layout": {"train": 0, "val": 0},
        "rec": {"train": 0, "val": 0},
    }

    for page_id, item in data.items():
        page = item["page"]
        if approved_only and page["status"] not in {"approved", "exported"}:
            continue
        if page_id not in train_ids and page_id not in val_ids:
            # Protected gold, or a page the split did not choose: no validation is made up with
            # what training cannot see.
            continue
        split = "train" if page_id in train_ids else "val"
        page_image = builder._page_image_path(page, crops, warnings)
        if not page_image:
            continue
        boxes = []
        for block in sorted(
            item["blocks"], key=lambda b: b["order_idx"] if b["order_idx"] is not None else 0
        ):
            if approved_only and not bool(block["confirmed"]):
                continue
            points = builder.parse_points(block["points"])
            if len(points) < 2:
                continue
            xs = [float(p[0]) for p in points]
            ys = [float(p[1]) for p in points]
            boxes.append((str(block["label"]), [min(xs), min(ys), max(xs), max(ys)]))
        layout[split].append(
            {
                "id": int(page_id),
                "file_name": link_layout_image(
                    out, Path(page_image), f"page_{page_id}{Path(page_image).suffix.lower()}"
                ),
                "width": int(page["width"]),
                "height": int(page["height"]),
                "boxes": boxes,
            }
        )
        # --- cells: the line recogniser's dataset -------------------------------
        # A pass separate from the VLM on purpose: a table whose OTSL cannot be generated
        # (inconsistent merged cells) still has readable cells, and they are exactly the
        # hand-made corrections that must come back as training.
        for block in item["blocks"]:
            if str(block["label"]) != "Table":
                continue
            if approved_only and not bool(block["confirmed"]):
                continue
            grid = item["tables"].get(int(block["id"]))
            if not grid:
                continue
            points = builder.parse_points(block["points"])
            if len(points) < 2:
                continue
            xs = [int(float(pt[0])) for pt in points]
            ys = [int(float(pt[1])) for pt in points]
            block_box = (min(xs), min(ys), max(xs), max(ys))
            for sample in _cell_samples(grid, block_box):
                rec_cells["total"] += 1
                if approved_only and not sample["verified"]:
                    rec_cells["unverified_skipped"] += 1
                    continue
                name = f"cell_{block['id']}_{sample['r']}_{sample['c']}.jpg"
                target = cells_dir / name
                try:
                    target.write_bytes(pagesvc.crop_block_jpeg(page, sample["bbox"]))
                except Exception as exc:  # noqa: BLE001
                    warnings.append(
                        f"cell {block['id']}:{sample['r']},{sample['c']} not cropped: {exc}"
                    )
                    continue
                rec[split].append((f"cells/{name}", sample["text"]))
                counts["rec"][split] += 1

    written = {}
    for split in ("train", "val"):
        path = out / f"rec_{split}.txt"
        path.write_text(
            "".join(f"{image}\t{text}\n" for image, text in rec[split]), encoding="utf-8"
        )
        written[f"rec_{split}"] = str(path)
    unmapped: set[str] = set()
    for split in ("train", "val"):
        coco, missing = layout_coco(layout[split])
        unmapped.update(missing)
        counts["layout"][split] = len({a["image_id"] for a in coco["annotations"]})
        written[f"layout_{split}"] = str(write_layout_split(out, split, coco))
    # PP-OCR rec wants its own character dictionary: the corpus's, not the generic one,
    # otherwise the classification head carries thousands of classes this material does not
    # contain.
    charset = sorted({ch for split in ("train", "val") for _, text in rec[split] for ch in text})
    dict_path = out / "rec_dict.txt"
    dict_path.write_text("".join(f"{ch}\n" for ch in charset), encoding="utf-8")
    written["rec_dict"] = str(dict_path)
    written["rec_data_dir"] = str(out)
    written["layout_dataset_dir"] = str(out)
    if unmapped:
        warnings.append(
            "layout: labels without a PP-DocLayoutV3 category, blocks left out: "
            + ", ".join(sorted(unmapped))
        )
    if not layout["val"]:
        warnings.append(
            "empty layout validation: at least two annotated pages are needed to create a split"
        )
    if rec_cells["unverified_skipped"]:
        warnings.append(
            f"{rec_cells['unverified_skipped']} cells left out of the recognition dataset: their "
            "text is still the one the prefill proposed, nobody verified it"
        )
    if not rec["train"]:
        warnings.append("empty recognition dataset: cells with verified text in a table are needed")
    manifest = {
        "format": "paddlex-layout-ppocr-rec-v2",
        "project_id": project_id,
        "split_ratio": split_ratio,
        "seed": seed,
        "approved_only": approved_only,
        "categories": list(detector.CATEGORIES),
        "counts": counts,
        "cells": rec_cells,
        "charset": len(charset),
        "warnings": warnings,
        "files": written,
    }
    (out / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return manifest
