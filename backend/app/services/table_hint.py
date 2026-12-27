"""Table schema hint declared by the project.

The researcher describes the register's header (e.g. "Year and Tons are merged on a row above"),
Tabularium appends it to the table prompt of the models that accept it
(`ModelCapabilities.accepts_prompt_hint`). It is a **project** setting, not a model one: the
schema holds for all the pages of the same genre.

The hint is a suggestion, not a truth: engines with a protocol prompt or a native pipeline
ignore it, and those that accept it may still not follow it. That is why it stays alongside the
deterministic repair of the header (`services/table_headers.py`), which does not depend on the
model's obedience.
"""

from __future__ import annotations

MAX_LENGTH = 2000
_KEY = "table_hint"


def get_table_hint(settings: dict | None) -> str:
    """Hint saved in the project, normalised; empty string when absent."""
    return str((settings or {}).get(_KEY) or "").strip()


def clean_table_hint(value: object) -> str:
    """Normalise an incoming hint (trim). The length cap is validated by the Pydantic schema,
    not truncated in silence."""
    return str(value or "").strip()
