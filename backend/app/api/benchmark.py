"""Multi-model benchmark API (M17): a surface of its own, separate from Fine-tuning.

You choose **models** (target: adapter + endpoint + served name) and **pages** (with verified
annotation). The reference is the human annotation; the benchmark does not write to the DB, it
only produces a report on disk.
"""
from __future__ import annotations

import json
import logging
from pathlib import Path

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field

from ..db import connect
from ..errors import raise_mapped_error
from ..services import auth as authsvc
from ..services import benchmark as benchmod
from ..services import dataset_builder as builder
from ..services.i18n import parse_lang
from ..services.url_security import validate_endpoint
from .deps import require_resource
from .projects import _get_project_or_404

router = APIRouter(
    tags=["benchmark"],
    dependencies=[Depends(authsvc.get_current_user)],
)
logger = logging.getLogger(__name__)


class BenchmarkTarget(BaseModel):
    adapter_id: str
    url: str | None = None
    model: str | None = None
    provider: str | None = None
    api_key: str | None = None
    profile_id: int | None = None


class BenchmarkRequest(BaseModel):
    targets: list[BenchmarkTarget]
    page_ids: list[int] | None = None
    limit: int = Field(default=10, ge=1, le=200)
    with_text: bool = True
    use_cache: bool = True
    table_only: bool = False


@router.get("/api/projects/{project_id}/benchmark/pages")
def benchmark_pages(
    project_id: int,
    _auth: dict = Depends(require_resource(write=False)),
) -> dict:
    """Pages that can be selected for the benchmark (verified annotation)."""
    with connect() as conn:
        _get_project_or_404(conn, project_id)
    return {"items": benchmod.selectable_pages(project_id)}


@router.post("/api/projects/{project_id}/benchmark")
def run_benchmark(
    project_id: int,
    payload: BenchmarkRequest,
    request: Request,
    user: dict = Depends(require_resource(write=True)),
) -> dict:
    """Start the benchmark in the background (nothing is written to the DB)."""
    lang = parse_lang(request.headers.get("accept-language"))
    with connect() as conn:
        _get_project_or_404(conn, project_id)
    resolved_targets = [
        benchmod.resolve_profile_target(t.model_dump(exclude_none=True), user=user, lang=lang)
        for t in payload.targets
    ]
    # Same gate as Evaluate: a refused endpoint is a 400, and no request leaves.
    for target in resolved_targets:
        if target.get("url"):
            validate_endpoint(target["url"])
    try:
        return benchmod.start_benchmark(
            project_id,
            resolved_targets,
            page_ids=payload.page_ids,
            limit=payload.limit,
            with_text=payload.with_text,
            use_cache=payload.use_cache,
            table_only=payload.table_only,
            lang=lang,
        )
    except ValueError as exc:
        raise_mapped_error(400, "benchmark_failed", exc, logger=logger)


@router.get("/api/projects/{project_id}/benchmark/status")
def benchmark_status(
    project_id: int,
    _auth: dict = Depends(require_resource(write=False)),
) -> dict:
    """Benchmark state (running/done/error) — survives a page refresh."""
    with connect() as conn:
        _get_project_or_404(conn, project_id)
    return benchmod.benchmark_status(project_id)


@router.get("/api/projects/{project_id}/benchmark/latest")
def latest_benchmark(
    project_id: int,
    _auth: dict = Depends(require_resource(write=False)),
) -> dict:
    """The project's latest benchmark report, if any (read-only)."""
    with connect() as conn:
        _get_project_or_404(conn, project_id)
    eval_dir = builder._project_dir(project_id) / "eval"  # noqa: SLF001
    reports = sorted(eval_dir.glob("bench_*/report.json")) if eval_dir.is_dir() else []
    if not reports:
        return {"available": False}
    try:
        report = json.loads(Path(reports[-1]).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"available": False}
    report["available"] = True
    return report
