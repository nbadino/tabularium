"""Label taxonomy (Historic Shipping Index schema).

The classes are the **public** ones of parsing (docs/spec/60-taxonomy.md) plus the corpus's
custom classes (issue number/date, column headings, …). The default schema is the starting
point; every project extends it with its own classes, saved in
`projects.settings_json["labels"]` (additive model: the defaults always stay available, custom
ones are added and removed).

The prompts refer to the official ALL_PROMPT (core_runner.py).
"""

from __future__ import annotations

import re

from ..schemas import LabelDef, LabelSchemaOut

_PROMPT_TEXT = "Please output the text content from the image."
_PROMPT_TABLE = "Please extract the table from the image and represent it in OTSL format."
_PROMPT_FORMULA = "Please write out the expression of the formula in the image using LaTeX format."

# Public parsing classes: the base model already knows them, so using them is free transfer. A
# class's `public` origin is this set.
PUBLIC_LABELS = frozenset(
    {
        "Caption",
        "Footnote",
        "List-item",
        "Page-footer",
        "Page-header",
        "Section-header",
        "Text",
        "Title",
        "Formula",
        "Table",
        "Picture",
    }
)

# Colours: period inks (earths, greens, browns) dark enough to stand out on the yellowed paper
# of the scans (≥ 4.3:1, measured on #e9dcb0) and far from red, which on the canvas is left to
# the selection. The earlier yellows, white and pink dropped to 1.1–2.0:1 and the Table's pink
# looked like a selection.
DEFAULT_LABELS: list[LabelDef] = [
    # `Title` and `Page-header` are PUBLIC parsing classes: the base model already knows them,
    # and using them is free transfer compared with inventing custom classes for the same
    # physical thing.
    LabelDef(
        name="Title",
        color="#5c4033",
        short="TTL",
        prompt_kind="text",
        prompt=_PROMPT_TEXT,
        aliases=["title"],
    ),
    LabelDef(
        name="Page-header",
        color="#45594f",
        short="PGH",
        prompt_kind="text",
        prompt=_PROMPT_TEXT,
        aliases=["header"],
    ),
    # The issue's number and date are two distinct things, in two distinct positions, and the
    # date is the most important field of the whole corpus (every ship movement is relative to
    # it). Keeping them apart avoids maintaining a regex for each masthead format: the corpus
    # has at least three between 1940 and 1973. It is not called `Date` because the dates inside
    # the cells are hundreds per page and no layout class can label them.
    LabelDef(
        name="Issue-number",
        color="#24493d",
        short="NUM",
        prompt_kind="text",
        prompt=_PROMPT_TEXT,
        aliases=["number", "issue number"],
    ),
    LabelDef(
        name="Issue-date",
        color="#6b4f1d",
        short="DAT",
        prompt_kind="text",
        prompt=_PROMPT_TEXT,
        aliases=["date", "issue date", "document date", "document_date"],
    ),
    LabelDef(
        name="Headline",
        color="#704214",
        short="HL",
        prompt_kind="text",
        prompt=_PROMPT_TEXT,
        aliases=["headline"],
    ),
    LabelDef(
        name="Byline",
        color="#5a5046",
        short="BYL",
        prompt_kind="text",
        prompt=_PROMPT_TEXT,
        aliases=["byline"],
    ),
    LabelDef(
        name="Column",
        color="#4a5560",
        short="COL",
        prompt_kind="structure",
        prompt="",
        aliases=["column"],
    ),
    LabelDef(
        name="Text",
        color="#4b5d16",
        short="TXT",
        prompt_kind="text",
        prompt=_PROMPT_TEXT,
        aliases=["text", "paragraph"],
    ),
    # The Voyage Supplement pages are not tables but sequences of ship entries inside parallel
    # columns: they need the list classes, not OTSL.
    LabelDef(
        name="Section-header",
        color="#7a5a12",
        short="SEC",
        prompt_kind="text",
        prompt=_PROMPT_TEXT,
        aliases=["section header", "paragraph title"],
    ),
    LabelDef(
        name="List-item",
        color="#556b2f",
        short="LI",
        prompt_kind="text",
        prompt=_PROMPT_TEXT,
        aliases=["list", "list item"],
    ),
    LabelDef(
        name="Advertisement",
        color="#6a4a5a",
        short="ADV",
        prompt_kind="text",
        prompt=_PROMPT_TEXT,
        aliases=["advertisement", "ad"],
    ),
    LabelDef(
        name="Note",
        color="#2f5560",
        short="NTE",
        prompt_kind="text",
        prompt=_PROMPT_TEXT,
        aliases=["note", "aside"],
    ),
    LabelDef(
        name="Table",
        color="#1f6b5e",
        short="TBL",
        prompt_kind="table",
        prompt=_PROMPT_TABLE,
        aliases=["table", "grid"],
    ),
    LabelDef(
        name="Formula",
        color="#5b6114",
        short="FML",
        prompt_kind="formula",
        prompt=_PROMPT_FORMULA,
        aliases=["formula", "equation"],
    ),
    LabelDef(
        name="Picture",
        color="#5d5d52",
        short="IMG",
        prompt_kind="picture",
        prompt="",
        aliases=["image", "picture", "figure"],
    ),
]

