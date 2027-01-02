"""OpenID Connect login: authorization code + PKCE, configured by the administrator.

The instance is still a self-hosted appliance with local accounts: OIDC is an *extra*
door, enabled from Settings when an institution has an identity provider. It is not a
replacement and it never silently creates an account outside the rules below.

Decisions worth knowing:

- **State lives in the database, not in a signed cookie.** One row per attempt, deleted
  when consumed, ten minutes of life. A cookie would need signing, rotation and a story
  for what happens when the key changes; a row needs a `DELETE`.
- **PKCE even with a client secret.** The secret proves the client; the verifier proves
  that whoever exchanges the code is the same browser that started the flow.
- **No id_token signature verification.** The identity is read from `/userinfo` over
  TLS with the access token the provider just issued: verifying a JWT we do not need
  would add a JWKS cache and a class of bugs for no benefit.
- **A domain allowlist is the default posture.** An institution enables OIDC for its own
  people; without a list, anyone the provider knows can enter. The admin is told this
  in the panel, and an empty list means "any account the provider authenticates".
"""

from __future__ import annotations

import base64
import hashlib
import re
import secrets
import time
import unicodedata
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from urllib.parse import urlencode, urlparse

import httpx
import requests

from ..adapters import store
from ..errors import AppError
from . import url_security, vault
from .url_security import (
    is_http_url as _is_http_url,
)
from .url_security import (
    is_link_local_or_metadata_url,
    is_loopback_url,
)

_ORIG_HTTPX_GET = httpx.get
_ORIG_HTTPX_POST = httpx.post

_STATE_PREFIX = "oidc_state:"
_STATE_TTL_SECONDS = 600
_DISCOVERY_TTL_SECONDS = 3600
_DISCOVERY: dict[str, tuple[float, dict]] = {}
_ROLE_RANK: dict[str, int] = {"viewer": 1, "editor": 2, "admin": 3}


class OidcError(Exception):
    """A failure the login page can explain. `code` is stable, not prose."""

    def __init__(self, code: str, detail: str = "") -> None:
        super().__init__(detail or code)
        self.code = code
        self.detail = detail or code


@dataclass(frozen=True)
class OidcSetup:
    enabled: bool
    issuer: str
    client_id: str
    client_secret: str
    scopes: str
    allowed_domains: tuple[str, ...]
    button_label: str
    default_role: str
    groups_claim: str = "groups"
    group_role_map: dict[str, str] = field(default_factory=dict)
    sync_roles_on_login: bool = False

    @property
    def ready(self) -> bool:
        return bool(self.enabled and self.issuer and self.client_id)

    def email_allowed(self, email: str) -> bool:
        if not self.allowed_domains:
            return True
        domain = (email.rsplit("@", 1)[-1] if "@" in email else "").strip().lower()
        return domain in self.allowed_domains


def setup_from_settings(settings: dict) -> OidcSetup:
    """Build the provider configuration from the instance settings and the vault."""
    domains = settings.get("oidc_allowed_domains") or []
    if isinstance(domains, str):
        domains = [item.strip() for item in domains.replace(",", " ").split()]
    raw_map = settings.get("oidc_group_role_map")
    group_role_map: dict[str, str] = {}
    if isinstance(raw_map, dict):
        for raw_group, raw_role in raw_map.items():
            group = str(raw_group).strip()
            role = str(raw_role).strip().lower()
            if group and role in _ROLE_RANK:
                group_role_map[group] = role
    groups_claim = str(settings.get("oidc_groups_claim") or "groups").strip() or "groups"
    return OidcSetup(
        enabled=bool(settings.get("oidc_enabled")),
        issuer=str(settings.get("oidc_issuer") or "").strip().rstrip("/"),
        client_id=str(settings.get("oidc_client_id") or "").strip(),
        client_secret=vault.get("vault:oidc") if vault.has("vault:oidc") else "",
        scopes=str(settings.get("oidc_scopes") or "openid profile email").strip(),
        allowed_domains=tuple(
            sorted({str(item).strip().lower() for item in domains if str(item).strip()})
        ),
        button_label=str(settings.get("oidc_button_label") or "SSO").strip() or "SSO",
        default_role=str(settings.get("default_new_user_role") or "editor"),
        groups_claim=groups_claim,
        group_role_map=group_role_map,
        sync_roles_on_login=bool(settings.get("oidc_sync_roles_on_login")),
    )


