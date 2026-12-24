"""Authentication API (self-hosted).

Public (reachable without login): status, setup of the first administrator, login/logout,
registration when open. `/me` requires login.
"""
from __future__ import annotations

import hmac
import os
from urllib.parse import parse_qs, urlparse

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import RedirectResponse

from .. import config
from ..db import connect
from ..adapters import api_tokens as tokenstore
from ..schemas import (
    ApiTokenCreated,
    ApiTokenIn,
    ApiTokensOut,
    AuthStatusOut,
    ChangePasswordIn,
    InviteAcceptIn,
    InviteStatusOut,
    LoginIn,
    RegisterIn,
    SetupIn,
    UserOut,
    UserSelfUpdate,
)
from ..services import audit as auditsvc
from ..services import auth as authsvc
from ..services import oidc
from ..services import settings as settingssvc
from ..services import users as usersvc
from ..services import rate_limit
from ..services import security
from ..services import setup_token
from ..services.i18n import msg

router = APIRouter(tags=["auth"])


def _user_out(user: dict | None) -> UserOut | None:
    if user is None or user.get("is_local"):
        return None
    return UserOut(
        id=user["id"],
        username=user["username"],
        email=user["email"],
        role=user["role"],
        active=bool(user["active"]),
        must_change_password=bool(user.get("must_change_password")),
        created_at=user["created_at"],
        last_login_at=user["last_login_at"],
    )


@router.get("/api/auth/status", response_model=AuthStatusOut)
def auth_status(request: Request) -> AuthStatusOut:
    """State of the gate: the frontend uses it to choose between setup, login and entry."""
    settings = settingssvc.get_app_settings()
    enabled = authsvc.auth_enabled()
    user = authsvc.resolve_user(request)
    needs_setup = False
    if enabled:
        with connect() as conn:
            needs_setup = usersvc.count_users(conn) == 0
    oidc_setup = oidc.setup_from_settings(settings)
    return AuthStatusOut(
        auth_enabled=enabled,
        needs_setup=needs_setup,
        allow_registration=bool(settings["allow_registration"]),
        instance_name=settings["instance_name"],
        user=_user_out(user),
        # The login page must not offer a button that leads to a provider the admin
        # did not configure: `ready` also checks issuer and client id.
        oidc_enabled=bool(enabled and oidc_setup.ready),
        oidc_button_label=oidc_setup.button_label,
    )


def _client_ip(request: Request) -> str:
    # The peer address; behind a proxy uvicorn's --proxy-headers makes it the client's.
    return request.client.host if request.client else "unknown"


# Hashed once: a login for a missing user still pays one PBKDF2, so the response
# time does not tell which usernames exist.
_DUMMY_SALT, _DUMMY_HASH = security.hash_password("tabularium-timing-equaliser")


@router.post("/api/auth/setup", response_model=UserOut, status_code=201)
def setup_first_admin(payload: SetupIn, response: Response) -> UserOut:
    """Create the administrator at first start (only when no user exists)."""
    if not authsvc.auth_enabled():
        raise HTTPException(status_code=400, detail="autenticazione disattivata")
    # The rate limit must survive a later application error too (for example setup already
    # completed), so it comes before the claim and on its own connection: two writers on the
    # same database would block each other.
    if not rate_limit.allow("setup"):
        raise HTTPException(status_code=429, detail="troppi tentativi, riprova più tardi")

    with connect() as conn:
        # Atomic claim of the first start: two concurrent requests cannot both pass the "no
        # users" check.
        conn.execute("BEGIN IMMEDIATE")
        if usersvc.count_users(conn) > 0:
            raise HTTPException(status_code=409, detail="il primo avvio è già stato completato")
        # Checked after the 409, so a finished setup still says so; before the claim,
        # so a missing token creates nobody.
        if not setup_token.matches(payload.setup_token):
            raise HTTPException(status_code=403, detail="token di configurazione mancante o errato: è nel log del server e in <data>/setup-token")
        admin = usersvc.create_user(
            conn, payload.username, payload.password, email=payload.email, role="admin",
            email_confirmed=True,
        )
        # Existing projects (created before auth) go to the new admin.
        conn.execute("UPDATE projects SET owner_id=? WHERE owner_id IS NULL", (admin["id"],))
    # Session after the write is committed: create_session opens a second connection, which on
    # SQLite would stay blocked while the transaction is open.
    setup_token.clear()
    token, expires = authsvc.create_session(admin["id"])
    authsvc.set_session_cookie(response, token, expires)
    return UserOut(**admin)


