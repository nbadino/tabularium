#!/usr/bin/env python3
"""Annotate the reference page LSI_17186_015 as a worked example.

It serves two purposes: giving a correct starting point on the page that opened the discussion,
and proving end to end the chain detection → grid → OTSL on the real DB instead of on a
synthetic table.

The annotation is the one discussed: **five blocks**, not three hundred and seventy.

    Title          HISTORIC SHIPPING INDEX     (masthead, only where it appears)
    Issue-number   No. 17,186
    Issue-date     MONDAY, MAY 14, 1973.
    Page-header    A. E. S-ADA                (thumb index, changes on every page)
    Table          the whole register under the running head

The boxes are not written by hand: they are derived from the ink projection inside known bands,
so they stay correct even when the scan is redone or deskewed. The table's grid comes from the
detector and is saved as a draft to correct — in particular the two boundaries the geometry
cannot prove (Vessel|Owner and From|For, both hidden by the leader dots).

Usage:
    python3 scripts/seed_reference_page.py            # dry run
    python3 scripts/seed_reference_page.py --apply
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from app import config  # noqa: E402
from app.domain import otsl  # noqa: E402
from app.services import table_detect  # noqa: E402

PAGE_FILE = "LSI_17186_015.tif"
INK_LEVEL = 128


def _runs(mask: np.ndarray, min_len: int) -> list[tuple[int, int]]:
    out: list[tuple[int, int]] = []
    start: int | None = None
    for i, value in enumerate(mask):
        if value and start is None:
            start = i
        elif not value and start is not None:
            if i - start >= min_len:
                out.append((start, i))
            start = None
    if start is not None and len(mask) - start >= min_len:
        out.append((start, len(mask)))
    return out


def without_rules(ink: np.ndarray) -> np.ndarray:
    """Zero the horizontal rules: they are page structure, not text.

    Without this step every box widens up to the nearest rule, because a rule row has ink on
    almost all the columns.
    """
    cleaned = ink.copy()
    cleaned[ink.sum(axis=1) > 0.5 * ink.shape[1]] = False
    return cleaned


def ink_bbox(
    ink: np.ndarray,
    y0: int,
    y1: int,
    x0: int = 0,
    x1: int | None = None,
    *,
    density: float = 0.15,
    min_run: int = 12,
    min_text_h: int = 8,
) -> tuple[int, int, int, int]:
    """Tight box on the text inside the given band.

    The minimum density and the minimum run length ignore the dark strip the scans have on the
    edge of the sheet: it is dense but only a few pixels wide, so it would pass a density
    threshold and not a width one.
    """
    x1 = x1 or ink.shape[1]
    sub = ink[y0:y1, x0:x1]
    _, width = sub.shape

    # First we tighten vertically, and keep only the bands at least `min_text_h` tall: a partial
    # rule is often two or three pixels, a line of text a few dozen. All the lines of text stay
    # (a two-line masthead keeps both) and the rules drop out.
    ys = _runs(sub.sum(axis=1) > max(2, 0.02 * width), min_text_h)
    if not ys:
        raise SystemExit(f"no text in the band y={y0}..{y1}")
    ty0, ty1 = ys[0][0], ys[-1][1]

    # Then the horizontal density is measured on the height of the text, not on that of the
    # search band, which is always taller and dilutes the threshold.
    band = sub[ty0:ty1]
    text_h = ty1 - ty0
    xs = _runs(band.sum(axis=0) > max(2, density * text_h), 1)
    if not xs:
        raise SystemExit(f"no text column in the band y={y0}..{y1}")

    # The nearby runs are joined *before* applying the minimum width: otherwise a thin stem at
    # the end of a line (the "6" of "17,186") stays an isolated run of a few pixels and is
    # discarded, shortening the box. The dark strip on the edge of the sheet stays isolated
    # instead and drops out. The gap allowed is at most one line height: beyond that it is no
    # longer a space between words but a column gutter. The cap serves blocks several lines tall
    # (the table), where `text_h` is the height of the whole block.
    gap = min(text_h, 48)
    groups: list[list[int]] = []
    for start, end in xs:
        if groups and start - groups[-1][1] < gap:
            groups[-1][1] = end
        else:
            groups.append([start, end])
    groups = [g for g in groups if g[1] - g[0] >= min_run]
    if not groups:
        raise SystemExit(f"no text column in the band y={y0}..{y1}")
    return (groups[0][0] + x0, ty0 + y0, groups[-1][1] + x0, ty1 + y0)


def build_blocks(image: Image.Image) -> list[dict]:
    ink = without_rules(np.asarray(image.convert("L")) < INK_LEVEL)
    height = ink.shape[0]

    # Bands derived from the masthead's two horizontal rules (y≈525 and y≈650), which on this
    # format separate masthead, number row and page body.
    title = ink_bbox(ink, 150, 505)
    number = ink_bbox(ink, 535, 645, 0, 780)
    date = ink_bbox(ink, 535, 645, 900, 2200)
    running = ink_bbox(ink, 655, 702, 2200, min_text_h=5)
    # The body begins under the thumb index, not under the rule. Here the density must be low:
    # the columns on the right (For, Latest Report) are full only on a fraction of the rows and
    # would be cut out.
    body = ink_bbox(ink, running[3] + 4, height, density=0.005, min_run=20)

    return [
        {"label": "Title", "bbox": title, "content": "HISTORIC SHIPPING INDEX"},
        {"label": "Issue-number", "bbox": number, "content": "No. 17,186"},
        {"label": "Issue-date", "bbox": date, "content": "MONDAY, MAY 14, 1973."},
        {"label": "Page-header", "bbox": running, "content": "A. E. S-ADA"},
        {"label": "Table", "bbox": body, "content": ""},
    ]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()

    conn = sqlite3.connect(config.DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    page = conn.execute("SELECT * FROM pages WHERE rel_path LIKE ?", (f"%{PAGE_FILE}",)).fetchone()
    if page is None:
        print(f"page {PAGE_FILE} not registered")
        return 1

    existing = conn.execute(
        "SELECT COUNT(*) AS n FROM blocks WHERE page_id=?", (page["id"],)
    ).fetchone()["n"]
    if existing:
        print(f"page {page['id']} already has {existing} blocks: nothing to do")
        return 1

    image = Image.open(page["abs_path"])
    blocks = build_blocks(image)

    print(f"page {page['id']} — {PAGE_FILE}\n")
    for order, block in enumerate(blocks, start=1):
        x1, y1, x2, y2 = block["bbox"]
        print(
            f"  {order}. {block['label']:<13} "
            f"({x1:>4},{y1:>4})-({x2:>4},{y2:>4})  {block['content']}"
        )

    table = blocks[-1]
    crop = image.crop(table["bbox"])
    detection = table_detect.detect_grid(crop)
    width = crop.width
    internal = [
        (round(v * width) + table["bbox"][0], s)
        for v, s in zip(detection.vlines, detection.column_support)
    ][1:-1]

    print(
        f"\n  detected grid: {detection.rows} rows × {detection.cols} columns "
        f"(passo {detection.diagnostics['pitch_px']}px, "
        f"{detection.diagnostics['leader_dots_suppressed']} puntini soppressi)"
    )
    for x, support in internal:
        flag = "  ← weak, to be checked" if support < 0.5 * detection.rows else ""
        print(f"     boundary x={x:<5} supported by {support:>3}/{detection.rows} rows{flag}")

    if not args.apply:
        print("\ndry run: no change written. Add --apply to execute.")
        return 0

    for order, block in enumerate(blocks, start=1):
        x1, y1, x2, y2 = block["bbox"]
        cur = conn.execute(
            "INSERT INTO blocks (page_id, label, kind, points, content, order_idx, "
            "prefill_source, confirmed) VALUES (?,?,?,?,?,?,?,0)",
            (
                page["id"],
                block["label"],
                "rect",
                json.dumps([[x1, y1], [x2, y2]]),
                block["content"],
                order,
                "seed:reference" if block["label"] == "Table" else None,
            ),
        )
        if block["label"] == "Table":
            grid = {
                "rows": detection.rows,
                "cols": detection.cols,
                "cells": table_detect.empty_cells(detection.rows, detection.cols),
                "phantom_cols": [],
                "vlines": detection.vlines,
                "hlines": detection.hlines,
            }
            # Check that the grid can really be encoded before saving it.
            otsl.grid_to_otsl(grid)
            conn.execute(
                "INSERT INTO tables (block_id, grid_json) VALUES (?, ?)",
                (cur.lastrowid, json.dumps(grid)),
            )

    conn.execute("UPDATE pages SET status='annotated' WHERE id=?", (page["id"],))
    conn.commit()
    conn.close()
    print("\napplied: 5 blocks + table grid saved.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
