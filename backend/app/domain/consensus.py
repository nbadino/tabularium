"""Where two or more models disagree about the same page.

Pure: values in, values out. The input is one list of blocks per model (the shape the
prefill emits: `label`, `points` [[x1, y1], [x2, y2]] in page pixels, `content`,
optional `grid`); the output says, for every group of blocks the models agree is "the
same block", how much they disagree and why.

- Blocks are matched across models by IoU (>= `MATCH_IOU`), one block per model per
  cluster, best overlaps first. A block left alone that lies mostly inside another
  model's block (>= `CONTAINMENT`) joins that block's cluster as one of its `parts`:
  the models read the area but segmented it differently (`split`).
- A cluster has three channels: `text` (normalised character edit distance, parts
  joined in reading order), `layout` (1 - IoU of each model's union of parts) and
  `label_agree`. Its `score` is the worst of them, with a label mismatch counting
  `LABEL_MISMATCH` and a different segmentation `SPLIT_MISMATCH` (labels are not
  compared then: an advert read as Title + Text is the same area); a block that some
  model did not find scores 1.
- Tables are compared on their grids, not on their raw content (one model returns
  HTML, another OTSL): rows are aligned by sequence alignment on the row text, then
  columns on the aligned cells, so one extra row does not shift every later cell.
- Differences that only the named convention rules explain (dash, dot leaders,
  spacing, ligatures, small caps, case, quotes) are classified `convention` and set
  aside by the distances; every other difference is `digits`, `text` or `missing`
  (`classify_difference`). The raw distances are kept as `raw_score` / `text_raw`.
- Page agreement is 1 - the area-weighted mean cluster score.
"""

from __future__ import annotations

import math
import re
import unicodedata
from collections.abc import Mapping
from itertools import combinations
from typing import Any

from rapidfuzz.distance import Levenshtein

MATCH_IOU = 0.5
# Share of a block's own area that must lie inside another model's block for it to
# count as a piece of that block rather than a block the other model missed.
CONTAINMENT = 0.7
# Same area, different segmentation: worth a look ("partly"), not a misreading.
SPLIT_MISMATCH = 0.3
# Title vs Section-header is a disagreement worth seeing, but not one as strong as two
# different readings of the text: it paints a block "partly", not "disagree".
LABEL_MISMATCH = 0.5
# Cost of leaving a row or column unmatched in the alignment. Two rows that share
# nothing (distance 1) cost the same paired as left apart, so the alignment pairs rows
# whenever they resemble each other at all.
GAP_COST = 0.5
# Cost added, in the row-by-row cell alignment, to a pair of columns the table-wide
# alignment did not pair: small, so it only breaks ties.
OFF_MAP = 0.05

_SPACE = re.compile(r"\s+")
_HEADING = re.compile(r"^#{1,6}\s+")
_EMPHASIS = re.compile(r"(\*\*|__|\*|`)")


def normalize_text(value: str | None) -> str:
    """Text as a reader compares it: NFC, single spaces, no markdown decoration."""
    text = unicodedata.normalize("NFC", str(value or ""))
    text = _EMPHASIS.sub("", text)
    text = "\n".join(_HEADING.sub("", line.strip()) for line in text.splitlines())
    return _SPACE.sub(" ", text).strip()


def text_distance(a: str | None, b: str | None) -> float:
    """Normalised character edit distance in [0, 1] (0 = same text)."""
    left, right = normalize_text(a), normalize_text(b)
    if not left and not right:
        return 0.0
    return Levenshtein.distance(left, right) / max(len(left), len(right))


# --- conventions --------------------------------------------------------------
#
# Two readings can differ only in how the same print is written down: an em dash
# typed as a hyphen, dot leaders kept or dropped, `Piræus` or `Piraeus`, a small-cap
# `ᴠ` as `V`. On a Lloyd's register a third of the differing cells are of this kind.
# They are not misreadings, and counting them as such buried the real errors; nor
# are they noise to throw away, since a training set must write them one way. So a
# difference is *classified*: it is a `convention` difference only when the named
# rules below explain all of it, and the rules it needed are listed, so the
# researcher can settle each rule once (`conventions`) instead of cell by cell.

# Applied in this order: leaders before spacing (a leader is dots between spaces),
# small caps and ligatures before case.
CONVENTIONS = ("dash", "quotes", "leaders", "spacing", "ligature", "small_caps", "case")

