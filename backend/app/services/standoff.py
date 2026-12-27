"""Standoff inline textual tags: offset validation, rebasing on edit, and PAGE XML formatting.

Plain-text transcriptions in ``blocks.content`` never contain embedded markup. Inline tags store
character offsets ``[start_offset, end_offset)`` into ``blocks.content``. When text changes,
offsets are rebased against a minimal single-span diff so tags before an edit stay put, tags
after shift by ``delta``, and tags whose covered span is deleted are pruned cleanly.
"""

from __future__ import annotations

from typing import Any

TAG_TYPES = ("unclear", "abbreviation", "gap", "strikethrough", "superscript")
NON_TEXT_BLOCK_LABELS = frozenset({"Table", "Picture", "Column"})

# Mapping from Tabularium tag_type to Transkribus / PAGE XML custom attribute category.
_PAGE_XML_TAG_MAP: dict[str, tuple[str, dict[str, str]]] = {
    "abbreviation": ("abbrev", {}),
    "unclear": ("unclear", {}),
    "gap": ("gap", {}),
    "strikethrough": ("textStyle", {"strikethrough": "true"}),
    "superscript": ("textStyle", {"superscript": "true"}),
}


def validate_tag_offsets(content: str, start_offset: int, end_offset: int) -> None:
    """Validate that ``0 <= start_offset < end_offset <= len(content)``."""
    length = len(content)
    if start_offset < 0 or end_offset <= start_offset or end_offset > length:
        raise ValueError(
            f"invalid tag offsets [{start_offset}, {end_offset}) for content of length {length}"
        )


def rebase_tags(
    old_text: str,
    new_text: str,
    tags: list[dict[str, Any]],
) -> tuple[list[tuple[int, int, int]], list[int]]:
    """Rebase standoff tags after ``old_text`` changes to ``new_text``.

    Returns ``(updated, deleted_ids)`` where ``updated`` is a list of
    ``(tag_id, new_start, new_end)`` for tags whose offsets changed, and
    ``deleted_ids`` is the list of tag IDs whose covered span was completely removed.
    """
    if old_text == new_text or not tags:
        return [], []

    old_len = len(old_text)
    new_len = len(new_text)
    min_len = min(old_len, new_len)

    prefix = 0
    while prefix < min_len and old_text[prefix] == new_text[prefix]:
        prefix += 1

    suffix = 0
    max_suffix = min_len - prefix
    while suffix < max_suffix and old_text[old_len - 1 - suffix] == new_text[new_len - 1 - suffix]:
        suffix += 1

    edit_start = prefix
    old_edit_end = old_len - suffix
    new_edit_end = new_len - suffix
    delta = new_len - old_len

    updated: list[tuple[int, int, int]] = []
    deleted_ids: list[int] = []

    for tag in tags:
        tag_id = int(tag["id"])
        s = int(tag["start_offset"])
        e = int(tag["end_offset"])

        if e <= edit_start:
            new_s, new_e = s, e
        elif s >= old_edit_end:
            new_s, new_e = s + delta, e + delta
        elif edit_start <= s and e <= old_edit_end:
            # Edit completely covers (and replaces/deletes) the tagged span.
            deleted_ids.append(tag_id)
            continue
        elif s <= edit_start and old_edit_end <= e:
            # Edit is strictly inside (or touching) the tagged span.
            new_s, new_e = s, e + delta
        elif edit_start < s < old_edit_end < e:
            # Overlap at the start of the tag.
            new_s, new_e = new_edit_end, e + delta
        else:
            # Overlap at the end of the tag (s < edit_start < e < old_edit_end).
            new_s, new_e = s, edit_start

        new_s = max(0, min(new_s, new_len))
        new_e = max(0, min(new_e, new_len))
        if new_s >= new_e:
            deleted_ids.append(tag_id)
        elif new_s != s or new_e != e:
            updated.append((tag_id, new_s, new_e))

    return updated, deleted_ids


def _escape_custom_value(value: Any) -> str:
    text = str(value)
    return (
        text.replace("\\", "\\\\")
        .replace(";", "\\;")
        .replace("{", "\\{")
        .replace("}", "\\}")
        .replace(":", "\\:")
    )


def format_page_xml_custom(label: str, tags: list[dict[str, Any]] | None = None) -> str:
    """Build the PAGE XML ``TextRegion/@custom`` attribute with structural type and standoff tags."""
    parts = [f"structure {{type:{_escape_custom_value(label)};}}"]
    for tag in tags or []:
        tag_type = str(tag.get("tag_type", ""))
        mapping = _PAGE_XML_TAG_MAP.get(tag_type)
        if mapping is None:
            continue
        category, extra_props = mapping
        start = int(tag.get("start_offset", 0))
        end = int(tag.get("end_offset", 0))
        length = end - start
        if length <= 0:
            continue
        props: list[str] = [f"offset:{start};", f"length:{length};"]
        for k, v in extra_props.items():
            props.append(f"{k}:{v};")
        attrs = tag.get("attrs") or {}
        if isinstance(attrs, dict):
            for key in sorted(attrs):
                val = attrs[key]
                if val is None or val == "":
                    continue
                props.append(f"{_escape_custom_value(key)}:{_escape_custom_value(val)};")
        parts.append(f"{category} {{{' '.join(props)}}}")
    return " ".join(parts)