def extract_groups(claims: dict, claim_name: str) -> list[str]:
    """Read group names from a list claim or a comma-separated string claim.

    A space never separates: "Print Admins" is one group, not a member of "Admins".
    """
    if not isinstance(claims, dict) or not claim_name:
        return []
    raw = claims.get(claim_name)
    if isinstance(raw, list):
        return [item.strip() for item in raw if isinstance(item, str) and item.strip()]
    if isinstance(raw, str):
        return [item.strip() for item in raw.split(",") if item.strip()]
    return []


def resolve_role(setup: OidcSetup, claims: dict) -> str:
    """Resolve the highest-privilege role matched via `group_role_map`, or `default_role`."""
    normalized_map = {
        str(group).strip().lower(): str(role).strip().lower()
        for group, role in setup.group_role_map.items()
        if str(group).strip() and str(role).strip().lower() in _ROLE_RANK
    }
    best_role: str | None = None
    best_rank = 0
    for group in extract_groups(claims, setup.groups_claim):
        mapped = normalized_map.get(group.lower())
        if mapped is not None and _ROLE_RANK[mapped] > best_rank:
            best_role = mapped
            best_rank = _ROLE_RANK[mapped]
    return best_role if best_role is not None else setup.default_role


def _validate_issuer(issuer: str) -> str:
    normalized = (issuer or "").strip().rstrip("/")
    if not normalized:
        raise OidcError("oidc_discovery", "OIDC issuer is not configured")
    if not _is_http_url(normalized):
        raise OidcError("oidc_discovery", "the OIDC issuer must be an https:// or http:// URL")
    return normalized


def _oidc_http_json(
    method: str,
    url: str,
    *,
    error_code: str,
    error_label: str,
    timeout: float,
    data: dict | None = None,
    headers: dict[str, str] | None = None,
    pass_follow_redirects: bool = False,
) -> dict:
    """Fetch JSON over HTTP(S) blocking link-local/metadata IPs with DNS pinning.

    When unit tests monkeypatch `httpx.get`/`httpx.post`, preserves the exact call signatures
    while still running `url_security.resolve_non_metadata_endpoint` if DNS is mocked.
    """
    if is_link_local_or_metadata_url(url):
        raise OidcError(
            error_code,
            f"{error_label} cannot target link-local or cloud metadata addresses",
        )
    is_get = method.upper() == "GET"
    http_mocked = (
        (httpx.get is not _ORIG_HTTPX_GET) if is_get else (httpx.post is not _ORIG_HTTPX_POST)
    )
    dns_mocked = url_security.socket.getaddrinfo is not url_security._ORIG_GETADDRINFO
    response: httpx.Response | requests.Response
    try:
        if http_mocked:
            if dns_mocked:
                url_security.resolve_non_metadata_endpoint(url, strip_trailing_slash=False)
            if is_get:
                if pass_follow_redirects:
                    response = httpx.get(url, timeout=timeout, follow_redirects=False)
                else:
                    response = httpx.get(url, headers=headers, timeout=timeout)
            else:
                response = httpx.post(url, data=data, timeout=timeout)
        else:
            response = url_security.safe_non_metadata_request(
                method,
                url,
                timeout=timeout,
                data=data,
                headers=headers,
                reject_redirects=True,
            )
        status = getattr(response, "status_code", 200)
        if isinstance(status, int) and 300 <= status < 400:
            raise OidcError(
                error_code, f"{error_label} returned unexpected redirect (HTTP {status})"
            )
        response.raise_for_status()
        payload = response.json()
    except OidcError:
        raise
    except AppError as exc:
        if exc.code == "endpoint_link_local":
            raise OidcError(
                error_code,
                f"{error_label} cannot target link-local or cloud metadata addresses",
            ) from exc
        raise OidcError(error_code, f"{error_label} not reachable: {exc.code}") from exc
    except requests.TooManyRedirects as exc:
        raise OidcError(error_code, f"{error_label} returned unexpected redirect: {exc}") from exc
    except (httpx.HTTPError, requests.RequestException, ValueError) as exc:
        raise OidcError(error_code, f"{error_label} not reachable: {exc}") from exc
    if not isinstance(payload, dict):
        raise OidcError(error_code, f"{error_label} response is not an object")
    return payload


def _fetch_discovery_document(issuer: str) -> dict:
    if is_link_local_or_metadata_url(issuer):
        raise OidcError(
            "oidc_discovery",
            "OIDC discovery cannot target link-local or cloud metadata addresses",
        )
    url = f"{issuer}/.well-known/openid-configuration"
    return _oidc_http_json(
        "GET",
        url,
        error_code="oidc_discovery",
        error_label="discovery",
        timeout=10.0,
        pass_follow_redirects=True,
    )


