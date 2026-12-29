"""Evaluation of the fine-tuned model on the val split (pages never seen).

Metrics (docs/spec/71-evaluation.md):
- layout: precision/recall/F1/IoU per block (greedy match on IoU+label), at IoU 0.5 and at the
  strict 0.75 threshold, per label too
- reading order: normalised Levenshtein on the label sequences
- text: CER/WER on the transcribed crops
- tables: structure (rows/columns/spans) + mean CER on the cells
"""

from __future__ import annotations

import json
import re
import threading
from datetime import UTC, datetime
from pathlib import Path

from ..adapters import projects as projectstore
from ..domain import otsl as otslmod
from . import dataset_builder as builder
from . import inference as infmod
from . import labeling
from . import pages as pagesvc
from . import table_hint as table_hint_svc
from .i18n import msg

_TEXT_LABELS = {label.name for label in labeling.DEFAULT_LABELS if label.prompt_kind == "text"}
STRICT_IOU = 0.75

# --- base metrics -------------------------------------------------------------


def _edit_distance(a, b) -> int:
    """Exact Levenshtein distance without quadratic Python loops on full tables."""
    from rapidfuzz.distance import Levenshtein

    return Levenshtein.distance(a, b)


def cer(ref: str, hyp: str) -> float:
    if not ref:
        return 0.0 if not hyp else 1.0
    return _edit_distance(ref, hyp) / len(ref)


def wer(ref: str, hyp: str) -> float:
    rw = ref.split()
    hw = hyp.split()
    if not rw:
        return 0.0 if not hw else 1.0
    return _edit_distance(rw, hw) / len(rw)


def norm_levenshtein(a: list[str], b: list[str]) -> float:
    if not a and not b:
        return 0.0
    return _edit_distance(a, b) / max(len(a), len(b))


def iou(b1: list[float], b2: list[float]) -> float:
    x1, y1, x2, y2 = max(b1[0], b2[0]), max(b1[1], b2[1]), min(b1[2], b2[2]), min(b1[3], b2[3])
    inter = max(0, x2 - x1) * max(0, y2 - y1)
    area1 = max(0, b1[2] - b1[0]) * max(0, b1[3] - b1[1])
    area2 = max(0, b2[2] - b2[0]) * max(0, b2[3] - b2[1])
    union = area1 + area2 - inter
    return inter / union if union > 0 else 0.0


# --- match layout -------------------------------------------------------------


def _f1(precision: float, recall: float) -> float:
    return 2 * precision * recall / (precision + recall) if precision + recall else 0.0


def layout_match(gt: list[dict], pred: list[dict], iou_thr: float = 0.5) -> dict:
    """Greedy match: every GT looks for the pred with the same label and the highest IoU.

    At threshold 0.75 it is LightOnOCR-3's layout reward rule: a box counts only if it has the
    right label and really matches; missed blocks and invented ones lower the F1.
    """
    used = [False] * len(pred)
    matched = 0
    ious = []
    pairs = []
    per_label: dict[str, dict] = {}
    for g in gt:
        per_label.setdefault(g["label"], {"n_gt": 0, "n_pred": 0, "matched": 0})["n_gt"] += 1
    for p in pred:
        per_label.setdefault(p["label"], {"n_gt": 0, "n_pred": 0, "matched": 0})["n_pred"] += 1
    for gi, g in enumerate(gt):
        best_i, best_iou = -1, iou_thr
        for i, p in enumerate(pred):
            if used[i] or p["label"] != g["label"]:
                continue
            v = iou(g["bbox"], p["bbox"])
            if v >= best_iou:
                best_i, best_iou = i, v
        if best_i >= 0:
            matched += 1
            ious.append(best_iou)
            used[best_i] = True
            pairs.append([gi, best_i])
            per_label[g["label"]]["matched"] += 1
    precision = matched / len(pred) if pred else 0.0
    recall = matched / len(gt) if gt else 0.0
    return {
        "n_gt": len(gt),
        "n_pred": len(pred),
        "matched": matched,
        "precision": precision,
        "recall": recall,
        "f1": _f1(precision, recall),
        "mean_iou": (sum(ious) / len(ious)) if ious else 0.0,
        "iou_thr": iou_thr,
        "per_label": per_label,
        "pairs": pairs,
    }


