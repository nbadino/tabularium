"""Instance settings API (self-hosted).

`GET` is available to anyone signed in (the UI shows it only to admins); `PUT` changes the
settings and is reserved to the administrator.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends

from ..errors import raise_mapped_error
from ..schemas import SettingsIn, SettingsOut
from ..services import auth as authsvc
from ..services import settings as settingssvc

router = APIRouter(tags=["settings"])
logger = logging.getLogger(__name__)


@router.get("/api/settings", response_model=SettingsOut)
def get_settings(_user: dict = Depends(authsvc.get_current_user)) -> SettingsOut:
    return SettingsOut(**settingssvc.get_app_settings())


@router.put("/api/settings", response_model=SettingsOut)
def update_settings(
    payload: SettingsIn,
    _user: dict = Depends(authsvc.get_current_user),
) -> SettingsOut:
    authsvc.require_admin(_user)
    updates = payload.model_dump(exclude_none=True)
    try:
        saved = settingssvc.save_app_settings(updates)
    except ValueError as exc:
        raise_mapped_error(422, "settings_invalid", exc, logger=logger)
    return SettingsOut(**saved)
