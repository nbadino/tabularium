"""Orchestration of the prefill (pseudo-labeling): the logic, not the HTTP.

The router (``api/prelabel.py``) stays the door: authorisation, request schema and choice of the
engine. The rest is here — filtering the detections, promotion to table, replacement of existing
blocks, writing the grids — so the use case can be read and tested without the server.
"""

from __future__ import annotations

import copy
import logging
import threading
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import ExitStack
from dataclasses import dataclass

from fastapi import HTTPException

from ..adapters import blocks as blockstore
from ..adapters import projects as projectstore
from ..domain import otsl, table_headers
from ..domain.consensus import iou
from ..domain.prefill import (
    _TABLE_MIN_COLS,
    _TABLE_MIN_ROWS,
    _dedupe_model_items,
    _nms_lite,
    _scale_bbox,
    _table_cluster,
)
from ..errors import AppError, raise_mapped_error
from . import labeling, model_labels, table_detect, table_guard, table_hint
from . import ocr as ocrmod
from . import pages as pagesvc
from .i18n import msg
from .inference import OutputTruncated
from .model_adapters import supported_prefill_modes
from .table_provenance import with_cell_provenance

log = logging.getLogger(__name__)


@dataclass
class PrelabelOptions:
    """The decisions the user takes in the prefill dialog."""

    mode: str = "replace_all"
    confidence: float = 0.5
    min_size: int = 10
    # The native path avoids a second round when the model already returns structure and content
    # (Unlimited-OCR-2, MonkeyOCRv2 END2END).
    model_mode: str = "native"
    table_promote: bool = True
    # Present when the orchestration comes from a persistent bulk run. It ties every draft to
    # its provenance without changing the historical behaviour of the prefill on a single page.
    recognition_run_id: int | None = None
    # True when the result was read on the scan's own pixels before this call (an
    # imported result): the page must not be straightened under it, and a page whose
    # canvas already is a straightened master cannot take it.
    keep_source_pixels: bool = False


def _looks_like_table(image, bbox: list[int]) -> bool:
    """True when the crop has the structure of a space-aligned table.

    DEPRECATED: it rests on `table_detect` (geometric path, see that module's header). It is the
    OCR prefill's promotion to `Table`, on its way out together with the detector.
    """
    x1, y1, x2, y2 = bbox
    if x2 - x1 < 50 or y2 - y1 < 50:
        return False
    try:
        detection = table_detect.detect_grid(image.crop((x1, y1, x2, y2)))
    except Exception:  # noqa: BLE001
        return False
    if detection.rows < _TABLE_MIN_ROWS or detection.cols < _TABLE_MIN_COLS:
        return False
    # The inner boundaries must be attested on most of the rows: sporadic alignments happen in
    # justified prose too.
    internal = detection.column_support[1:-1]
    if not internal:
        return False
    solid = sum(1 for s in internal if s >= 0.5 * detection.rows)
    return solid >= _TABLE_MIN_COLS - 1


def _recognize_table(
    client, image, bbox: list[int], on_delta=None, cancel_event=None, hint: str | None = None
) -> dict:
    """Grid of a table: row boundaries from the geometry, text from the model."""
    x1, y1, x2, y2 = bbox
    crop = image.crop((x1, y1, x2, y2))
    row_bounds: list[int] | None = None
    try:
        detection = table_detect.detect_grid(crop)
        row_bounds = [round(h * crop.height) for h in detection.hlines]
    except Exception:  # noqa: BLE001
        row_bounds = None
    return client.table_grid(
        crop, row_bounds=row_bounds, on_delta=on_delta, cancel_event=cancel_event, hint=hint
    )


def _ocr_table_grid(image, bbox: list[int], engine, min_score: float) -> dict | None:
    """Grid + prefilled cells for a table block through local OCR.

    Structure from the geometric detector, text cell by cell: it is the only way line OCR stops
    merging the columns. Cells with text are born `verified=False`: they are a proposal, not
    confirmed transcriptions.
    """
    x1, y1, x2, y2 = bbox
    crop = image.crop((x1, y1, x2, y2))
    try:
        detection = table_detect.detect_grid(crop)
        cells, _stats = table_detect.fill_cells(
            crop,
            detection.vlines,
            detection.hlines,
            engine,
            pitch=int(detection.diagnostics.get("pitch_px", 20)),
            min_score=min_score,
        )
    except Exception:  # noqa: BLE001
        return None
    cells = [
        {
            **c,
            "source": "ocr" if (c.get("text") or "").strip() else "manual",
            "verified": not (c.get("text") or "").strip(),
        }
        for c in cells
    ]
    return {
        "rows": detection.rows,
        "cols": detection.cols,
        "cells": cells,
        "phantom_cols": [],
        "vlines": detection.vlines,
        "hlines": detection.hlines,
    }