def order_metrics(gt_labels: list[str], pred_labels: list[str]) -> dict:
    return {
        "levenshtein_norm": norm_levenshtein(gt_labels, pred_labels),
        "exact": gt_labels == pred_labels,
        "n": len(gt_labels),
    }


# --- tables -------------------------------------------------------------------


def _cell_label(cell: dict) -> tuple:
    return (
        int(cell.get("colspan") or 1),
        int(cell.get("rowspan") or 1),
        (cell.get("text") or "").strip(),
    )


def _grid_rows(grid: dict) -> list[list[tuple]]:
    """Grid rows as sequences of cell labels (span + text)."""
    rows = int(grid.get("rows") or 0)
    out: list[list[tuple]] = [[] for _ in range(rows)]
    for cell in grid.get("cells", []):
        r = int(cell.get("r") or 0)
        if 0 <= r < rows:
            out[r].append((int(cell.get("c") or 0), _cell_label(cell)))
    for row in out:
        row.sort(key=lambda item: item[0])
    return [[label for _, label in row] for row in out]


def row_aligned_similarity(gt_grid: dict, pred_grid: dict) -> float:
    """Table similarity 0–1 (TEDS with row alignment).

    Classic TEDS is the tree edit distance between the two tables, normalised. On full-page
    registers (dozens of rows × columns) the tree has hundreds of nodes and the exact algorithm
    is too slow; here rows are aligned by position and within a row the edit distance between
    the cell sequences (span + text) is measured. It returns 1.0 for identical tables, 0.0 for
    nothing in common, and **intermediate values** when the structure is similar but does not
    match — which is the point: `structure_ok` is binary and zeroes tables that are almost
    right.
    """
    gr = _grid_rows(gt_grid)
    pr = _grid_rows(pred_grid)
    if not gr and not pr:
        return 1.0
    cost = 0
    for i in range(max(len(gr), len(pr))):
        a = gr[i] if i < len(gr) else []
        b = pr[i] if i < len(pr) else []
        cost += _edit_distance(a, b)
    denom = max(sum(len(r) for r in gr), sum(len(r) for r in pr)) + abs(len(gr) - len(pr))
    if denom == 0:
        return 1.0
    return max(0.0, 1.0 - cost / denom)


def teds(gt_grid: dict, pred_grid: dict) -> float:
    """Standard tree edit similarity; the previous row-aligned proxy stays separate."""
    from ..domain.table_similarity import teds as tree_teds

    return tree_teds(gt_grid, pred_grid)


def _cell_text(value) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def _row_strings(grid: dict) -> list[str]:
    rows: list[list[tuple[int, str]]] = [[] for _ in range(int(grid.get("rows") or 0))]
    for cell in grid.get("cells") or []:
        r = int(cell.get("r") or 0)
        if 0 <= r < len(rows):
            rows[r].append((int(cell.get("c") or 0), _cell_text(cell.get("text"))))
    return [" ".join(text for _, text in sorted(row)) for row in rows]


def header_rows(grid: dict) -> int:
    """Rows the header spans: the tallest cell of the first row (1 without spans)."""
    first = [c for c in grid.get("cells") or [] if int(c.get("r") or 0) == 0]
    return max([int(c.get("rowspan") or 1) for c in first] or [0])


def _header_shape(grid: dict, rows: int) -> list[tuple]:
    return sorted(
        (
            int(c.get("r") or 0),
            int(c.get("c") or 0),
            int(c.get("rowspan") or 1),
            int(c.get("colspan") or 1),
        )
        for c in grid.get("cells") or []
        if int(c.get("r") or 0) < rows
    )


