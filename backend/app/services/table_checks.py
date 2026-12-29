"""Arithmetic checks of a table: the sums the print itself respects.

Statistical tables carry their own proofs: Merchandise + Treasure = Total on every row, the
entries of a section that add up to their "Total", the subtotals that add up to the "Grand
Total". When a number is misread, the sum that contains it no longer adds up. These functions
find the sums from the table's structure (headers, "Total…" rows), redo them on the values read
and say which add up and which do not, so whoever corrects goes straight to the suspect cells.

Column sums are recognised only when they add up on at least one column, and the
Merchandise/Treasure/Total triples only when they add up on at least one row: a structure that
adds up nowhere is a wrong hypothesis, not an error to report. A sum that does not add up may
also be a misprint in the original: the image says so, not the arithmetic.
"""

from __future__ import annotations

import re
from fractions import Fraction
from itertools import product
from typing import Any

_NIL = re.compile(r"^[\s.·…‥\-–—:]*$")
_ZERO = Fraction(0)
_ONE = Fraction(1)
_FRACTIONS = {
    "½": Fraction(1, 2),
    "¼": Fraction(1, 4),
    "¾": Fraction(3, 4),
    "⅕": Fraction(1, 5),
    "⅛": Fraction(1, 8),
    "⅜": Fraction(3, 8),
    "⅝": Fraction(5, 8),
    "⅞": Fraction(7, 8),
    "⅓": Fraction(1, 3),
    "⅔": Fraction(2, 3),
}
_SUP = str.maketrans("⁰¹²³⁴⁵⁶⁷⁸⁹", "0123456789")
_SUB = str.maketrans("₀₁₂₃₄₅₆₇₈₉", "0123456789")
_STACKED = re.compile(r"([⁰¹²³⁴⁵⁶⁷⁸⁹]+)⁄([₀₁₂₃₄₅₆₇₈₉]+)")
_MIXED_FRAC = re.compile(r"([\d,.\s']+?)\s+(\d+)\s*/\s*(\d+)")
_MIXED_SEP = re.compile(r"[,.\s']")
_SIMPLE_FRAC = re.compile(r"(\d+)\s*/\s*(\d+)")
_NUM_SEP = re.compile(r"[,\s']")
_ALPHA3 = re.compile(r"[A-Za-z]{3,}")
_DITTO = {"„", ",,", '"', "do.", "„ „"}


def is_nil(text: str | None) -> bool:
    """Empty or dotted cell: in print it means "nothing", not "illegible"."""
    return not text or bool(_NIL.match(text))


def number(text: str | None) -> Fraction | None:
    """Numeric value of a cell, or None when it is not a number.

    Commas are separators (the Indian grouping 3,72,958 too); typographic (½) and mixed ("13
    12/20") fractions are accepted.
    """
    if text is None:
        return None
    s = text.strip().replace("\xa0", " ")
    if not s or is_nil(s):
        return None
    total = _ZERO
    if not s.isascii():
        for ch, frac in _FRACTIONS.items():
            if ch in s:
                total += frac
                s = s.replace(ch, "")
        # Superscript/subscript fraction ("13¹²⁄₂₀", see frontend `lib/fractions.ts`): it is brought
        # back to the mixed form "13 12/20".
        if "⁄" in s:
            s = _STACKED.sub(lambda m: f" {m[1].translate(_SUP)}/{m[2].translate(_SUB)}", s)
        s = s.strip()
    if "/" in s:
        m = _MIXED_FRAC.fullmatch(s)
        if m:
            whole = _MIXED_SEP.sub("", m.group(1))
            if not whole.isdigit() or int(m.group(3)) == 0:
                return None
            return total + int(whole) + Fraction(int(m.group(2)), int(m.group(3)))
        # A fraction with no whole part («⁹⁄₂₀», «9/20»).
        m = _SIMPLE_FRAC.fullmatch(s)
        if m:
            return (
                None if int(m.group(2)) == 0 else total + Fraction(int(m.group(1)), int(m.group(2)))
            )
    digits = _NUM_SEP.sub("", s)
    if not digits:
        return total if total else None
    if not digits.isdigit():
        return None
    return total + int(digits)


def value(text: str | None) -> Fraction | None:
    """Value for the arithmetic: empty ones count as zero."""
    return _ZERO if is_nil(text) else number(text)


