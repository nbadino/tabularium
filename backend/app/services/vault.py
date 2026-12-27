"""Server-side vault for the secrets used by adapters and providers.

The database contains only Fernet ciphertext. Tabularium never persists the key: it must come
from ``TABULARIUM_VAULT_KEY`` (a Fernet key) or from a secret manager of the deployment
environment.
"""

from __future__ import annotations

import base64
import hashlib
import logging
import os
import re

try:
    from cryptography.fernet import Fernet, InvalidToken
except ModuleNotFoundError:  # installed from the requirements in a real deployment
    Fernet = None  # type: ignore[assignment,misc]

    class InvalidToken(Exception):
        pass


from ..db import connect

_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$")
_log = logging.getLogger(__name__)
# An unreadable secret is read at every request (e.g. `has` per profile): the warning must be
# given once per process, not at every read.
_warned: set[str] = set()


def _fernet() -> Fernet:
    if Fernet is None:
        raise RuntimeError(
            "the cryptography dependency is not installed: run pip install -r requirements.txt"
        )
    raw = os.environ.get("TABULARIUM_VAULT_KEY", "").strip()
    if not raw:
        raise RuntimeError("TABULARIUM_VAULT_KEY not configured")
    try:
        key = raw.encode("ascii")
        return Fernet(key)
    except (ValueError, UnicodeEncodeError):
        key = base64.urlsafe_b64encode(hashlib.sha256(raw.encode()).digest())
        return Fernet(key)


def _validate_name(name: str) -> str:
    value = name.strip()
    if not _NAME.fullmatch(value):
        raise ValueError("invalid secret name")
    return value


def put(name: str, value: str) -> str:
    name = _validate_name(name)
    if not value:
        raise ValueError("empty secret")
    ciphertext = _fernet().encrypt(value.encode("utf-8")).decode("ascii")
    with connect() as conn:
        conn.execute(
            "INSERT INTO secrets(name,ciphertext) VALUES(?,?) "
            "ON CONFLICT(name) DO UPDATE SET ciphertext=excluded.ciphertext, "
            "updated_at=datetime('now')",
            (name, ciphertext),
        )
    return f"vault:{name}"


def encrypt(value: str) -> str:
    """Ciphertext for a secret kept outside the `secrets` table (a user's model key)."""
    if not value:
        raise ValueError("empty secret")
    return _fernet().encrypt(value.encode("utf-8")).decode("ascii")


def decrypt(ciphertext: str) -> str:
    """The value of `encrypt`; "" when the current vault key cannot read it."""
    try:
        return _fernet().decrypt(ciphertext.encode("ascii")).decode("utf-8")
    except (InvalidToken, UnicodeError, ValueError):
        return ""


def get(ref: str | None) -> str:
    if not ref or not ref.startswith("vault:"):
        return ""
    name = _validate_name(ref[6:])
    with connect() as conn:
        row = conn.execute("SELECT ciphertext FROM secrets WHERE name=?", (name,)).fetchone()
    if row is None:
        return ""
    try:
        return _fernet().decrypt(row["ciphertext"].encode("ascii")).decode("utf-8")
    except (InvalidToken, UnicodeError, ValueError):
        # The contract stays "" (callers treat it as absent), but a ciphertext that is present
        # and undecipherable is not a missing secret: usually the `.env` is not the one the
        # database was written with.
        if name not in _warned:
            _warned.add(name)
            _log.warning(
                "vault: the secret %r exists but cannot be decrypted with the current "
                "TABULARIUM_VAULT_KEY",
                name,
            )
        return ""


def delete(name: str) -> None:
    name = _validate_name(name.removeprefix("vault:"))
    with connect() as conn:
        conn.execute("DELETE FROM secrets WHERE name=?", (name,))


def has(ref: str | None) -> bool:
    """For status views: no key, no cryptography or a malformed name read as absent."""
    try:
        return bool(get(ref))
    except (RuntimeError, ValueError):
        return False


def unreadable_names() -> list[str]:
    """Saved secrets the current key does not decrypt. Without a key: all of them."""
    with connect() as conn:
        rows = conn.execute("SELECT name, ciphertext FROM secrets ORDER BY name").fetchall()
    if not rows:
        return []
    try:
        fernet = _fernet()
    except RuntimeError:
        return [row["name"] for row in rows]
    bad = []
    for row in rows:
        try:
            fernet.decrypt(row["ciphertext"].encode("ascii"))
        except (InvalidToken, UnicodeError, ValueError):
            bad.append(row["name"])
    return bad


def key_problem() -> str | None:
    """Explain why the saved credentials are not readable, or None when they are.

    It happens when the database comes from another installation (copy, restore, new checkout)
    without the `.env` that went with it: without this warning the UI simply shows the
    credentials as "not configured".
    """
    names = unreadable_names()
    if not names:
        return None
    listed = ", ".join(names)
    if not os.environ.get("TABULARIUM_VAULT_KEY", "").strip():
        return (
            f"{len(names)} saved credentials ({listed}) but TABULARIUM_VAULT_KEY is not "
            "configured: copy into .env the key of the installation that saved them, or enter them "
            "again in Settings."
        )
    return (
        f"{len(names)} saved credentials ({listed}) cannot be decrypted with the current "
        "TABULARIUM_VAULT_KEY: the .env does not match this database. Restore the original key, or "
        "enter the credentials again in Settings (they overwrite the unreadable ones)."
    )
