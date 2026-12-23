"""Authentication and authorisation (self-hosted).

Two modes, read from `config.AUTH_MODE`:

- **off** — historical local single-user mode: no checks, the helpers return a fictitious local
  user (`is_local=True`) that bypasses every permission. It is the mode used by the tests and by
  single-user installations.
- **on** (default) — login required: the session travels in an HttpOnly `SameSite=Strict` cookie
  (the UI is same-origin, so no cross-site CSRF) or in the `Authorization: Bearer <token>`
  header for API clients. The token is stored as SHA-256 in the `sessions` table.
  Scripts use a personal API token instead (`api_tokens`, `tab_…`, header only): it acts as its
  owner on projects, but never with administrator powers and never on the account itself.

Global roles: `admin` (everything + user/settings management), `editor` (creates and edits the
projects they can access), `viewer` (read-only).
Access per project: `projects.owner_id` (full) + `project_members` (`editor` writes, `viewer`
reads).
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from fastapi import HTTPException, Request, Response

from .. import config
from ..adapters import api_tokens as tokenstore
from ..db import connect
from . import security
from .i18n import msg

ROLE_ORDER = {"viewer": 0, "editor": 1, "admin": 2}
PROJECT_ROLES = {"owner", "editor", "viewer"}


def auth_enabled() -> bool:
    return config.auth_enabled()


# --- local user (off mode) ----------------------------------------------------
def local_user() -> dict:
    """Fictitious user of the single-user mode: bypasses the permissions."""
    return {"id": None, "username": "local", "role": "admin", "is_local": True}


def is_local(user: dict | None) -> bool:
    return bool(user and user.get("is_local"))


# --- ruoli ----------------------------------------------------------------------
def is_admin(user: dict | None) -> bool:
    if is_local(user):
        return True
    return bool(user and user.get("role") == "admin")


def role_ge(role: str | None, minimum: str) -> bool:
    if role is None:
        return False
    return ROLE_ORDER.get(role, -1) >= ROLE_ORDER.get(minimum, 0)


def require_admin(user: dict | None) -> dict:
    if not is_admin(user):
        raise HTTPException(status_code=403, detail="servono privilegi di amministratore")
    return user


def require_role(user: dict | None, minimum: str) -> dict:
    if is_local(user):
        return user  # type: ignore[return-value]
    if not role_ge((user or {}).get("role"), minimum):
        raise HTTPException(status_code=403, detail="permessi insufficienti")
    return user  # type: ignore[return-value]


def check_password(user_row: dict, password: str) -> bool:
    """Check the password of a user row (`users`)."""
    return security.verify_password(password, user_row["salt"], user_row["password_hash"])


# --- sessions --------------------------------------------------------------------
def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.isoformat()


def create_session(user_id: int, request: Request | None = None) -> tuple[str, str]:
    """Create a session and return `(token, expires_at_iso)`."""
    token = security.new_token()
    expires = _now() + timedelta(days=config.SESSION_TTL_DAYS)
    with connect() as conn:
        conn.execute(
            "INSERT INTO sessions (token_hash, user_id, expires_at, ip, user_agent) "
            "VALUES (?, ?, ?, ?, ?)",
            (
                security.hash_token(token),
                user_id,
                _iso(expires),
                request.client.host if request else None,
                request.headers.get("user-agent") if request else None,
            ),
        )
        conn.execute("UPDATE users SET last_login_at=? WHERE id=?", (_iso(_now()), user_id))
    return token, _iso(expires)


def set_session_cookie(response: Response, token: str, expires_at: str | None = None) -> None:
    """Write the session cookie (HttpOnly, SameSite=Strict)."""
    max_age = config.SESSION_TTL_DAYS * 86400
    response.set_cookie(
        key=config.SESSION_COOKIE,
        value=token,
        max_age=max_age,
        expires=expires_at,
        httponly=True,
        samesite="strict",
        secure=config.SESSION_COOKIE_SECURE,
        path="/",
    )


def clear_session_cookie(response: Response) -> None:
    response.delete_cookie(key=config.SESSION_COOKIE, path="/")


def _delete_session(token_hash: str) -> None:
    with connect() as conn:
        conn.execute("DELETE FROM sessions WHERE token_hash=?", (token_hash,))


# --- personal API tokens ------------------------------------------------------------
API_TOKEN_PREFIX = "tab_"


def create_api_token(user_id: int, name: str, scope: str, expires_days: int | None) -> dict:
    """Create a token. The plaintext is in the answer and nowhere else."""
    token = API_TOKEN_PREFIX + security.new_token()
    now = _now()
    expires = _iso(now + timedelta(days=expires_days)) if expires_days else None
    row = tokenstore.insert(user_id, name, security.hash_token(token), scope, _iso(now), expires)
    return {**row, "token": token}


def _resolve_api_token(token: str) -> dict | None:
    """The token's owner, with the role lowered to what a script may do."""
    now = _iso(_now())
    row = tokenstore.owner(security.hash_token(token))
    if row is None or not row["active"] or (row["token_expires"] and now > row["token_expires"]):
        return None
    tokenstore.touch(row["token_id"], now, stale_before=_iso(_now() - timedelta(minutes=5)))
    ceiling = "viewer" if row["token_scope"] == "read" else "editor"
    if role_ge(row["role"], ceiling):
        row["role"] = ceiling
    return row


