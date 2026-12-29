"""Model registry API: list, download, deletion.

Mirrors `api/cloud.py`: reading for every signed-in user, writing (download, deletion) reserved
to the admin — it changes the state of the instance (disk, processes), not of a single project.
"""

from __future__ import annotations

import asyncio
import json
import logging
import tempfile
from pathlib import Path

from fastapi import APIRouter, Depends, Request
from fastapi.responses import StreamingResponse
from starlette.datastructures import UploadFile as StarletteUploadFile

from ..errors import AppError, raise_mapped_error
from ..services import auth as authsvc
from ..services import custom_models as custom_models_svc
from ..services import (
    hardware,
    huggingface_auth,
    inference,
    model_registry,
    model_support,
    serve_manager,
)
from ..services.model_adapters import get_adapter
from .deps import AdminUser, CurrentUser

router = APIRouter(tags=["models"], dependencies=[Depends(authsvc.get_current_user)])
logger = logging.getLogger(__name__)


@router.get("/api/models")
def list_models() -> dict:
    return {"items": model_registry.list_models()}


@router.get("/api/models/support")
def list_model_support() -> dict:
    """Where each built-in model runs and whether it can be fine-tuned (the About page)."""
    return {"items": model_support.support_rows()}


@router.post("/api/models/custom")
def add_custom_model(payload: dict, _admin: AdminUser) -> dict:
    """Add any model (any Hugging Face repo): same principle as LM Studio, no block by size —
    only the `model_registry.vram_warning` notice once downloaded."""
    try:
        return custom_models_svc.create(payload)
    except ValueError as exc:
        raise_mapped_error(400, "model_custom_invalid", exc, logger=logger)


def _parse_optional_bool(value: object) -> bool | None:
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        return value
    raw = str(value).strip().lower()
    if raw in {"1", "true", "yes", "on"}:
        return True
    if raw in {"0", "false", "no", "off"}:
        return False
    return None


def _parse_optional_int(value: object) -> int | None:
    if value is None or str(value).strip() == "":
        return None
    try:
        return int(str(value).strip())
    except ValueError as exc:
        raise ValueError("max_model_len must be an integer") from exc


def _parse_optional_float(value: object) -> float | None:
    if value is None or str(value).strip() == "":
        return None
    try:
        return float(str(value).strip())
    except ValueError as exc:
        raise ValueError("gpu_memory_utilization must be a number") from exc


@router.post("/api/models/import")
async def import_model(request: Request, _admin: AdminUser) -> dict:
    """Import a model from an uploaded `.zip`/`.tar.gz` archive or a local server directory."""
    content_type = (request.headers.get("content-type") or "").lower()
    tmp_path: Path | None = None
    archive_filename: str | None = None
    fields: dict[str, object] = {}

    try:
        if "multipart/form-data" in content_type:
            form = await request.form()
            for key, value in form.multi_items():
                if isinstance(value, StarletteUploadFile):
                    if key == "file" and (value.filename or value.size):
                        archive_filename = value.filename or "model-archive"
                        suffix = "".join(Path(archive_filename).suffixes[-2:])
                        with tempfile.NamedTemporaryFile(
                            prefix="tabularium-import-",
                            suffix=suffix or ".bin",
                            delete=False,
                        ) as tmp:
                            tmp_path = Path(tmp.name)
                            while True:
                                chunk = await value.read(256 * 1024)
                                if not chunk:
                                    break
                                tmp.write(chunk)
                        await value.close()
                else:
                    fields[key] = value
        else:
            try:
                body = await request.json()
            except ValueError as exc:
                raise ValueError("expected multipart form data or a JSON payload") from exc
            if not isinstance(body, dict):
                raise ValueError("expected a JSON object")
            fields = body

        return await asyncio.to_thread(
            model_registry.import_model_source,
            archive_path=tmp_path,
            archive_filename=archive_filename,
            source_path=str(fields.get("source_path") or "").strip() or None,
            adapter_id=str(fields.get("adapter_id") or "").strip() or None,
            display_name=str(fields.get("display_name") or "").strip() or None,
            base_adapter_id=str(fields.get("base_adapter_id") or "").strip() or None,
            served_model_name=str(fields.get("served_model_name") or "").strip() or None,
            trust_remote_code=_parse_optional_bool(fields.get("trust_remote_code")),
            max_model_len=_parse_optional_int(fields.get("max_model_len")),
            gpu_memory_utilization=_parse_optional_float(fields.get("gpu_memory_utilization")),
            extra_args=(
                str(fields.get("extra_args")).strip()
                if fields.get("extra_args") is not None
                else None
            ),
            force=bool(_parse_optional_bool(fields.get("force"))),
        )
    except (ValueError, OSError) as exc:
        raise_mapped_error(
            400,
            "model_import_failed",
            exc,
            logger=logger,
            params={"reason": str(exc)},
        )
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