_DASHES = re.compile(r"[‐‑‒–—―−]")
_QUOTES = str.maketrans(
    {
        "‘": "'",
        "’": "'",
        "‚": "'",
        "‛": "'",
        "′": "'",
        "“": '"',
        "”": '"',
        "„": '"',
        "«": '"',
        "»": '"',
    }
)
# Two or more dots (or middle dots, or an ellipsis) with optional spaces between.
_LEADERS = re.compile(r"(?:\s*(?:\.|·|…)){2,}\s*|\s*…\s*")
# Whitespace not between two digits.
_SPACING = re.compile(r"(?<!\d)\s+|\s+(?!\d)")
_LIGATURES = str.maketrans(
    {"æ": "ae", "Æ": "AE", "œ": "oe", "Œ": "OE", "ﬁ": "fi", "ﬂ": "fl", "ß": "ss"}
)
# Small capitals (and the dotless i OCR uses for a small-cap I) as the capital they print.
_SMALL_CAPS = str.maketrans(
    {
        "ᴀ": "A",
        "ʙ": "B",
        "ᴄ": "C",
        "ᴅ": "D",
        "ᴇ": "E",
        "ꜰ": "F",
        "ɢ": "G",
        "ʜ": "H",
        "ɪ": "I",
        "ı": "I",
        "ᴊ": "J",
        "ᴋ": "K",
        "ʟ": "L",
        "ᴍ": "M",
        "ɴ": "N",
        "ᴏ": "O",
        "ᴘ": "P",
        "ʀ": "R",
        "ꜱ": "S",
        "ᴛ": "T",
        "ᴜ": "U",
        "ᴠ": "V",
        "ᴡ": "W",
        "ʏ": "Y",
        "ᴢ": "Z",
    }
)


def _convention(kind: str, text: str) -> str:
    if kind == "dash":
        return _DASHES.sub("-", text)
    if kind == "quotes":
        return text.translate(_QUOTES)
    if kind == "leaders":
        return _SPACE.sub(" ", _LEADERS.sub(" ", text)).strip()
    if kind == "spacing":
        # A space between two digits is not spacing: `1523` and `15 23` are two
        # readings of a number (or two numbers), whatever the rule says.
        return _SPACING.sub("", _SPACE.sub(" ", text))
    if kind == "ligature":
        return text.translate(_LIGATURES)
    if kind == "small_caps":
        return text.translate(_SMALL_CAPS)
    if kind == "case":
        return text.casefold()
    raise ValueError(kind)


def canonical_text(value: str | None, kinds: tuple[str, ...] = CONVENTIONS) -> str:
    """`normalize_text` with the convention rules `kinds` applied (all by default)."""
    text = normalize_text(value)
    for kind in CONVENTIONS:
        if kind in kinds:
            text = _convention(kind, text)
    return text


def _canonical_distance(left: str, right: str) -> float:
    """Normalised edit distance between two already-canonicalised strings."""
    if left == right:
        return 0.0
    return Levenshtein.distance(left, right) / max(len(left), len(right))


def content_distance(a: str | None, b: str | None) -> float:
    """`text_distance` once the conventions are set aside: what the readings disagree on."""
    return _canonical_distance(canonical_text(a), canonical_text(b))


_DIGITS = re.compile(r"\d+")

# How much a kind of difference matters, for ordering and for combining pairs:
# a number read differently first (a year, a tonnage, a date), then other words,
# then a reading only some models have, then a matter of convention.
DIFFERENCE_KINDS = ("same", "convention", "missing", "text", "digits")
_RANK = {kind: rank for rank, kind in enumerate(DIFFERENCE_KINDS)}


def classify_difference(a: str | None, b: str | None) -> dict:
    """What kind of difference lies between two readings, and the conventions it needs.

    `None` is no reading (a model without that cell). Numbers come first: if the
    digits differ, even because one side is empty, the kind is `digits`. A
    `convention` difference lists only the rules it cannot do without, so a cell
    explained by the dash rule alone does not also count against `spacing`.
    """
    if a is None or b is None:
        if a is None and b is None:
            return {"kind": "same", "conventions": []}
        present = a if b is None else b
        kind = "digits" if _DIGITS.search(normalize_text(present)) else "missing"
        return {"kind": kind, "conventions": []}
    if normalize_text(a) == normalize_text(b):
        return {"kind": "same", "conventions": []}
    left, right = canonical_text(a), canonical_text(b)
    if left == right:
        needed = [
            kind
            for kind in CONVENTIONS
            if canonical_text(a, tuple(k for k in CONVENTIONS if k != kind))
            != canonical_text(b, tuple(k for k in CONVENTIONS if k != kind))
        ]
        if not needed:
            # Redundant rules (either alone would do): name every rule that changes something.
            needed = [
                kind
                for kind in CONVENTIONS
                if _convention(kind, normalize_text(a)) != normalize_text(a)
                or _convention(kind, normalize_text(b)) != normalize_text(b)
            ]
        return {"kind": "convention", "conventions": needed}
    if _DIGITS.findall(left) != _DIGITS.findall(right):
        return {"kind": "digits", "conventions": []}
    if not left or not right:
        return {"kind": "missing", "conventions": []}
    return {"kind": "text", "conventions": []}


# A table-only rule: two cells of one reading are one cell of another ("Br" | "*"
# against "Br *"). Not a text transform, so not in `CONVENTIONS`; counted with them.
RULES = (*CONVENTIONS, "cells")


