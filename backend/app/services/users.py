"""User management (CRUD + passwords), separate from the API layer.

Shared validations (user name, role, password) so setup, registration and the admin panel use
the same rules.
"""
from __future__ import annotations

import re
import sqlite3
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException

from ..adapters import users as accountstore
from . import security

USERNAME_RE = re.compile(r"^[a-zA-Z0-9._-]{3,40}$")
ROLES = {"admin", "editor", "viewer"}

# Lifetime of the invitation by link: the invitee must choose the password within this term.
# After that, the admin has to generate the link again.
INVITE_TTL_HOURS = 72


def normalize_username(username: str) -> str:
    username = (username or "").strip()
    if not USERNAME_RE.match(username):
        raise HTTPException(
            status_code=422,
            detail="nome utente non valido (3-40 caratteri, lettere, cifre, . _ -)",
        )
    return username


def validate_password(password: str) -> None:
    if not password or len(password) < 8:
        raise HTTPException(status_code=422, detail="password troppo corta (minimo 8 caratteri)")


def validate_role(role: str) -> str:
    role = (role or "editor").strip()
    if role not in ROLES:
        raise HTTPException(status_code=422, detail=f"ruolo non valido: {role}")
    return role


def user_out(row: sqlite3.Row) -> dict:
    keys = row.keys()
    return {
        "id": row["id"],
        "username": row["username"],
        "email": row["email"],
        "role": row["role"],
        "active": bool(row["active"]),
        "must_change_password": bool(row["must_change_password"]) if "must_change_password" in keys else False,
        "created_at": row["created_at"],
        "last_login_at": row["last_login_at"],
    }


def _claim_email(conn: sqlite3.Connection, email: str, user_id: int | None) -> str | None:
    """Emails link OIDC logins to accounts, so they are stored normalised and unique."""
    email = email.strip().lower()
    if not email:
        return None
    owner = accountstore.by_email(email, conn)
    if owner is not None and owner["id"] != user_id:
        raise HTTPException(status_code=409, detail="email già usata da un altro utente")
    return email


def create_user(
    conn: sqlite3.Connection,
    username: str,
    password: str,
    email: str | None = None,
    role: str = "editor",
    active: bool = True,
    must_change_password: bool = False,
    email_confirmed: bool = False,
) -> dict:
    """`email_confirmed`: True only when an administrator (or the SSO provider) wrote
    the email; SSO never signs in to an account whose owner typed it."""
    username = normalize_username(username)
    email = _claim_email(conn, email or "", None)
    validate_password(password)
    role = validate_role(role)
    if accountstore.username_taken(username, conn):
        raise HTTPException(status_code=409, detail="nome utente già esistente")
    salt, hash_hex = security.hash_password(password)
    user_id = accountstore.insert(
        conn,
        username=username,
        email=email,
        password_hash=hash_hex,
        salt=salt,
        role=role,
        active=active,
        must_change_password=must_change_password,
        email_confirmed=email_confirmed,
    )
    return user_out(accountstore.get(user_id, conn))


def get_user(conn: sqlite3.Connection, user_id: int) -> dict | None:
    return accountstore.get(user_id, conn)


def list_users(conn: sqlite3.Connection) -> list[dict]:
    return [user_out(row) for row in accountstore.list_accounts(conn)]


def update_user(
    conn: sqlite3.Connection,
    user_id: int,
    *,
    email: str | None = None,
    role: str | None = None,
    active: bool | None = None,
    email_confirmed: bool = False,
) -> dict:
    user = get_user(conn, user_id)
    if user is None:
        raise HTTPException(status_code=404, detail="utente non trovato")
    fields: dict = {}
    if role is not None:
        fields["role"] = validate_role(role)
    if active is not None:
        fields["active"] = 1 if active else 0
    if email is not None:
        fields["email"] = _claim_email(conn, email, user_id)
        fields["email_confirmed"] = 1 if email_confirmed else 0
    if fields:
        accountstore.update_fields(conn, user_id, fields)
    if active is False:
        # A deactivated account keeps no live token to come back with on reactivation.
        accountstore.delete_sessions(user_id, conn)
        accountstore.set_invite(conn, user_id, token_hash=None, expires_at=None)
    return user_out(get_user(conn, user_id))


