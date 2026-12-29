"""HTTP routes for Selective Risk Control (status and Learn-Then-Test calibration)."""

from __future__ import annotations

from fastapi import APIRouter, Depends

from ..schemas import RiskCalibrateIn
from ..services import auth as authsvc
from ..services import risk_control
from .deps import ResourceRead, ResourceWrite

router = APIRouter(tags=["risk-control"], dependencies=[Depends(authsvc.get_current_user)])


@router.get("/api/projects/{project_id}/risk-control")
def get_risk_control(
    project_id: int,
    _auth: ResourceRead,
) -> dict:
    return risk_control.get_status(project_id)


@router.post("/api/projects/{project_id}/risk-control/calibrate")
def calibrate_risk_control(
    project_id: int,
    payload: RiskCalibrateIn,
    user: ResourceWrite,
) -> dict:
    user_id = int(user["id"]) if isinstance(user, dict) and user.get("id") is not None else None
    return risk_control.calibrate(
        project_id,
        alpha=payload.alpha,
        delta=payload.delta,
        audit_id=payload.audit_id,
        user_id=user_id,
    )
