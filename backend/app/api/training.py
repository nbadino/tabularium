"""Training API: GPU state, start/stop of a run, status and log streaming over SSE."""

from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from fastapi.responses import StreamingResponse

from ..db import connect
from ..errors import AppError, raise_mapped_error
from ..schemas import TrainConfig
from ..services import audit as auditsvc
from ..services import auth as authsvc
from ..services import auto_training, checkpoint_prepare, custom_models, model_archive, trainer
from ..services.i18n import parse_lang
from ..services.model_adapters import get_adapter
from .deps import ResourceRead, ResourceWrite

router = APIRouter(
    tags=["training"],
    dependencies=[Depends(authsvc.get_current_user)],
)
logger = logging.getLogger(__name__)


def _require_admin_write(user: ResourceWrite) -> dict:
    return authsvc.require_admin(user)


AdminWrite = Annotated[dict, Depends(_require_admin_write)]


def _require_project(project_id: int) -> None:
    from ..api.projects import _get_project_or_404  # noqa: PLC0415

    with connect() as conn:
        _get_project_or_404(conn, project_id)


@router.get("/api/system/gpu")
def system_gpu() -> dict:
    gpus = trainer.gpu_snapshot()
    return {"gpus": gpus, "available": bool(gpus)}


@router.post("/api/projects/{project_id}/training/start")
def training_start(
    project_id: int,
    payload: TrainConfig,
    request: Request,
    user: AdminWrite,
) -> dict:
    _require_project(project_id)
    lang = parse_lang(request.headers.get("accept-language"))
    try:
        result = trainer.start_run(
            project_id,
            payload.model_dump(exclude_unset=True),
            owner_id=user.get("id"),
            lang=lang,
        )
        with connect() as conn:
            auditsvc.record(
                conn,
                user,
                "training.started",
                resource_type="project",
                resource_id=project_id,
                payload={"run_id": result.get("run", {}).get("run_id")},
            )
        return result
    except (FileNotFoundError, ValueError, NotImplementedError) as exc:
        raise_mapped_error(400, "training_start_failed", exc, logger=logger)


@router.post("/api/projects/{project_id}/training/preflight")
def training_preflight(
    project_id: int,
    payload: TrainConfig,
    request: Request,
    _auth: AdminWrite,
) -> dict:
    """Check dataset, repo/env and GPU before the start."""
    _require_project(project_id)
    lang = parse_lang(request.headers.get("accept-language"))
    return trainer.preflight(project_id, payload.model_dump(exclude_unset=True), lang=lang)


@router.get("/api/projects/{project_id}/training/runs")
def training_runs(
    project_id: int,
    _auth: ResourceRead,
    limit: int = 50,
) -> dict:
    """History of the project's runs, most recent first.

    Before, the page knew only the latest run: comparing two attempts or resuming from an old
    checkpoint meant remembering an ID.
    """
    _require_project(project_id)
    return {"items": trainer.list_runs(project_id, limit=max(1, min(200, int(limit))))}


@router.get("/api/projects/{project_id}/training/status")
def training_status(
    project_id: int,
    _auth: ResourceRead,
    run_id: str | None = None,
) -> dict:
    _require_project(project_id)
    status = trainer._status(project_id, run_id=run_id)  # noqa: SLF001
    status["auto_job"] = auto_training.active_for_project(project_id)
    return status


@router.post("/api/projects/{project_id}/training/stop")
def training_stop(
    project_id: int,
    user: AdminWrite,
) -> dict:
    _require_project(project_id)
    result = trainer.stop_run(project_id)
    with connect() as conn:
        auditsvc.record(
            conn, user, "training.stopped", resource_type="project", resource_id=project_id
        )
    return result