@router.post("/api/auth/login", response_model=UserOut)
def login(payload: LoginIn, request: Request, response: Response) -> UserOut:
    if not authsvc.auth_enabled():
        raise HTTPException(status_code=400, detail="autenticazione disattivata")
    # Per client and username, so nobody can lock another person out from elsewhere;
    # plus a wider per-client budget of *failures* against spraying many usernames
    # (successes do not count: a class behind one NAT must still be able to log in).
    ip = _client_ip(request)
    client_key = f"login:{ip}:{payload.username.strip().lower()}"
    spray_key = f"login-failures:{ip}"
    if rate_limit.exhausted(spray_key, limit=50) or not rate_limit.allow(client_key):
        raise HTTPException(status_code=429, detail="troppi tentativi, riprova più tardi")
    with connect() as conn:
        row = conn.execute(
            "SELECT * FROM users WHERE username=?", (payload.username.strip(),)
        ).fetchone()
    if row is None or not row["active"]:
        security.verify_password(payload.password, _DUMMY_SALT, _DUMMY_HASH)
        rate_limit.allow(spray_key, limit=50)
        raise HTTPException(status_code=401, detail="credenziali non valide")
    if not authsvc.check_password(row, payload.password):
        rate_limit.allow(spray_key, limit=50)
        raise HTTPException(status_code=401, detail="credenziali non valide")
    rate_limit.reset(client_key)
    with connect() as conn:
        token, expires = authsvc.create_session(row["id"])
    authsvc.set_session_cookie(response, token, expires)
    return UserOut(
        id=row["id"],
        username=row["username"],
        email=row["email"],
        role=row["role"],
        active=bool(row["active"]),
        must_change_password=bool(row["must_change_password"]),
        created_at=row["created_at"],
        last_login_at=row["last_login_at"],
    )


@router.post("/api/auth/register", response_model=UserOut, status_code=201)
def register(payload: RegisterIn, request: Request, response: Response) -> UserOut:
    """Public registration, only when the administrator has opened it."""
    if not authsvc.auth_enabled():
        raise HTTPException(status_code=400, detail="autenticazione disattivata")
    settings = settingssvc.get_app_settings()
    if not settings["allow_registration"]:
        raise HTTPException(status_code=403, detail="la registrazione è chiusa dall'amministratore")
    role = settings["default_new_user_role"]
    # The attempt is persisted before create_user: a duplicate username or a refused password
    # must not reset the limit either, and its connection stays separate from the one that
    # creates the user.
    if not rate_limit.allow(f"register:{_client_ip(request)}"):
        raise HTTPException(status_code=429, detail="troppi tentativi, riprova più tardi")
    with connect() as conn:
        user = usersvc.create_user(
            conn, payload.username, payload.password, email=payload.email, role=role
        )
    # As for setup: session after the commit (no nested connection).
    token, expires = authsvc.create_session(user["id"])
    authsvc.set_session_cookie(response, token, expires)
    return UserOut(**user)


@router.post("/api/auth/logout")
def logout(request: Request, response: Response) -> dict:
    # Cookie or Bearer: logging out must end whichever session made the request.
    token = request.cookies.get(config.SESSION_COOKIE)
    header = request.headers.get("authorization", "")
    if not token and header.lower().startswith("bearer "):
        token = header[7:].strip()
    if token:
        with connect() as conn:
            conn.execute(
                "DELETE FROM sessions WHERE token_hash=?", (security.hash_token(token),)
            )
    authsvc.clear_session_cookie(response)
    return {"ok": True}


@router.get("/api/auth/me", response_model=UserOut)
def me(user: dict = Depends(authsvc.get_current_user)) -> UserOut:
    return _user_out(user)  # type: ignore[return-value]


