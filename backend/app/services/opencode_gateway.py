"""OpenCode gateway (Zen / Go) for closed models such as Gemini 4 Argon.

Argon publishes no weights: it is reachable only through an API. The OpenCode gateway exposes
the Gemini models on Google's `generateContent` protocol (`.../inference/<scope>/google/v1beta`)
and authenticates with the account's key.

The key does not have to be typed again: opencode already keeps it in plaintext in
`~/.local/share/opencode/auth.json` (`opencode-go` or `opencode`). When the user has not pasted
a key in Settings, we read it from there; the override for tests and non-standard stores goes
through `TABULARIUM_OPENCODE_KEY` (key) and `TABULARIUM_OPENCODE_AUTH` (path of the store).
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from urllib.parse import urlsplit

# Path of the `gemini-4-argon` variant on the Go gateway. The model lives in the adapter's
# `served_model_name` field; here we only declare where it is, so the UI can prefill the
# endpoint without guessing.
DEFAULT_BASE_URL = "https://opencode.ai/inference/go/google/v1beta"
DEFAULT_MODEL = "gemini-4-argon"
# Ids that left OpenCode's Go catalog, mapped to the current one. A configuration saved
# with the old id keeps working instead of failing at the gateway.
LEGACY_MODELS = {"gemini-4-argon-contributor": DEFAULT_MODEL}
# Google retired Argon on 2026-12-15 in favour of Carbon, with the same request schema and
# rates (aistudio.google.com/docs/whats-new-gemini-4-carbon). `DEFAULT_MODEL` stays Argon:
# on 2026-12-29 OpenCode Go still answers it and refuses Carbon with HTTP 400 ("isn't
# included in OpenCode Go"), while pay-as-you-go OpenCode serves both.
CARBON_MODEL = "gemini-4-carbon"
_GOOGLE_API_HOST = "generativelanguage.googleapis.com"

_AUTH_PATH = Path.home() / ".local" / "share" / "opencode" / "auth.json"
# Providers in order of preference: the Go subscription and pay-as-you-go Zen (argon). Both
# expose the key as `key`.
_PROVIDER_ORDER = ("opencode-go", "opencode")


def current_model(model: str, url: str) -> str:
    """The id to ask this endpoint for: a renamed or retired one becomes its successor."""
    model = LEGACY_MODELS.get(model, model)
    if model == DEFAULT_MODEL and urlsplit(url).hostname == _GOOGLE_API_HOST:
        return CARBON_MODEL
    return model


def is_opencode_gateway_url(url: str | None) -> bool:
    """True only when `url` is an HTTPS URL pointing at `opencode.ai` or a subdomain of it."""
    if not url or not isinstance(url, str):
        return False
    parsed = urlsplit(url.strip())
    host = (parsed.hostname or "").rstrip(".").lower()
    return parsed.scheme.lower() == "https" and (
        host == "opencode.ai" or host.endswith(".opencode.ai")
    )


def read_api_key() -> str:
    """OpenCode key from the environment or from opencode's credential store."""
    override = os.environ.get("TABULARIUM_OPENCODE_KEY")
    if override and override.strip():
        return override.strip()
    paths = []
    custom = os.environ.get("TABULARIUM_OPENCODE_AUTH")
    if custom:
        paths.append(Path(custom))
    paths.append(_AUTH_PATH)
    for path in paths:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        for provider in _PROVIDER_ORDER:
            entry = data.get(provider)
            if isinstance(entry, dict):
                key = str(entry.get("key") or "").strip()
                if key:
                    return key
    return ""