@router.get("/api/models/{adapter_id}/export")
def export_model(adapter_id: str, _admin: AdminUser) -> StreamingResponse:
    """Stream an installed model checkpoint as a `.tar.gz` archive with `tabularium-model.json`."""
    try:
        filename, stream = model_registry.export_model_archive(adapter_id)
    except FileNotFoundError as exc:
        raise AppError(404, "model_not_installed") from exc
    except ValueError as exc:
        raise_mapped_error(400, "model_export_failed", exc, logger=logger)
    return StreamingResponse(
        stream,
        media_type="application/gzip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.delete("/api/models/custom/{adapter_id}")
def remove_custom_model(adapter_id: str, _admin: AdminUser) -> dict:
    """Remove a custom model completely (definition + weights when downloaded).

    Different from `DELETE /api/models/{adapter_id}`, which on a custom model deletes only the
    weights and leaves the definition reusable for a new download."""
    try:
        custom_models_svc.delete(adapter_id)
    except ValueError as exc:
        raise_mapped_error(400, "model_custom_invalid", exc, logger=logger)
    return {"ok": True}


@router.get("/api/models/huggingface/auth")
def huggingface_auth_status(_admin: AdminUser) -> dict:
    return huggingface_auth.status()


@router.post("/api/models/huggingface/auth/start")
def huggingface_auth_start(_admin: AdminUser) -> dict:
    return huggingface_auth.start()


@router.post("/api/models/huggingface/auth/token")
def huggingface_auth_token(payload: dict, _admin: AdminUser) -> dict:
    """Connect the account with a user token: the only mechanism the Hub exposes."""
    try:
        return huggingface_auth.connect(str(payload.get("token") or ""))
    except ValueError as exc:
        raise_mapped_error(400, "model_hf_auth_failed", exc, logger=logger)


@router.post("/api/models/huggingface/auth/logout")
def huggingface_auth_logout(_admin: AdminUser) -> dict:
    return huggingface_auth.disconnect()


@router.post("/api/models/{adapter_id}/download")
def download_model(adapter_id: str, _admin: AdminUser) -> dict:
    try:
        return model_registry.start_download(adapter_id)
    except ValueError as exc:
        raise_mapped_error(400, "model_download_failed", exc, logger=logger)


@router.post("/api/models/{adapter_id}/download/cancel")
def cancel_model_download(adapter_id: str, _admin: AdminUser) -> dict:
    try:
        return model_registry.cancel_download(adapter_id)
    except ValueError as exc:
        raise_mapped_error(400, "model_download_failed", exc, logger=logger)


@router.get("/api/models/{adapter_id}/download/stream")
def stream_model_download(adapter_id: str, _user: CurrentUser) -> StreamingResponse:
    async def gen():
        last = None
        idle = 0
        while True:
            try:
                # Blocking disk walks and log reads: keep them off the event loop.
                state = await asyncio.to_thread(model_registry.install_state, adapter_id)
            except ValueError as exc:
                yield f"data: {json.dumps({'error': str(exc)})}\n\n"
                break
            tail = await asyncio.to_thread(model_registry.download_log_tail, adapter_id)
            payload = json.dumps({**state, "log_tail": tail}, ensure_ascii=False)
            if payload != last:
                yield f"data: {payload}\n\n"
                last = payload
                idle = 0
            else:
                idle += 1
            if not state["downloading"] and state["state"] in ("installed", "failed", "cancelled"):
                if idle >= 2:
                    yield 'data: {"state": "done"}\n\n'
                    break
            await asyncio.sleep(1.5)

    return StreamingResponse(gen(), media_type="text/event-stream")


@router.delete("/api/models/{adapter_id}")
def delete_model(adapter_id: str, _admin: AdminUser) -> dict:
    try:
        return model_registry.delete_model(adapter_id)
    except ValueError as exc:
        raise_mapped_error(400, "model_delete_failed", exc, logger=logger)


# --- Local serving (Phase 2) ----------------------------------------------------
# One model at a time: `serve_manager.start` always stops the active one before starting another
# (a consumer GPU cannot hold two).


@router.get("/api/models/serve/status")
def serve_status() -> dict:
    """State of the local server **and** progress of the start.

    `POST /serve/start` starts the work in the background and the first time it can take minutes
    (vLLM venv, clone of the official repo, loading the weights): this is the route the UI polls
    meanwhile to say where it is. `running` means "live process", `ready` means "it answers".
    """
    st = serve_manager.get_status()
    prog = serve_manager.progress(st)
    return {
        "running": st.running,
        "starting": st.starting,
        "adapter_id": st.adapter_id or prog["adapter_id"],
        "port": st.port,
        "pid": st.pid,
        "error": st.error or prog["error"],
        "phase": prog["phase"],
        "ready": prog["phase"] == "ready",
        "elapsed_s": prog["elapsed_s"],
        "log_tail": prog["log_tail"],
    }


@router.post("/api/models/{adapter_id}/serve/start", status_code=202)
def serve_start(adapter_id: str, _admin: AdminUser, payload: dict | None = None) -> dict:
    """Start the local server for `adapter_id` and point the active inference endpoint at it —
    the same effect as configuring it by hand in Settings, but with one click from the model
    registry."""
    port = int((payload or {}).get("port") or 8888)
    try:
        st = serve_manager.start_async(adapter_id, port=port, owner_id=_admin.get("id"))
    except (ValueError, RuntimeError) as exc:
        raise_mapped_error(400, "model_serve_failed", exc, logger=logger)

    adapter = get_adapter(adapter_id)
    # The name the client must ask for depends on the runtime: `vllm` exposes
    # `--served-model-name`, the MLX server exposes the id of the MLX checkpoint (`/v1/models`).
    # Asking for the wrong name is a 404 on every call.
    from ..services import model_settings

    local_runtime_id = hardware.pick_serve_runtime(adapter.capabilities)
    mlx_choice = (model_settings.get_settings(adapter_id)["effective"].get("mlx") or {}).get("repo")
    served_model = (
        # Same criterion as the start: the saved one, otherwise the variant that fits.
        hardware.pick_mlx_repo(adapter.capabilities, saved=mlx_choice)
        if local_runtime_id == hardware.RUNTIME_MLX
        else (adapter.capabilities.served_model_name or adapter_id)
    )
    inference.save_inference_config(
        {
            "enabled": True,
            "url": f"http://127.0.0.1:{port}/v1",
            "model": served_model,
            "adapter_id": adapter_id,
        }
    )
    return {
        "running": st.running,
        "starting": st.starting,
        "adapter_id": st.adapter_id,
        "port": st.port,
        "pid": st.pid,
        "phase": st.phase,
    }


@router.post("/api/models/serve/stop")
def serve_stop(_admin: AdminUser) -> dict:
    st = serve_manager.stop()
    return {"running": st.running}