@router.patch("/api/auth/me", response_model=UserOut)
def update_me(
    payload: UserSelfUpdate,
    user: dict = Depends(authsvc.get_current_user),
) -> UserOut:
    """Edit one's own profile: only the email (the username is immutable)."""
    if user.get("is_local"):
        raise HTTPException(status_code=400, detail="la modalità locale non ha un profilo")
    # SSO links a login to the account holding the same email: only an admin may set it.
    if payload.email is not None and settingssvc.get_app_settings().get("oidc_enabled"):
        raise HTTPException(status_code=403, detail="con l'accesso SSO l'email la imposta un amministratore")
    with connect() as conn:
        updated = usersvc.update_user(conn, user["id"], email=payload.email)
    return UserOut(**updated)


@router.get("/api/auth/invite/{token}", response_model=InviteStatusOut)
def invite_status(token: str) -> InviteStatusOut:
    """State of an invitation: the acceptance page uses it to greet the guest before they choose
    a password. Public (the guest is not authenticated yet)."""
    if not authsvc.auth_enabled():
        raise HTTPException(status_code=400, detail="autenticazione disattivata")
    with connect() as conn:
        row = usersvc.find_by_invite(conn, token)
    if row is None:
        return InviteStatusOut(valid=False)
    return InviteStatusOut(
        valid=True,
        username=row["username"],
        email=row["email"],
        expires_at=row["invite_expires_at"],
    )


@router.post("/api/auth/invite/accept", response_model=UserOut)
def accept_invite(payload: InviteAcceptIn, request: Request, response: Response) -> UserOut:
    """Consume the invitation: the user chooses a password and stays signed in."""
    if not authsvc.auth_enabled():
        raise HTTPException(status_code=400, detail="autenticazione disattivata")
    if not rate_limit.allow(f"invite:{_client_ip(request)}"):
        raise HTTPException(status_code=429, detail="troppi tentativi, riprova più tardi")
    with connect() as conn:
        user = usersvc.accept_invite(conn, payload.token, payload.password)
    token, expires = authsvc.create_session(user["id"])
    authsvc.set_session_cookie(response, token, expires)
    return UserOut(**user)


@router.post("/api/auth/change-password")
def change_password(
    payload: ChangePasswordIn,
    request: Request,
    user: dict = Depends(authsvc.get_current_user),
) -> dict:
    """Password change by the signed-in user.

    Requires the current password: it is the safe path the admin lacks (the admin reset
    endpoint, by rule, does not touch one's own account). The user's *other* sessions expire;
    the current one stays valid so the change does not sign out whoever is making it.
    """
    if not authsvc.auth_enabled():
        raise HTTPException(status_code=400, detail="autenticazione disattivata")
    if user.get("is_local"):
        raise HTTPException(status_code=400, detail="la modalità locale non ha password")
    from ..services import security  # noqa: PLC0415

    with connect() as conn:
        row = conn.execute(
            "SELECT * FROM users WHERE id=?", (user["id"],)
        ).fetchone()
        if row is None or not authsvc.check_password(row, payload.current_password):
            # Not a 401: the session is valid, and the interface reads 401 as "signed out".
            raise HTTPException(status_code=400, detail="password corrente non valida")
        usersvc.set_password(conn, row["id"], payload.new_password)
        token = request.cookies.get(config.SESSION_COOKIE)
        if token:
            conn.execute(
                "DELETE FROM sessions WHERE user_id=? AND token_hash<>?",
                (row["id"], security.hash_token(token)),
            )
        else:
            conn.execute("DELETE FROM sessions WHERE user_id=?", (row["id"],))
    return {"ok": True}


# --- personal API tokens -------------------------------------------------------------
def _token_owner(user: dict = Depends(authsvc.get_current_user)) -> dict:
    """The signed-in user. A token never gets here: `get_current_user` refuses it."""
    if authsvc.is_local(user):
        raise HTTPException(status_code=400, detail=msg("api_token_local", "it"))
    return user


@router.get("/api/auth/tokens", response_model=ApiTokensOut)
def list_api_tokens(user: dict = Depends(_token_owner)) -> dict:
    return {"items": tokenstore.for_user(user["id"])}