def _with_cells(found: dict, merged: bool) -> dict:
    """A cell compared across joined or split cells needs the `cells` rule too."""
    if not merged:
        return found
    if found["kind"] == "same":
        return {"kind": "convention", "conventions": ["cells"]}
    if found["kind"] == "convention":
        return {"kind": "convention", "conventions": [*found["conventions"], "cells"]}
    return found


def worst_kind(kinds) -> str:
    return max(kinds, key=_RANK.__getitem__, default="same")


def classify_readings(readings: list[str | None]) -> dict:
    """`classify_difference` over every pair of readings: the worst kind, all conventions."""
    kinds, conventions = [], set()
    for a, b in combinations(readings, 2):
        found = classify_difference(a, b)
        kinds.append(found["kind"])
        conventions.update(found["conventions"])
    return {"kind": worst_kind(kinds), "conventions": [k for k in CONVENTIONS if k in conventions]}


def _bag(value: str | None) -> str:
    """The words of a text sorted (conventions aside for the order), for `split` clusters."""
    return " ".join(
        sorted(normalize_text(value).split(), key=lambda word: (canonical_text(word), word))
    )


def _box(block: dict) -> list[float]:
    (x1, y1), (x2, y2) = block["points"][0], block["points"][-1]
    return [min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2)]


def _area(box: list[float]) -> float:
    return max(0.0, box[2] - box[0]) * max(0.0, box[3] - box[1])


def iou(a: list[float], b: list[float]) -> float:
    inter = _area([max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])])
    union = _area(a) + _area(b) - inter
    return inter / union if union > 0 else 0.0


def layout_distance(a: list[float], b: list[float]) -> float:
    return 1.0 - iou(a, b)


def match_blocks(outputs: dict[str, list[dict]]) -> list[dict]:
    """Group the blocks of every model into clusters of "the same block".

    Each cluster is `{"members": {model: block index or None}}`. Pairs from different
    models are joined best IoU first, and two clusters merge only if no model would
    then have two blocks in one cluster.
    """
    keys = list(outputs)
    boxes = {key: [_box(block) for block in outputs[key]] for key in keys}
    cluster_of: dict[tuple[str, int], int] = {}
    clusters: list[dict[str, int]] = []
    for key in keys:
        for index in range(len(outputs[key])):
            cluster_of[(key, index)] = len(clusters)
            clusters.append({key: index})

    pairs = []
    for left, right in combinations(keys, 2):
        for i, a in enumerate(boxes[left]):
            for j, b in enumerate(boxes[right]):
                value = iou(a, b)
                if value >= MATCH_IOU:
                    pairs.append((value, left, i, right, j))
    pairs.sort(key=lambda pair: -pair[0])
    for _value, left, i, right, j in pairs:
        a, b = cluster_of[(left, i)], cluster_of[(right, j)]
        if a == b or set(clusters[a]) & set(clusters[b]):
            continue
        for key, index in clusters[b].items():
            clusters[a][key] = index
            cluster_of[(key, index)] = a
        clusters[b] = {}

    # Second pass: a block still alone that lies mostly inside another model's block
    # is a piece of it. Pieces never join a cluster where their model already has a
    # block matched one-to-one: that would hide a block the other model missed.
    parts: list[dict[str, list[int]]] = [
        {key: [index] for key, index in members.items()} for members in clusters
    ]
    joined: set[tuple[int, str]] = set()

    def containment(inner: list[float], outer: list[float]) -> float:
        area = _area(inner)
        inter = _area(
            [
                max(inner[0], outer[0]),
                max(inner[1], outer[1]),
                min(inner[2], outer[2]),
                min(inner[3], outer[3]),
            ]
        )
        return inter / area if area else 0.0

    for c, members in enumerate(clusters):
        # A block that already received pieces stays where it is.
        if len(members) != 1 or sum(len(v) for v in parts[c].values()) != 1:
            continue
        ((key, index),) = members.items()
        best, best_value = None, CONTAINMENT
        for other in keys:
            if other == key:
                continue
            for j, box in enumerate(boxes[other]):
                target = cluster_of[(other, j)]
                if target == c or len(parts[target].get(other, [])) != 1:
                    continue
                if (
                    key in parts[target]
                    and (target, key) not in joined
                    and not all(
                        # The block matched one-to-one is itself a piece of the target.
                        containment(boxes[key][i], box) >= CONTAINMENT
                        and _area(boxes[key][i]) < 0.9 * _area(box)
                        for i in parts[target][key]
                    )
                ):
                    continue
                value = containment(boxes[key][index], box)
                if value >= best_value:
                    best, best_value = target, value
        if best is not None:
            parts[best].setdefault(key, []).append(index)
            joined.add((best, key))
            cluster_of[(key, index)] = best
            parts[c] = {}
            clusters[c] = {}

    out = []
    for c, members in enumerate(parts):
        if not members:
            continue
        ordered = {
            key: sorted(members.get(key, []), key=lambda i: (boxes[key][i][1], boxes[key][i][0]))
            for key in keys
        }
        out.append(
            {
                "members": {key: (ordered[key][0] if ordered[key] else None) for key in keys},
                "parts": {key: ordered[key] for key in keys if ordered[key]},
                "split": any(len(indices) > 1 for indices in ordered.values()),
            }
        )
    return out


