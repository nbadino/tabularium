"""Value layer: derive typed, auditable values beside verbatim table transcriptions.

Pure domain module: values in, values out. No SQL, no HTTP, no I/O.
Transcriptions are never modified. Anything no rule understands returns ``rule="unread"``
and ``value=None`` (R5). Arithmetic stays in exact ``fractions.Fraction`` until export.
"""

from __future__ import annotations

import datetime as dt
import re
from collections import defaultdict
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from decimal import Decimal, localcontext
from fractions import Fraction
from typing import Any

# Canonical nil pattern and numeric/unit tables shared with ``services/table_checks.py`` (R4).
_NIL = re.compile(r"^[\s.·…‥\-–—:]*$")
_ZERO = Fraction(0)
_ONE = Fraction(1)

_FRACTIONS: dict[str, Fraction] = {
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

# Avoirdupois weight units expressed in exact pounds:
# 1 qr = 28 lbs, 1 cwt = 4 qrs = 112 lbs, 1 ton = 20 cwt = 2240 lbs.
IN_LBS: dict[str, Fraction] = {
    "lb": _ONE,
    "qr": Fraction(28),
    "cwt": Fraction(112),
    "ton": Fraction(2240),
}
UNIT_NAMES: dict[str, str] = {
    "lb": "lb",
    "lbs": "lb",
    "qr": "qr",
    "qrs": "qr",
    "cwt": "cwt",
    "cwts": "cwt",
    "ton": "ton",
    "tons": "ton",
}
QUANTITY_UNITS = ("lb", "qr", "cwt", "ton")
MONEY_UNIT_ALIASES: dict[str, str] = {
    "gbp": "gbp",
    "£": "gbp",
    "pound": "gbp",
    "pounds": "gbp",
    "s": "s",
    "sh": "s",
    "shilling": "s",
    "shillings": "s",
    "d": "d",
    "penny": "d",
    "pence": "d",
}
_MONEY_FACTOR: dict[str, Fraction] = {
    "gbp": _ONE,
    "s": Fraction(20),
    "d": Fraction(240),
}

RULE_TYPES = ("text", "number", "money", "quantity", "date")
NIL_MEANINGS = ("zero", "missing")
THOUSANDS_SEPS = ("comma", "dot", "auto")
DATE_YEAR_SOURCES = ("issue_date", "none")
CALENDARS = ("gregorian",)

_DITTO_FORMS = frozenset({"do.", "do", "ditto", '"', "„", ",,", "„ „", "id.", "idem"})
_NIL_WORDS = frozenset({"nil", "nil."})

_COMMA_DEC_RE = re.compile(r"^(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3}|\d+)?\.\d+$")
_DOT_GROUP_DEC_RE = re.compile(r"^(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d+)?$")
_DOT_FRAC_PREFIX_RE = re.compile(r"^(\d{1,3}(?:\.\d{3})+)(\s.*|[½¼¾⅕⅛⅜⅝⅞⅓⅔⁰¹²³⁴⁵⁶⁷⁸⁹].*)$")
_COMMA_GROUP_ONLY_RE = re.compile(r"^(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})$")
_COMMA_FRAC_PREFIX_RE = re.compile(
    r"^(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})"
    r"(?:\s+\d+\s*/\s*\d+|[⁰¹²³⁴⁵⁶⁷⁸⁹]+⁄[₀₁₂₃₄₅₆₇₈₉]+|\s*[½¼¾⅕⅛⅜⅝⅞⅓⅔]+)$"
)
_COMMA_SHORT_DEC_RE = re.compile(r"^\d+,\d{1,2}$")
_DOT_AMBIGUOUS_RE = re.compile(r"^[1-9]\d{0,2}\.\d{3}$")
_DOT_MULTI_GROUP_RE = re.compile(r"^\d{1,3}(?:\.\d{3}){2,}$")
_DOT_UNAMBIGUOUS_DEC_RE = re.compile(r"^\d+\.\d+$")

_FRAC_CHARS = "½¼¾⅕⅛⅜⅝⅞⅓⅔"
_STACKED_PART = r"[⁰¹²³⁴⁵⁶⁷⁸⁹]+⁄[₀₁₂₃₄₅₆₇₈₉]+"
_NUM_TOKEN = (
    rf"(?:[0-9][0-9,.']*(?:\s+\d+\s*/\s*\d+|{_STACKED_PART}|[{_FRAC_CHARS}])?"
    rf"|\d+\s*/\s*\d+|{_STACKED_PART}|[{_FRAC_CHARS}])"
)
_MONEY_PART_RE = re.compile(
    rf"(?:"
    rf"£\s*(?P<pounds>{_NUM_TOKEN}|[—–\-])"
    rf"|(?P<shillings>{_NUM_TOKEN}|[—–\-])\s*s\."
    rf"|(?P<shillings_nodot>{_NUM_TOKEN})\s*s(?=\s|$|\d)"
    rf"|(?P<pence>{_NUM_TOKEN}|[—–\-])\s*d\.?"
    rf")",
    re.I,
)
_MONEY_MARKER_RE = re.compile(rf"£|\d\s*s\.?(?=\s|$|\d)|[0-9{_FRAC_CHARS}]\s*d\.?(?=\s|$)", re.I)

_QTY_TOKEN_RE = re.compile(
    rf"({_NUM_TOKEN})\s*(tons?|cwts?|qrs?|lbs?)\.?(?=\s|$|\d)",
    re.I,
)
_QTY_MARKER_RE = re.compile(r"\b(?:tons?|cwts?|qrs?|lbs?)\.?(?=\s|$|\d)", re.I)

_MONTHS: dict[str, int] = {
    "jan": 1,
    "january": 1,
    "feb": 2,
    "february": 2,
    "mar": 3,
    "march": 3,
    "apr": 4,
    "april": 4,
    "may": 5,
    "jun": 6,
    "june": 6,
    "jul": 7,
    "july": 7,
    "aug": 8,
    "august": 8,
    "sep": 9,
    "sept": 9,
    "september": 9,
    "oct": 10,
    "october": 10,
    "nov": 11,
    "november": 11,
    "dec": 12,
    "december": 12,
}
_ISO_DATE_RE = re.compile(r"^(\d{4})-(\d{1,2})-(\d{1,2})$")
_DMY_NUM_RE = re.compile(r"^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$")
_DAY_MON_YEAR_RE = re.compile(
    r"^(\d{1,2})(?:st|nd|rd|th)?[\s.\-]+([A-Za-z]+)\.?[\s,]+(\d{4})$", re.I
)
_MON_DAY_YEAR_RE = re.compile(
    r"^([A-Za-z]+)\.?[\s.\-]+(\d{1,2})(?:st|nd|rd|th)?[\s,]+(\d{4})$", re.I
)
_DAY_MON_RE = re.compile(r"^(\d{1,2})(?:st|nd|rd|th)?[\s.\-]+([A-Za-z]+)\.?$", re.I)
_MON_DAY_RE = re.compile(r"^([A-Za-z]+)\.?[\s.\-]+(\d{1,2})(?:st|nd|rd|th)?\.?$", re.I)
_ISSUE_YEAR_RE = re.compile(r"^(\d{4})(?:-\d{1,2}(?:-\d{1,2})?)?$")


@dataclass(frozen=True)
class ColumnRule:
    """Explicit interpretation rule for one column of an assembled table series."""

    type: str
    nil_meaning: str | None = None
    thousands_sep: str = "comma"
    ditto: bool = False
    ditto_across_continuations: bool = False
    unit: str | None = None
    date_year_source: str = "none"
    calendar: str = "gregorian"


@dataclass(frozen=True)
class RowInput:
    """One row passed to value evaluation, carrying its source block and physical coordinates."""

    block_id: int
    page_id: int | None
    table_row: int
    issue_date: str | None
    is_continuation: bool
    cells: tuple[str, ...]
    coords: tuple[tuple[int, int], ...]
    raw_cells: tuple[str, ...] | None = None


@dataclass(frozen=True)
class EvaluatedCell:
    """Derived value and provenance rule for one table cell."""

    block_id: int
    page_id: int | None
    r: int
    c: int
    table_row: int
    column: str
    raw: str
    value: Fraction | str | None
    rule: str
    stale_manual: bool = False


def normalize_unit(rule_type: str, unit: str | None) -> str | None:
    """Canonical unit string for ``money`` or ``quantity`` rules; raises ``ValueError`` if invalid."""
    if unit is None:
        return None
    cleaned = unit.strip()
    if not cleaned:
        return None
    key = cleaned.lower().strip(" .")
    if rule_type == "quantity":
        canon = UNIT_NAMES.get(key)
        if canon is None:
            raise ValueError(f"Unsupported quantity unit: {unit}")
        return canon
    if rule_type == "money":
        canon = MONEY_UNIT_ALIASES.get(key)
        if canon is None:
            raise ValueError(f"Unsupported money unit: {unit}")
        return canon
    return cleaned


def rule_from_dict(data: Mapping[str, Any]) -> ColumnRule:
    """Validate and construct a ``ColumnRule`` from stored settings or API payload."""
    rule_type = str(data.get("type") or "")
    if rule_type not in RULE_TYPES:
        raise ValueError(f"Unsupported value rule type: {rule_type}")
    nil_meaning = data.get("nil_meaning")
    if nil_meaning is not None and nil_meaning not in NIL_MEANINGS:
        raise ValueError(f"Unsupported nil_meaning: {nil_meaning}")
    thousands_sep = str(data.get("thousands_sep") or "comma")
    if thousands_sep not in THOUSANDS_SEPS:
        raise ValueError(f"Unsupported thousands_sep: {thousands_sep}")
    date_year_source = str(data.get("date_year_source") or "none")
    if date_year_source not in DATE_YEAR_SOURCES:
        raise ValueError(f"Unsupported date_year_source: {date_year_source}")
    calendar = str(data.get("calendar") or "gregorian")
    if calendar not in CALENDARS:
        raise ValueError(f"Unsupported calendar: {calendar}")
    raw_unit = data.get("unit")
    unit = normalize_unit(rule_type, str(raw_unit) if raw_unit is not None else None)
    return ColumnRule(
        type=rule_type,
        nil_meaning=str(nil_meaning) if nil_meaning is not None else None,
        thousands_sep=thousands_sep,
        ditto=bool(data.get("ditto", False)),
        ditto_across_continuations=bool(data.get("ditto_across_continuations", False)),
        unit=unit,
        date_year_source=date_year_source,
        calendar=calendar,
    )


def rule_to_dict(rule: ColumnRule) -> dict[str, Any]:
    """Serialize a ``ColumnRule`` to JSON-compatible dict form."""
    return {
        "type": rule.type,
        "nil_meaning": rule.nil_meaning,
        "thousands_sep": rule.thousands_sep,
        "ditto": rule.ditto,
        "ditto_across_continuations": rule.ditto_across_continuations,
        "unit": rule.unit,
        "date_year_source": rule.date_year_source,
        "calendar": rule.calendar,
    }


def is_nil(text: str | None) -> bool:
    """Empty or dotted cell: in print it means "nothing", not "illegible"."""
    return not text or bool(_NIL.match(text))


def is_value_nil(text: str | None) -> bool:
    """True for printed blanks/dashes/dots (``is_nil``) and explicit ``nil`` markers."""
    if is_nil(text):
        return True
    assert text is not None
    return text.strip().replace("\xa0", " ").lower() in _NIL_WORDS


def is_ditto(text: str | None) -> bool:
    """True for recognized ditto marks (``do.``, ``ditto``, ``"``, ``„``, ``,,``, ``id.``, ``idem``)."""
    if not text:
        return False
    norm = " ".join(text.strip().replace("\xa0", " ").lower().split())
    return norm in _DITTO_FORMS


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
        # A fraction with no whole part ("⁹⁄₂₀", "9/20").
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


def unit_factor(src: str, dst: str) -> Fraction | None:
    """Factor that takes a quantity from ``src`` to ``dst``; None when unknown."""
    if src == dst:
        return _ONE
    a_raw = src.lower().strip(" .")
    b_raw = dst.lower().strip(" .")
    a = UNIT_NAMES.get(a_raw, a_raw)
    b = UNIT_NAMES.get(b_raw, b_raw)
    if a == b:
        return _ONE
    if a in IN_LBS and b in IN_LBS:
        return IN_LBS[a] / IN_LBS[b]
    return None


def fraction_to_decimal_str(value: Fraction) -> str:
    """Render a ``Fraction`` as a plain decimal string (exact when terminating, never scientific)."""
    d = value.denominator
    twos = 0
    while d % 2 == 0:
        d //= 2
        twos += 1
    fives = 0
    while d % 5 == 0:
        d //= 5
        fives += 1
    if d == 1:
        scale = max(twos, fives)
        if scale == 0:
            return str(value.numerator)
        neg = value.numerator < 0
        scaled = abs(value.numerator) * (2 ** (scale - twos)) * (5 ** (scale - fives))
        digits = str(scaled).rjust(scale + 1, "0")
        out = f"{digits[:-scale]}.{digits[-scale:]}".rstrip("0").rstrip(".")
        return f"-{out}" if neg else out
    with localcontext() as ctx:
        ctx.prec = 12
        dec = (Decimal(value.numerator) / Decimal(value.denominator)).normalize()
        return format(dec, "f")


def format_value(value: Fraction | str | None) -> str:
    """Format an evaluated cell value for CSV, preview, or text display."""
    if value is None:
        return ""
    if isinstance(value, Fraction):
        return fraction_to_decimal_str(value)
    return value


def _parse_unsigned_number(s: str, thousands_sep: str) -> Fraction | None:
    if not s or is_value_nil(s):
        return None
    if thousands_sep == "comma":
        if "," in s:
            if "." in s and "/" not in s:
                return Fraction(s.replace(",", "")) if _COMMA_DEC_RE.fullmatch(s) else None
            if not (_COMMA_GROUP_ONLY_RE.fullmatch(s) or _COMMA_FRAC_PREFIX_RE.fullmatch(s)):
                return None
        parsed = number(s)
        if parsed is not None:
            return parsed
        if "." in s and "/" not in s and _COMMA_DEC_RE.fullmatch(s):
            return Fraction(s.replace(",", ""))
        return None
    if thousands_sep == "dot":
        if "/" in s or any(ch in s for ch in _FRACTIONS) or "⁄" in s:
            m = _DOT_FRAC_PREFIX_RE.fullmatch(s)
            if m:
                return number(m.group(1).replace(".", "") + m.group(2))
            if "." not in s:
                return number(s)
            return None
        if _DOT_GROUP_DEC_RE.fullmatch(s):
            return Fraction(s.replace(".", "").replace(",", "."))
        return None
    # "auto": infer only when unambiguous; never guess "1.200".
    if "," in s and "." in s:
        if s.rfind(",") > s.rfind("."):
            return _parse_unsigned_number(s, "dot")
        return _parse_unsigned_number(s, "comma")
    if "," in s:
        if (
            _COMMA_GROUP_ONLY_RE.fullmatch(s)
            or "/" in s
            or any(ch in s for ch in _FRACTIONS)
            or "⁄" in s
        ):
            return _parse_unsigned_number(s, "comma")
        if _COMMA_SHORT_DEC_RE.fullmatch(s):
            return _parse_unsigned_number(s, "dot")
        return None
    if "." in s:
        if _DOT_AMBIGUOUS_RE.fullmatch(s):
            return None
        if _DOT_MULTI_GROUP_RE.fullmatch(s):
            return _parse_unsigned_number(s, "dot")
        if _DOT_UNAMBIGUOUS_DEC_RE.fullmatch(s):
            return Fraction(s)
        return None
    return number(s)


def parse_number(text: str | None, *, thousands_sep: str = "comma") -> Fraction | None:
    """Parse a numeric cell into an exact ``Fraction`` according to ``thousands_sep``."""
    if text is None:
        return None
    s = text.strip().replace("\xa0", " ")
    if not s or is_value_nil(s):
        return None
    sign = _ONE
    if s[0] in "+-":
        if len(s) == 1:
            return None
        if s[0] == "-":
            sign = -_ONE
        s = s[1:].strip()
    parsed = _parse_unsigned_number(s, thousands_sep)
    return None if parsed is None else sign * parsed


def parse_money(
    text: str | None,
    *,
    target_unit: str | None = "gbp",
    thousands_sep: str = "comma",
) -> tuple[Fraction | None, str | None]:
    """Parse ``£ s. d.`` or plain numeric money into ``target_unit`` (default ``gbp``)."""
    if text is None:
        return None, None
    s = text.strip().replace("\xa0", " ")
    if not s or is_value_nil(s):
        return None, None
    raw_target = "gbp" if not target_unit else target_unit
    try:
        base = normalize_unit("money", raw_target) or "gbp"
    except ValueError:
        return None, None
    if _MONEY_MARKER_RE.search(s):
        pos = 0
        seen: set[str] = set()
        pounds = _ZERO
        shillings = _ZERO
        pence = _ZERO
        for m in _MONEY_PART_RE.finditer(s):
            if s[pos : m.start()].strip():
                return None, None
            if m.group("pounds") is not None:
                if "pounds" in seen:
                    return None, None
                seen.add("pounds")
                tok = m.group("pounds").strip()
                if not is_nil(tok):
                    val = parse_number(tok, thousands_sep=thousands_sep)
                    if val is None:
                        return None, None
                    pounds = val
            elif m.group("shillings") is not None or m.group("shillings_nodot") is not None:
                if "shillings" in seen:
                    return None, None
                seen.add("shillings")
                tok = (m.group("shillings") or m.group("shillings_nodot")).strip()
                if not is_nil(tok):
                    val = parse_number(tok, thousands_sep=thousands_sep)
                    if val is None:
                        return None, None
                    shillings = val
            elif m.group("pence") is not None:
                if "pence" in seen:
                    return None, None
                seen.add("pence")
                tok = m.group("pence").strip()
                if not is_nil(tok):
                    val = parse_number(tok, thousands_sep=thousands_sep)
                    if val is None:
                        return None, None
                    pence = val
            pos = m.end()
        if seen and not s[pos:].strip():
            in_gbp = pounds + shillings / 20 + pence / 240
            return in_gbp * _MONEY_FACTOR[base], f"unit: {base}"
    plain = parse_number(s, thousands_sep=thousands_sep)
    if plain is not None:
        return plain, "number"
    return None, None


def parse_quantity(
    text: str | None,
    *,
    target_unit: str | None = None,
    thousands_sep: str = "comma",
) -> tuple[Fraction | None, str | None]:
    """Parse compound weights (``cwt. qrs. lbs.``, ``tons``) into ``target_unit``."""
    if text is None:
        return None, None
    s = text.strip().replace("\xa0", " ")
    if not s or is_value_nil(s):
        return None, None
    dst: str | None = None
    if target_unit:
        try:
            dst = normalize_unit("quantity", target_unit)
        except ValueError:
            return None, None
    if _QTY_MARKER_RE.search(s):
        if dst is None:
            return None, None
        pos = 0
        seen: set[str] = set()
        total_lbs = _ZERO
        for m in _QTY_TOKEN_RE.finditer(s):
            if s[pos : m.start()].strip():
                return None, None
            amt_raw = m.group(1).strip()
            unit_raw = m.group(2).lower().strip(" .")
            canon = UNIT_NAMES.get(unit_raw)
            if canon is None or canon in seen:
                return None, None
            amt = parse_number(amt_raw, thousands_sep=thousands_sep)
            if amt is None:
                return None, None
            seen.add(canon)
            total_lbs += amt * IN_LBS[canon]
            pos = m.end()
        if seen and not s[pos:].strip():
            return total_lbs / IN_LBS[dst], f"unit: {dst}"
        return None, None
    plain = parse_number(s, thousands_sep=thousands_sep)
    if plain is not None:
        return plain, "number"
    return None, None


def _valid_iso(year: int, month: int, day: int) -> str | None:
    try:
        return dt.date(year, month, day).isoformat()
    except ValueError:
        return None


def _extract_issue_year(issue_date: str | None) -> int | None:
    if not issue_date:
        return None
    m = _ISSUE_YEAR_RE.match(issue_date.strip())
    return int(m.group(1)) if m else None


def parse_date(
    text: str | None,
    *,
    issue_date: str | None = None,
    date_year_source: str = "none",
    calendar: str = "gregorian",
) -> tuple[str | None, str | None]:
    """Parse printed dates into ISO 8601 ``YYYY-MM-DD``."""
    if calendar != "gregorian" or text is None:
        return None, None
    s = " ".join(text.strip().replace("\xa0", " ").split())
    if not s or is_value_nil(s):
        return None, None

    if m := _ISO_DATE_RE.fullmatch(s):
        iso = _valid_iso(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        return (iso, "date") if iso else (None, None)

    if m := _DMY_NUM_RE.fullmatch(s):
        iso = _valid_iso(int(m.group(3)), int(m.group(2)), int(m.group(1)))
        return (iso, "date") if iso else (None, None)

    if m := _DAY_MON_YEAR_RE.fullmatch(s):
        month = _MONTHS.get(m.group(2).lower())
        if month is None:
            return None, None
        iso = _valid_iso(int(m.group(3)), month, int(m.group(1)))
        return (iso, "date") if iso else (None, None)

    if m := _MON_DAY_YEAR_RE.fullmatch(s):
        month = _MONTHS.get(m.group(1).lower())
        if month is None:
            return None, None
        iso = _valid_iso(int(m.group(3)), month, int(m.group(2)))
        return (iso, "date") if iso else (None, None)

    day: int | None = None
    month = None
    if m := _DAY_MON_RE.fullmatch(s):
        day = int(m.group(1))
        month = _MONTHS.get(m.group(2).lower())
    elif m := _MON_DAY_RE.fullmatch(s):
        month = _MONTHS.get(m.group(1).lower())
        day = int(m.group(2))

    if day is not None and month is not None:
        if date_year_source != "issue_date":
            return None, None
        year = _extract_issue_year(issue_date)
        if year is None:
            return None, None
        iso = _valid_iso(year, month, day)
        return (iso, "date: issue_date") if iso else (None, None)

    return None, None


def parse_manual_numeric(raw_value: str, rule: ColumnRule) -> Fraction | None:
    """Parse a manual override into an exact ``Fraction`` for numeric, money, or quantity rules."""
    if rule.type == "money":
        val, _ = parse_money(
            raw_value, target_unit=rule.unit or "gbp", thousands_sep=rule.thousands_sep
        )
        if val is not None:
            return val
    elif rule.type == "quantity":
        val, _ = parse_quantity(raw_value, target_unit=rule.unit, thousands_sep=rule.thousands_sep)
        if val is not None:
            return val
    else:
        parsed = parse_number(raw_value, thousands_sep=rule.thousands_sep)
        if parsed is not None:
            return parsed
    try:
        return Fraction(raw_value.strip())
    except (ValueError, ZeroDivisionError):
        return None


def _parse_manual_value(raw_value: str, rule: ColumnRule) -> Fraction | str:
    """Keep manual overrides exact as ``Fraction`` when numeric columns parse cleanly."""
    if rule.type in ("number", "money", "quantity"):
        parsed = parse_manual_numeric(raw_value, rule)
        if parsed is not None:
            return parsed
    return raw_value


def _evaluate_cell_value(
    text: str, rule: ColumnRule, issue_date: str | None
) -> tuple[Fraction | str | None, str]:
    if rule.type == "text":
        return text, "text"
    if rule.type == "number":
        val = parse_number(text, thousands_sep=rule.thousands_sep)
        return (val, "number") if val is not None else (None, "unread")
    if rule.type == "money":
        val, used = parse_money(
            text, target_unit=rule.unit or "gbp", thousands_sep=rule.thousands_sep
        )
        return (val, used) if val is not None and used is not None else (None, "unread")
    if rule.type == "quantity":
        val, used = parse_quantity(text, target_unit=rule.unit, thousands_sep=rule.thousands_sep)
        return (val, used) if val is not None and used is not None else (None, "unread")
    if rule.type == "date":
        iso, used = parse_date(
            text,
            issue_date=issue_date,
            date_year_source=rule.date_year_source,
            calendar=rule.calendar,
        )
        return (iso, used) if iso is not None and used is not None else (None, "unread")
    return None, "unread"


def evaluate_rows(
    columns: Sequence[str],
    rules: Mapping[str, ColumnRule],
    rows: Iterable[RowInput],
    manual_values: Mapping[tuple[int, int, int], Mapping[str, Any]] | None = None,
) -> list[dict[str, EvaluatedCell]]:
    """Evaluate all ruled columns across archive-ordered rows.

    ``manual_values`` maps ``(block_id, r, c)`` to a record with ``value`` and
    ``text_at_decision``. Stale manual overrides are ignored and flagged with
    ``stale_manual=True``.
    """
    manual = manual_values or {}
    last_by_col: dict[str, tuple[int, Fraction | str | None, str]] = {}
    last_block_by_col: dict[str, int] = {}
    out: list[dict[str, EvaluatedCell]] = []

    for row in rows:
        row_result: dict[str, EvaluatedCell] = {}
        for idx, col in enumerate(columns):
            rule = rules.get(col)
            if rule is None:
                continue
            text = row.cells[idx] if idx < len(row.cells) else ""
            raw_text = (
                row.raw_cells[idx]
                if row.raw_cells is not None and idx < len(row.raw_cells)
                else text
            )
            r, c = row.coords[idx] if idx < len(row.coords) else (row.table_row - 1, idx)

            prev_block = last_block_by_col.get(col)
            if prev_block is not None and prev_block != row.block_id:
                if not (rule.ditto and rule.ditto_across_continuations and row.is_continuation):
                    last_by_col.pop(col, None)
            last_block_by_col[col] = row.block_id

            stale_manual = False
            override = manual.get((row.block_id, r, c))
            if override is not None:
                expected = " ".join(str(override.get("text_at_decision", "")).split())
                actual = " ".join(raw_text.split())
                if actual == expected:
                    val = _parse_manual_value(str(override["value"]), rule)
                    cell = EvaluatedCell(
                        block_id=row.block_id,
                        page_id=row.page_id,
                        r=r,
                        c=c,
                        table_row=row.table_row,
                        column=col,
                        raw=text,
                        value=val,
                        rule="manual",
                    )
                    row_result[col] = cell
                    last_by_col[col] = (row.table_row, cell.value, cell.rule)
                    continue
                stale_manual = True

            if is_value_nil(text):
                if rule.type == "text" and not text.strip():
                    if rule.nil_meaning == "zero":
                        val_out: Fraction | str | None = "0"
                        used_rule = "nil: zero"
                    elif rule.nil_meaning == "missing":
                        val_out = None
                        used_rule = "nil: missing"
                    else:
                        val_out = ""
                        used_rule = "text"
                elif rule.nil_meaning == "zero":
                    val_out = _ZERO if rule.type in ("number", "money", "quantity") else "0"
                    used_rule = "nil: zero"
                elif rule.nil_meaning == "missing":
                    val_out = None
                    used_rule = "nil: missing"
                else:
                    val_out = None
                    used_rule = "unread"
            elif rule.ditto and is_ditto(text):
                prev = last_by_col.get(col)
                if prev is None or prev[2] == "unread":
                    val_out = None
                    used_rule = "unread"
                else:
                    val_out = prev[1]
                    used_rule = f"ditto: row {prev[0]}"
            else:
                val_out, used_rule = _evaluate_cell_value(text, rule, row.issue_date)

            cell = EvaluatedCell(
                block_id=row.block_id,
                page_id=row.page_id,
                r=r,
                c=c,
                table_row=row.table_row,
                column=col,
                raw=text,
                value=val_out,
                rule=used_rule,
                stale_manual=stale_manual,
            )
            row_result[col] = cell
            last_by_col[col] = (row.table_row, cell.value, cell.rule)
        out.append(row_result)
    return out


def suggest_column_types(
    columns: Sequence[str],
    rows: Sequence[Sequence[str]],
    *,
    threshold: float = 0.7,
) -> dict[str, str]:
    """Propose a likely column type when most non-empty cells clearly fit (never auto-applied)."""
    suggestions: dict[str, str] = {}
    for idx, col in enumerate(columns):
        samples = [
            row[idx]
            for row in rows
            if idx < len(row) and not is_value_nil(row[idx]) and not is_ditto(row[idx])
        ]
        if not samples:
            continue
        total = len(samples)
        need = max(1, int(total * threshold + 0.999999))

        date_hits = 0
        for s in samples:
            iso, _ = parse_date(s, date_year_source="none")
            if iso is not None:
                date_hits += 1
            elif _DAY_MON_RE.fullmatch(s.strip()) or _MON_DAY_RE.fullmatch(s.strip()):
                m = _DAY_MON_RE.fullmatch(s.strip()) or _MON_DAY_RE.fullmatch(s.strip())
                if m is not None:
                    g1, g2 = m.group(1), m.group(2)
                    mon_str = g2 if g1.isdigit() else g1
                    if mon_str.lower() in _MONTHS:
                        date_hits += 1
        if date_hits >= need:
            suggestions[col] = "date"
            continue

        money_markers = sum(1 for s in samples if _MONEY_MARKER_RE.search(s))
        if money_markers > 0:
            money_hits = sum(1 for s in samples if parse_money(s, target_unit="gbp")[0] is not None)
            if money_hits >= need:
                suggestions[col] = "money"
                continue

        qty_markers = sum(1 for s in samples if _QTY_MARKER_RE.search(s))
        if qty_markers > 0:
            qty_hits = sum(
                1 for s in samples if parse_quantity(s, target_unit="cwt")[0] is not None
            )
            if qty_hits >= need:
                suggestions[col] = "quantity"
                continue

        comma_hits = sum(1 for s in samples if parse_number(s, thousands_sep="comma") is not None)
        dot_hits = sum(1 for s in samples if parse_number(s, thousands_sep="dot") is not None)
        if max(comma_hits, dot_hits) >= need:
            suggestions[col] = "number"
    return suggestions


def summarize_unread(
    evaluated_rows: Iterable[Mapping[str, EvaluatedCell]] | Iterable[EvaluatedCell],
    *,
    limit_samples: int = 5,
) -> list[dict[str, Any]]:
    """Group unread cells by raw transcription text, most frequent first."""
    groups: dict[str, list[EvaluatedCell]] = defaultdict(list)
    seen: set[tuple[int, int, int]] = set()
    for item in evaluated_rows:
        if isinstance(item, EvaluatedCell):
            if item.rule == "unread":
                key = (item.block_id, item.r, item.c)
                if key not in seen:
                    seen.add(key)
                    groups[item.raw].append(item)
        else:
            for cell in item.values():
                if cell.rule == "unread":
                    key = (cell.block_id, cell.r, cell.c)
                    if key not in seen:
                        seen.add(key)
                        groups[cell.raw].append(cell)
    ordered = sorted(groups.items(), key=lambda kv: (-len(kv[1]), kv[0]))
    return [
        {
            "text": raw,
            "count": len(items),
            "columns": sorted({c.column for c in items}),
            "samples": [
                {
                    "block_id": c.block_id,
                    "page_id": c.page_id,
                    "r": c.r,
                    "c": c.c,
                    "table_row": c.table_row,
                    "column": c.column,
                    "stale_manual": c.stale_manual,
                }
                for c in items[:limit_samples]
            ],
        }
        for raw, items in ordered
    ]
