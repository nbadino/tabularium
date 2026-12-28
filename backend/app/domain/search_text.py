"""Search in the transcribed text: folding, query parsing and the passages to show.

Pure: the full-text index itself lives in `adapters/search.py`. The index and the query go
through the same `tokens`, so a match in one is a match in the other.

A query is a list of terms that must all be present. A term matches the beginning of a word
("merch" finds "Merchandise"); a term between quotation marks matches those exact words in that
order. With tolerance, a word of four letters or more also matches the words of the project one
or two letters away. Numbers always match as written: one digit away is another number.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Callable
from dataclasses import dataclass, field

# Between two rows of a table: a private-use character is a word of its own for the index, so a
# phrase never matches across two rows.
ROW_BREAK = "\ue000"
MAX_TERMS = 12
# Characters of context on each side of a hit, and the passages shown for one block.
CONTEXT = 70
MAX_PASSAGES = 3

_WORD = re.compile(r"[^\W_]+")
_TAG = re.compile(r"<[^<>]*>")
# A word divided at the end of a line is one word: "mer-\nchandise".
_HYPHENATION = re.compile(r"(?<=[^\W\d_])[-¬]\s*\n\s*(?=[^\W\d_])")
_QUERY_TERM = re.compile(r'"([^"]*)"|(\S+)')


def _fold(text: str) -> str:
    decomposed = unicodedata.normalize("NFKD", text)
    return "".join(
        c for c in decomposed if not unicodedata.combining(c) and c != ROW_BREAK
    ).casefold()


def tokens(text: str) -> list[str]:
    """The words of a text without accents, case or punctuation."""
    return _WORD.findall(_fold(_HYPHENATION.sub("", text)))


def _located_tokens(text: str) -> list[tuple[str, int, int]]:
    """`tokens` with the place of each word in the original text."""
    skipped = {i for m in _HYPHENATION.finditer(text) for i in range(*m.span())}
    folded: list[str] = []
    origin: list[int] = []
    for i, char in enumerate(text):
        if i in skipped:
            continue
        for out in _fold(char):
            folded.append(out)
            origin.append(i)
    return [
        (m.group(), origin[m.start()], origin[m.end() - 1] + 1)
        for m in _WORD.finditer("".join(folded))
    ]


def grid_rows(grid: dict) -> list[tuple[int, list[str]]]:
    """The rows of a table that hold text: (row number, cells in reading order)."""
    rows: dict[int, list[tuple[int, str]]] = {}
    for cell in grid.get("cells") or []:
        text = str(cell.get("text") or "").strip()
        if text:
            rows.setdefault(int(cell.get("r") or 0), []).append((int(cell.get("c") or 0), text))
    return [(r, [text for _, text in sorted(rows[r])]) for r in sorted(rows)]


def plain(content: str) -> str:
    """Text without the markup some models return for a table that has no grid."""
    return _TAG.sub(" ", content)


def indexed_text(content: str, grid: dict | None) -> str:
    """What the index stores for a block: the words of its table, or of its text."""
    rows = grid_rows(grid or {})
    if rows:
        lines = [[word for cell in cells for word in tokens(cell)] for _, cells in rows]
        return f" {ROW_BREAK} ".join(" ".join(line) for line in lines if line)
    return " ".join(tokens(plain(content)))


# FTS5 keeps these two apart from "i", while `re.IGNORECASE` matches all three.
_TRIGRAM_I = str.maketrans({"\u0130": "i", "\u0131": "i"})


def trigram_text(content: str, grid: dict | None) -> str:
    """Text stored in `search_trigram` for literal find & replace prefiltering.

    Table blocks join cell texts with `ROW_BREAK` so substrings never match across cell
    boundaries; text blocks store `blocks.content`. Only the Turkish i letters are folded.
    """
    if grid is not None:
        cells = [
            raw
            for cell in (grid.get("cells") or [])
            if isinstance(cell, dict) and isinstance(raw := cell.get("text"), str) and raw
        ]
        content = ROW_BREAK.join(cells)
    return content.translate(_TRIGRAM_I)


def trigram_query(find: str) -> str:
    """Escape a literal substring as an FTS5 phrase query for `search_trigram`."""
    return '"' + find.translate(_TRIGRAM_I).replace('"', '""') + '"'


@dataclass
class Term:
    """Alternatives for one term of the query, each a sequence of words."""

    words: tuple[str, ...]
    prefix: bool
    # Whole words that also satisfy the term (the tolerance to reading errors).
    similar: set[str] = field(default_factory=set)

    def match_at(self, words: list[str], i: int) -> int:
        """How many words match from `i` (0 when none)."""
        n = len(self.words)
        head, last = self.words[:-1], self.words[-1]
        if i + n <= len(words) and tuple(words[i : i + n - 1]) == head:
            word = words[i + n - 1]
            if word == last or (self.prefix and word.startswith(last)):
                return n
        return 1 if words[i] in self.similar else 0

    def expression(self) -> str:
        phrase = f'"{" ".join(self.words)}"' + (" *" if self.prefix else "")
        return "(" + " OR ".join([phrase, *(f'"{word}"' for word in sorted(self.similar))]) + ")"


def parse_query(query: str, similar: Callable[[str], set[str]] | None = None) -> list[Term]:
    """The terms of a query; `similar` gives the words of the index close to one word."""
    terms: list[Term] = []
    for quoted, bare in _QUERY_TERM.findall(query):
        words = tokens(quoted or bare)
        if not words:
            continue
        if quoted:
            terms.append(Term(tuple(words), prefix=False))
        elif similar is None or any(ch.isdigit() for word in words for ch in word):
            terms.append(Term(tuple(words), prefix=True))
        else:
            terms.extend(Term((word,), prefix=True, similar=similar(word)) for word in words)
    return terms[:MAX_TERMS]


def allowed_errors(word: str) -> int:
    """Letters that may differ: short words have too many neighbours to tolerate any."""
    return 0 if len(word) < 4 else 1 if len(word) < 8 else 2


def expression(terms: list[Term]) -> str:
    """The FTS5 query. Every word comes from `tokens`, so there is nothing to escape."""
    return " AND ".join(term.expression() for term in terms)


def _hits(text: str, terms: list[Term]) -> tuple[list[tuple[int, int]], set[int]]:
    located = _located_tokens(text)
    words = [word for word, _, _ in located]
    spans: list[tuple[int, int]] = []
    found: set[int] = set()
    for i in range(len(words)):
        for k, term in enumerate(terms):
            length = term.match_at(words, i)
            if length:
                found.add(k)
                spans.append((located[i][1], located[i + length - 1][2]))
    merged: list[tuple[int, int]] = []
    for start, end in sorted(spans):
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(end, merged[-1][1]))
        else:
            merged.append((start, end))
    return merged, found


def _windows(text: str, spans: list[tuple[int, int]]) -> list[list[dict]]:
    """The text around the hits, cut in segments that say whether they are a hit."""
    groups: list[list[tuple[int, int]]] = []
    for span in spans:
        if groups and span[0] - groups[-1][-1][1] <= CONTEXT:
            groups[-1].append(span)
        else:
            groups.append([span])
    out = []
    for group in groups:
        start, end = max(0, group[0][0] - CONTEXT), min(len(text), group[-1][1] + CONTEXT)
        # Whole words at the edges, when there is a space to cut at.
        if start > 0:
            space = text.find(" ", start, group[0][0])
            start = space + 1 if space >= 0 else start
        if end < len(text):
            space = text.rfind(" ", group[-1][1], end)
            end = space if space >= 0 else end
        segments, at = [{"text": "… ", "hit": False}] if start > 0 else [], start
        for a, b in group:
            if a > at:
                segments.append({"text": text[at:a], "hit": False})
            segments.append({"text": text[a:b], "hit": True})
            at = b
        tail = text[at:end] + (" …" if end < len(text) else "")
        if tail:
            segments.append({"text": tail, "hit": False})
        out.append(segments)
    return out


def passages(content: str, grid: dict | None, terms: list[Term]) -> tuple[list[dict], int]:
    """The passages that match in one block, at most `MAX_PASSAGES`, and how many there are.

    In a table a passage is a row: first the rows that hold the most terms, which are the ones
    asked for when a query names a port and a ship.
    """
    rows = grid_rows(grid or {})
    if not rows:
        text = plain(content)
        spans, _ = _hits(text, terms)
        windows = _windows(text, spans)
        return [{"row": None, "segments": w} for w in windows[:MAX_PASSAGES]], len(windows)
    matching = []
    for r, cells in rows:
        text = " · ".join(cells)
        spans, found = _hits(text, terms)
        if spans:
            matching.append((len(found), r, text, spans))
    best = max((n for n, *_ in matching), default=0)
    kept = [item for item in matching if item[0] == best]
    out = [
        {"row": r, "segments": _windows(text, spans)[0]}
        for _, r, text, spans in kept[:MAX_PASSAGES]
    ]
    return out, len(kept)


def row_box(box: list[float], grid: dict | None, row: int | None) -> list[float]:
    """The rectangle of a table row on the page when its lines are known, else the whole block."""
    lines = (grid or {}).get("hlines") or []
    if row is None or len(lines) != int((grid or {}).get("rows") or 0) + 1 or row + 1 >= len(lines):
        return box
    x1, y1, x2, y2 = box
    return [x1, y1 + lines[row] * (y2 - y1), x2, y1 + lines[row + 1] * (y2 - y1)]


def compile_replace_pattern(
    find: str,
    *,
    case_sensitive: bool = False,
    whole_word: bool = False,
) -> re.Pattern[str] | None:
    """Compile the literal match regex once for reuse across blocks and table cells."""
    if not find:
        return None
    pattern = re.escape(find)
    if whole_word:
        pattern = rf"(?<!\w){pattern}(?!\w)"
    flags = 0 if case_sensitive else re.IGNORECASE
    return re.compile(pattern, flags=flags)


def replace_spans(
    text: str,
    find: str,
    *,
    case_sensitive: bool = False,
    whole_word: bool = False,
    pattern: re.Pattern[str] | None = None,
) -> list[tuple[int, int]]:
    """Non-overlapping literal match spans in `text` (no regex interpretation)."""
    if not text:
        return []
    compiled = (
        pattern
        if pattern is not None
        else compile_replace_pattern(find, case_sensitive=case_sensitive, whole_word=whole_word)
    )
    if compiled is None:
        return []
    return [m.span() for m in compiled.finditer(text)]


def _splice(text: str, spans: list[tuple[int, int]], replace: str) -> str:
    parts: list[str] = []
    at = 0
    for start, end in spans:
        if start > at:
            parts.append(text[at:start])
        parts.append(replace)
        at = end
    if at < len(text):
        parts.append(text[at:])
    return "".join(parts)


def apply_replace_text(
    text: str,
    find: str,
    replace: str,
    *,
    case_sensitive: bool = False,
    whole_word: bool = False,
    pattern: re.Pattern[str] | None = None,
) -> tuple[str, list[tuple[int, int]]]:
    """Replace literal spans in `text`, returning `(new_text, spans)`."""
    spans = replace_spans(
        text, find, case_sensitive=case_sensitive, whole_word=whole_word, pattern=pattern
    )
    if not spans:
        return text, []
    return _splice(text, spans, replace), spans


def apply_replace_grid(
    grid: dict,
    find: str,
    replace: str,
    *,
    case_sensitive: bool = False,
    whole_word: bool = False,
    pattern: re.Pattern[str] | None = None,
) -> tuple[dict, int]:
    """Replace text inside table cells while preserving all grid and cell metadata."""
    compiled = (
        pattern
        if pattern is not None
        else compile_replace_pattern(find, case_sensitive=case_sensitive, whole_word=whole_word)
    )
    if compiled is None:
        return grid, 0
    total = 0
    new_cells = []
    for cell in grid.get("cells") or []:
        if not isinstance(cell, dict):
            new_cells.append(cell)
            continue
        raw = cell.get("text")
        if isinstance(raw, str) and raw:
            updated, spans = apply_replace_text(raw, find, replace, pattern=compiled)
            if spans:
                total += len(spans)
                new_cells.append({**cell, "text": updated})
                continue
        new_cells.append(dict(cell))
    if total == 0:
        return grid, 0
    return {**grid, "cells": new_cells}, total


def has_replace_change(
    content: str,
    grid: dict | None,
    find: str,
    replace: str,
    *,
    case_sensitive: bool = False,
    whole_word: bool = False,
    include_tables: bool = False,
    pattern: re.Pattern[str] | None = None,
) -> bool:
    """True when applying the literal replacement would actually modify this block."""
    compiled = (
        pattern
        if pattern is not None
        else compile_replace_pattern(find, case_sensitive=case_sensitive, whole_word=whole_word)
    )
    if compiled is None:
        return False
    if grid is not None:
        if not include_tables:
            return False
        for cell in grid.get("cells") or []:
            if not isinstance(cell, dict):
                continue
            raw = cell.get("text")
            if isinstance(raw, str) and raw:
                if any(m.group(0) != replace for m in compiled.finditer(raw)):
                    return True
        return False
    if not content:
        return False
    return any(m.group(0) != replace for m in compiled.finditer(content))


def _diff_windows(text: str, spans: list[tuple[int, int]], replace: str) -> list[list[dict]]:
    """The text around matched spans, cut into inline before/after diff segments."""
    groups: list[list[tuple[int, int]]] = []
    for span in spans:
        if groups and span[0] - groups[-1][-1][1] <= CONTEXT:
            groups[-1].append(span)
        else:
            groups.append([span])
    out = []
    for group in groups:
        start, end = max(0, group[0][0] - CONTEXT), min(len(text), group[-1][1] + CONTEXT)
        if start > 0:
            space = text.find(" ", start, group[0][0])
            start = space + 1 if space >= 0 else start
        if end < len(text):
            space = text.rfind(" ", group[-1][1], end)
            end = space if space >= 0 else end
        segments: list[dict] = (
            [{"text": "… ", "hit": False, "replacement": None}] if start > 0 else []
        )
        at = start
        for a, b in group:
            if a > at:
                segments.append({"text": text[at:a], "hit": False, "replacement": None})
            segments.append({"text": text[a:b], "hit": True, "replacement": replace})
            at = b
        tail = text[at:end] + (" …" if end < len(text) else "")
        if tail:
            segments.append({"text": tail, "hit": False, "replacement": None})
        out.append(segments)
    return out


def text_replace_passages(
    content: str, spans: list[tuple[int, int]], replace: str
) -> tuple[list[dict], int]:
    """Build diff passages from precomputed match spans in a text block."""
    if not spans:
        return [], 0
    windows = _diff_windows(content, spans, replace)
    return [{"row": None, "segments": w} for w in windows[:MAX_PASSAGES]], len(windows)


def _grid_replace_passages(
    rows_by_r: dict[int, list[tuple[int, str, list[tuple[int, int]]]]], replace: str
) -> tuple[list[dict], int]:
    matching_rows: list[tuple[int, str, list[tuple[int, int]]]] = []
    for r in sorted(rows_by_r):
        ordered = sorted(rows_by_r[r], key=lambda item: item[0])
        combined_parts: list[str] = []
        combined_spans: list[tuple[int, int]] = []
        offset = 0
        for idx, (_, cell_text, cell_spans) in enumerate(ordered):
            if idx > 0:
                combined_parts.append(" · ")
                offset += 3
            for a, b in cell_spans:
                combined_spans.append((offset + a, offset + b))
            combined_parts.append(cell_text)
            offset += len(cell_text)
        if combined_spans:
            matching_rows.append((r, "".join(combined_parts), combined_spans))
    out = [
        {"row": r, "segments": _diff_windows(row_text, row_spans, replace)[0]}
        for r, row_text, row_spans in matching_rows[:MAX_PASSAGES]
    ]
    return out, len(matching_rows)


def apply_replace_grid_with_passages(
    grid: dict,
    find: str,
    replace: str,
    *,
    case_sensitive: bool = False,
    whole_word: bool = False,
    pattern: re.Pattern[str] | None = None,
) -> tuple[dict, list[dict], int, int]:
    """Replace table cell text and build diff passages in a single pass."""
    compiled = (
        pattern
        if pattern is not None
        else compile_replace_pattern(find, case_sensitive=case_sensitive, whole_word=whole_word)
    )
    if compiled is None:
        return grid, [], 0, 0
    rows_by_r: dict[int, list[tuple[int, str, list[tuple[int, int]]]]] = {}
    total = 0
    new_cells = []
    for cell in grid.get("cells") or []:
        if not isinstance(cell, dict):
            new_cells.append(cell)
            continue
        raw = cell.get("text")
        if isinstance(raw, str) and raw:
            spans = [m.span() for m in compiled.finditer(raw)]
            if raw.strip():
                r = int(cell.get("r") or 0)
                c = int(cell.get("c") or 0)
                rows_by_r.setdefault(r, []).append((c, raw, spans))
            if spans:
                total += len(spans)
                new_cells.append({**cell, "text": _splice(raw, spans, replace)})
                continue
        new_cells.append(dict(cell))
    if total == 0:
        return grid, [], 0, 0
    out, pcount = _grid_replace_passages(rows_by_r, replace)
    return {**grid, "cells": new_cells}, out, pcount, total


def replace_passages(
    content: str,
    grid: dict | None,
    find: str,
    replace: str,
    *,
    case_sensitive: bool = False,
    whole_word: bool = False,
    include_tables: bool = False,
    pattern: re.Pattern[str] | None = None,
) -> tuple[list[dict], int, int]:
    """Diff passages for one block: `(passages, passage_count, replacement_count)`."""
    compiled = (
        pattern
        if pattern is not None
        else compile_replace_pattern(find, case_sensitive=case_sensitive, whole_word=whole_word)
    )
    if compiled is None:
        return [], 0, 0
    if grid is not None:
        if not include_tables:
            return [], 0, 0
        rows_by_r: dict[int, list[tuple[int, str, list[tuple[int, int]]]]] = {}
        total_replacements = 0
        for cell in grid.get("cells") or []:
            if not isinstance(cell, dict):
                continue
            raw = cell.get("text")
            if not isinstance(raw, str) or not raw.strip():
                continue
            spans = [m.span() for m in compiled.finditer(raw)]
            r = int(cell.get("r") or 0)
            c = int(cell.get("c") or 0)
            rows_by_r.setdefault(r, []).append((c, raw, spans))
            total_replacements += len(spans)
        if total_replacements == 0:
            return [], 0, 0
        out, pcount = _grid_replace_passages(rows_by_r, replace)
        return out, pcount, total_replacements

    spans = replace_spans(content, find, pattern=compiled)
    if not spans:
        return [], 0, 0
    out, pcount = text_replace_passages(content, spans, replace)
    return out, pcount, len(spans)
