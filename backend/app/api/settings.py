"""Instance settings API (self-hosted).

`GET` is available to anyone signed in (the UI shows it only to admins); `PUT` changes the
settings and is reserved to the administrator.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter

from ..errors import raise_mapped_error
from ..schemas import OidcTestIn, OidcTestOut, SettingsIn, SettingsOut
from ..services import auth as authsvc
from ..services import oidc
from ..services import settings as settingssvc
from .deps import CurrentUser

router = APIRouter(tags=["settings"])
logger = logging.getLogger(__name__)


@router.get("/api/settings", response_model=SettingsOut)
def get_settings(_user: CurrentUser) -> SettingsOut:
    return SettingsOut(**settingssvc.get_app_settings())


@router.put("/api/settings", response_model=SettingsOut)
def update_settings(
    payload: SettingsIn,
    _user: CurrentUser,
) -> SettingsOut:
    authsvc.require_admin(_user)
    updates = payload.model_dump(exclude_none=True)
    try:
        saved = settingssvc.save_app_settings(updates)
    except ValueError as exc:
        raise_mapped_error(422, "settings_invalid", exc, logger=logger)
    return SettingsOut(**saved)


@router.post("/api/settings/oidc/test", response_model=OidcTestOut)
def test_oidc_connection(
    _user: CurrentUser,
    payload: OidcTestIn | None = None,
) -> OidcTestOut:
    authsvc.require_admin(_user)
    settings = settingssvc.get_app_settings()
    if payload is not None:
        if payload.issuer is not None:
            settings["oidc_issuer"] = payload.issuer
        if payload.client_id is not None:
            settings["oidc_client_id"] = payload.client_id
        if payload.scopes is not None:
            settings["oidc_scopes"] = payload.scopes
    setup = oidc.setup_from_settings(settings)
    return OidcTestOut(**oidc.test_connection(setup))
