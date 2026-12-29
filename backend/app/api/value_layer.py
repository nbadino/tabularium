"""HTTP routes for the Value Layer (column interpretation rules and manual cell overrides)."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Query

from ..schemas import (
    ManualCellValueIn,
    ManualCellValueOut,
    SeriesValueRulesOut,
    ValueRulesPutIn,
)
from ..services import auth as authsvc
from ..services import value_layer
from .deps import ResourceRead, ResourceWrite

router = APIRouter(tags=["value-layer"], dependencies=[Depends(authsvc.get_current_user)])


@router.get(
    "/api/projects/{project_id}/table-series/{series_id}/value-rules",
    response_model=SeriesValueRulesOut,
)
def get_series_value_rules(
    project_id: int,
    series_id: str,
    _auth: ResourceRead,
    continuations: bool = True,
    verified_only: bool = False,
) -> dict:
    return value_layer.get_series_value_rules(
        project_id,
        series_id,
        continuations=continuations,
        verified_only=verified_only,
    )


@router.put(
    "/api/projects/{project_id}/table-series/{series_id}/value-rules",
    response_model=SeriesValueRulesOut,
)
def put_series_value_rules(
    project_id: int,
    series_id: str,
    payload: ValueRulesPutIn,
    _auth: ResourceWrite,
    continuations: bool = True,
    verified_only: bool = False,
) -> dict:
    return value_layer.save_series_value_rules(
        project_id,
        series_id,
        payload.rules,
        continuations=continuations,
        verified_only=verified_only,
    )


@router.put(
    "/api/projects/{project_id}/blocks/{block_id}/cell-values",
    response_model=ManualCellValueOut,
)
def put_manual_cell_value(
    project_id: int,
    block_id: int,
    payload: ManualCellValueIn,
    user: ResourceWrite,
) -> dict:
    raw_uid = user.get("id") if isinstance(user, dict) else None
    user_id = int(raw_uid) if raw_uid is not None else None
    return value_layer.set_manual_value(
        project_id,
        block_id,
        r=payload.r,
        c=payload.c,
        value=payload.value,
        text_at_decision=payload.text_at_decision,
        user_id=user_id,
    )


@router.delete("/api/projects/{project_id}/blocks/{block_id}/cell-values")
def delete_manual_cell_value(
    project_id: int,
    block_id: int,
    _auth: ResourceWrite,
    r: Annotated[int, Query(ge=0)],
    c: Annotated[int, Query(ge=0)],
) -> dict:
    return value_layer.delete_manual_value(project_id, block_id, r=r, c=c)