def _check_api_token(user: dict, request: Request) -> None:
    """The limits of a token that do not depend on the role."""
    path, reading = request.url.path, request.method in {"GET", "HEAD"}
    if path.startswith("/api/auth/") and not (reading and path == "/api/auth/me"):
        raise HTTPException(status_code=403, detail=msg("api_token_no_account", "it"))
    if user["token_scope"] == "read" and not reading:
        raise HTTPException(status_code=403, detail=msg("api_token_read_only", "it"))


def resolve_user(request: Request) -> dict | None:
    """Resolve the user from the request when authenticated. None otherwise."""
    token = request.cookies.get(config.SESSION_COOKIE)
    if not token:
        header = request.headers.get("authorization", "")
        if header.lower().startswith("bearer "):
            token = header[7:].strip()
            if token.startswith(API_TOKEN_PREFIX):
                return _resolve_api_token(token)
    if not token:
        return None
    token_hash = security.hash_token(token)
    with connect() as conn:
        row = conn.execute(
            """SELECT u.*, s.expires_at AS session_expires
               FROM sessions s JOIN users u ON u.id = s.user_id
               WHERE s.token_hash = ?""",
            (token_hash,),
        ).fetchone()
    if row is None:
        return None
    if _iso(_now()) > row["session_expires"]:
        _delete_session(token_hash)
        return None
    if not row["active"]:
        return None
    return dict(row)


# --- FastAPI dependencies -------------------------------------------------------
# While the password must be changed at first login only these routes stay reachable: the rest
# is blocked until the user chooses their own.
_MUST_CHANGE_ALLOWED = frozenset(
    {"/api/auth/me", "/api/auth/change-password", "/api/auth/logout"}
)


def get_current_user(request: Request) -> dict:
    """Used through `Depends`. In off mode it returns the local user."""
    if not auth_enabled():
        return local_user()
    user = resolve_user(request)
    if user is None:
        raise HTTPException(
            status_code=401,
            detail="autenticazione richiesta",
            headers={"WWW-Authenticate": "Bearer"},
        )
    if user.get("token_id"):
        _check_api_token(user, request)
    if user.get("must_change_password") and request.url.path not in _MUST_CHANGE_ALLOWED:
        raise HTTPException(
            status_code=403,
            detail="devi cambiare la password prima di continuare",
        )
    return user


def get_optional_user(request: Request) -> dict | None:
    """As above, but does not fail when nobody is signed in (user None)."""
    if not auth_enabled():
        return local_user()
    return resolve_user(request)


# --- accesso per progetto -----------------------------------------------------------
def get_project_access(project_id: int, user: dict) -> str | None:
    """The user's access level on the project: owner|editor|viewer|None."""
    if is_local(user):
        return "owner"
    if is_admin(user):
        return "owner"
    with connect() as conn:
        row = conn.execute(
            "SELECT owner_id FROM projects WHERE id=?", (project_id,)
        ).fetchone()
    if row is None:
        return None
    if row["owner_id"] == user["id"]:
        return "owner"
    with connect() as conn:
        member = conn.execute(
            "SELECT role FROM project_members WHERE project_id=? AND user_id=?",
            (project_id, user["id"]),
        ).fetchone()
    return member["role"] if member else None


def require_project_access(project_id: int, user: dict, write: bool = False) -> str:
    """Guarantee access to the project; raises 404 (existence hidden) or 403.

    - `write=False` → any access is enough (read).
    - `write=True` → owner/editor required (viewers do not write).
    In off mode it checks nothing.
    """
    if is_local(user):
        return "owner"
    level = get_project_access(project_id, user)
    if level is None:
        raise HTTPException(status_code=404, detail="progetto non trovato")
    if write and level not in ("owner", "editor"):
        raise HTTPException(status_code=403, detail="permessi insufficienti sul progetto")
    return level