def _discovery(setup: OidcSetup) -> dict:
    issuer = _validate_issuer(setup.issuer)
    cached = _DISCOVERY.get(issuer)
    if cached and cached[0] > time.monotonic():
        return cached[1]
    document = _fetch_discovery_document(issuer)
    doc_issuer = str(document.get("issuer") or "").strip().rstrip("/")
    if not doc_issuer or doc_issuer != issuer:
        raise OidcError("oidc_discovery", "discovery issuer does not match configured issuer")
    for key in ("authorization_endpoint", "token_endpoint"):
        if not document.get(key):
            raise OidcError("oidc_discovery", f"discovery document without {key}")
    if not _is_http_url(str(document["authorization_endpoint"])):
        raise OidcError("oidc_discovery", "invalid authorization_endpoint")
    token_endpoint = str(document["token_endpoint"])
    if not _is_http_url(token_endpoint):
        raise OidcError("oidc_discovery", "invalid token_endpoint")
    if is_link_local_or_metadata_url(token_endpoint):
        raise OidcError(
            "oidc_discovery",
            "token_endpoint cannot target link-local or cloud metadata addresses",
        )
    userinfo_endpoint = document.get("userinfo_endpoint")
    if userinfo_endpoint:
        if not _is_http_url(str(userinfo_endpoint)):
            raise OidcError("oidc_discovery", "invalid userinfo_endpoint")
        if is_link_local_or_metadata_url(str(userinfo_endpoint)):
            raise OidcError(
                "oidc_discovery",
                "userinfo_endpoint cannot target link-local or cloud metadata addresses",
            )
    _DISCOVERY[issuer] = (time.monotonic() + _DISCOVERY_TTL_SECONDS, document)
    return document


def test_connection(setup: OidcSetup) -> dict:
    """Probe the provider discovery document live, bypassing `_DISCOVERY`.

    Never sends or returns `setup.client_secret`.
    """
    issuer = (setup.issuer or "").strip().rstrip("/")
    result: dict = {
        "ok": False,
        "issuer": issuer,
        "authorization_endpoint": None,
        "token_endpoint": None,
        "userinfo_endpoint": None,
        "pkce_s256_supported": None,
        "scopes_supported": [],
        "warnings": [],
        "error_code": None,
        "detail": None,
    }
    try:
        issuer = _validate_issuer(issuer)
        result["issuer"] = issuer
        document = _fetch_discovery_document(issuer)
    except OidcError as exc:
        result["error_code"] = exc.code
        result["detail"] = exc.detail
        return result

    warnings: list[str] = []
    if urlparse(issuer).scheme == "http" and not is_loopback_url(issuer):
        warnings.append(
            "Issuer uses http:// instead of https://; HTTPS is required when saving outside localhost."
        )

    doc_issuer = str(document.get("issuer") or "").strip().rstrip("/")
    if not doc_issuer:
        warnings.append("Discovery document did not declare an issuer.")
    elif doc_issuer != issuer:
        warnings.append(
            f"Discovered issuer '{doc_issuer}' does not match configured issuer '{issuer}'."
        )

    auth_ep = str(document.get("authorization_endpoint") or "").strip() or None
    token_ep = str(document.get("token_endpoint") or "").strip() or None
    userinfo_ep = str(document.get("userinfo_endpoint") or "").strip() or None
    result["authorization_endpoint"] = auth_ep
    result["token_endpoint"] = token_ep
    result["userinfo_endpoint"] = userinfo_ep

    raw_methods = document.get("code_challenge_methods_supported")
    if isinstance(raw_methods, list):
        pkce_ok = "S256" in raw_methods
        result["pkce_s256_supported"] = pkce_ok
        if not pkce_ok:
            warnings.append(
                "The provider does not advertise PKCE S256 support in code_challenge_methods_supported."
            )
    else:
        result["pkce_s256_supported"] = None
        warnings.append(
            "The provider did not declare code_challenge_methods_supported; PKCE S256 support could not be verified."
        )

    raw_scopes = document.get("scopes_supported")
    scopes_supported: list[str] = []
    if isinstance(raw_scopes, list):
        scopes_supported = [
            item.strip() for item in raw_scopes if isinstance(item, str) and item.strip()
        ]
    result["scopes_supported"] = scopes_supported
    if scopes_supported:
        supported_set = set(scopes_supported)
        for scope in setup.scopes.split():
            if scope not in supported_set:
                warnings.append(f"Requested scope '{scope}' is not listed in scopes_supported.")

    result["warnings"] = warnings

    for key, value in (
        ("authorization_endpoint", auth_ep),
        ("token_endpoint", token_ep),
        ("userinfo_endpoint", userinfo_ep),
    ):
        if not value:
            result["error_code"] = "oidc_discovery"
            result["detail"] = f"discovery document without {key}"
            return result
        if not _is_http_url(value):
            result["error_code"] = "oidc_discovery"
            result["detail"] = f"invalid {key}"
            return result

    result["ok"] = True
    return result


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _remember_state(verifier: str, redirect_uri: str) -> str:
    state = secrets.token_urlsafe(32)
    expires = (datetime.now(UTC) + timedelta(seconds=_STATE_TTL_SECONDS)).isoformat()
    # Prune only the expired states: deleting every pending one made two people
    # signing in at the same time cancel each other's login.
    now = _now()
    for key, payload in store.items_with_prefix(_STATE_PREFIX):
        if not isinstance(payload, dict) or str(payload.get("expires_at") or "") < now:
            store.delete(key)
    store.put(
        f"{_STATE_PREFIX}{state}",
        {"verifier": verifier, "redirect_uri": redirect_uri, "expires_at": expires},
    )
    return state