# --- tables -------------------------------------------------------------------


def _dense(grid: dict) -> list[list[str]]:
    """The grid as a rows x cols matrix; positions covered by a span are empty."""
    rows, cols = int(grid.get("rows") or 0), int(grid.get("cols") or 0)
    matrix = [["" for _ in range(cols)] for _ in range(rows)]
    for cell in grid.get("cells") or []:
        r, c = int(cell.get("r", 0)), int(cell.get("c", 0))
        if 0 <= r < rows and 0 <= c < cols:
            matrix[r][c] = str(cell.get("text") or "")
    return matrix


def _canonical_grid(matrix: list[list[str]]) -> tuple[list[list[str]], list[str]]:
    """Precompute canonical cell strings and canonical joined row strings for a dense grid."""
    cells = [[canonical_text(cell) for cell in row] for row in matrix]
    # Compute each canonical row string from the raw joined row rather than joining
    # canonical cells, because `_LEADERS` and `_SPACING` can span cell boundaries.
    rows = [canonical_text(" ".join(row)) for row in matrix]
    return cells, rows


def _align(n: int, m: int, cost) -> list[tuple[int | None, int | None]]:
    """Needleman-Wunsch alignment of two sequences by a pairwise cost in [0, 1]."""
    table = [[0.0] * (m + 1) for _ in range(n + 1)]
    # 0 = diagonal, 1 = reference gap (up), 2 = other gap (left)
    move = [[0] * (m + 1) for _ in range(n + 1)]
    for i in range(1, n + 1):
        table[i][0] = i * GAP_COST
        move[i][0] = 1
    for j in range(1, m + 1):
        table[0][j] = j * GAP_COST
        move[0][j] = 2
    for i in range(1, n + 1):
        prev_row = table[i - 1]
        curr_row = table[i]
        curr_move = move[i]
        for j in range(1, m + 1):
            diag = prev_row[j - 1] + cost(i - 1, j - 1)
            up = prev_row[j] + GAP_COST
            left = curr_row[j - 1] + GAP_COST
            # Ties go to diagonal, then reference gap, then other gap.
            best = diag
            step = 0
            if up < best:
                best = up
                step = 1
            if left < best:
                best = left
                step = 2
            curr_row[j] = best
            curr_move[j] = step
    path: list[tuple[int | None, int | None]] = []
    i, j = n, m
    while i or j:
        step = move[i][j]
        if step == 0:
            path.append((i - 1, j - 1))
            i, j = i - 1, j - 1
        elif step == 1:
            path.append((i - 1, None))
            i -= 1
        else:
            path.append((None, j - 1))
            j -= 1
    path.reverse()
    return path


def _align_grids(
    ref: list[list[str]],
    other: list[list[str]],
    ref_canon: tuple[list[list[str]], list[str]] | None = None,
    other_canon: tuple[list[list[str]], list[str]] | None = None,
):
    """Map reference rows/columns to the other grid's (None = no counterpart)."""
    ref_cells, ref_rows = ref_canon if ref_canon is not None else _canonical_grid(ref)
    other_cells, other_rows = other_canon if other_canon is not None else _canonical_grid(other)
    # Aligned on the content, conventions aside: dot leaders kept by one model and
    # dropped by the other must not push a row off its counterpart.
    row_path = _align(
        len(ref), len(other), lambda i, j: _canonical_distance(ref_rows[i], other_rows[j])
    )
    row_pairs = [(i, j) for i, j in row_path if i is not None and j is not None]

    ref_cols = len(ref[0]) if ref else 0
    other_cols = len(other[0]) if other else 0

    # Cache per-row-pair cell distances once and share them across column alignment
    # and per-row cell alignment.
    row_dists: dict[int, list[list[float]]] = {}
    for i, j in row_pairs:
        rc = ref_cells[i]
        oc = other_cells[j]
        row_dists[i] = [[_canonical_distance(a_text, b_text) for b_text in oc] for a_text in rc]

    n_pairs = len(row_pairs)

    def column_cost(a: int, b: int) -> float:
        if not n_pairs:
            return 1.0
        return sum(row_dists[i][a][b] for i, _j in row_pairs) / n_pairs

    col_path = _align(ref_cols, other_cols, column_cost)
    row_map = {i: j for i, j in row_path if i is not None}
    col_map = {a: b for a, b in col_path if a is not None}
    extra_rows = [j for i, j in row_path if i is None and j is not None]
    extra_cols = [b for a, b in col_path if a is None and b is not None]

    # Then each pair of rows is aligned cell by cell. A model's grid can be ragged:
    # OCRia, half-way down a Lloyd's page, opens an empty column before the flag,
    # and Gemini writes flag and registry in one cell ("Br *"); one map for the
    # whole table then compared every later cell with its neighbour (year with
    # tonnage). The table-wide map breaks the ties (`OFF_MAP`), so a row that fits
    # it keeps it.
    cell_maps: dict[int, dict[int, tuple[str, bool, str]]] = {}
    stray = 0
    for i, j in row_pairs:
        cell_maps[i], unmatched = _align_row(
            ref[i],
            other[j],
            col_map,
            ref_canon=ref_cells[i],
            other_canon=other_cells[j],
            dists=row_dists[i],
        )
        stray += unmatched
    return row_map, cell_maps, extra_rows, extra_cols, stray