@router.post("/api/projects/{project_id}/training/cleanup")
def training_cleanup(
    project_id: int,
    payload: dict,
    user: AdminWrite,
) -> dict:
    """Remove a remote run's directory after an explicit confirmation."""
    _require_project(project_id)
    try:
        result = trainer.cleanup_remote_run(
            project_id,
            str(payload.get("run_id") or ""),
            discard_unrecovered=payload.get("discard_unrecovered") is True,
        )
    except (FileNotFoundError, ValueError) as exc:
        if "only weights" in str(exc):
            raise_mapped_error(400, "training_cleanup_no_local_checkpoint", exc, logger=logger)
        raise_mapped_error(400, "training_stop_failed", exc, logger=logger)
    with connect() as conn:
        auditsvc.record(
            conn,
            user,
            "training.remote_cleanup",
            resource_type="project",
            resource_id=project_id,
            payload={"run_id": result["run_id"]},
        )
    return result


@router.post("/api/projects/{project_id}/training/recover")
def training_recover(
    project_id: int,
    payload: dict,
    user: AdminWrite,
) -> dict:
    """Mark a failed run finished when the training exited 0 and its checkpoints
    are downloaded and verified, and only a later bookkeeping step failed.

    The previous error stays in the run under `recovery`; prepare-checkpoint
    then works as for any finished run.
    """
    _require_project(project_id)
    run_id = str(payload.get("run_id") or "")
    try:
        run = trainer.recover_run(project_id, run_id, reason=str(payload.get("reason") or ""))
    except FileNotFoundError as exc:
        raise_mapped_error(404, "training_run_not_found", exc, logger=logger)
    except ValueError as exc:
        raise_mapped_error(400, "training_recover_failed", exc, logger=logger)
    with connect() as conn:
        auditsvc.record(
            conn,
            user,
            "training.run_recovered",
            resource_type="project",
            resource_id=project_id,
            payload={"run_id": run_id, "evidence": (run.get("recovery") or {}).get("evidence")},
        )
    return {"run": run}


@router.get("/api/projects/{project_id}/training/prepare-checkpoint")
def training_prepare_checkpoint_status(
    project_id: int,
    run_id: str,
    _auth: ResourceRead,
) -> dict:
    """State of the checkpoint's merge/registration, with the job's log."""
    _require_project(project_id)
    try:
        return checkpoint_prepare._job_status(project_id, run_id)  # noqa: SLF001
    except FileNotFoundError as exc:
        raise_mapped_error(404, "training_run_not_found", exc, logger=logger)
    except ValueError as exc:
        raise_mapped_error(400, "training_checkpoint_failed", exc, logger=logger)


@router.post("/api/projects/{project_id}/training/prepare-checkpoint")
def training_prepare_checkpoint(
    project_id: int,
    payload: dict,
    user: AdminWrite,
) -> dict:
    """Start the merge (remote when the run was remote) and the registration in the background."""
    _require_project(project_id)
    run_id = str(payload.get("run_id") or "")
    try:
        result = checkpoint_prepare.start_prepare(project_id, run_id)
    except FileNotFoundError as exc:
        raise_mapped_error(404, "training_run_not_found", exc, logger=logger)
    except (OSError, ValueError, TypeError) as exc:
        raise_mapped_error(400, "training_checkpoint_failed", exc, logger=logger)
    with connect() as conn:
        auditsvc.record(
            conn,
            user,
            "training.checkpoint_prepare_started",
            resource_type="project",
            resource_id=project_id,
            payload={"run_id": run_id, "mode": result.get("plan", {}).get("mode")},
        )
    return result


def _vast_credential_ref(raw: object) -> str:
    """Allow only Vast.ai vault credential references on auto-training endpoints."""
    import re  # noqa: PLC0415

    ref = str(raw or "vault:vast_api_key").strip()
    if ref != "vault:vast_api_key" and not (
        ref.startswith("vault:vast_") and re.fullmatch(r"vault:[A-Za-z0-9_.:-]{1,120}", ref)
    ):
        raise AppError(400, "vault_invalid")
    return ref