def native_mode(adapter) -> str:
    """Return the vendor's default path for this adapter.

    The number of passes is a property of the model, not a global preference: MonkeyOCRv2 and
    MinerU use layout + crops; Qwen, TeleOCR and Paddle run their official parsers; Unlimited
    and dots.mocr use the complete generation. An available prompt is not enough to declare
    native support: when the vendor's workflow is not integrated, the prefill must stop.
    """
    mode = getattr(adapter, "native_prefill_mode", None)
    if mode == "official":
        if getattr(adapter, "page_layout_fallback", None) == "official-pipeline":
            return mode
    elif mode == "end2end":
        try:
            adapter.prompt_for("end2end")
            return mode
        except NotImplementedError:
            pass
    elif mode == "two_stage":
        try:
            adapter.prompt_for("layout")
            return mode
        except NotImplementedError:
            pass
    raise ValueError(
        f"adapter '{adapter.adapter_id}': the vendor's native workflow is not integrated in the "
        "prefill yet"
    )


def native_page_items(client, image, *, on_delta=None, cancel_event=None) -> list[dict]:
    """Blocks of a page from the adapter's native "official" path.

    The adapter declares which client method runs its official pipeline
    (`native_runner`), so adding a model is a declaration, not a branch here. The
    methods return bbox 0–1000 + label + content in one pass; the client adapts each
    vendor's coordinate convention before returning.
    """
    runner = getattr(client.adapter, "native_runner", None)
    if not runner:
        raise RuntimeError(
            f"adapter '{client.adapter.adapter_id}': the vendor's native workflow is not "
            "integrated in the prefill yet"
        )
    method = getattr(client, f"{runner}_native_page", None)
    if not callable(method):
        raise RuntimeError(
            f"adapter '{client.adapter.adapter_id}': native runner '{runner}_native_page' does not "
            "exist in the client"
        )
    return method(image, on_delta=on_delta, cancel_event=cancel_event)


def _beside_kept_work(conn, page_id: int, mode: str, new: list[dict]) -> list[dict]:
    """`replace_drafts` keeps the human blocks: a new draft on top of one would be a duplicate."""
    if mode != "replace_drafts":
        return new
    boxes = conn.kept_boxes(page_id)
    return [k for k in new if not any(iou(k["bbox"], box) >= 0.8 for box in boxes)]


def _project_schema_labels(project_id: int) -> list:
    """The project's classes (default + custom) for the native → canonical bridge."""
    return labeling.project_schema(projectstore.settings_json(project_id)).labels


def _project_table_hint(project_id: int) -> str:
    """The project's table schema hint (see `services/table_hint.py`)."""
    return table_hint.get_table_hint(projectstore.settings_json(project_id))


def grid_from_table_content(raw_content: str) -> dict | None:
    """The grid a model's own table content describes, before any repair of ours.

    A whole-page result follows the official parsing format: a table is often HTML,
    not OTSL, so HTML is converted first (the OTSL parser would read every HTML tag
    as one row). None when the content describes no rows or columns.
    """
    content = otsl.html_to_otsl(raw_content) if "<table" in raw_content.lower() else raw_content
    candidate = table_headers.repair_flat_header(otsl.otsl_to_grid(content))
    return candidate if candidate.get("rows") and candidate.get("cols") else None


def finished_model_grid(grid: dict, structure_guard, model: str) -> dict:
    """A model's grid as the prefill stores it: structure guard applied, cells marked as its draft."""
    return with_cell_provenance(
        table_guard.apply(grid, structure_guard), f"model:{model}", generated=True
    )