def _align_row(
    ref: list[str],
    other: list[str],
    col_map: dict[int, int],
    *,
    ref_canon: list[str] | None = None,
    other_canon: list[str] | None = None,
    dists: list[list[float]] | None = None,
) -> tuple[dict[int, tuple[str, bool, str]], int]:
    """Each reference cell's counterpart in the other row: `(text, merged, canonical)`.

    Needleman-Wunsch over the cells, with two more moves for a model that writes
    two cells as one (Gemini's "Br *" for OCRia's "Br" | "*"), both only when the
    join explains the text exactly (conventions aside): one reference cell against
    two of the other's joined; two reference cells against one of the other's that
    cuts between two words into exactly the two (its halves are then the readings). `merged` marks those: the `cells`
    convention. Also returns how many filled cells of the other row nothing took.
    """
    n, m = len(ref), len(other)
    inf = float("inf")
    # Two gaps must cost more than one total misreading: `B` read as `R` is a
    # cell both models have, not one missing on each side.
    gap = GAP_COST + 0.01

    if ref_canon is None:
        ref_canon = [canonical_text(cell) for cell in ref]
    if other_canon is None:
        other_canon = [canonical_text(cell) for cell in other]
    if dists is None:
        dists = [
            [_canonical_distance(a_text, b_text) for b_text in other_canon] for a_text in ref_canon
        ]

    ref_nonempty = [bool(cell.strip()) for cell in ref]
    other_nonempty = [bool(cell.strip()) for cell in other]

    # Precompute adjacent-cell joins for `join_other` once per row.
    other_joined_canon: list[str | None] = (
        [
            canonical_text(f"{other[b]} {other[b + 1]}")
            if other_nonempty[b] and other_nonempty[b + 1]
            else None
            for b in range(m - 1)
        ]
        if n >= 1 and m >= 2
        else []
    )

    # Precompute word-split pairs for `join_ref` once per row (keeping first cut).
    other_splits: list[dict[tuple[str, str], tuple[str, str]]] = []
    if n >= 2 and m >= 1:
        for text in other:
            words = text.split()
            splits: dict[tuple[str, str], tuple[str, str]] = {}
            for cut in range(1, len(words)):
                head, tail = " ".join(words[:cut]), " ".join(words[cut:])
                splits.setdefault((canonical_text(head), canonical_text(tail)), (head, tail))
            other_splits.append(splits)

    table = [[inf] * (m + 1) for _ in range(n + 1)]
    move: list[list[str]] = [[""] * (m + 1) for _ in range(n + 1)]
    split_choice: dict[tuple[int, int], tuple[str, str]] = {}
    table[0][0] = 0.0
    for a in range(n + 1):
        for b in range(m + 1):
            if a == b == 0:
                continue
            # Ties go to the plain pair, then gap_ref, gap_other, join_other, join_ref.
            best = inf
            step = ""
            if a and b:
                cand = (
                    table[a - 1][b - 1]
                    + dists[a - 1][b - 1]
                    + (0.0 if col_map.get(a - 1) == b - 1 else OFF_MAP)
                )
                if cand < best:
                    best = cand
                    step = "pair"
            if a:
                cand = table[a - 1][b] + gap
                if cand < best:
                    best = cand
                    step = "gap_ref"
            if b:
                cand = table[a][b - 1] + gap
                if cand < best:
                    best = cand
                    step = "gap_other"
            if a and b >= 2:
                joined = other_joined_canon[b - 2]
                if joined is not None and ref_canon[a - 1] == joined:
                    cand = table[a - 1][b - 2] + OFF_MAP
                    if cand < best:
                        best = cand
                        step = "join_other"
            if a >= 2 and b and ref_nonempty[a - 2] and ref_nonempty[a - 1]:
                split_match = other_splits[b - 1].get((ref_canon[a - 2], ref_canon[a - 1]))
                if split_match is not None:
                    cand = table[a - 2][b - 1] + OFF_MAP
                    if cand < best:
                        best = cand
                        step = "join_ref"
                        split_choice[(a, b)] = split_match
            table[a][b] = best
            move[a][b] = step

    out: dict[int, tuple[str, bool, str]] = {}
    unmatched = 0
    a, b = n, m
    while a or b:
        step = move[a][b]
        if step == "pair":
            out[a - 1] = (other[b - 1], False, other_canon[b - 1])
            a, b = a - 1, b - 1
        elif step == "gap_ref":
            a -= 1
        elif step == "gap_other":
            unmatched += 1 if other_nonempty[b - 1] else 0
            b -= 1
        elif step == "join_other":
            joined_text = f"{other[b - 2]} {other[b - 1]}"
            joined_canon = other_joined_canon[b - 2]
            if joined_canon is None:
                joined_canon = canonical_text(joined_text)
            out[a - 1] = (joined_text, True, joined_canon)
            a, b = a - 1, b - 2
        else:
            chosen = split_choice.get((a, b))
            if chosen is not None:
                head, tail = chosen
                out[a - 2] = (head, True, ref_canon[a - 2])
                out[a - 1] = (tail, True, ref_canon[a - 1])
            else:
                out[a - 2] = (other[b - 1], True, other_canon[b - 1])
                out[a - 1] = ("", True, "")
            a, b = a - 2, b - 1
    return out, unmatched