def table_cell_metrics(gt_grid: dict, pred_grid: dict) -> dict:
    """Cell-level accuracy of a predicted grid against the reference.

    Rows are aligned first (Needleman-Wunsch on the row text, `domain.consensus`
    gap cost), so one dropped row costs that row and not every row below it;
    within an aligned row a reference cell is compared with the predicted cell
    that starts at the same column, so a row shifted by one column scores as
    wrong. A reference cell is exact when its text, whitespace collapsed, is the
    same. Cells of unaligned reference rows count as missed with all their
    characters as errors.
    """
    from ..domain.consensus import _align  # noqa: PLC0415 - the one NW alignment

    ref_rows, pred_rows = _row_strings(gt_grid), _row_strings(pred_grid)
    path = _align(
        len(ref_rows), len(pred_rows), lambda i, j: min(1.0, cer(ref_rows[i], pred_rows[j]))
    )
    row_map = {i: j for i, j in path if i is not None and j is not None}
    predicted = {
        (int(c.get("r") or 0), int(c.get("c") or 0)): _cell_text(c.get("text"))
        for c in pred_grid.get("cells") or []
    }
    cells = exact = characters = errors = 0
    for cell in gt_grid.get("cells") or []:
        reference = _cell_text(cell.get("text"))
        row = row_map.get(int(cell.get("r") or 0))
        guess = predicted.get((row, int(cell.get("c") or 0)), "") if row is not None else ""
        cells += 1
        characters += len(reference)
        exact += int(reference == guess)
        errors += _edit_distance(reference, guess)
    ref_header, pred_header = header_rows(gt_grid), header_rows(pred_grid)
    return {
        "reference_cells": cells,
        "exact_cells": exact,
        "cell_exact": exact / cells if cells else None,
        "reference_characters": characters,
        "character_errors": errors,
        "cer": errors / characters if characters else None,
        "reference_rows": len(ref_rows),
        "predicted_rows": len(pred_rows),
        "missing_rows": sum(1 for i, j in path if i is not None and j is None),
        "extra_rows": sum(1 for i, j in path if i is None and j is not None),
        "header_rows": ref_header,
        "header_structure_ok": (
            pred_grid.get("cols") == gt_grid.get("cols")
            and pred_header == ref_header
            and _header_shape(pred_grid, pred_header) == _header_shape(gt_grid, ref_header)
        ),
    }


def table_metrics(gt_grid: dict, pred_otsl: str, lang: str = "it") -> dict:
    try:
        pred = otslmod.otsl_to_grid(pred_otsl)
    except Exception:  # noqa: BLE001
        return {"structure_ok": False, "cell_cer": 1.0, "error": msg("otsl_unparsable", lang)}
    gt_cells = {(c["r"], c["c"]): c for c in gt_grid.get("cells", [])}
    pred_cells = {(c["r"], c["c"]): c for c in pred.get("cells", [])}
    structure_ok = (
        pred.get("rows") == gt_grid.get("rows")
        and pred.get("cols") == gt_grid.get("cols")
        and len(pred_cells) == len(gt_cells)
        and all(
            gt_cells[k].get("rowspan") == pred_cells[k].get("rowspan")
            and gt_cells[k].get("colspan") == pred_cells[k].get("colspan")
            for k in gt_cells
            if k in pred_cells
        )
    )
    cers = [
        cer(gt_cells[k].get("text", ""), pred_cells[k].get("text", ""))
        for k in gt_cells
        if k in pred_cells
    ]
    return {
        "structure_ok": bool(structure_ok),
        "cell_cer": sum(cers) / len(cers) if cers else 1.0,
        "teds": teds(gt_grid, pred),
        "teds_method": "tree_edit_distance_apted",
        "row_aligned_similarity": row_aligned_similarity(gt_grid, pred),
        **table_cell_metrics(gt_grid, pred),
    }


# --- bbox 0-1000 --- -----------------------------------------------------------


def _norm(points: list) -> list[float]:
    xs = [float(p[0]) for p in points]
    ys = [float(p[1]) for p in points]
    return [min(xs), min(ys), max(xs), max(ys)]


def _project_table_hint(project_id: int) -> str:
    """The project's table schema hint (see `services/table_hint.py`)."""
    return table_hint_svc.get_table_hint(projectstore.settings_json(project_id))


def _schema_labels(project_id: int) -> list:
    """The project's classes (default + custom) for the native → canonical bridge."""
    return labeling.project_schema(projectstore.settings_json(project_id)).labels


# --- page evaluation ----------------------------------------------------------