def model_prelabel_events(
    project_id: int,
    page_ids: list[int],
    opts: PrelabelOptions,
    client,
    lang: str,
    on_output=None,
    cancel_event: threading.Event | None = None,
    writer=None,
):
    """Event version of the model prefill: a generator that emits an event for every block
    written, so the SSE endpoint can make the page appear on the canvas progressively instead
    of making everyone wait for all of it.

    Events: ``page`` (start of page), ``output`` (raw delta of the model), ``block`` (block
    inserted, with its grid when a table), ``page_done`` (summary identical to the batch
    response), ``error`` (page skipped, with the reason). The DB write stays here: the event
    leaves only after the INSERT — what the UI shows is what really exists on the server.

    `writer` replaces the unit of work (default `blockstore.writing`): a consensus run passes
    `blockstore.reading_only`, which runs the same pipeline and emits the same events without
    writing a block, a grid or a revision.
    """
    # `native` is resolved into the adapter's native path once.
    mm = opts.model_mode
    if mm == "native":
        mm = native_mode(client.adapter)
    adapter_id = getattr(getattr(client, "adapter", None), "adapter_id", None)
    # The PROJECT's classes (default + custom): a native label is translated into the project's
    # canonical vocabulary. Before, only the default taxonomy was used, so the researcher's
    # custom classes were silently coerced to `Text`.
    schema_labels = _project_schema_labels(project_id)
    table_hint_text = _project_table_hint(project_id)
    structure_guard = table_guard.resolve(projectstore.settings_json(project_id))
    bulk_conc = (
        int(getattr(getattr(client, "adapter", None), "bulk_page_concurrency", 1) or 1)
        if mm == "official" and len(page_ids) > 1
        else 1
    )
    lookahead_pool: ThreadPoolExecutor | None = (
        ThreadPoolExecutor(max_workers=min(bulk_conc, len(page_ids))) if bulk_conc > 1 else None
    )
    lookahead_snapshots: dict[int, tuple[dict, bool]] = {}
    lookahead_futures: dict[int, Future] = {}
    next_submit_idx = 0

    def _run_official_lookahead(p_dict: dict, may_tf: bool) -> list[dict] | None:
        if cancel_event is not None and cancel_event.is_set():
            return None
        ahead_img = pagesvc.peek_page_image_for_prefetch(p_dict, may_transform=may_tf)
        if ahead_img is None:
            return None
        ahead_client = copy.copy(client)
        if hasattr(ahead_client, "_next_page_prefetch"):
            ahead_client._next_page_prefetch = None
        return native_page_items(ahead_client, ahead_img, on_delta=None, cancel_event=cancel_event)

    with ExitStack() as stack, (writer or blockstore.writing)() as conn:
        if lookahead_pool is not None:
            stack.callback(lambda: lookahead_pool.shutdown(wait=False, cancel_futures=True))
            for p_id in page_ids:
                row_snap = conn.page(p_id, project_id)
                if row_snap is not None:
                    has_blk = conn.has_blocks(p_id)
                    lookahead_snapshots[p_id] = (
                        dict(row_snap),
                        opts.mode in {"replace", "replace_all"} or not has_blk,
                    )
            conn.commit()
            while next_submit_idx < min(bulk_conc, len(page_ids)):
                cand_pid = page_ids[next_submit_idx]
                next_submit_idx += 1
                snap = lookahead_snapshots.get(cand_pid)
                if snap is not None:
                    lookahead_futures[cand_pid] = lookahead_pool.submit(
                        _run_official_lookahead,
                        snap[0],
                        snap[1],
                    )

        for page_index, pid in enumerate(page_ids):
            if cancel_event is not None and cancel_event.is_set():
                return
            page = conn.page(pid, project_id)
            if page is None:
                raise AppError(404, "page_not_in_project", params={"id": pid})
            keeps_blocks = conn.has_blocks(pid)
            next_prefetch_snapshot: tuple[dict, bool] | None = None
            if lookahead_pool is None and mm == "official" and page_index + 1 < len(page_ids):
                runner_name = getattr(getattr(client, "adapter", None), "native_runner", None)
                if runner_name and callable(getattr(client, f"{runner_name}_prefetch_page", None)):
                    nxt_row = conn.page(page_ids[page_index + 1], project_id)
                    if nxt_row is not None:
                        nxt_keeps = conn.has_blocks(page_ids[page_index + 1])
                        next_prefetch_snapshot = (
                            dict(nxt_row),
                            opts.mode in {"replace", "replace_all"} or not nxt_keeps,
                        )
            # The SELECT opens a read transaction. Closing it before calling the model keeps
            # inference (minutes) from holding the lock and making concurrent "delete
            # annotations"/autosaves fail.
            conn.commit()
            if lookahead_pool is not None and next_submit_idx < len(page_ids):
                cand_pid = page_ids[next_submit_idx]
                next_submit_idx += 1
                snap = lookahead_snapshots.get(cand_pid)
                if snap is not None:
                    lookahead_futures[cand_pid] = lookahead_pool.submit(
                        _run_official_lookahead,
                        snap[0],
                        snap[1],
                    )
            elif next_prefetch_snapshot is not None:
                nxt_dict, nxt_may_transform = next_prefetch_snapshot
                runner_name = getattr(client.adapter, "native_runner", None)
                prefetch_fn = getattr(client, f"{runner_name}_prefetch_page", None)
                if callable(prefetch_fn):
                    prefetch_fn(
                        lambda nd=nxt_dict, mt=nxt_may_transform: (
                            pagesvc.peek_page_image_for_prefetch(
                                nd,
                                may_transform=mt,
                            )
                        )
                    )
            yield {"type": "page", "page_id": pid}
            if opts.keep_source_pixels and pagesvc.has_active_transform(page):
                yield {
                    "type": "error",
                    "page_id": pid,
                    "message": str(msg("result_needs_source_pixels", lang)),
                }
                continue
            try:
                # Only replace_all clears the blocks the rotation would misplace.
                image, applied_angle = pagesvc.maybe_auto_deskew(
                    page,
                    may_transform=not opts.keep_source_pixels
                    and (opts.mode in {"replace", "replace_all"} or not keeps_blocks),
                )
            except HTTPException as exc:
                yield {"type": "error", "page_id": pid, "message": str(exc.detail)}
                continue
            if image is None:
                yield {
                    "type": "error",
                    "page_id": pid,
                    "message": str(msg("image_not_available", lang)),
                }
                continue

            page_mode = mm
            try:
                output_phases: dict[int, str] = {}

                def emit(delta: str, phase: str = "model") -> None:
                    if on_output and delta:
                        # MinerU/Paddle can return OTSL directly even during the phase nominally
                        # called ``layout`` (page dominated by a table). The phase the UI shows
                        # must describe the actual payload, otherwise the user sees "layout" and
                        # a table dump that looks unparsed.
                        if phase == "layout" and otsl.looks_like_otsl(delta):
                            output_phases[pid] = "table"
                        visible_phase = output_phases.get(pid, phase)
                        on_output(
                            {
                                "type": "output",
                                "page_id": pid,
                                "phase": visible_phase,
                                "text": delta,
                            }
                        )

                def call_live(method, *args, phase: str, on_retry=None, **extra):
                    """Compatibility with legacy clients/mocks without on_delta."""

                    def callback(delta):
                        return emit(delta, phase)

                    try:
                        kwargs = {"on_delta": callback, "cancel_event": cancel_event, **extra}
                        if on_retry is not None:
                            kwargs["on_retry"] = on_retry
                        return method(*args, **kwargs)
                    except TypeError as exc:
                        if not any(
                            key in str(exc)
                            for key in ("on_delta", "cancel_event", "on_retry", *extra)
                        ):
                            raise
                        try:
                            return method(*args, on_delta=callback, **extra)
                        except TypeError as retry_exc:
                            if "on_delta" not in str(retry_exc):
                                raise
                            return method(*args)

                if mm == "official":
                    ahead_fut = lookahead_futures.pop(pid, None)
                    ahead_items = ahead_fut.result() if ahead_fut is not None else None
                    items = (
                        ahead_items
                        if ahead_items is not None
                        else native_page_items(
                            client,
                            image,
                            on_delta=lambda delta: emit(delta, "layout"),
                            cancel_event=cancel_event,
                        )
                    )
                elif mm == "end2end":
                    try:
                        items = call_live(
                            client.end2end,
                            image,
                            phase="end2end",
                            on_retry=lambda: (
                                on_output
                                and on_output(
                                    {"type": "output_reset", "page_id": pid, "phase": "end2end"}
                                )
                            ),
                        )
                    except OutputTruncated:
                        # A dense page does not fit in the output budget (2 out of 11 in the
                        # Calcutta benchmark): two-stage recovers it. The page's summary
                        # declares the path used.
                        if not supported_prefill_modes(client.adapter)["supports_two_stage"]:
                            raise
                        if on_output:
                            on_output({"type": "output_reset", "page_id": pid, "phase": "end2end"})
                        page_mode = "two_stage"
                        items = call_live(client.layout, image, phase="layout")
                elif getattr(client.adapter, "page_layout_fallback", None) == "ocr":
                    detector = ocrmod.OcrEngine()
                    if not detector.available:
                        raise RuntimeError(
                            "PaddleOCR-VL requires a local detector for the layout (enable "
                            "RapidOCR or use MonkeyOCRv2/MinerU2.5)"
                        )
                    detections = detector.detect(image)
                    items = [
                        {
                            "bbox": [
                                round(d["bbox"][0] / image.width * 1000),
                                round(d["bbox"][1] / image.height * 1000),
                                round(d["bbox"][2] / image.width * 1000),
                                round(d["bbox"][3] / image.height * 1000),
                            ],
                            "label": "Text",
                            "content": d.get("text") or "",
                            "score": d.get("score", 0),
                        }
                        for d in detections
                        if d.get("score", 0) >= opts.confidence
                    ]
                else:
                    items = call_live(client.layout, image, phase="layout")
            except RuntimeError as exc:
                yield {"type": "error", "page_id": pid, "message": str(exc)}
                continue

            # End2end can produce the same bbox many times when the decoder enters a repetitive
            # sequence. Deduplicating before the DB avoids a column of identical drafts and
            # keeps the first reading order the model emitted.
            items = _dedupe_model_items(items)

            width, height = page["width"], page["height"]
            kept = []
            unmapped: dict[str, int] = {}
            for item in items:
                bbox = _scale_bbox(item, width, height)
                if bbox[2] - bbox[0] < opts.min_size or bbox[3] - bbox[1] < opts.min_size:
                    continue
                # Native → canonical bridge. A label outside the taxonomy does not enter in
                # silence: it is counted and declared in the summary, and the block falls back
                # to `Text` (the UI shows it and the user can add the alias or the class).
                resolved = model_labels.resolve_native_label(
                    item["label"], schema_labels, adapter_id
                )
                if resolved is None:
                    raw = str(item["label"] or "").strip() or "—"
                    unmapped[raw] = unmapped.get(raw, 0) + 1
                    resolved = "Text"
                kept.append(
                    {
                        "bbox": bbox,
                        "label": resolved,
                        "content": str(item.get("content") or "").strip(),
                        # A block that goes on across a page break (Unlimited-OCR 2
                        # `cross_`/`append_`): the exports join the pieces.
                        **(
                            {"continuation": item["continuation"]}
                            if item.get("continuation")
                            else {}
                        ),
                    }
                )

            # The base model labels an index page's register `Text`: recognising a table
            # *without rules* is exactly what fine-tuning must teach it. Meanwhile there is no
            # need to ask the model for the decision: the geometry proves it. A block with a
            # regular grid of several columns attested on many rows is a table, and is promoted
            # before recognition.
            tables = 0
            # On the Paddle+OCR detector path the first stage returns lines, not a Table block.
            # We apply the same geometric promotion as the local OCR engine before recognising
            # the crops: so Paddle's second stage receives the whole register and can return
            # HTML/OTSL with columns and merged cells.
            if (
                mm != "official"
                and getattr(getattr(client, "adapter", None), "page_layout_fallback", None) == "ocr"
                and opts.table_promote
            ):
                candidate = _table_cluster(kept)
                if candidate and _looks_like_table(image, candidate[0]):
                    table_bbox, consumed = candidate
                    consumed_set = set(consumed)
                    kept = [k for i, k in enumerate(kept) if i not in consumed_set]
                    kept.append({"bbox": table_bbox, "label": "Table", "content": ""})
                    kept.sort(key=lambda k: (k["bbox"][1], k["bbox"][0]))
            for k in kept:
                if (
                    opts.table_promote
                    and adapter_id != "llamaindex-ocria-1"
                    and k["label"] in ("Table", "Text")
                    and _looks_like_table(image, k["bbox"])
                ):
                    k["label"] = "Table"
                    tables += 1
            # Native runners return Table blocks directly; the loop above only
            # counts geometric promotions. Report the actual number of table
            # drafts regardless of which path classified them.
            tables = sum(1 for k in kept if k["label"] == "Table")

            replaced = conn.replace_blocks(pid, opts.mode)
            kept = _beside_kept_work(conn, pid, opts.mode, kept)
            # The DELETE of `_replaced_blocks` opens a write transaction that, without a commit,
            # would stay open through ALL of the page's inference (minutes): every other
            # concurrent write (annotation sync, recognition run) would wait for the
            # busy_timeout and then fail with a 500 "database is locked". We release the lock at
            # once; the new blocks arrive below, one commit each.
            conn.commit()
            grids = 0
            table_repairs = 0
            table_sources: list[str] = []
            for i, k in enumerate(kept, start=1):
                # In two-stage the first round produces only geometry/classes: the text must be
                # recognised on the block's native crop. Without this step the UI showed correct
                # bboxes but empty textareas, giving the impression that inference had failed.
                if (
                    page_mode == "two_stage"
                    and k["label"] not in {"Column", "Picture"}
                    and not k.get("content")
                    and not (
                        k["label"] == "Table"
                        and getattr(client.adapter, "table_recognition_strategy", None)
                        == "full_crop"
                    )
                ):
                    try:
                        x1, y1, x2, y2 = k["bbox"]
                        crop = image.crop((x1, y1, x2, y2))
                        k["content"] = call_live(
                            client.recognize,
                            crop,
                            k["label"],
                            phase="text",
                            hint=table_hint_text,
                        )
                    except Exception as exc:  # noqa: BLE001
                        k["error"] = f"{k['bbox']}: {exc}"
                if cancel_event is not None and cancel_event.is_set():
                    # Stop before any write: with one commit per block (below) every INSERT is
                    # already final, so here there is no rollback left that could make up for
                    # it.
                    return
                block_id = conn.insert_block(
                    pid,
                    label=k["label"],
                    points=[[k["bbox"][0], k["bbox"][1]], [k["bbox"][2], k["bbox"][3]]],
                    content=k.get("content", ""),
                    order_idx=i,
                    prefill_source=f"model:{client.model}:{page_mode}",
                    recognition_run_id=opts.recognition_run_id,
                )
                grid_json = None
                if k["label"] == "Table":
                    # END2END can already contain OTSL. When it is not valid (or the layout
                    # geometrically promoted a Text to Table), we fall back to recognising the
                    # crop. The fallback is measurable and declared in the result, not a silent
                    # substitution.
                    grid = None
                    used_end2end_content = False
                    if page_mode in {"end2end", "official"} and k.get("content"):
                        try:
                            candidate = grid_from_table_content(k["content"])
                            if candidate is not None:
                                grid = candidate
                                used_end2end_content = True
                        except Exception:  # noqa: BLE001
                            grid = None
                    try:
                        if grid is None:
                            if page_mode == "official" and client.adapter.adapter_id in {
                                "teleocr",
                                "mineru2.5",
                                "llamaindex-ocria-1",
                            }:
                                # These producer-owned runners have already
                                # recognized and post-processed the table.
                                # Do not substitute a separate crop workflow
                                # when their native result cannot be parsed.
                                k["error"] = (
                                    f"invalid native {client.adapter.adapter_id} table output: table left for review"
                                )
                            else:
                                grid = _recognize_table(
                                    client,
                                    image,
                                    k["bbox"],
                                    on_delta=lambda d: emit(d, "table"),
                                    cancel_event=cancel_event,
                                    hint=table_hint_text,
                                )
                    except Exception as exc:  # noqa: BLE001
                        k["error"] = f"{k['bbox']}: {exc}"
                        grid = None
                    if grid and grid["rows"]:
                        grid = finished_model_grid(grid, structure_guard, client.model)
                        table_repairs += len(grid.get("structure_repairs") or [])
                        conn.upsert_grid(block_id, grid)
                        grids += 1
                        source = "end2end" if used_end2end_content else "table_crop_fallback"
                        k["table_source"] = source
                        table_sources.append(source)
                        grid_json = grid
                # Commit right after every write: the event that follows declares "what the UI
                # shows really exists on the server" — but a row inside an open transaction is
                # not visible to the other connections. And above all: between one block and the
                # next there is inference (second stage, table crops) and the write lock must
                # not survive those seconds.
                conn.commit()

                yield {
                    "type": "block",
                    "page_id": pid,
                    "block": {
                        "id": block_id,
                        "label": k["label"],
                        "points": [[k["bbox"][0], k["bbox"][1]], [k["bbox"][2], k["bbox"][3]]],
                        "content": k.get("content", ""),
                        "order_idx": i,
                        "prefill_source": f"model:{client.model}:{page_mode}",
                        "grid": grid_json,
                        "error": k.get("error"),
                        # A block that goes on (`cross`) or goes on from (`append`)
                        # another page, for the exports that join them.
                        **({"continuation": k["continuation"]} if k.get("continuation") else {}),
                    },
                }

            revision = conn.bump_revision(pid) if (replaced["blocks"] or kept) else None
            yield {
                "type": "page_done",
                "page_id": pid,
                "summary": {
                    "page_id": pid,
                    "annotation_revision": revision,
                    "detected": len(items),
                    "inserted": len(kept),
                    "tables": tables,
                    "grids": grids,
                    "mode": opts.mode,
                    "replaced_blocks": replaced["blocks"],
                    "replaced_grids": replaced["grids"],
                    "model_mode": page_mode,
                    "table_sources": table_sources,
                    "table_structure_repairs": table_repairs,
                    "deskew_angle": applied_angle,
                    "unmapped_labels": unmapped,
                },
            }