def compare_tables(grids: dict[str, dict]) -> dict:
    """Cell-by-cell disagreement, laid out on the first model's grid.

    Every reference cell carries each model's value at the aligned position (None when
    that model has no matching row or column), a score: the mean `content_distance`
    from the reference value (conventions aside), 1 for a model without the cell, the
    same with conventions counted (`raw_score`), and the `kind` of difference with
    the `conventions` it needs (`classify_readings`). Rows and columns only another
    model has are listed apart and count as disagreeing cells in the table score.
    `kinds` and `conventions` count the cells of each kind and of each rule.
    """
    keys = list(grids)
    reference = keys[0]
    ref = _dense(grids[reference])
    ref_canon = _canonical_grid(ref)
    ref_cells = ref_canon[0]
    others = {key: _dense(grids[key]) for key in keys[1:]}
    others_canon = {key: _canonical_grid(matrix) for key, matrix in others.items()}
    alignments = {
        key: _align_grids(ref, matrix, ref_canon=ref_canon, other_canon=others_canon[key])
        for key, matrix in others.items()
    }

    cells = []
    for cell in grids[reference].get("cells") or []:
        r, c = int(cell.get("r", 0)), int(cell.get("c", 0))
        if not (0 <= r < len(ref) and ref and 0 <= c < len(ref[0])):
            continue
        ref_text = ref[r][c]
        ref_c = ref_cells[r][c]
        values: dict[str, str | None] = {reference: ref_text}
        distances, raw = [], []
        merged = False
        for key in others:
            row_map, cell_maps, _rows, _cols, _stray = alignments[key]
            found_cell = cell_maps.get(r, {}).get(c) if row_map.get(r) is not None else None
            if found_cell is None:
                values[key] = None
                distances.append(1.0)
                raw.append(1.0)
            else:
                val_text, joined, val_canon = found_cell
                values[key] = val_text
                merged = merged or joined
                distances.append(_canonical_distance(ref_c, val_canon))
                raw.append(text_distance(ref_text, val_text))
        found = _with_cells(
            classify_readings([values[reference], *(values[key] for key in others)]), merged
        )
        cells.append(
            {
                "r": r,
                "c": c,
                "rowspan": int(cell.get("rowspan", 1)),
                "colspan": int(cell.get("colspan", 1)),
                "values": values,
                "score": sum(distances) / len(distances) if distances else 0.0,
                "raw_score": sum(raw) / len(raw) if raw else 0.0,
                **found,
            }
        )

    extra_rows, extra_cols = [], []
    extra_cells = 0
    for key, matrix in others.items():
        _row_map, _cell_maps, rows, cols, stray = alignments[key]
        # What only this model read counts against the table: the filled cells of
        # its extra rows, and the filled cells no reference cell took in the rows
        # both have (an empty column opened half-way down is no disagreement).
        for j in rows:
            extra_rows.append({"model": key, "index": j, "texts": list(matrix[j])})
            extra_cells += sum(1 for text in matrix[j] if text.strip())
        for b in cols:
            extra_cols.append({"model": key, "index": b})
        extra_cells += stray
    total = len(cells) + extra_cells
    score = (sum(cell["score"] for cell in cells) + extra_cells) / total if total else 0.0
    raw_score = (sum(cell["raw_score"] for cell in cells) + extra_cells) / total if total else 0.0
    return {
        **_tally(cells),
        "raw_score": raw_score,
        "reference": reference,
        "rows": len(ref),
        "cols": len(ref[0]) if ref else 0,
        "cells": cells,
        "extra_rows": extra_rows,
        "extra_cols": extra_cols,
        "score": score,
    }


def _tally(cells: list[dict]) -> dict:
    """Cells of each kind of difference, and of each convention rule."""
    kinds = {kind: 0 for kind in DIFFERENCE_KINDS}
    conventions = {kind: 0 for kind in RULES}
    for cell in cells:
        kinds[cell["kind"]] += 1
        for rule in cell["conventions"]:
            conventions[rule] += 1
    return {"kinds": kinds, "conventions": {rule: n for rule, n in conventions.items() if n}}


def _canonical_pair_distance(a: str | None, b: str | None) -> float:
    if a is None and b is None:
        return 0.0
    if a is None or b is None:
        return 1.0
    return _canonical_distance(a, b)