@router.post("/api/projects/{project_id}/training/auto")
def training_auto(
    project_id: int,
    payload: dict,
    user: ResourceWrite,
) -> dict:
    """One click: rent the GPU, prepare the environment and start the run.

    It spends money on the Vast.ai account: it stays reserved to the administrator, who owns the
    key. The job is persisted and the UI shows the phases.
    """
    from ..services import vault

    authsvc.require_admin(user)
    _require_project(project_id)
    cfg_in = payload.get("config")
    if not isinstance(cfg_in, dict):
        raise AppError(400, "training_config_missing")
    cfg = TrainConfig(**cfg_in).model_dump(exclude_unset=True)
    ref = _vast_credential_ref(payload.get("credential_ref"))
    api_key = str(payload.get("api_key") or "").strip() or vault.get(ref)
    if not api_key:
        raise AppError(400, "vast_key_missing")
    try:
        job = auto_training.start_auto(
            project_id,
            cfg,
            api_key,
            owner_id=user.get("id"),
            lang=parse_lang(payload.get("lang")),
            max_dph=max(0.1, min(20.0, float(payload.get("max_dph") or 1.0))),
            min_gpu_ram_gb=max(8, min(160, int(payload.get("min_gpu_ram_gb") or 24))),
            disk_gb=max(20, min(500, int(payload.get("disk_gb") or 100))),
            gpu_name=str(payload.get("gpu_name") or "")[:64],
            allow_stale_dataset=payload.get("allow_stale_dataset") is True,
            datacenter_only=payload.get("datacenter_only") is True,
            verified_only=payload.get("verified_only") is True,
            # On by default: only an explicit false skips the gold-set evaluation.
            gold_eval_enabled=payload.get("gold_eval") is not False,
            gold_eval_max_minutes=payload.get("gold_eval_max_minutes"),
        )
    except (ValueError, TypeError, OSError) as exc:
        raise_mapped_error(400, "training_auto_failed", exc, logger=logger)
    with connect() as conn:
        auditsvc.record(
            conn,
            user,
            "training.auto_started",
            resource_type="project",
            resource_id=project_id,
            payload={
                "job_id": job["id"],
                "adapter_id": job["adapter_id"],
                "profile": job["profile"],
            },
        )
    return job


@router.get("/api/projects/{project_id}/training/auto/{job_id}")
def training_auto_status(
    project_id: int,
    job_id: str,
    _auth: ResourceRead,
) -> dict:
    _require_project(project_id)
    try:
        return auto_training.get_job(job_id, project_id=project_id)
    except FileNotFoundError as exc:
        raise_mapped_error(404, "training_auto_not_found", exc, logger=logger)


@router.post("/api/projects/{project_id}/training/auto/{job_id}/cancel")
def training_auto_cancel(
    project_id: int,
    job_id: str,
    user: ResourceWrite,
    payload: dict | None = None,
) -> dict:
    from ..services import vault

    authsvc.require_admin(user)
    _require_project(project_id)
    try:
        auto_training.get_job(job_id, project_id=project_id)
    except FileNotFoundError as exc:
        raise_mapped_error(404, "training_auto_not_found", exc, logger=logger)
    payload = payload or {}
    ref = _vast_credential_ref(payload.get("credential_ref"))
    api_key = str(payload.get("api_key") or "").strip() or vault.get(ref)
    try:
        return auto_training.cancel_auto(job_id, api_key)
    except FileNotFoundError as exc:
        raise_mapped_error(404, "training_auto_not_found", exc, logger=logger)


@router.post("/api/projects/{project_id}/training/register-model")
def training_register_model(
    project_id: int,
    payload: dict,
    user: AdminWrite,
) -> dict:
    """Make the checkpoint of the last finished run selectable in the Registry."""
    _require_project(project_id)
    try:
        model = custom_models.register_training_checkpoint(
            project_id, str(payload.get("run_id") or "")
        )
    except (OSError, ValueError, TypeError) as exc:
        raise_mapped_error(400, "training_checkpoint_failed", exc, logger=logger)
    with connect() as conn:
        auditsvc.record(
            conn,
            user,
            "training.model_registered",
            resource_type="project",
            resource_id=project_id,
            payload={"run_id": model.get("source_run_id"), "adapter_id": model.get("id")},
        )
    return model


