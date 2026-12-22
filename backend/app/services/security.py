"""Security primitives — stdlib only, no C dependency.

- Password hash: PBKDF2-HMAC-SHA256 with a random per-user salt and ~210k iterations (a
  defensible choice for a self-hosted app, auditable, without native dependencies).
  Constant-time verification.
- Session token: `secrets.token_urlsafe`, saved as SHA-256 in the DB (a leak of the DB exposes
  no usable tokens).
"""
from __future__ import annotations

import hashlib
import hmac
import secrets

PBKDF2_ITERATIONS = 210_000
SALT_BYTES = 16
TOKEN_BYTES = 32


def hash_password(password: str, salt: str | None = None) -> tuple[str, str]:
    """Return `(salt_hex, hash_hex)`. When `salt` is None it is generated."""
    salt_bytes = bytes.fromhex(salt) if salt else secrets.token_bytes(SALT_BYTES)
    digest = hashlib.pbkdf2_hmac(
        "sha256", password.encode("utf-8"), salt_bytes, PBKDF2_ITERATIONS
    )
    return salt_bytes.hex(), digest.hex()


def verify_password(password: str, salt_hex: str, hash_hex: str) -> bool:
    """Verifica la password in tempo costante contro l'hash salvato."""
    salt_bytes = bytes.fromhex(salt_hex)
    digest = hashlib.pbkdf2_hmac(
        "sha256", password.encode("utf-8"), salt_bytes, PBKDF2_ITERATIONS
    )
    return hmac.compare_digest(digest.hex(), hash_hex)


def new_token() -> str:
    """Random session token (url-safe)."""
    return secrets.token_urlsafe(TOKEN_BYTES)


def hash_token(token: str) -> str:
    """Digest of the token to save in the DB (never the plaintext token)."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()