def _parse_cells(
    m: list[list[str | None]],
) -> tuple[list[list[Fraction | None]], list[list[Fraction | None]]]:
    """Parse every cell in ``m`` once into ``number`` and ``value`` matrices."""
    nums: list[list[Fraction | None]] = []
    vals: list[list[Fraction | None]] = []
    for row in m:
        n_row: list[Fraction | None] = []
        v_row: list[Fraction | None] = []
        for t in row:
            if not t or is_nil(t):
                n_row.append(None)
                v_row.append(_ZERO)
            else:
                n = number(t)
                n_row.append(n)
                v_row.append(n)
        nums.append(n_row)
        vals.append(v_row)
    return nums, vals


def dense(grid: dict) -> list[list[str | None]]:
    """Rows×columns matrix: the text is in the origin cell, the cells covered by a span are None
    (they are not a printed blank)."""
    rows, cols = int(grid.get("rows", 0)), int(grid.get("cols", 0))
    m: list[list[str | None]] = [[None] * cols for _ in range(rows)]
    for c in grid.get("cells", []):
        r, k = int(c["r"]), int(c["c"])
        if 0 <= r < rows and 0 <= k < cols:
            m[r][k] = c.get("text") or ""
    return m


def label_column(m: list[list[str | None]]) -> int:
    """The names column: the one with the most alphabetic text."""
    if not m or not m[0]:
        return 0
    return max(
        range(len(m[0])),
        key=lambda k: sum(1 for row in m if (cell := row[k]) and _ALPHA3.search(cell)),
    )


def row_label(m, r: int, lab: int, vals_row: list[Fraction | None] | None = None) -> str:
    """Name of the row: the names column, plus any other non-numeric texts beside it (the tables
    on p. 1 have "IMPORTS" and "Treasure" in two columns)."""
    if vals_row is None:
        return " ".join(
            t
            for k, t in enumerate(m[r])
            if t and not is_nil(t) and number(t) is None and (k == lab or _ALPHA3.search(t))
        )
    return " ".join(
        t
        for k, t in enumerate(m[r])
        if t and vals_row[k] is None and (k == lab or _ALPHA3.search(t))
    )


_TOTAL = re.compile(r"^\s*(grand\s+)?total\b", re.I)
_GRAND = re.compile(r"\bgrand\s+total\b", re.I)
_LETTER_HEAD = re.compile(r"^\s*[IVX]*\.?\s*[A-J]\.\s*[—-]|^\s*[IVX]+\.\s*[—-]")
_MERCH = re.compile(r"\s*merch", re.I)
_TREASURE = re.compile(r"\btreasure\b", re.I)
_TOTAL_WORD = re.compile(r"^\s*total\b", re.I)
_TOTAL_ONLY = re.compile(r"^\s*total\s*\W*$", re.I)


# Weights in pounds: a section's quantities add up in the unit of its total, and a row in
# another unit enters it converted (flour in "Lbs." inside "Total, Grain, Pulse and Flour" in
# "Cwt.": 112 lbs = 1 cwt).
_IN_LBS = {"lb": _ONE, "cwt": Fraction(112), "ton": Fraction(2240)}
_UNIT_NAMES = {"lb": "lb", "lbs": "lb", "cwt": "cwt", "cwts": "cwt", "ton": "ton", "tons": "ton"}


def _factor(src: str, dst: str) -> Fraction | None:
    """Factor that takes a quantity from ``src`` to ``dst``; None when unknown."""
    if src == dst:
        return _ONE
    a_raw = src.lower().strip(" .")
    b_raw = dst.lower().strip(" .")
    a = _UNIT_NAMES.get(a_raw, a_raw)
    b = _UNIT_NAMES.get(b_raw, b_raw)
    if a == b:
        return _ONE
    if a in _IN_LBS and b in _IN_LBS:
        return _IN_LBS[a] / _IN_LBS[b]
    return None


def _units(
    m,
    lab: int,
    nums: list[list[Fraction | None]] | None = None,
) -> tuple[list[str], list[str | None]]:
    """Unit of measure per row (the column right after the names in the ARTICLES tables), with
    the ditto marks resolved.

    A ditto mark right after a change of unit is ambiguous: in 1913 „ under an exceptional
    "Lbs." can go back to the section's unit (p. 6: "11. Other sorts „" under the flour in
    pounds is in Cwt., the totals say so). For those rows the previous unit is returned too,
    and the sum decides.
    """
    out: list[str] = []
    alts: list[str | None] = []
    last, run_alt = "", None
    unit_col = lab + 1 if m and lab + 1 < len(m[0]) else None
    for r, row in enumerate(m):
        u = (row[unit_col] or "").strip() if unit_col is not None else ""
        alt = None
        if u in _DITTO or u.startswith("„"):
            u, alt = last, run_alt
        elif u and (
            number(u) is None if (nums is None or unit_col is None) else nums[r][unit_col] is None
        ):
            # only a change of unit makes the ditto marks that follow ambiguous; a unit repeated
            # in full brings them back to itself
            run_alt = last if last and u != last else None
            last = u
        out.append(u)
        alts.append(alt)
    return out, alts