def _collect_summaries(events) -> list[dict]:
    """Consume an event generator and rebuild the batch response.

    The batch path (POST /prelabel) stays identical to before: same response schema, same tests.
    Streaming is a different consumer of the same orchestration, not a second logic.
    """
    summaries: list[dict] = []
    for ev in events:
        if ev["type"] == "page_done":
            summaries.append(ev["summary"])
        elif ev["type"] == "error":
            summaries.append(
                {"page_id": ev["page_id"], "detected": 0, "inserted": 0, "error": ev["message"]}
            )
    return summaries


def model_prelabel_pages(
    project_id: int, page_ids: list[int], opts: PrelabelOptions, client, lang: str
) -> list[dict]:
    """Drafts produced by the base MonkeyOCRv2 model served by vLLM.

    Unlike line OCR, the model returns blocks **already classified** and in the reading order it
    proposes: an index page comes out with its `Table` block instead of hundreds of `Text`
    lines. The coordinates arrive normalised 0–1000 and are brought back to page pixels.
    """
    return _collect_summaries(model_prelabel_events(project_id, page_ids, opts, client, lang))


def ocr_prelabel_events(
    project_id: int, page_ids: list[int], opts: PrelabelOptions, engine, lang: str
):
    """Event version of `ocr_prelabel_pages` (see `model_prelabel_events`)."""
    with blockstore.writing() as conn:
        for pid in page_ids:
            page = conn.page(pid, project_id)
            if page is None:
                raise AppError(404, "page_not_in_project", params={"id": pid})
            keeps_blocks = conn.has_blocks(pid)
            conn.commit()
            yield {"type": "page", "page_id": pid}
            try:
                # Only replace_all clears the blocks the rotation would misplace.
                image, applied_angle = pagesvc.maybe_auto_deskew(
                    page, may_transform=opts.mode in {"replace", "replace_all"} or not keeps_blocks
                )
            except HTTPException as exc:
                yield {"type": "error", "page_id": pid, "message": str(exc.detail)}
                continue
            if image is None:
                yield {
                    "type": "error",
                    "page_id": pid,
                    "message": str(msg("image_not_available", lang)),
                }
                continue

            try:
                detections = engine.detect(image)
            except Exception as exc:  # noqa: BLE001
                raise_mapped_error(
                    400, "ocr_engine_error", exc, logger=log, params={"engine": engine.name}
                )
            kept = []
            for d in detections:
                if d["score"] < opts.confidence:
                    continue
                bbox = d["bbox"]
                w = bbox[2] - bbox[0]
                h = bbox[3] - bbox[1]
                if w < opts.min_size or h < opts.min_size:
                    continue
                bbox = [
                    max(0, min(round(bbox[0]), page["width"])),
                    max(0, min(round(bbox[1]), page["height"])),
                    max(0, min(round(bbox[2]), page["width"])),
                    max(0, min(round(bbox[3]), page["height"])),
                ]
                if bbox[2] - bbox[0] < opts.min_size or bbox[3] - bbox[1] < opts.min_size:
                    continue
                kept.append({"bbox": bbox, "text": d["text"].strip(), "score": d["score"]})
            kept = _nms_lite(kept)

            # Promotion to table: the largest cluster of consecutive lines that the geometry
            # proves to be a grid becomes a `Table` block with prefilled cells; the lines
            # outside the cluster (masthead, issue number) stay `Text`.
            table_bbox: list[int] | None = None
            if opts.table_promote:
                candidate = _table_cluster(kept)
                if candidate and _looks_like_table(image, candidate[0]):
                    table_bbox, consumed = candidate
                    consumed_set = set(consumed)
                    kept = [k for i, k in enumerate(kept) if i not in consumed_set]

            kept = ocrmod.merge_line_detections(kept)

            outputs: list[dict] = [
                {
                    "label": "Text",
                    "bbox": k["bbox"],
                    "content": k["text"],
                    "prefill": f"{engine.name}:{k['score']:.4f}",
                }
                for k in kept
            ]
            if table_bbox:
                outputs.append(
                    {
                        "label": "Table",
                        "bbox": table_bbox,
                        "content": "",
                        "prefill": f"{engine.name}:table",
                    }
                )
            # Reading order: from top to bottom (and from the left), the same convention as
            # manual annotation. Keep paragraph order within multi-column bands.
            if table_bbox:
                outputs.sort(key=lambda o: (o["bbox"][1], o["bbox"][0]))

            replaced = conn.replace_blocks(pid, opts.mode)
            outputs = _beside_kept_work(conn, pid, opts.mode, outputs)
            # As in model_prelabel_events: release at once the write lock opened by the DELETE,
            # before inference on the crops.
            conn.commit()
            grids = 0
            for i, o in enumerate(outputs, start=1):
                block_id = conn.insert_block(
                    pid,
                    label=o["label"],
                    points=[[o["bbox"][0], o["bbox"][1]], [o["bbox"][2], o["bbox"][3]]],
                    content=o["content"],
                    order_idx=i,
                    prefill_source=o["prefill"],
                    recognition_run_id=opts.recognition_run_id,
                )
                grid_json = None
                if o["label"] == "Table":
                    grid = _ocr_table_grid(image, o["bbox"], engine, min_score=0.0)
                    if grid:
                        conn.upsert_grid(block_id, grid)
                        grids += 1
                        grid_json = grid
                # Commit per blocco: v. model_prelabel_events.
                conn.commit()

                yield {
                    "type": "block",
                    "page_id": pid,
                    "block": {
                        "id": block_id,
                        "label": o["label"],
                        "points": [[o["bbox"][0], o["bbox"][1]], [o["bbox"][2], o["bbox"][3]]],
                        "content": o["content"],
                        "order_idx": i,
                        "prefill_source": o["prefill"],
                        "grid": grid_json,
                        "error": None,
                    },
                }

            revision = conn.bump_revision(pid) if (replaced["blocks"] or outputs) else None
            yield {
                "type": "page_done",
                "page_id": pid,
                "summary": {
                    "page_id": pid,
                    "annotation_revision": revision,
                    "detected": len(detections),
                    "inserted": len(outputs),
                    "tables": 1 if table_bbox else 0,
                    "grids": grids,
                    "mode": opts.mode,
                    "replaced_blocks": replaced["blocks"],
                    "replaced_grids": replaced["grids"],
                    "deskew_angle": applied_angle,
                },
            }


def ocr_prelabel_pages(
    project_id: int, page_ids: list[int], opts: PrelabelOptions, engine, lang: str
) -> list[dict]:
    """Drafts produced by the local line OCR (RapidOCR/PaddleOCR)."""
    return _collect_summaries(ocr_prelabel_events(project_id, page_ids, opts, engine, lang))
