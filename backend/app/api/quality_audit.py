"""HTTP routes for Quality Audits (draw, blind reading, settling, crops, and closing)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Response

from ..schemas import QualityAuditCreateIn, QualityAuditReadIn, QualityAuditSettleIn
from ..services import auth as authsvc
from ..services import quality_audit
from .deps import ResourceRead, ResourceWrite

router = APIRouter(tags=["quality-audit"], dependencies=[Depends(authsvc.get_current_user)])


@router.get("/api/projects/{project_id}/quality-audits")
def list_quality_audits(
    project_id: int,
    _auth: ResourceRead,
    series_id: str | None = None,
) -> dict:
    return quality_audit.list_audits(project_id, series_id=series_id)


@router.post("/api/projects/{project_id}/quality-audits", status_code=201)
def create_quality_audit(
    project_id: int,
    payload: QualityAuditCreateIn,
    user: ResourceWrite,
) -> dict:
    return quality_audit.create_audit(
        project_id,
        payload.series_id,
        verified_only=payload.verified_only,
        continuations=payload.continuations,
        size=payload.size,
        seed=payload.seed,
        stratify=payload.stratify,
        actor=user,
    )


@router.get("/api/projects/{project_id}/quality-audits/{audit_id}")
def get_quality_audit(
    project_id: int,
    audit_id: int,
    user: ResourceRead,
) -> dict:
    return quality_audit.get_audit(project_id, audit_id, actor=user)


@router.get("/api/projects/{project_id}/quality-audits/{audit_id}/cells/{cell_id}/crop")
def get_quality_audit_cell_crop(
    project_id: int,
    audit_id: int,
    cell_id: int,
    _auth: ResourceRead,
) -> Response:
    jpeg_bytes, crop_scope = quality_audit.crop_cell(project_id, audit_id, cell_id)
    return Response(
        content=jpeg_bytes,
        media_type="image/jpeg",
        headers={
            "X-Tabularium-Crop-Scope": crop_scope,
            "Cache-Control": "no-store",
        },
    )


@router.post("/api/projects/{project_id}/quality-audits/{audit_id}/cells/{cell_id}/read")
def read_quality_audit_cell(
    project_id: int,
    audit_id: int,
    cell_id: int,
    payload: QualityAuditReadIn,
    user: ResourceWrite,
) -> dict:
    return quality_audit.record_reading(
        project_id,
        audit_id,
        cell_id,
        reading=payload.reading,
        illegible=payload.illegible,
        actor=user,
    )


@router.post("/api/projects/{project_id}/quality-audits/{audit_id}/cells/{cell_id}/settle")
def settle_quality_audit_cell(
    project_id: int,
    audit_id: int,
    cell_id: int,
    payload: QualityAuditSettleIn,
    user: ResourceWrite,
) -> dict:
    return quality_audit.settle_cell(
        project_id,
        audit_id,
        cell_id,
        verdict=payload.verdict,
        apply_correction=payload.apply_correction,
        actor=user,
    )


@router.post("/api/projects/{project_id}/quality-audits/{audit_id}/close")
def close_quality_audit(
    project_id: int,
    audit_id: int,
    user: ResourceWrite,
) -> dict:
    return quality_audit.close_audit(project_id, audit_id, actor=user)