def _close(total: Fraction, parts: Fraction, converted: bool) -> bool:
    """Without conversions the sum is exact; with a conversion the printed total is rounded to
    the unit."""
    return abs(total - parts) < 1 if converted else total == parts


def find_checks(grid: dict) -> list[dict]:
    """The table's sums, each with ``ok``: it adds up on the values read.

    A cell that should hold a number and does not read as one makes its sum fail (``ok`` false):
    in a model's output it is precisely the error to show.
    """
    m = dense(grid)
    if not m or not m[0]:
        return []
    nums, vals = _parse_cells(m)
    return _find_checks(m, nums, vals, int(grid.get("header_rows") or 0))


def _find_checks(
    m: list[list[str | None]],
    nums: list[list[Fraction | None]],
    vals: list[list[Fraction | None]],
    hr: int,
) -> list[dict]:
    if not m or not m[0]:
        return []
    rows, cols = len(m), len(m[0])
    lab = label_column(m)
    num_cols = [
        k for k in range(cols) if k != lab and any(nums[r][k] is not None for r in range(hr, rows))
    ]
    has_num = [any(nums[r][k] is not None for k in num_cols) for r in range(rows)]
    candidates: list[dict] = []

    # 1) Merchandise + Treasure = Total, horizontal (tables by country)
    head_rows = [
        r for r in range(min(rows, max(hr, 3))) if any(t and _MERCH.match(t) for t in m[r])
    ]
    for h in head_rows:
        for a in range(cols - 2):
            names = [(m[h][a + i] or "").lower() for i in range(3)]
            if (
                names[0].startswith("merch")
                and names[1].startswith("treas")
                and names[2].startswith("total")
            ):
                triple = []
                for r in range(h + 1, rows):
                    if (
                        m[r][a] is not None
                        and m[r][a + 1] is not None
                        and m[r][a + 2] is not None
                        and (
                            nums[r][a] is not None
                            or nums[r][a + 1] is not None
                            or nums[r][a + 2] is not None
                        )
                    ):
                        triple.append(
                            {"kind": "row", "cells": [[r, a], [r, a + 1]], "total": [r, a + 2]}
                        )
                # the triple holds only when it adds up on at least one row: with a header still
                # shifted by one column it would add up nowhere, and reporting all of it would
                # be a false alarm
                if any(_holds(m, c, vals) for c in triple):
                    candidates += triple

    # 2) Merchandise + Treasure = TOTAL, vertical (the two tables on p. 1)
    labels = [row_label(m, r, lab, vals[r]) for r in range(rows)]
    for r in range(1, rows - 1):
        if _TREASURE.search(labels[r]) and _TOTAL_WORD.match(labels[r + 1]):
            group = [
                {"kind": "col", "cells": [[r - 1, k], [r, k]], "total": [r + 1, k]}
                for k in num_cols
            ]
            if any(_holds(m, c, vals) for c in group):
                candidates += group
    for r in range(rows):
        if _GRAND.search(labels[r]):
            parts = [q for q in range(r) if _TOTAL_ONLY.match(labels[q])]
            if len(parts) >= 2:
                group = [
                    {"kind": "col", "cells": [[q, k] for q in parts], "total": [r, k]}
                    for k in num_cols
                ]
                if any(_holds(m, c, vals) for c in group):
                    candidates += group

    # 3) column sums and subtotals: for every "Total…" row a series of candidates is tried and
    #    the one the key satisfies on the largest number of columns is kept.
    units, alts = _units(m, lab, nums)
    articles = any(t and "quantit" in t.lower() for row in m[: max(hr, 2)] for t in row if t)
    qty_cols = set(range(lab + 2, lab + 7)) if articles else set()
    num_qty_cols = [k for k in num_cols if k in qty_cols]
    num_plain_cols = [k for k in num_cols if k not in qty_cols]
    total_rows = [r for r in range(hr, rows) if _TOTAL.match(labels[r] or "") and has_num[r]]
    total_row_set = set(total_rows)
    heading = [r for r in range(hr, rows) if labels[r] and not has_num[r]]
    letter = [r for r in heading if _LETTER_HEAD.match(labels[r])]
    items = lambda a, b: [q for q in range(a, b) if q not in total_row_set and has_num[q]]  # noqa: E731
    seen_vertical = {tuple(c["total"]) for c in candidates if c["kind"] == "col"}
    for t in total_rows:
        if _GRAND.search(labels[t]) and any((t, k) in seen_vertical for k in num_cols):
            continue
        prev_total = max([q for q in total_rows if q < t], default=hr - 1)
        prev_head = max([q for q in heading if q < t], default=hr - 1)
        prev_letter = max([q for q in letter if q < t], default=hr - 1)
        prev_grand = max(
            [q for q in total_rows if q < t and _GRAND.search(labels[q])], default=hr - 1
        )
        options = {
            "since_total": items(prev_total + 1, t),
            "since_heading": items(prev_head + 1, t),
            "since_section": items(prev_letter + 1, t),
            "totals_above": [q for q in total_rows if prev_grand < q < t],
        }
        active_plain_cols = [k for k in num_plain_cols if vals[t][k]]
        active_qty_cols = [k for k in num_qty_cols if vals[t][k]]

        def weights(members: list[int], k: int, unit_of: dict[int, str]) -> dict[int, Fraction]:
            """The column's addends with the factor that takes them to the total's unit; those
            that cannot be converted are left out."""
            if k not in qty_cols:
                return {q: _ONE for q in members}
            out = {}
            for q in members:
                f = _factor(unit_of.get(q, units[q]), units[t])
                if f is not None:
                    out[q] = f
            return out

        best: tuple[list[int], int, dict[int, str]] | None = None
        seen_members: set[tuple[int, ...]] = set()
        for name, members in options.items():
            if len(members) < (1 if name == "totals_above" else 2):
                continue
            members_key = tuple(members)
            if members_key in seen_members:
                continue
            seen_members.add(members_key)
            base_held = 0
            for k in active_plain_cols:
                tv = vals[t][k]
                total_sum = _ZERO
                ok = True
                for q in members:
                    if m[q][k] is None:
                        continue
                    v = vals[q][k]
                    if v is None:
                        ok = False
                        break
                    total_sum += v
                if ok and tv == total_sum:
                    base_held += 1
            if not active_qty_cols:
                if base_held and (best is None or base_held > best[1]):
                    best = (members, base_held, {})
                continue
            ambiguous: list[tuple[int, str]] = [
                (q, alt) for q in members if (alt := alts[q]) is not None and alt
            ][:4]
            ambiguous_rows = [q for q, _alt in ambiguous]
            for choice in product(*[(units[q], alt) for q, alt in ambiguous]):
                unit_of: dict[int, str] = dict(zip(ambiguous_rows, choice))
                w = {}
                converted = False
                for q in members:
                    f = _factor(unit_of.get(q, units[q]), units[t])
                    if f is not None:
                        w[q] = f
                        if f is not _ONE:
                            converted = True
                held = base_held
                if w:
                    w_items = list(w.items())
                    for k in active_qty_cols:
                        tv = vals[t][k]
                        total_sum = _ZERO
                        ok = True
                        for q, f in w_items:
                            if m[q][k] is None:
                                continue
                            v = vals[q][k]
                            if v is None:
                                ok = False
                                break
                            total_sum += v if f is _ONE else v * f
                        if ok and tv is not None and _close(tv, total_sum, converted):
                            held += 1
                if held and (best is None or held > best[1]):
                    best = (members, held, unit_of)
        if best is None:
            continue
        for k in num_cols:
            w = weights(best[0], k, best[2])
            if w and nums[t][k] is not None:
                check: dict[str, Any] = {
                    "kind": "col",
                    "cells": [[q, k] for q in w],
                    "total": [t, k],
                }
                if any(f != _ONE for f in w.values()):
                    check["factors"] = {(q, k): f for q, f in w.items()}
                candidates.append(check)

    out, seen = [], set()
    for c in candidates:
        # the covered half of a merged cell has no value of its own: the value is in the origin
        # cell, which is already among the addends
        c["cells"] = [[r, k] for r, k in c["cells"] if m[r][k] is not None]
        if not c["cells"]:
            continue
        key = (tuple(map(tuple, c["cells"])), tuple(c["total"]))
        if key in seen:
            continue
        seen.add(key)
        vs = _weighted(m, c, vals)
        tv = vals[c["total"][0]][c["total"][1]]
        if tv == 0 and all(v == 0 for v in vs):
            continue  # all empty: nothing to check
        non_none = [v for v in vs if v is not None]
        if len(non_none) != len(vs):
            c["ok"] = False
            c["sum"] = None
        else:
            s = sum(non_none, _ZERO)
            c["ok"] = tv is not None and _close(tv, s, bool(c.get("factors")))
            c["sum"] = s
        out.append(c)
    return out