PROMPT_KINDS = ("text", "table", "formula", "picture", "structure")
# Types that make no sense without a recognition prompt.
_KINDS_REQUIRING_PROMPT = ("text", "table", "formula")

_NAME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9 ._-]{0,39}$")
_COLOR_RE = re.compile(r"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$")
_ALIAS_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$")
_MAX_ALIASES = 20

_DEFAULT_NAMES = frozenset(label.name for label in DEFAULT_LABELS)


def _clean_aliases(values: object) -> list[str]:
    """Normalise a list of synonyms: non-empty strings, deduplicated."""
    if not isinstance(values, (list, tuple)):
        return []
    seen: set[str] = set()
    out: list[str] = []
    for value in values:
        token = str(value or "").strip()
        if not token or token in seen:
            continue
        seen.add(token)
        out.append(token)
        if len(out) >= _MAX_ALIASES:
            break
    return out


class LabelValidationError(ValueError):
    """Validation error with i18n code + placeholders (see `services.i18n`)."""

    def __init__(self, code: str, **params: object) -> None:
        super().__init__(code)
        self.code = code
        self.params = params


def label_origin(name: str) -> str:
    """`public` when the base model knows the class, otherwise `custom`."""
    return "public" if name in PUBLIC_LABELS else "custom"


def _with_origin(label: LabelDef) -> LabelDef:
    return label.model_copy(
        update={
            "origin": label_origin(label.name),
            "builtin": label.name in _DEFAULT_NAMES,
        }
    )


def default_schema() -> LabelSchemaOut:
    return LabelSchemaOut(labels=[_with_origin(label) for label in DEFAULT_LABELS])


def project_schema(settings: dict | None) -> LabelSchemaOut:
    """The project's classes: the defaults, plus the custom ones saved in settings.

    Additive model: the defaults are not removed; a custom class cannot reuse a default's name
    (validation prevents it on write, here it is skipped for safety).
    """
    labels = [_with_origin(label) for label in DEFAULT_LABELS]
    seen = {label.name for label in labels}
    raw_custom = (settings or {}).get("labels") or []
    for raw in raw_custom:
        if not isinstance(raw, dict):
            continue
        name = str(raw.get("name") or "").strip()
        if not name or name in seen:
            continue
        try:
            label = LabelDef(
                name=name,
                color=str(raw.get("color") or "#4a5560"),
                short=str(raw.get("short") or name[:3].upper()),
                prompt_kind=str(raw.get("prompt_kind") or "text"),
                prompt=str(raw.get("prompt") or ""),
                aliases=_clean_aliases(raw.get("aliases")),
            )
        except (TypeError, ValueError):
            continue
        labels.append(_with_origin(label))
        seen.add(name)
    return LabelSchemaOut(labels=labels)


def validate_labels(items: list) -> list[dict]:
    """Validate a project's custom classes and normalise them into dicts.

    Raises `LabelValidationError` (i18n code) at the first problem: for fine-tuning an
    inconsistent taxonomy is silent damage, so the checks are strict and name the cause.
    """
    # Compared as the bridge compares them: "text" or "Text_" is the default "Text".
    from .model_labels import normalize_label  # noqa: PLC0415 - model_labels imports this module

    defaults = {normalize_label(n) for n in _DEFAULT_NAMES}
    cleaned: list[dict] = []
    seen: set[str] = set()
    for item in items:
        name = str(getattr(item, "name", "") or "").strip()
        if not _NAME_RE.match(name):
            raise LabelValidationError("label_name_invalid", name=name or "—")
        key = normalize_label(name)
        if key in defaults:
            raise LabelValidationError("label_name_conflict", name=name)
        if key in seen:
            raise LabelValidationError("label_name_duplicate", name=name)
        seen.add(key)

        color = str(getattr(item, "color", "") or "").strip()
        if not _COLOR_RE.match(color):
            raise LabelValidationError("label_color_invalid", name=name)

        short = str(getattr(item, "short", "") or "").strip()
        if not (1 <= len(short) <= 6):
            raise LabelValidationError("label_short_invalid", name=name)

        kind = str(getattr(item, "prompt_kind", "") or "").strip()
        if kind not in PROMPT_KINDS:
            raise LabelValidationError("label_kind_invalid", name=name, kind=kind or "—")

        prompt = str(getattr(item, "prompt", "") or "").strip()
        if kind in _KINDS_REQUIRING_PROMPT and not prompt:
            raise LabelValidationError("label_prompt_missing", name=name, kind=kind)

        aliases = _clean_aliases(getattr(item, "aliases", None))
        for alias in aliases:
            if not _ALIAS_RE.match(alias):
                raise LabelValidationError("label_alias_invalid", name=name, alias=alias)

        cleaned.append(
            {
                "name": name,
                "color": color,
                "short": short,
                "prompt_kind": kind,
                "prompt": prompt,
                "aliases": aliases,
            }
        )
    return cleaned