def set_password(
    conn: sqlite3.Connection,
    user_id: int,
    new_password: str,
    *,
    must_change: bool = False,
) -> None:
    validate_password(new_password)
    salt, hash_hex = security.hash_password(new_password)
    accountstore.set_password(
        conn, user_id, password_hash=hash_hex, salt=salt, must_change=must_change
    )


def generate_invite(conn: sqlite3.Connection, user_id: int, ttl_hours: int = INVITE_TTL_HOURS) -> tuple[str, str]:
    """Create (or renew) a user's invitation link. Returns the plaintext token — the only time
    it is visible — and its ISO expiry.

    The hash replaces the password fields of the first access: whoever receives the link
    chooses their own password, without the admin knowing any.
    """
    if get_user(conn, user_id) is None:
        raise HTTPException(status_code=404, detail="utente non trovato")
    token = security.new_token()
    expires = (datetime.now(timezone.utc) + timedelta(hours=ttl_hours)).isoformat()
    accountstore.set_invite(
        conn, user_id, token_hash=security.hash_token(token), expires_at=expires, must_change=True
    )
    return token, expires


def find_by_invite(conn: sqlite3.Connection, token: str) -> sqlite3.Row | None:
    """User whose invitation is valid (token present and not expired), or None."""
    if not token:
        return None
    row = accountstore.by_invite_hash(security.hash_token(token), conn)
    if row is None or not row["invite_expires_at"]:
        return None
    try:
        expires = datetime.fromisoformat(row["invite_expires_at"])
    except ValueError:
        return None
    if expires < datetime.now(timezone.utc):
        return None
    return row


def accept_invite(conn: sqlite3.Connection, token: str, new_password: str) -> dict:
    """Consume the invitation: set the chosen password, activate the user and invalidate the
    sessions. The invitation token dies here (single use)."""
    row = find_by_invite(conn, token)
    if row is None:
        raise HTTPException(status_code=400, detail="invito non valido o scaduto")
    set_password(conn, row["id"], new_password, must_change=False)
    accountstore.set_invite(conn, row["id"], token_hash=None, expires_at=None)
    accountstore.activate(conn, row["id"])
    accountstore.delete_sessions(row["id"], conn)
    return user_out(get_user(conn, row["id"]))


def delete_user(conn: sqlite3.Connection, user_id: int) -> None:
    accountstore.delete(conn, user_id)


def count_users(conn: sqlite3.Connection) -> int:
    return accountstore.count(conn)


def count_admins(conn: sqlite3.Connection) -> int:
    return accountstore.count_admins(conn)


EMAIL_UNCONFIRMED = "email not confirmed by an administrator"


def ensure_oidc_user(
    conn: sqlite3.Connection,
    *,
    email: str,
    username: str,
    role: str,
) -> dict:
    """Return the account for an OIDC identity, creating it on first login.

    The link is the verified email: an administrator who already created the account
    keeps its role and its projects. A new account gets the instance's default role and
    a password nobody knows — it is a random token hashed and discarded, so the local
    login form cannot be used for it until someone resets the password on purpose.
    """
    email = email.strip().lower()
    existing = accountstore.by_email(email, conn)
    if existing is not None:
        if not existing["active"]:
            raise HTTPException(status_code=403, detail="account disattivato")
        if not existing["email_confirmed"]:
            raise HTTPException(status_code=403, detail=EMAIL_UNCONFIRMED)
        if existing["must_change_password"]:
            # The forced change asks for a temporary password whoever signs in here never
            # received. It is discarded, as for a new account below.
            set_password(conn, existing["id"], security.new_token())
            return accountstore.by_email(email, conn)
        return existing

    base = normalize_username(username) or "user"
    candidate = base
    suffix = 2
    while accountstore.username_taken(candidate, conn):
        candidate = f"{base}{suffix}"
        suffix += 1
    created = create_user(
        conn,
        username=candidate,
        password=security.new_token(),
        email=email,
        role=role,
        active=True,
        must_change_password=False,
        email_confirmed=True,
    )
    return accountstore.get(created["id"], conn) or {}