def _weighted(
    m, check: dict, vals: list[list[Fraction | None]] | None = None
) -> list[Fraction | None]:
    """The values of the addends, converted to the total's unit when needed."""
    factors = check.get("factors")
    out: list[Fraction | None] = []
    for r, k in check["cells"]:
        if m[r][k] is None:
            continue
        v = value(m[r][k]) if vals is None else vals[r][k]
        if v is None:
            out.append(None)
        elif factors:
            f = factors.get((r, k), _ONE)
            out.append(v if f == _ONE else v * f)
        else:
            out.append(v)
    return out


def _holds(m, check: dict, vals: list[list[Fraction | None]] | None = None) -> bool:
    vs = _weighted(m, check, vals)
    tv = (
        value(m[check["total"][0]][check["total"][1]])
        if vals is None
        else vals[check["total"][0]][check["total"][1]]
    )
    non_none = [v for v in vs if v is not None]
    return (
        tv is not None
        and len(non_none) == len(vs)
        and _close(tv, sum(non_none, _ZERO), bool(check.get("factors")))
    )


def _one_digit(a: Fraction, b: Fraction) -> bool:
    """Two integers that differ by a single digit: the typical misread."""
    if a < 0 or b < 0 or a.denominator != 1 or b.denominator != 1:
        return False
    sa, sb = str(a.numerator), str(b.numerator)
    return len(sa) == len(sb) and sum(x != y for x, y in zip(sa, sb)) == 1