def _evaluate_page(
    client,
    data: dict,
    with_text: bool,
    warnings: list[str],
    lang: str = "it",
    table_hint: str = "",
    schema_labels: list | None = None,
    table_only: bool = False,
) -> dict:
    page = data["page"]
    gt_blocks = data["blocks"]
    gt_items = []
    for b in gt_blocks:
        points = builder.parse_points(b["points"])
        if not points:
            continue
        source_bbox = _norm(points)
        try:
            normalized_bbox = builder._normalize_bbox(  # noqa: SLF001
                points, page["width"], page["height"]
            )
        except (TypeError, ValueError, ZeroDivisionError) as exc:
            warnings.append(msg("bbox_invalid", lang, id=b["id"], exc=exc))
            continue
        gt_items.append(
            {
                # The model's API returns 0-1000 coordinates. Keeping source pixels here made
                # IoU and overlay depend on the page's resolution, and so scientifically false.
                "bbox": normalized_bbox,
                "source_bbox": source_bbox,
                "label": b["label"],
                "content": (b["content"] or "").strip(),
                "id": b["id"],
            }
        )

    # "Tables only": the structure of the table is measured, not the segmentation or the labels.
    # It avoids the noise of the taxonomy altogether (a `Title` vs `Page-header` masthead must
    # not lower the table's score).
    if table_only:
        gt_items = [g for g in gt_items if g["label"] == "Table"]
        with_text = True

    try:
        image = pagesvc.load_source_image(page)
        # end2end-only models (LightOnOCR-3, Unlimited-OCR-2, DeepSeek-OCR…) have no layout
        # prompt: they are measured on their native generation, which also carries the content
        # of every block. Adapters with an "official" pipeline (Qwen3-VL, PaddleOCR-VL,
        # MinerU2.5, GLM, TeleOCR) are measured the same way, but with the vendor's pipeline:
        # otherwise they could not be measured (they have no `prompt_for("layout")`).
        adapter = getattr(client, "adapter", None)
        mode = getattr(adapter, "native_prefill_mode", None)
        end2end = mode in {"end2end", "official"}
        if image is None:
            # An unreadable source is not "the model found nothing": excluded and said.
            warnings.append(msg("eval_source_missing", lang, id=page["id"], path=page["rel_path"]))
            return {
                "page_id": page["id"],
                "rel_path": page["rel_path"],
                "pdf_page": page["pdf_page"],
                "error": "source_missing",
            }
        if mode == "official":
            from . import prefill as prefillsvc  # import locale: evita un ciclo

            pred_items = prefillsvc.native_page_items(client, image)
        elif mode == "end2end":
            pred_items = client.end2end(image)
        else:
            pred_items = client.layout(image)
    except Exception as exc:  # noqa: BLE001
        warnings.append(msg("inference_failed", lang, id=page["id"], exc=exc))
        return {
            "page_id": page["id"],
            "rel_path": page["rel_path"],
            "pdf_page": page["pdf_page"],
            "error": str(exc),
        }

    # Native → canonical bridge: a model emits its own names (`header`, `page_number`, `table`);
    # without translating them every comparison with the canonical truth is zero. It is the same
    # bridge as the prefill's (`model_labels`).
    if schema_labels is not None and adapter is not None:
        from . import model_labels  # noqa: PLC0415

        adapter_id = getattr(adapter, "adapter_id", None)
        for item in pred_items:
            resolved = model_labels.resolve_native_label(
                str(item.get("label") or ""), schema_labels, adapter_id
            )
            if resolved:
                item["label"] = resolved

    if table_only:
        # A model can return the table in a block labelled `Table` or (end2end) with OTSL/HTML
        # content in any block: both are kept, otherwise a correct but wrongly labelled table
        # would count zero.
        pred_items = [
            p
            for p in pred_items
            if str(p.get("label") or "") == "Table"
            or otslmod.looks_like_otsl(str(p.get("content") or ""))
            or "<table" in str(p.get("content") or "").lower()
        ]

    # reorder by label/order (whatever order the model emitted = reading order)
    page_result = {
        "page_id": page["id"],
        "rel_path": page["rel_path"],
        "pdf_page": page["pdf_page"],
        "layout": layout_match(gt_items, pred_items),
        "layout_strict": layout_match(gt_items, pred_items, iou_thr=STRICT_IOU),
        "order": order_metrics([g["label"] for g in gt_items], [p["label"] for p in pred_items]),
        "gt_items": gt_items,
        "pred_items": pred_items,
        "text": [],
        "tables": [],
        "actions": [],
    }

    if with_text:
        # end2end: the content is that of the matched predicted block (IoU 0.5). A block not
        # found has no content to measure and stays out: the layout recall already counts it.
        matched_content = {
            gi: str(pred_items[pi].get("content") or "")
            for gi, pi in page_result["layout"]["pairs"]
        }

        def hypothesis(gi: int, g: dict) -> str | None:
            if end2end:
                return matched_content.get(gi)
            crop = pagesvc.crop_block_jpeg(page, [int(v) for v in g["source_bbox"]])
            # The hint is passed only when it exists: a legacy client without the parameter
            # stays compatible.
            extra = {"hint": table_hint} if table_hint else {}
            return client.recognize(_image_from_bytes(crop), g["label"], **extra)

        for gi, g in enumerate(gt_items):
            label = g["label"]
            if label == "Table":
                grid = data["tables"].get(g["id"])
                if not grid or not grid.get("cells"):
                    continue
                try:
                    otsl_out = hypothesis(gi, g)
                    if otsl_out is None:
                        continue
                    if "<table" in otsl_out.lower():
                        otsl_out = otslmod.html_to_otsl(otsl_out)
                    page_result["tables"].append(
                        {**table_metrics(grid, otsl_out, lang=lang), "label": "Table"}
                    )
                except Exception as exc:  # noqa: BLE001
                    warnings.append(msg("table_error_w", lang, id=g["id"], exc=exc))
            elif label in _TEXT_LABELS:
                content = g["content"]
                if not content:
                    continue
                try:
                    hyp = hypothesis(gi, g)
                    if hyp is None:
                        continue
                    page_result["text"].append(
                        {
                            "label": label,
                            "cer": cer(content, hyp),
                            "wer": wer(content, hyp),
                            "gt": content,
                            "hyp": hyp,
                        }
                    )
                except Exception as exc:  # noqa: BLE001
                    warnings.append(msg("text_error_w", lang, id=g["id"], exc=exc))
    # Concrete actions for the next annotation iteration.
    if page_result["layout"]["recall"] < 0.8:
        page_result["actions"].append(msg("action_add_similar", lang))
    if page_result["order"]["levenshtein_norm"] > 0.2:
        page_result["actions"].append(msg("action_review_order", lang))
    if any(t["cer"] > 0.2 for t in page_result["text"]):
        page_result["actions"].append(msg("action_fix_cer", lang))
    if any(not t["structure_ok"] for t in page_result["tables"]):
        page_result["actions"].append(msg("action_review_tables", lang))
    return page_result


