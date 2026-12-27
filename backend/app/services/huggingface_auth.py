"""Connecting the Hugging Face account for the model registry's downloads.

The token is handled by ``huggingface_hub``, which keeps it in its own cache (or reads it from
``HF_TOKEN``): it never goes back to the browser, the database or the download logs. There is no
device-code flow to use here — the library does not expose one, and huggingface.co does not have
the endpoint (``POST /oauth/device/code`` → 404, verified) — so the connection goes through a
token created by the user.
"""

from __future__ import annotations

import threading
from typing import Any

from huggingface_hub import get_token, login, logout, whoami

TOKEN_PAGE = "https://huggingface.co/settings/tokens"

_lock = threading.Lock()
_state: dict[str, Any] = {
    "state": "disconnected",
    "verification_uri_complete": None,
    "user_code": None,
    "username": None,
    "error": None,
}


def _set(**updates: Any) -> None:
    with _lock:
        _state.update(updates)


def _username() -> str | None:
    try:
        info = whoami()
    except Exception:  # noqa: BLE001 - offline or revoked token: not a fatal error
        return None
    if isinstance(info, dict):
        return info.get("name") or info.get("fullname")
    return None


def status() -> dict[str, Any]:
    """State of the connection, inferred from the token actually available."""
    with _lock:
        result = dict(_state)
    if get_token():
        result.update(
            {
                "state": "connected",
                "username": result.get("username") or _username(),
                "error": None,
            }
        )
    elif result["state"] == "connected":
        result.update({"state": "disconnected", "username": None})
    result["token_page"] = TOKEN_PAGE
    return result


def start() -> dict[str, Any]:
    """Start the connection by pointing to where the token is created.

    Returns the tokens page as `verification_uri_complete`, so the UI can open it in the popup
    it already reserved at the click.
    """
    current = status()
    if current["state"] == "connected":
        return current
    _set(
        state="needs_token",
        verification_uri_complete=TOKEN_PAGE,
        user_code=None,
        error=(
            "Hugging Face has no code login: create a read token and paste it here, or set it in "
            "HF_TOKEN."
        ),
    )
    return status()


def connect(token: str) -> dict[str, Any]:
    """Record the user token in ``huggingface_hub``'s cache."""
    token = str(token or "").strip()
    if not token:
        raise ValueError("empty Hugging Face token")
    try:
        # add_to_git_credential=False: the token is for the Hub APIs, not for git.
        login(token=token, add_to_git_credential=False)
    except Exception as exc:  # noqa: BLE001 - the provider's error must be shown in the UI
        _set(state="error", error=str(exc), verification_uri_complete=None, user_code=None)
        return status()
    _set(
        state="connected",
        username=_username(),
        error=None,
        verification_uri_complete=None,
        user_code=None,
    )
    return status()


def disconnect() -> dict[str, Any]:
    """Remove the saved token: downloads go back to public models only."""
    try:
        logout()
    except Exception as exc:  # noqa: BLE001
        _set(state="error", error=str(exc))
        return status()
    _set(
        state="disconnected",
        username=None,
        error=None,
        verification_uri_complete=None,
        user_code=None,
    )
    return status()
