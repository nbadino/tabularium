"""Repair of two-level headers flattened by the model.

MonkeyOCRv2 reads well the text of a header such as

    COUNTRIES. |      1908-1909.        |      1909-1910.
               | Merch. | Treas. | Total | Merch. | Treas. | Total

but loses all the merged cells: every entry becomes a cell one column wide and the two rows
slide towards the edge, so no label sits above its own numbers any more. The data below stays
aligned.

`repair_flat_header` puts the entries back in place, but only when the shape is that and nothing
else: the data columns are derived from the numbers in the body, the second-level entries must
repeat with a period (Merch./Treas./Total, or five years) and every first-level title covers one
period. If a single check does not hold, the grid comes out unchanged: a grid already right or
of a different shape is never touched.

It applies only to the model's output, never to grids written by a person.
"""

from __future__ import annotations

import difflib
import re
from collections import Counter

_NUMBER = re.compile(r"^[\d][\d,.\s'½¼¾⅓⅔⅛]*$")
_NIL = re.compile(r"^[\s.·…\-–—:£]*$")  # empty, leader dots, currency symbol


def _same(a: str, b: str) -> bool:
    ka, kb = (re.sub(r"[^0-9a-z]", "", (t or "").lower()) for t in (a, b))
    return bool(ka and kb) and (ka == kb or difflib.SequenceMatcher(None, ka, kb).ratio() >= 0.8)


def repair_flat_header(grid: dict) -> dict:
    cols, cells = grid.get("cols") or 0, grid.get("cells") or []
    head = [c for c in cells if c["r"] < 2]
    if any(c.get("rowspan", 1) > 1 or c.get("colspan", 1) > 1 for c in head):
        return grid  # the model already gave the merges: the grid is not flat
    row0 = [
        c["text"]
        for c in sorted((c for c in head if c["r"] == 0), key=lambda c: c["c"])
        if c["text"].strip()
    ]
    leaves = [
        c["text"]
        for c in sorted((c for c in head if c["r"] == 1), key=lambda c: c["c"])
        if c["text"].strip()
    ]
    if len(row0) < 2 or len(leaves) < 3 or any(_NUMBER.match(t.strip()) for t in leaves):
        return grid

    # Data columns: those where the numbers in the body outnumber the text (cells one column
    # wide; a "1." in the name column is not enough).
    tally: Counter[int] = Counter()
    for c in cells:
        t = c["text"].strip()
        if c["r"] >= 2 and c.get("colspan", 1) == 1 and not _NIL.match(t):
            tally[c["c"]] += 1 if _NUMBER.match(t) else -1
    num_cols = sorted(c for c, v in tally.items() if v > 0)
    if not num_cols or num_cols != list(range(num_cols[0], num_cols[-1] + 1)):
        return grid
    left, right = list(range(num_cols[0])), list(range(num_cols[-1] + 1, cols))
    # The label side is the one with text; on the other side the model sometimes adds an empty
    # column, which stays empty above too.
    label_left, text_right = (any(c in tally for c in side) for side in (left, right))
    if label_left == text_right:
        return grid
    label_cols, spare = (left, right) if label_left else (right, left)

    # First row: the title of the labels is on the label side; the second-level entries that
    # ended up there (the model moves them to the opposite edge) are at the end on the other
    # side; the rest are the group titles.
    title, rest = (row0[0], row0[1:]) if label_left else (row0[-1], row0[:-1])
    if not label_left:
        rest = rest[::-1]  # from here on "from the label side towards the edge"
        leaves = leaves[::-1]
    strays = 0
    while strays < len(rest) and any(_same(rest[-1 - strays], t) for t in leaves):
        strays += 1
    groups = rest[: len(rest) - strays]
    leaves = leaves + rest[len(rest) - strays :]
    n = len(num_cols)
    # The shortest period with which the entries repeat, if they repeat.
    k = (
        next(
            (k for k in range(2, n) if all(_same(leaves[i], leaves[i + k]) for i in range(n - k))),
            None,
        )
        if len(leaves) == n
        else None
    )
    if not groups or k is None:
        return grid
    # The full groups are on the label side; at the edge of the page (where the table continues
    # on the facing page) the last one may be cut, or columns without a title remain.
    spans = [k] * len(groups)
    if len(groups) * k > n:
        spans[-1] = n - (len(groups) - 1) * k
        if spans[-1] < 1:
            return grid
    elif n - len(groups) * k >= k:
        return grid
    ordered = num_cols if label_left else num_cols[::-1]

    new_head = [
        {"r": 0, "c": label_cols[0], "rowspan": 2, "colspan": len(label_cols), "text": title}
    ]
    at = 0
    for text, span in zip(groups, spans):
        new_head.append(
            {"r": 0, "c": min(ordered[at : at + span]), "rowspan": 1, "colspan": span, "text": text}
        )
        at += span
    new_head += [{"r": 0, "c": c, "rowspan": 1, "colspan": 1, "text": ""} for c in ordered[at:]]
    new_head += [
        {"r": 1, "c": c, "rowspan": 1, "colspan": 1, "text": t} for c, t in zip(ordered, leaves)
    ]
    new_head += [
        {"r": r, "c": c, "rowspan": 1, "colspan": 1, "text": ""} for r in (0, 1) for c in spare
    ]
    return {
        **grid,
        "cells": sorted(new_head, key=lambda c: (c["r"], c["c"]))
        + [c for c in cells if c["r"] >= 2],
    }