@router.get("/api/projects/{project_id}/training/runs/{run_id}/checkpoint/export")
def training_export_checkpoint(
    project_id: int,
    run_id: str,
    _user: AdminWrite,
    variant: str | None = None,
) -> StreamingResponse:
    """Stream a finished training run's checkpoint as a `.tar.gz` bundle."""
    _require_project(project_id)
    try:
        run_dir, meta = trainer._load_run(project_id, run_id)  # noqa: SLF001
    except FileNotFoundError as exc:
        raise_mapped_error(404, "training_run_not_found", exc, logger=logger)

    checkpoint = trainer.checkpoint_info(run_dir)
    if checkpoint is None:
        raise AppError(404, "model_not_installed")

    choice = (variant or "").strip().lower()
    if choice == "raw":
        selected_path = Path(checkpoint["path"])
        train_type = str(checkpoint.get("train_type") or "lora")
    elif checkpoint.get("merged_path"):
        selected_path = Path(checkpoint["merged_path"])
        train_type = "full"
    else:
        selected_path = Path(checkpoint["path"])
        train_type = str(checkpoint.get("train_type") or "full")

    if not selected_path.is_dir():
        raise AppError(404, "model_not_installed")

    cfg = meta.get("config") or {}
    base_id = str(cfg.get("adapter_id") or "").strip() or None
    base = None
    if base_id:
        try:
            base = get_adapter(base_id)
        except ValueError:
            base = None

    display_name = (
        f"{base.capabilities.display_name} · fine-tuned {run_id}"
        if base is not None
        else f"Fine-tuned {run_id}"
    )
    manifest = model_archive.build_manifest(
        adapter_id=f"custom-{run_id}",
        display_name=display_name,
        base_adapter_id=base_id,
        hf_repo=base.capabilities.hf_repo if base is not None else "",
        hf_revision=base.capabilities.hf_revision if base is not None else None,
        served_model_name=f"tabularium-{base_id or 'model'}-{run_id}",
        max_model_len=base.capabilities.max_model_len if base is not None else None,
        source_train_type=train_type,
        source_run_id=run_id,
    )
    filename = model_archive.safe_archive_filename(f"{base_id or 'checkpoint'}-{run_id}")
    stream = model_archive.stream_checkpoint_archive(selected_path, manifest)
    return StreamingResponse(
        stream,
        media_type="application/gzip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.get("/api/projects/{project_id}/training/stream")
def training_stream(
    project_id: int,
    _auth: ResourceRead,
) -> StreamingResponse:
    _require_project(project_id)

    async def gen():
        last = None
        idle = 0
        while True:
            try:
                # Blocking work (SQLite, files, nvidia-smi): keep it off the event loop.
                st = await asyncio.to_thread(trainer._status, project_id)  # noqa: SLF001
            except Exception:  # noqa: BLE001
                break
            state = st["run"].get("state") if st.get("run") else None
            payload = json.dumps(
                {
                    "state": state,
                    "active": st["active"],
                    "log_tail": st["log_tail"],
                    "metrics": st["metrics"][-200:],
                    "gpu": st["gpu"],
                },
                ensure_ascii=False,
            )
            if payload != last:
                yield f"data: {payload}\n\n"
                last = payload
                idle = 0
            else:
                idle += 1
            if not st["active"] and state in ("finished", "failed", "stopped"):
                # ends shortly after the run ends
                if idle >= 5:
                    yield 'data: {"state": "done"}\n\n'
                    break
            await asyncio.sleep(2.0)

    return StreamingResponse(gen(), media_type="text/event-stream")