def _culprits(vals: list[list[Fraction | None]], check: dict, vouched: set) -> set[tuple[int, int]]:
    """The cells to look at for a sum that does not add up, from the most precise:

    1. the cells that should hold a number and cannot be read;
    2. the cells a single digit would make right (the total, or the addend that, corrected by
       the difference, changes one digit) — among those no correct sum vouches for, when there
       are any;
    3. otherwise the cells nothing vouches for, when they are few;
    4. otherwise only the total: the arithmetic says "it does not add up here", not where.
    """
    total = tuple(check["total"])
    members = [tuple(x) for x in check["cells"]] + [total]
    unreadable = {x for x in members if vals[x[0]][x[1]] is None}
    if unreadable:
        return unreadable
    tv = vals[total[0]][total[1]]
    diff = tv - check["sum"]
    one = {total} if _one_digit(tv, check["sum"]) else set()
    one |= {x for x in members[:-1] if _one_digit(vals[x[0]][x[1]], vals[x[0]][x[1]] + diff)}
    if one:
        return (one - vouched) or one
    loose = set(members) - vouched
    return loose if 0 < len(loose) <= 3 else {total}


def check_key(m: list[list[str | None]], check: dict) -> str:
    """Identity of a sum by the values it contains, not by its position.

    A confirmed misprint stays one until someone touches its numbers: when a cell changes, the
    key changes and the sum has to be checked again. Rows inserted above do not move it.
    """
    text = lambda rc: (m[rc[0]][rc[1]] or "").strip()  # noqa: E731
    return f"{check['kind']}:{text(check['total'])}=" + "+".join(text(rc) for rc in check["cells"])


def check_grid(grid: dict) -> dict:
    """Outcome for the editor: the sums, how many add up, and the suspect cells.

    A sum that adds up vouches for its cells; for every sum that does not, `_culprits` picks the
    few cells to look at. A suspect cell remains a suggestion: the last word belongs to the
    image.

    The sums the annotator compared with the scan and declared misprints (`grid["misprints"]`)
    stay false but no longer count as errors: the transcription follows the print, not the
    arithmetic.
    """
    m = dense(grid)
    if not m or not m[0]:
        return {"checks": [], "passed": 0, "failed": 0, "misprints": 0, "suspects": []}
    nums, vals = _parse_cells(m)
    checks = _find_checks(m, nums, vals, int(grid.get("header_rows") or 0))
    acknowledged = set(grid.get("misprints") or [])
    for c in checks:
        c["key"] = check_key(m, c)
        c["misprint"] = not c["ok"] and c["key"] in acknowledged
    vouched = {tuple(x) for c in checks if c["ok"] for x in [*c["cells"], c["total"]]}
    suspects: set[tuple[int, int]] = set()
    for c in checks:
        if not c["ok"] and not c["misprint"]:
            suspects |= _culprits(vals, c, vouched)
    return {
        "checks": [
            {k: c[k] for k in ("kind", "cells", "total", "ok", "key", "misprint")} for c in checks
        ],
        "passed": sum(c["ok"] for c in checks),
        "failed": sum(not c["ok"] and not c["misprint"] for c in checks),
        "misprints": sum(c["misprint"] for c in checks),
        "suspects": sorted([r, k] for r, k in suspects),
    }