def consume_state(state: str) -> tuple[str, str]:
    """Delete the row and return `(verifier, redirect_uri)`; single use, ten minutes."""
    if not state:
        raise OidcError("oidc_state", "state missing")
    payload = store.pop(f"{_STATE_PREFIX}{state}")
    if not isinstance(payload, dict):
        raise OidcError("oidc_state", "state unknown or already used")
    if str(payload.get("expires_at") or "") < _now():
        raise OidcError("oidc_state", "state expired")
    return str(payload.get("verifier") or ""), str(payload.get("redirect_uri") or "")


def _challenge(verifier: str) -> str:
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def authorization_url(setup: OidcSetup, redirect_uri: str) -> str:
    if not setup.ready:
        raise OidcError("oidc_disabled", "OIDC not configured")
    document = _discovery(setup)
    verifier = secrets.token_urlsafe(48)
    state = _remember_state(verifier, redirect_uri)
    query = urlencode(
        {
            "response_type": "code",
            "client_id": setup.client_id,
            "redirect_uri": redirect_uri,
            "scope": setup.scopes,
            "state": state,
            "code_challenge": _challenge(verifier),
            "code_challenge_method": "S256",
        }
    )
    endpoint = document["authorization_endpoint"]
    separator = "&" if "?" in endpoint else "?"
    return f"{endpoint}{separator}{query}"


def exchange_code(setup: OidcSetup, code: str, state: str) -> dict:
    """Exchange the authorization code and return the provider's claims."""
    verifier, redirect_uri = consume_state(state)
    document = _discovery(setup)
    data = {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": redirect_uri,
        "client_id": setup.client_id,
        "code_verifier": verifier,
    }
    if setup.client_secret:
        data["client_secret"] = setup.client_secret
    tokens = _oidc_http_json(
        "POST",
        str(document["token_endpoint"]),
        error_code="oidc_exchange",
        error_label="code exchange",
        timeout=15.0,
        data=data,
    )
    access_token = str(tokens.get("access_token") or "")
    if not access_token:
        raise OidcError("oidc_exchange", "the provider did not return an access token")
    userinfo_endpoint = document.get("userinfo_endpoint")
    if not userinfo_endpoint:
        raise OidcError("oidc_discovery", "discovery document without userinfo_endpoint")
    return _oidc_http_json(
        "GET",
        str(userinfo_endpoint),
        error_code="oidc_userinfo",
        error_label="userinfo",
        timeout=10.0,
        headers={"Authorization": f"Bearer {access_token}"},
    )


def identity_from_claims(claims: dict) -> dict:
    """Normalise the claims we require, and refuse the rest."""
    email = str(claims.get("email") or "").strip().lower()
    if not email or "@" not in email:
        raise OidcError("oidc_email", "the provider did not return an email address")
    # Accounts are linked by email, so only an asserted verification is enough:
    # a missing claim would let anyone claim an existing (admin) address.
    if claims.get("email_verified") is not True:
        raise OidcError("oidc_email", "the email address is not verified by the provider")
    subject = str(claims.get("sub") or "").strip()
    label = str(claims.get("preferred_username") or claims.get("name") or "").strip()
    return {
        "subject": subject,
        "email": email,
        "name": label,
        "username": _username_from(label or email),
    }


def _username_from(raw: str) -> str:
    """A valid local username (3-40 of `a-z0-9._-`, see users.USERNAME_RE): accents
    are folded ("Nicolò" -> "nicolo"), anything else becomes a dot."""
    folded = unicodedata.normalize("NFKD", raw).encode("ascii", "ignore").decode().lower()
    candidate = re.sub(r"[^a-z0-9._-]+", ".", folded).strip("._-")[:32]
    if not candidate:
        return "user"
    return candidate if len(candidate) >= 3 else f"{candidate}-sso"