def annotate_grid(reference: dict, grids: dict[str, dict]) -> dict:
    """The models' readings laid on the user's own grid, for the table editor.

    The user's grid is the reference (it is the one being edited); each model's
    grid is aligned onto it like in `compare_tables`. A cell's `score` is how much
    the models disagree *with each other* (mean pairwise distance, 1 between a
    reading and no reading), not with the user: two models that agree point at
    nothing, whatever the user typed. The distance sets the conventions aside; the
    cell's `kind` and `conventions` say what kind of difference it is. A cell no
    model has scores None, kind `same`.
    """
    ref = _dense(reference)
    ref_canon = _canonical_grid(ref)
    others = {key: _dense(grid) for key, grid in grids.items()}
    others_canon = {key: _canonical_grid(matrix) for key, matrix in others.items()}
    alignments = {
        key: _align_grids(ref, matrix, ref_canon=ref_canon, other_canon=others_canon[key])
        for key, matrix in others.items()
    }
    cells = []
    for cell in reference.get("cells") or []:
        r, c = int(cell.get("r", 0)), int(cell.get("c", 0))
        if not (0 <= r < len(ref) and ref and 0 <= c < len(ref[0])):
            continue
        values: dict[str, str | None] = {}
        canon_readings: list[str | None] = []
        merged = False
        for key in others:
            row_map, cell_maps, _rows, _cols, _stray = alignments[key]
            found_cell = cell_maps.get(r, {}).get(c) if row_map.get(r) is not None else None
            if found_cell is None:
                values[key] = None
                canon_readings.append(None)
            else:
                values[key] = found_cell[0]
                merged = merged or found_cell[1]
                canon_readings.append(found_cell[2])
        readings = list(values.values())
        if all(value is None for value in readings):
            score = None
            found = {"kind": "same", "conventions": []}
        else:
            score = _mean_pairwise(canon_readings, _canonical_pair_distance)
            found = _with_cells(classify_readings(readings), merged)
        cells.append({"r": r, "c": c, "values": values, "score": score, **found})
    extra_rows = [
        {"model": key, "index": j, "texts": list(others[key][j])}
        for key, (_rm, _cm, rows, _cols, _stray) in alignments.items()
        for j in rows
    ]
    return {"cells": cells, "extra_rows": extra_rows}


# --- page ---------------------------------------------------------------------


def _mean_pairwise(values: list, distance) -> float:
    pairs = list(combinations(values, 2))
    if not pairs:
        return 0.0
    return sum(distance(a, b) for a, b in pairs) / len(pairs)


def compute_model_weights(eval_scores: Mapping[str, float] | None) -> dict[str, float]:
    """Convert empirical model evaluation scores in ``[0.0, 1.0]`` to normalized weights.

    Each score is clamped to ``[0.0, 1.0]`` with floor ``0.2``, then scaled so the mean
    weight across all valid models is ``1.0``. Empty or ``None`` input returns ``{}``.
    """
    if not eval_scores:
        return {}
    floored: dict[str, float] = {}
    for key, raw in eval_scores.items():
        if isinstance(raw, bool) or not isinstance(raw, (int, float)):
            continue
        val = float(raw)
        if not math.isfinite(val):
            continue
        floored[str(key)] = max(0.2, min(1.0, val))
    if not floored:
        return {}
    mean = sum(floored.values()) / len(floored)
    if mean <= 0.0:
        return {}
    return {key: val / mean for key, val in floored.items()}


def _weighted_mean_pairwise(
    values_by_model: dict[str, Any],
    distance,
    weights: Mapping[str, float] | None,
) -> float:
    if not weights:
        return _mean_pairwise(list(values_by_model.values()), distance)
    keys = list(values_by_model)
    total_w = 0.0
    weighted_sum = 0.0
    for a, b in combinations(keys, 2):
        wa = max(0.0, float(weights.get(a, 1.0)))
        wb = max(0.0, float(weights.get(b, 1.0)))
        pair_w = wa * wb
        if pair_w <= 0.0:
            continue
        weighted_sum += pair_w * distance(values_by_model[a], values_by_model[b])
        total_w += pair_w
    if total_w <= 0.0:
        return _mean_pairwise(list(values_by_model.values()), distance)
    return weighted_sum / total_w


def _summarize_model_confidences(
    model_confidences: Mapping[str, Mapping[str, Any]],
) -> dict[str, Any]:
    entropies: list[float] = []
    margins: list[float] = []
    logprobs: list[float] = []
    for entry in model_confidences.values():
        if not isinstance(entry, Mapping):
            continue
        ent = entry.get("mean_entropy")
        if not isinstance(ent, bool) and isinstance(ent, (int, float)) and math.isfinite(ent):
            entropies.append(float(ent))
        mar = entry.get("min_margin")
        if not isinstance(mar, bool) and isinstance(mar, (int, float)) and math.isfinite(mar):
            margins.append(float(mar))
        lp = entry.get("min_logprob")
        if not isinstance(lp, bool) and isinstance(lp, (int, float)) and math.isfinite(lp):
            logprobs.append(float(lp))
    return {
        "has_logprobs": bool(entropies or margins or logprobs),
        "mean_entropy": (sum(entropies) / len(entropies)) if entropies else None,
        "min_margin": min(margins) if margins else None,
        "min_logprob": min(logprobs) if logprobs else None,
    }


