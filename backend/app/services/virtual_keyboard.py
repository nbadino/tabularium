"""Project-shared virtual keyboard layout helpers and default presets."""

from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any

from ..schemas import (
    VIRTUAL_KEYBOARD_MAX_KEYS,
    VirtualKeyboardGroup,
    VirtualKeyboardIn,
    VirtualKeyboardKey,
    VirtualKeyboardOut,
)

SETTINGS_KEY = "virtual_keyboard"

_ALT_SHORTCUT_RE = re.compile(r"^alt\+([a-z0-9])$", re.IGNORECASE)

DEFAULT_VIRTUAL_KEYBOARD_GROUPS: list[dict[str, Any]] = [
    {
        "id": "project_set",
        "name": "Project set",
        "keys": [
            {
                "id": "k-long-s",
                "value": "ſ",
                "description": "Latin small letter long s",
                "shortcut": "Alt+S",
            },
            {
                "id": "k-ae",
                "value": "æ",
                "description": "Latin small letter ae",
                "shortcut": "Alt+A",
            },
            {"id": "k-oe", "value": "œ", "description": "Latin small ligature oe"},
            {"id": "k-sharp-s", "value": "ß", "description": "Latin small letter sharp s"},
            {"id": "k-pound", "value": "£", "description": "Pound sign", "shortcut": "Alt+L"},
            {"id": "k-lira", "value": "₤", "description": "Lira sign"},
            {"id": "k-section", "value": "§", "description": "Section sign"},
            {"id": "k-pilcrow", "value": "¶", "description": "Pilcrow sign"},
            {"id": "k-dagger", "value": "†", "description": "Dagger"},
            {"id": "k-ddagger", "value": "‡", "description": "Double dagger"},
            {"id": "k-degree", "value": "°", "description": "Degree sign"},
            {"id": "k-numero", "value": "№", "description": "Numero sign"},
            {
                "id": "k-half",
                "value": "½",
                "description": "Vulgar fraction one half",
                "shortcut": "Alt+1",
            },
            {"id": "k-quarter", "value": "¼", "description": "Vulgar fraction one quarter"},
            {
                "id": "k-three-quarters",
                "value": "¾",
                "description": "Vulgar fraction three quarters",
            },
            {"id": "k-a-grave", "value": "à", "description": "Latin small letter a with grave"},
            {"id": "k-e-grave", "value": "è", "description": "Latin small letter e with grave"},
            {"id": "k-e-acute", "value": "é", "description": "Latin small letter e with acute"},
            {"id": "k-o-grave", "value": "ò", "description": "Latin small letter o with grave"},
            {"id": "k-u-grave", "value": "ù", "description": "Latin small letter u with grave"},
        ],
    }
]


def normalize_alt_shortcut(raw: str | None) -> str | None:
    """Validate and normalize an optional Alt+<key> shortcut."""
    if raw is None:
        return None
    cleaned = raw.strip()
    if not cleaned:
        return None
    match = _ALT_SHORTCUT_RE.match(cleaned)
    if not match:
        raise ValueError(
            "Shortcut must use Alt plus a single letter or digit (e.g. Alt+S or Alt+1)."
        )
    return f"Alt+{match.group(1).upper()}"


def default_virtual_keyboard() -> VirtualKeyboardOut:
    """Return the built-in default project virtual keyboard."""
    groups = [
        VirtualKeyboardGroup(
            id=g["id"],
            name=g["name"],
            keys=[VirtualKeyboardKey(**k) for k in g["keys"]],
        )
        for g in DEFAULT_VIRTUAL_KEYBOARD_GROUPS
    ]
    return VirtualKeyboardOut(version=1, groups=groups, is_default=True, updated_at=None)


def load_virtual_keyboard(settings: dict[str, Any]) -> VirtualKeyboardOut:
    """Read the saved virtual keyboard from project settings, or return the default."""
    raw = settings.get(SETTINGS_KEY)
    if not isinstance(raw, dict):
        return default_virtual_keyboard()
    try:
        parsed = VirtualKeyboardIn.model_validate(raw)
    except Exception:
        return default_virtual_keyboard()
    updated_at = raw.get("updated_at")
    return VirtualKeyboardOut(
        version=parsed.version,
        groups=parsed.groups,
        is_default=False,
        updated_at=updated_at if isinstance(updated_at, str) else None,
    )


def save_virtual_keyboard(
    settings: dict[str, Any], payload: VirtualKeyboardIn
) -> VirtualKeyboardOut:
    """Persist a validated virtual keyboard layout into project settings."""
    total_keys = sum(len(g.keys) for g in payload.groups)
    if total_keys > VIRTUAL_KEYBOARD_MAX_KEYS:
        raise ValueError(f"Virtual keyboard cannot exceed {VIRTUAL_KEYBOARD_MAX_KEYS} keys.")
    now = datetime.now(timezone.utc).isoformat()
    dumped = payload.model_dump()
    dumped["updated_at"] = now
    settings[SETTINGS_KEY] = dumped
    return VirtualKeyboardOut(
        version=payload.version,
        groups=payload.groups,
        is_default=False,
        updated_at=now,
    )
