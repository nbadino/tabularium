"""Settings of the instance (self-hosted).

Saved as JSON in the `meta` table (key `app_settings`), with defaults derived from the
environment on the first start. The admin changes them from the Settings page; the UI uses `GET
/api/settings` (public, for the gating) and `PUT /api/settings` (admin only).
"""

from __future__ import annotations

import re

from .. import config
from ..adapters import store
from . import vault
from .url_security import is_http_url, is_loopback_url
from .users import ROLES

_SETTINGS_KEY = "app_settings"
_DOMAIN = re.compile(r"^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$")


# Defaults derived from the environment: the instance is born consistent with the env vars.
def _defaults() -> dict:
    return {
        "instance_name": config.APP_NAME,
        "allow_registration": bool(config.REGISTRATION_OPEN),
        "default_new_user_role": "editor",
        # OIDC is off until an administrator configures and enables it. The client
        # secret is not here: it lives in the vault, and only its presence is reported.
        "oidc_enabled": False,
        "oidc_issuer": "",
        "oidc_client_id": "",
        "oidc_scopes": "openid profile email",
        "oidc_allowed_domains": [],
        "oidc_button_label": "SSO",
        "oidc_groups_claim": "groups",
        "oidc_group_role_map": {},
        "oidc_sync_roles_on_login": False,
    }


def get_app_settings() -> dict:
    """Current settings (defaults + persisted overrides)."""
    settings = _defaults()
    stored = store.get_or(_SETTINGS_KEY, None)
    if isinstance(stored, dict):
        settings.update({k: v for k, v in stored.items() if k in settings})
    # Derived, never stored: the panel must be able to say "a secret exists" without
    # ever receiving it.
    settings["oidc_client_secret_set"] = vault.has("vault:oidc")
    return settings


def save_app_settings(updates: dict) -> dict:
    """Apply only the known keys; return the updated state."""
    settings = get_app_settings()
    known = {
        "instance_name",
        "allow_registration",
        "default_new_user_role",
        "oidc_enabled",
        "oidc_issuer",
        "oidc_client_id",
        "oidc_scopes",
        "oidc_allowed_domains",
        "oidc_button_label",
        "oidc_groups_claim",
        "oidc_group_role_map",
        "oidc_sync_roles_on_login",
    }
    for key in known:
        if key in updates:
            settings[key] = updates[key]
    if not (0 < len(str(settings["instance_name"]).strip()) <= 100):
        raise ValueError("invalid instance_name")
    settings["allow_registration"] = bool(settings["allow_registration"])
    if settings["default_new_user_role"] not in {"editor", "viewer"}:
        settings["default_new_user_role"] = "editor"

    # The client secret never reaches the settings JSON: it goes to the vault, and an
    # explicit clear deletes it. Writing the whole object without the field keeps it.
    secret = updates.get("oidc_client_secret")
    if isinstance(secret, str) and secret.strip():
        vault.put("oidc", secret.strip())
    elif updates.get("oidc_client_secret_clear"):
        vault.delete("oidc")

    issuer = str(settings["oidc_issuer"]).strip().rstrip("/")
    if issuer and not is_http_url(issuer):
        raise ValueError(
            "the OIDC issuer must be a valid https URL without credentials, query, or fragment"
        )
    if issuer.startswith("http://") and not is_loopback_url(issuer):
        raise ValueError("OIDC requires https (http is allowed only on localhost)")
    settings["oidc_issuer"] = issuer
    settings["oidc_client_id"] = str(settings["oidc_client_id"]).strip()[:200]
    scopes = " ".join(str(settings["oidc_scopes"]).split())
    if "openid" not in scopes.split():
        scopes = f"openid {scopes}".strip()
    settings["oidc_scopes"] = scopes[:300]
    settings["oidc_button_label"] = (str(settings["oidc_button_label"]).strip() or "SSO")[:40]

    domains = settings["oidc_allowed_domains"]
    if isinstance(domains, str):
        domains = [item.strip() for item in domains.replace(",", " ").split()]
    cleaned: list[str] = []
    for item in domains:
        domain = str(item).strip().lower().lstrip("@")
        if not domain:
            continue
        if not _DOMAIN.match(domain) or "." not in domain:
            raise ValueError(f"invalid OIDC domain: {item}")
        cleaned.append(domain)
    settings["oidc_allowed_domains"] = sorted(set(cleaned))

    settings["oidc_groups_claim"] = (str(settings["oidc_groups_claim"] or "").strip() or "groups")[
        :120
    ]
    raw_map = settings["oidc_group_role_map"]
    if not isinstance(raw_map, dict):
        raise ValueError("oidc_group_role_map must be a mapping")
    cleaned_map: dict[str, str] = {}
    seen_groups: set[str] = set()
    for raw_group, raw_role in raw_map.items():
        group = str(raw_group).strip()
        if not group:
            continue
        if len(group) > 200:
            raise ValueError(f"invalid OIDC group name: {group}")
        lowered = group.lower()
        if lowered in seen_groups:
            raise ValueError(f"duplicate OIDC group mapping: {group}")
        role = str(raw_role).strip().lower()
        if role not in ROLES:
            raise ValueError(f"invalid OIDC mapped role: {raw_role}")
        seen_groups.add(lowered)
        cleaned_map[group] = role
    settings["oidc_group_role_map"] = cleaned_map
    settings["oidc_sync_roles_on_login"] = bool(settings["oidc_sync_roles_on_login"])

    settings["oidc_enabled"] = bool(settings["oidc_enabled"])
    if settings["oidc_enabled"] and not (settings["oidc_issuer"] and settings["oidc_client_id"]):
        raise ValueError("enabling OIDC requires an issuer and a client ID")

    settings["oidc_client_secret_set"] = vault.has("vault:oidc")
    # The derived flag is not stored: it is recomputed from the vault on every read.
    stored = {key: value for key, value in settings.items() if key != "oidc_client_secret_set"}
    store.put(_SETTINGS_KEY, stored)
    return settings