def compare_page(
    outputs: dict[str, list[dict]],
    *,
    model_weights: Mapping[str, float] | None = None,
    model_confidences: Mapping[str, Mapping[str, Any]] | None = None,
) -> dict:
    """Clusters with their disagreement, and the page's overall agreement."""
    keys = list(outputs)
    active_weights = model_weights if model_weights else None
    clusters = []
    for index, cluster in enumerate(match_blocks(outputs)):
        pieces = {
            key: [outputs[key][i] for i in indices] for key, indices in cluster["parts"].items()
        }
        missing = [key for key in keys if key not in pieces]
        split = cluster["split"]

        def union_of(found: list[list[float]]) -> list[float]:
            return [
                min(box[0] for box in found),
                min(box[1] for box in found),
                max(box[2] for box in found),
                max(box[3] for box in found),
            ]

        model_boxes = {
            key: union_of([_box(block) for block in blocks]) for key, blocks in pieces.items()
        }
        union = union_of(list(model_boxes.values()))
        model_labels = {
            key: " + ".join(dict.fromkeys(str(block.get("label") or "") for block in blocks))
            for key, blocks in pieces.items()
        }
        labels = list(model_labels.values())
        label_agree = len(set(labels)) <= 1
        singles = {key: blocks[0] for key, blocks in pieces.items() if len(blocks) == 1}
        grids = {
            key: block["grid"]
            for key, block in singles.items()
            if block.get("grid") and block["grid"].get("rows")
        }
        table = compare_tables(grids) if len(grids) >= 2 and len(grids) == len(pieces) else None
        if table is not None:
            text = table["score"]
            text_raw = table["raw_score"]
            found = {
                "kind": worst_kind(kind for kind, n in table["kinds"].items() if n),
                "conventions": list(table["conventions"]),
            }
        else:
            texts_by_model = {
                key: " ".join(str(block.get("content") or "") for block in blocks)
                for key, blocks in pieces.items()
            }
            if split:
                # Pieces joined in reading order can interleave columns: words, any order.
                texts_by_model = {key: _bag(value) for key, value in texts_by_model.items()}
            text = _weighted_mean_pairwise(texts_by_model, content_distance, active_weights)
            text_raw = _weighted_mean_pairwise(texts_by_model, text_distance, active_weights)
            found = classify_readings(list(texts_by_model.values()))
        layout = _weighted_mean_pairwise(model_boxes, layout_distance, active_weights)
        if missing:
            score = 1.0
        elif split:
            score = max(text, layout, SPLIT_MISMATCH)
        else:
            score = max(text, layout, 0.0 if label_agree else LABEL_MISMATCH)
        if active_weights and model_labels:
            votes: dict[str, float] = {}
            for key, lbl in model_labels.items():
                votes[lbl] = votes.get(lbl, 0.0) + max(0.0, float(active_weights.get(key, 1.0)))
            chosen_label = min(votes, key=lambda lbl: (-votes[lbl], lbl))
        else:
            chosen_label = max(set(labels), key=labels.count) if labels else ""
        clusters.append(
            {
                "id": index,
                "members": cluster["members"],
                "parts": cluster["parts"],
                "split": split,
                "label": chosen_label,
                "labels": model_labels,
                "bbox": union,
                "text": text,
                # The text channel with the conventions counted, and what kind of difference it is.
                "text_raw": text_raw,
                "text_kind": found["kind"],
                "conventions": found["conventions"],
                "layout": layout,
                "label_agree": label_agree,
                "missing": missing,
                "score": score,
                "table": table,
            }
        )
    clusters.sort(key=lambda c: (c["bbox"][1], c["bbox"][0]))
    weight = sum(_area(c["bbox"]) for c in clusters)
    if weight:
        disagreement = sum(_area(c["bbox"]) * c["score"] for c in clusters) / weight
    else:
        disagreement = 0.0
    # How often each convention rule turns up on the page: a table's cells one by
    # one, any other block once. It is what the researcher settles rule by rule.
    conventions = {kind: 0 for kind in RULES}
    for c in clusters:
        if c["table"] is not None:
            for kind, n in c["table"]["conventions"].items():
                conventions[kind] += n
        else:
            for kind in c["conventions"]:
                conventions[kind] += 1
    result: dict[str, Any] = {
        "models": keys,
        "agreement": 1.0 - disagreement,
        "clusters": clusters,
        "conventions": {kind: n for kind, n in conventions.items() if n},
    }
    if model_confidences is not None:
        result["confidence"] = _summarize_model_confidences(model_confidences)
    return result