@router.post("/api/auth/tokens", response_model=ApiTokenCreated, status_code=201)
def create_api_token(payload: ApiTokenIn, user: dict = Depends(_token_owner)) -> dict:
    made = authsvc.create_api_token(user["id"], payload.name, payload.scope, payload.expires_days)
    with connect() as conn:
        auditsvc.record(
            conn, user, "api_token.created", resource_type="api_token", resource_id=made["id"],
            payload={"scope": payload.scope, "expires_at": made["expires_at"]},
        )
    return made


@router.delete("/api/auth/tokens/{token_id}")
def revoke_api_token(token_id: int, user: dict = Depends(_token_owner)) -> dict:
    if not tokenstore.delete(user["id"], token_id):
        raise HTTPException(status_code=404, detail=msg("api_token_not_found", "it"))
    with connect() as conn:
        auditsvc.record(conn, user, "api_token.revoked", resource_type="api_token", resource_id=token_id)
    return {"ok": True}


# --- OpenID Connect -----------------------------------------------------------------
def _callback_url(request: Request) -> str:
    """The URL the provider will call back, as the browser sees it.

    Behind a reverse proxy the scheme and host come from the forwarded headers (uvicorn
    handles them when `--proxy-headers` is on); `TABULARIUM_PUBLIC_URL` overrides both
    when the public address is not what the app receives.
    """
    explicit = os.environ.get("TABULARIUM_PUBLIC_URL", "").strip()
    base = explicit or str(request.base_url)
    return f"{base.rstrip('/')}/api/auth/oidc/callback"


# The state travels in the URL and in this cookie: the callback accepts it only from
# the browser that started the flow (login CSRF). Lax, because the IdP redirect is a
# cross-site top-level navigation that a Strict cookie would not survive.
_OIDC_STATE_COOKIE = "tab_oidc_state"


def _login_error(code: str) -> RedirectResponse:
    # A code, not a sentence: the login page translates it.
    return RedirectResponse(f"/?auth_error={code}", status_code=303)


@router.get("/api/auth/oidc/start")
def oidc_start(request: Request) -> RedirectResponse:
    if not authsvc.auth_enabled():
        raise HTTPException(status_code=404, detail="autenticazione disattivata")
    setup = oidc.setup_from_settings(settingssvc.get_app_settings())
    try:
        target = oidc.authorization_url(setup, _callback_url(request))
    except oidc.OidcError as exc:
        return _login_error(exc.code)
    response = RedirectResponse(target, status_code=303)
    state = parse_qs(urlparse(target).query).get("state", [""])[0]
    response.set_cookie(
        _OIDC_STATE_COOKIE, state, max_age=600, httponly=True, samesite="lax",
        secure=config.SESSION_COOKIE_SECURE, path="/api/auth/oidc",
    )
    return response


@router.get("/api/auth/oidc/callback")
def oidc_callback(request: Request, code: str = "", state: str = "") -> RedirectResponse:
    if not authsvc.auth_enabled():
        raise HTTPException(status_code=404, detail="autenticazione disattivata")
    setup = oidc.setup_from_settings(settingssvc.get_app_settings())
    if not hmac.compare_digest(request.cookies.get(_OIDC_STATE_COOKIE, ""), state) or not state:
        return _login_error("oidc_state")
    try:
        claims = oidc.exchange_code(setup, code, state)
        identity = oidc.identity_from_claims(claims)
    except oidc.OidcError as exc:
        return _login_error(exc.code)
    if not setup.email_allowed(identity["email"]):
        return _login_error("oidc_domain")
    with connect() as conn:
        try:
            user = usersvc.ensure_oidc_user(
                conn,
                email=identity["email"],
                username=identity["username"],
                role=setup.default_role,
            )
        except HTTPException as exc:
            # A typed, never confirmed email is not proof of identity (see migration 23).
            unconfirmed = exc.detail == usersvc.EMAIL_UNCONFIRMED
            return _login_error("oidc_unconfirmed" if unconfirmed else "oidc_user")
    token, expires_at = authsvc.create_session(user["id"], request)
    response = RedirectResponse("/", status_code=303)
    authsvc.set_session_cookie(response, token, expires_at)
    response.delete_cookie(_OIDC_STATE_COOKIE, path="/api/auth/oidc")
    return response