def _image_from_bytes(data: bytes):
    from io import BytesIO

    from PIL import Image as PILImage

    return PILImage.open(BytesIO(data))


# --- valutazione progetto -----------------------------------------------------


def has_finished_training(project_id: int) -> bool:
    """True when at least one of the project's trainings reached the end."""
    from . import trainer  # noqa: PLC0415

    root = trainer.runs_dir(project_id)
    if not root.is_dir():
        return False
    return any(
        (trainer._read_run_meta(run) or {}).get("state") == "finished"  # noqa: SLF001
        for run in root.iterdir()
        if run.is_dir()
    )


def evaluate_project(
    project_id: int,
    server_url: str | None = None,
    model: str | None = None,
    with_text: bool = True,
    limit: int = 50,
    lang: str = "it",
    cancel_event: threading.Event | None = None,
) -> dict:
    """Evaluate the val split; write a JSON report to eval_<ts>/report.json."""
    warnings: list[str] = []
    raw_page_data = builder.collect_pages_with_blocks(project_id)
    if not raw_page_data:
        raise ValueError(msg("no_pages_annotated", lang))
    page_data = raw_page_data
    # split parameters consistent with the last dataset build (when present)
    ratio, seed, split_strategy, approved_only = 0.9, 42, "page", False
    collection_scope: dict = {"kind": "project", "collections": [], "include_unassigned": True}
    saved_val_ids: set[int] | None = None
    report_path = builder._project_dir(project_id) / "dataset" / "report.json"  # noqa: SLF001
    if report_path.exists():
        try:
            rep = json.loads(report_path.read_text(encoding="utf-8"))
            ratio = rep.get("split", {}).get("ratio", ratio)
            seed = rep.get("split", {}).get("seed", seed)
            split_strategy = rep.get("split", {}).get("strategy", split_strategy)
            approved_only = rep.get("approved_only", approved_only)
            if isinstance(rep.get("collection_scope"), dict):
                collection_scope = rep["collection_scope"]
            pages_rep = rep.get("pages")
            if (
                isinstance(pages_rep, dict)
                and isinstance(pages_rep.get("train_ids"), list)
                and isinstance(pages_rep.get("val_ids"), list)
            ):
                saved_val_ids = {int(pid) for pid in pages_rep["val_ids"]}
        except (TypeError, ValueError):
            pass
    # The model is measured on the pages it was meant for: the dataset's scope,
    # with the same page filter the build used, so the val split matches.
    from . import collections as collectionsvc  # noqa: PLC0415

    scope_ids = collectionsvc.scope_pages(project_id, collection_scope)
    if scope_ids is not None:
        page_data = {pid: data for pid, data in page_data.items() if pid in scope_ids}
    # The truth of an evaluation is only what a person approved, whatever the last dataset build
    # says: a page with drafts never verified would count the model's output as the right
    # answer, and the score would measure how much the model resembles itself.
    page_data = {
        pid: data
        for pid, data in page_data.items()
        if data["page"]["status"] in {"approved", "exported"}
    }
    if not page_data:
        raise ValueError(msg("no_gold_pages", lang))
    # The val split serves to keep out the pages seen in training. As long as no training has
    # finished no page has been seen: the baseline is measured on all the approved pages, not on
    # a tenth of them.
    scope = "val" if has_finished_training(project_id) else "all_approved"
    if scope == "val":
        if saved_val_ids is not None:
            protected_gold = builder.gold_page_ids(project_id)
            val_ids = (saved_val_ids - protected_gold) & set(page_data)
        else:
            _train, val_ids = builder.compute_split(
                project_id,
                ratio,
                seed,
                split_strategy,
                approved_only=approved_only,
                page_filter=scope_ids,
                page_data=raw_page_data,
            )
            val_ids &= set(page_data)
    else:
        val_ids = set(page_data)
    val_ids = sorted(val_ids)[:limit]
    if not val_ids:
        raise ValueError(msg("no_val_pages", lang))

    client = infmod.get_vllm_client(url=server_url, model=model)
    if not client.ping():
        warnings.append(msg("vllm_ping", lang, url=client.url))

    table_hint = _project_table_hint(project_id)
    schema_labels = _schema_labels(project_id)
    pages_result = []
    for pid in val_ids:
        if cancel_event is not None and cancel_event.is_set():
            raise _EvaluationCancelled
        data = page_data[pid]
        res = _evaluate_page(
            client,
            data,
            with_text,
            warnings,
            lang=lang,
            table_hint=table_hint,
            schema_labels=schema_labels,
        )
        pages_result.append(res)
    if cancel_event is not None and cancel_event.is_set():
        raise _EvaluationCancelled

    # aggregates only over the pages evaluated successfully
    ok_pages = [p for p in pages_result if "error" not in p]
    n_text = sum(len(p["text"]) for p in ok_pages)
    n_tables = sum(len(p["tables"]) for p in ok_pages)
    texts = [t for p in ok_pages for t in p["text"]]
    tables = [t for p in ok_pages for t in p["tables"]]
    report = {
        "project_id": project_id,
        "evaluated_at": datetime.now(UTC).isoformat(),
        "config": {
            "server_url": client.url,
            "model": client.model,
            "provider": getattr(client, "provider", None),
            "with_text": with_text,
            "split": {"ratio": ratio, "seed": seed, "strategy": split_strategy},
            "approved_only": approved_only,
        },
        "pages_evaluated": len(ok_pages),
        "val_pages": len(val_ids),
        "scope": scope,
        "collection_scope": collection_scope,
        "aggregates": {
            "layout": _agg_layout(ok_pages),
            "layout_strict": _agg_layout(ok_pages, key="layout_strict"),
            "order": _agg_order(ok_pages),
            "text": {
                "n": n_text,
                "mean_cer": _mean([t["cer"] for t in texts]),
                "mean_wer": _mean([t["wer"] for t in texts]),
            },
            "tables": {
                "n": n_tables,
                "structure_ok_pct": (
                    _mean([1.0 if t["structure_ok"] else 0.0 for t in tables]) * 100
                )
                if tables
                else None,
                "mean_cell_cer": _mean([t["cell_cer"] for t in tables]),
                "mean_teds": _mean([t.get("teds") for t in tables if t.get("teds") is not None]),
            },
        },
        "pages": pages_result,
        "warnings": warnings,
    }
    eval_dir = builder._project_dir(project_id) / "eval" / f"eval_{int(__import__('time').time())}"
    eval_dir.mkdir(parents=True, exist_ok=True)
    (eval_dir / "report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    report["eval_dir"] = str(eval_dir)
    return report


def _agg_layout(pages: list[dict], key: str = "layout") -> dict:
    layouts = [p[key] for p in pages if key in p]
    n_gt = sum(layout["n_gt"] for layout in layouts)
    n_pred = sum(layout["n_pred"] for layout in layouts)
    matched = sum(layout["matched"] for layout in layouts)
    ious = [layout["mean_iou"] for layout in layouts if layout["matched"]]
    per_label: dict[str, dict] = {}
    for layout in layouts:
        for label, counts in layout.get("per_label", {}).items():
            total = per_label.setdefault(label, {"n_gt": 0, "n_pred": 0, "matched": 0})
            for field in total:
                total[field] += counts[field]
    for counts in per_label.values():
        precision = counts["matched"] / counts["n_pred"] if counts["n_pred"] else 0.0
        recall = counts["matched"] / counts["n_gt"] if counts["n_gt"] else 0.0
        counts.update(precision=precision, recall=recall, f1=_f1(precision, recall))
    precision = matched / n_pred if n_pred else 0.0
    recall = matched / n_gt if n_gt else 0.0
    return {
        "n_gt": n_gt,
        "n_pred": n_pred,
        "matched": matched,
        "precision": precision,
        "recall": recall,
        "f1": _f1(precision, recall),
        "mean_iou_of_matched": _mean(ious),
        "per_label": per_label,
    }


def _agg_order(pages: list[dict]) -> dict:
    lev = [p["order"]["levenshtein_norm"] for p in pages]
    exact = sum(1 for p in pages if p["order"]["exact"])
    return {
        "mean_levenshtein_norm": _mean(lev),
        "exact_pct": (exact / len(pages) * 100) if pages else None,
    }


def _mean(values: list[float]) -> float | None:
    return sum(values) / len(values) if values else None


def evaluate_with_baseline(
    project_id: int,
    *,
    server_url: str | None,
    model: str | None,
    with_text: bool,
    limit: int,
    lang: str,
    baseline_server_url: str | None = None,
    baseline_model: str | None = None,
    cancel_event: threading.Event | None = None,
) -> dict:
    """Evaluate the model and, when a baseline is given, the deltas against it."""
    result = evaluate_project(
        project_id,
        server_url=server_url,
        model=model,
        with_text=with_text,
        limit=limit,
        lang=lang,
        cancel_event=cancel_event,
    )
    if baseline_server_url or baseline_model:
        if cancel_event is not None and cancel_event.is_set():
            raise _EvaluationCancelled
        baseline = evaluate_project(
            project_id,
            server_url=baseline_server_url,
            model=baseline_model,
            with_text=with_text,
            limit=limit,
            lang=lang,
            cancel_event=cancel_event,
        )
        result["baseline"] = baseline
        result["comparison"] = {
            "layout_recall_delta": result["aggregates"]["layout"]["recall"]
            - baseline["aggregates"]["layout"]["recall"],
            "layout_precision_delta": result["aggregates"]["layout"]["precision"]
            - baseline["aggregates"]["layout"]["precision"],
            "text_cer_delta": (result["aggregates"]["text"]["mean_cer"] or 0)
            - (baseline["aggregates"]["text"]["mean_cer"] or 0),
            # None when either side had no page to measure (e.g. the baseline was down).
            "order_delta": None
            if None
            in (
                ours := result["aggregates"]["order"]["mean_levenshtein_norm"],
                theirs := baseline["aggregates"]["order"]["mean_levenshtein_norm"],
            )
            else ours - theirs,
        }
    return result


class _EvaluationCancelled(Exception):
    """Internal signal raised when an active evaluation is cancelled cooperatively."""


# Exact TEDS costs seconds per large table (about 9 s for 80x12), so an evaluation
# can outlast an HTTP request. It runs in a thread; the page polls the status, which
# is also written to `eval/eval_state.json` so a backend restart neither forgets the
# last report nor leaves a run that no thread will finish shown as running.
_JOBS: dict[int, dict] = {}
_JOBS_LOCK = threading.Lock()


def _state_path(project_id: int) -> Path:
    return builder._project_dir(project_id) / "eval" / "eval_state.json"  # noqa: SLF001


def _serializable_job(job: dict) -> dict:
    return {k: v for k, v in job.items() if k != "cancel_event"}


def _save_state(project_id: int, job: dict) -> None:
    path = _state_path(project_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(_serializable_job(job), ensure_ascii=False), encoding="utf-8")
    tmp.replace(path)


def start_evaluation(project_id: int, *, lang: str = "it", **kwargs) -> dict:
    """Start the evaluation in the background; one at a time per project."""
    with _JOBS_LOCK:
        existing_state = _JOBS.get(project_id, {}).get("state")
        if existing_state in {"running", "cancelling"}:
            return {"started": False, "state": existing_state}
        cancel_event = threading.Event()
        job = {
            "state": "running",
            "error": None,
            "report": None,
            "lang": lang,
            "cancel_event": cancel_event,
        }
        _JOBS[project_id] = job
        _save_state(project_id, job)

    def worker() -> None:
        outcome: dict
        try:
            outcome = {
                "report": evaluate_with_baseline(
                    project_id, lang=lang, cancel_event=cancel_event, **kwargs
                ),
                "state": "done",
            }
        except _EvaluationCancelled:
            outcome = {"state": "cancelled", "error": None, "report": None}
        except Exception as exc:  # noqa: BLE001 - the error goes to the status, not lost
            if cancel_event.is_set():
                outcome = {"state": "cancelled", "error": None, "report": None}
            else:
                outcome = {"error": str(exc), "state": "error"}
        with _JOBS_LOCK:
            if cancel_event.is_set() and outcome["state"] != "cancelled":
                outcome = {"state": "cancelled", "error": None, "report": None}
            try:
                # Disk first: whoever sees the evaluation ended must find it there after a restart.
                _save_state(project_id, {**job, **outcome})
            except OSError:
                pass  # the in-memory status still answers until the next restart
            job.update(outcome)

    threading.Thread(target=worker, name=f"evaluate-{project_id}", daemon=True).start()
    return {"started": True, "state": "running"}


def cancel_evaluation(project_id: int) -> dict:
    """Cooperatively cancel an active evaluation job, or return current status if idle/done."""
    with _JOBS_LOCK:
        job = _JOBS.get(project_id)
        if job is not None and job.get("state") in {"running", "cancelling"}:
            event = job.get("cancel_event")
            if isinstance(event, threading.Event):
                event.set()
            if job.get("state") == "running":
                job["state"] = "cancelling"
                try:
                    _save_state(project_id, job)
                except OSError:
                    pass
    return evaluation_status(project_id)


def evaluation_status(project_id: int) -> dict:
    with _JOBS_LOCK:
        job = _JOBS.get(project_id)
        status = dict(job) if job is not None else None
    if status is None:
        try:
            status = json.loads(_state_path(project_id).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {"state": "idle"}
        if status.get("state") in {"running", "cancelling"}:
            # No thread of this process runs it: the backend restarted mid-run.
            status.update(
                state="error", error=msg("eval_interrupted", status.get("lang")), report=None
            )
    status.pop("lang", None)
    status.pop("cancel_event", None)
    return status
