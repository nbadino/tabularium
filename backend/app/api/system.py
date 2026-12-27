"""System endpoints: health and environment information.

Public: `health`, `info` (used by scripts and by the status bar before login). Restricted (login
required): the model/profile/plugin catalog and the inference configuration — which is global to
the instance and only the admin writes it. The cloud endpoints (tunnel, Vast.ai) live in
`api/cloud.py`.
"""

from __future__ import annotations

import logging
import platform
import sys
import time

from fastapi import APIRouter, Depends
from fastapi.responses import FileResponse

from .. import config
from ..adapters import system as systemstore
from ..db import connect
from ..errors import AppError, raise_mapped_error
from ..schemas import ComputeProfileIn, ComputeProfileOut, SecretIn, SecretOut
from ..services import auth as authsvc
from ..services import backup as backupsvc
from ..services import compute_profiles as profilesvc
from ..services import hardware
from ..services.domain_profiles import list_profiles
from ..services.model_adapters import get_adapter, list_adapters
from ..services.pipeline import list_plugins
from ..services.url_security import validate_endpoint

router = APIRouter(tags=["system"])
logger = logging.getLogger(__name__)

_INFERENCE_HEALTH_TTL = 10.0
_inference_health_cache: tuple[str, float, dict] | None = None


def _admin(user: dict = Depends(authsvc.get_current_user)) -> dict:
    return authsvc.require_admin(user)


def _adapter_or_none(adapter_id: str | None):
    """Adapter for the configured endpoint, or `None` (default MonkeyOCRv2) when the id is not
    registered (any more): readiness must never fail because of it."""
    if not adapter_id:
        return None
    try:
        return get_adapter(adapter_id)
    except ValueError:
        return None


@router.get("/api/system/backup", dependencies=[Depends(authsvc.get_current_user)])
def backup_status() -> dict:
    return {"integrity": backupsvc.integrity(), "items": backupsvc.list_backups()}


@router.post("/api/system/backup")
def create_backup(user: dict = Depends(_admin)) -> dict:
    return backupsvc.create_backup(reason="manual")


@router.get("/api/system/backup/{name}")
def download_backup(name: str, user: dict = Depends(_admin)) -> FileResponse:
    path = (backupsvc.backup_dir() / name).resolve()
    if path.parent != backupsvc.backup_dir().resolve() or not path.is_file():
        raise AppError(404, "backup_not_found")
    return FileResponse(path, media_type="application/octet-stream", filename=path.name)


@router.post("/api/system/backup/{name}/restore")
def restore_backup(name: str, confirm: bool = False, user: dict = Depends(_admin)) -> dict:
    if not confirm:
        raise AppError(409, "restore_confirm")
    try:
        before = backupsvc.create_backup(reason="pre-restore", keep=name)
        restored = backupsvc.restore(name)
    except (OSError, RuntimeError, ValueError) as exc:
        raise_mapped_error(400, "system_backup_restore_failed", exc, logger=logger)
    return {"pre_backup": before, **restored}


@router.post("/api/system/secrets", response_model=SecretOut)
def put_secret(payload: SecretIn, user: dict = Depends(_admin)) -> SecretOut:
    """Save or replace a credential in the vault, with no plaintext in the response."""
    from ..services import vault

    try:
        ref = vault.put(payload.name, payload.value)
    except (RuntimeError, ValueError) as exc:
        raise_mapped_error(400, "system_vault_failed", exc, logger=logger)
    with connect() as conn:
        from ..services import audit as auditsvc

        auditsvc.record(
            conn, user, "secret.updated", resource_type="secret", payload={"name": payload.name}
        )
    return SecretOut(name=payload.name, ref=ref)


@router.get("/api/system/secrets/{name}", response_model=SecretOut)
def get_secret_status(name: str, _user: dict = Depends(_admin)) -> SecretOut:
    """Only says whether the credential exists: the value never leaves the vault."""
    from ..services import vault

    clean = name.removeprefix("vault:")
    try:
        configured = bool(vault.get(f"vault:{clean}"))
    except (RuntimeError, ValueError):
        # Vault not configured or invalid name: for the UI it is the same as absent.
        configured = False
    return SecretOut(name=clean, ref=f"vault:{clean}", configured=configured)


@router.delete("/api/system/secrets/{name}", response_model=SecretOut)
def delete_secret(name: str, user: dict = Depends(_admin)) -> SecretOut:
    """Revoke a credential; the value is never returned."""
    from ..services import vault

    try:
        vault.delete(name)
    except ValueError as exc:
        raise_mapped_error(400, "system_vault_failed", exc, logger=logger)
    with connect() as conn:
        from ..services import audit as auditsvc

        auditsvc.record(
            conn, user, "secret.deleted", resource_type="secret", payload={"name": name}
        )
    return SecretOut(
        name=name.removeprefix("vault:"),
        ref=f"vault:{name.removeprefix('vault:')}",
        configured=False,
    )


@router.get("/api/system/jobs")
def list_jobs(user: dict = Depends(_admin)) -> list[dict]:
    return systemstore.jobs()


@router.get("/api/system/compute-profiles", response_model=list[ComputeProfileOut])
def compute_profiles(user: dict = Depends(authsvc.get_current_user)) -> list[ComputeProfileOut]:
    authsvc.require_role(user, "editor")
    return [ComputeProfileOut(**item) for item in profilesvc.list_profiles()]


@router.post("/api/system/compute-profiles", response_model=ComputeProfileOut, status_code=201)
def create_compute_profile(
    payload: ComputeProfileIn, user: dict = Depends(_admin)
) -> ComputeProfileOut:
    return ComputeProfileOut(**profilesvc.create_profile(payload.model_dump(), actor=user))


@router.post("/api/system/compute-profiles/{profile_id}/activate", response_model=ComputeProfileOut)
def activate_compute_profile(profile_id: int, user: dict = Depends(_admin)) -> ComputeProfileOut:
    return ComputeProfileOut(**profilesvc.activate(profile_id, actor=user))


@router.get("/api/system/model-settings", dependencies=[Depends(authsvc.get_current_user)])
def list_model_settings(user: dict = Depends(authsvc.get_current_user)) -> dict:
    authsvc.require_role(user, "editor")
    from ..services import model_settings

    return {"items": model_settings.all_settings()}


@router.get(
    "/api/system/model-settings/{adapter_id}", dependencies=[Depends(authsvc.get_current_user)]
)
def model_settings_for(adapter_id: str, user: dict = Depends(authsvc.get_current_user)) -> dict:
    authsvc.require_role(user, "editor")
    from ..services import model_settings

    try:
        return model_settings.get_settings(adapter_id)
    except ValueError as exc:
        raise_mapped_error(404, "model_settings_not_found", exc, logger=logger)


@router.put("/api/system/model-settings/{adapter_id}")
def save_model_settings(adapter_id: str, payload: dict, user: dict = Depends(_admin)) -> dict:
    from ..services import model_settings

    try:
        return model_settings.save_settings(adapter_id, payload, actor=user)
    except ValueError as exc:
        raise_mapped_error(404, "model_settings_not_found", exc, logger=logger)


@router.get("/api/system/layout-checkpoints")
def layout_checkpoints(user: dict = Depends(_admin)) -> dict:
    """Fine-tuned PP-DocLayoutV3 runs a model setting can select (admin, like saving it)."""
    from ..services import trainer

    return {"items": trainer.layout_checkpoints()}


@router.get("/api/system/model-adapters", dependencies=[Depends(authsvc.get_current_user)])
def model_adapters() -> dict:
    """List of the model capabilities available to the wizard.

    `export_ready` is probed like the prefill modes (`supports_export`): an adapter without
    verified prompts for every export family must not appear in the Dataset page's selector —
    the user would choose an option that on the builder side always ends in
    `NotImplementedError`."""
    from ..services.model_adapters import get_adapter, supports_export

    items = []
    for item in list_adapters():
        item["export_ready"] = supports_export(get_adapter(item["adapter_id"]))
        items.append(item)
    return {"items": items}


@router.get("/api/system/train-recipes", dependencies=[Depends(authsvc.get_current_user)])
def train_recipes() -> dict:
    """Training recipes per adapter (M18): toolchain, official doc, maturity."""
    from ..services import train_recipes as recipes

    return {"items": recipes.list_recipes(), "trainable": recipes.trainable_adapters()}


@router.get("/api/system/domain-profiles", dependencies=[Depends(authsvc.get_current_user)])
def domain_profiles() -> dict:
    return {"items": list_profiles()}


@router.get("/api/system/plugins", dependencies=[Depends(authsvc.get_current_user)])
def plugins() -> dict:
    return {"items": list_plugins()}


@router.get("/api/health")
def health() -> dict:
    return {
        "status": "ok",
        "app": config.APP_NAME,
        "version": config.VERSION,
    }


@router.get("/api/system/update")
def update_status(refresh: bool = False, user: dict = Depends(_admin)) -> dict:
    """Whether a newer release is published (administrators only: they upgrade)."""
    from ..services import update_check

    return update_check.status(force=refresh)


@router.get("/api/system/info")
def system_info(user: dict = Depends(authsvc.get_current_user)) -> dict:
    version = systemstore.schema_version()
    # Server paths are for administrators: to anyone else they are a map of what
    # to ask for. Public liveness stays on /api/health.
    admin = authsvc.is_local(user) or authsvc.is_admin(user)
    return {
        "app": config.APP_NAME,
        "version": config.VERSION,
        "data_dir": str(config.DATA_DIR) if admin else None,
        "db_path": str(config.DB_PATH) if admin else None,
        "schema_version": version,
        "python": sys.version.split()[0],
        "platform": platform.platform(),
        "capabilities": {
            "dashboard": True,
            "cpu_ocr": True,
            # Local CUDA serving/training is supported directly on Linux; on Windows the
            # supported path is WSL2, not native Python. macOS does not expose NVIDIA CUDA.
            "local_cuda": platform.system() == "Linux",
            "remote_gpu": True,
            "cuda_note": "WSL2" if platform.system() == "Windows" else None,
            # What this machine can do locally: platform, unified memory or VRAM, and which
            # serving runtimes it can host (vLLM on CUDA, MLX on Apple Silicon). The model
            # registry uses this snapshot to say, model by model, what runs here and what does
            # not — instead of deducing it from the OS all over the app.
            "local_compute": hardware.summary(),
        },
    }


@router.get("/api/system/prefill-engines", dependencies=[Depends(authsvc.get_current_user)])
def prefill_engines() -> dict:
    """Available prefill engines, and which one is best by default."""
    from ..services import inference
    from ..services import ocr as ocrmod
    from ..services.model_adapters import get_adapter, supported_prefill_modes

    ocr_engine = ocrmod.available_engine()
    cfg = inference.get_inference_config()
    enabled = cfg.get("enabled", True)

    # Probes what the active adapter can REALLY do (see `supported_prefill_modes`), not a
    # declarative list that can drift: independent of connectivity, so it is computed even with
    # inference disabled.
    try:
        adapter = get_adapter(cfg.get("adapter_id") or "monkeyocrv2-parsing")
    except ValueError:
        from ..services.model_adapters import MonkeyOCRv2ParsingAdapter

        adapter = MonkeyOCRv2ParsingAdapter()
    modes = supported_prefill_modes(adapter)

    if not enabled:
        return {
            "ocr": {"available": bool(ocr_engine), "engine": ocr_engine},
            "model": {
                "available": False,
                "enabled": False,
                "url": cfg["url"],
                "model": cfg["model"],
                "adapter_id": cfg.get("adapter_id", "monkeyocrv2-parsing"),
                "provider": cfg.get("provider"),
                "is_cloud": False,
                "latency_ms": None,
                "models_available": [],
                **modes,
            },
            "recommended": "ocr" if ocr_engine else None,
        }

    # This endpoint is queried when the Studio opens. It must not freeze the UI because of a
    # serverless endpoint's cold start: the model's health is an indication, not a generation.
    # The explicit "Test connection" call keeps the timeout chosen by the user instead.
    client = inference.get_vllm_client(timeout=3)
    test_res = client.test_connection(timeout=3.0)
    model_up = test_res["ok"]

    return {
        "ocr": {"available": bool(ocr_engine), "engine": ocr_engine},
        "model": {
            "available": model_up,
            "enabled": True,
            "url": client.url,
            "model": client.model,
            "adapter_id": cfg.get("adapter_id", "monkeyocrv2-parsing"),
            "provider": cfg.get("provider"),
            "is_cloud": client.is_cloud,
            "latency_ms": test_res.get("latency_ms"),
            "models_available": test_res.get("models_available", []),
            **modes,
        },
        # The model wins when it exists and is active; OCR stays the fallback without a GPU.
        "recommended": "model" if model_up else ("ocr" if ocr_engine else None),
    }


@router.get("/api/system/inference", dependencies=[Depends(authsvc.get_current_user)])
def get_inference_settings() -> dict:
    """Return the runtime inference configuration with its connection state."""
    from ..services import inference

    cfg = inference.get_inference_config()
    # Auto-heal of the most common case after a restart: the tunnel job stays recorded, but the
    # SSH process is dead and the URL keeps an unusable port. The check is local and reinstalls
    # nothing on the instance.
    if cfg.get("provider") == "vast" and str(cfg.get("url", "")).startswith(
        ("http://127.0.0.1:", "http://localhost:")
    ):
        try:
            from ..services import cloud_manager

            if not cloud_manager.get_tunnel_status().running:
                cloud_manager.reconcile_tunnel()
                cfg = inference.get_inference_config()
        except Exception:
            pass
    enabled = cfg.get("enabled", True)

    if not enabled:
        return {
            "enabled": False,
            "url": cfg["url"],
            "model": cfg["model"],
            "adapter_id": cfg.get("adapter_id", "monkeyocrv2-parsing"),
            "configured": cfg.get("configured", True),
            "has_api_key": bool(cfg.get("api_key")),
            # Headers can contain tokens: they stay server-only.
            "extra_headers": {},
            "timeout": cfg.get("timeout", 180),
            "max_pixels": cfg.get("max_pixels"),
            "provider": cfg.get("provider"),
            "is_cloud": False,
            "available": False,
            "latency_ms": None,
            "models_available": [],
            "error": "GPU / Cloud inference turned off manually",
        }

    client = inference.VllmClient(
        url=cfg["url"],
        model=cfg["model"],
        api_key=cfg["api_key"],
        extra_headers=cfg["extra_headers"],
        timeout=min(cfg.get("timeout", 180), 5),
        provider=cfg.get("provider"),
        adapter=_adapter_or_none(cfg.get("adapter_id")),
    )
    global _inference_health_cache
    cache_key = "\x1f".join(
        (client.url, client.model, str(cfg.get("provider") or ""), str(bool(cfg.get("api_key"))))
    )
    cached = _inference_health_cache
    if (
        cached is not None
        and cached[0] == cache_key
        and time.monotonic() - cached[1] < _INFERENCE_HEALTH_TTL
    ):
        test_res = dict(cached[2])
    else:
        test_res = client.test_connection(timeout=3.0)
        _inference_health_cache = (cache_key, time.monotonic(), dict(test_res))

    return {
        "enabled": True,
        "url": cfg["url"],
        "model": cfg["model"],
        "adapter_id": cfg.get("adapter_id", "monkeyocrv2-parsing"),
        "configured": cfg.get("configured", True),
        "has_api_key": bool(cfg.get("api_key")),
        "extra_headers": {},
        "timeout": cfg.get("timeout", 180),
        "max_pixels": cfg.get("max_pixels"),
        "provider": cfg.get("provider"),
        "is_cloud": client.is_cloud,
        "available": test_res["ok"],
        "latency_ms": test_res.get("latency_ms"),
        "models_available": test_res.get("models_available", []),
        "error": test_res.get("error"),
    }


@router.put("/api/system/inference")
def update_inference_settings(
    payload: dict,
    user: dict = Depends(authsvc.get_current_user),
) -> dict:
    """Update and save the inference configuration (global: admin only)."""
    authsvc.require_admin(user)
    from ..services import inference

    global _inference_health_cache

    if payload.get("url"):
        payload = {**payload, "url": validate_endpoint(str(payload["url"]))}
    before = inference.get_inference_config()
    inference.save_inference_config(payload)
    # A new endpoint, model or credential must have a fresh health state: the TTL only serves
    # repeated reads of the same screen.
    _inference_health_cache = None
    if payload.get("enabled") is False:
        endpoint = str(payload.get("url") or before.get("url") or "").lower()
        if "127.0.0.1" in endpoint or "localhost" in endpoint:
            # Locally, "switch off" must free the VRAM, not merely prevent new requests. The
            # stop attributes the PID before terminating it, so it does not risk other people's
            # processes.
            from ..services import serve_manager

            serve_manager.stop()
    if "api_key" in payload:
        from ..services import audit as auditsvc

        with connect() as conn:
            auditsvc.record(
                conn,
                user,
                "inference.credential.deleted"
                if not str(payload.get("api_key") or "").strip()
                else "inference.credential.updated",
                resource_type="inference",
                payload={"configured": bool(str(payload.get("api_key") or "").strip())},
            )
    return get_inference_settings()


@router.post("/api/system/inference/test")
def test_inference_endpoint(payload: dict, user: dict = Depends(authsvc.get_current_user)) -> dict:
    """Test a generic inference endpoint (local or cloud) without saving."""
    from ..services import inference

    authsvc.require_admin(user)
    use_saved = bool(payload.get("use_saved_credentials"))
    saved = inference.get_inference_config() if use_saved else {}
    adapter = _adapter_or_none(payload.get("adapter_id") or saved.get("adapter_id"))
    llama_backend = (
        adapter is not None
        and getattr(adapter.capabilities, "serve_backend", "") == "llamaindex-api"
    )
    url = validate_endpoint(
        payload.get("url")
        or saved.get("url")
        or (inference.LLAMAINDEX_BASE_URL if llama_backend else config.VLLM_URL)
    )
    model = payload.get("model") or saved.get("model") or config.VLLM_MODEL
    api_key = payload.get("api_key") or (saved.get("api_key") if use_saved else "") or ""
    extra_headers = payload.get("extra_headers") or {}
    timeout = float(payload.get("timeout", 10.0))
    # The test starts from an endpoint not saved yet: the OpenCode gateway key must be looked up
    # here, not in the vault (which is empty the first time).
    if (
        not api_key
        and adapter is not None
        and getattr(adapter.capabilities, "serve_backend", "") == "opencode-gateway"
    ):
        from ..services import opencode_gateway

        api_key = opencode_gateway.read_api_key()

    provider = (
        "llamaindex"
        if llama_backend
        else "opencode"
        if "opencode.ai" in url.lower()
        else payload.get("provider") or inference._provider_for_endpoint(url)
    )
    client = inference.VllmClient(
        url=url,
        model=model,
        api_key=api_key,
        extra_headers=extra_headers,
        timeout=int(timeout),
        adapter=adapter,
        provider=provider,
        # Recipes such as TeleOCR's serve only the vendor's sidecar: the test
        # needs its URL to probe readiness where the model actually runs.
        native_url=(
            inference._native_url(adapter.adapter_id, provider, url)
            if adapter is not None
            else None
        ),
    )
    return client.test_connection(timeout=timeout)


# --- Choosing the archive folder ------------------------------------------------
# Creating a project asked you to type an absolute path of the backend machine by hand: a new
# user's first gesture was also the easiest to get wrong. This route lets you browse the
# folders. It shows the server's filesystem, so it is reserved to administrators.

_BROWSE_LIMIT = 5000


@router.get("/api/system/fs/browse")
def browse_folders(path: str | None = None, _user: dict = Depends(_admin)) -> dict:
    from pathlib import Path

    from ..services.scan import SUPPORTED_IMAGE_EXTS

    base = Path(path).expanduser() if path else Path.home()
    try:
        base = base.resolve()
    except OSError as exc:
        raise_mapped_error(400, "system_path_invalid", exc, logger=logger)
    if not base.is_dir():
        raise AppError(404, "folder_not_found")
    dirs: list[dict] = []
    files = 0
    seen = 0
    try:
        entries = sorted(base.iterdir(), key=lambda p: p.name.lower())
    except PermissionError as exc:
        raise AppError(403, "folder_unreadable") from exc
    for entry in entries:
        seen += 1
        if seen > _BROWSE_LIMIT:
            break
        if entry.name.startswith("."):
            continue
        try:
            if entry.is_dir():
                dirs.append({"name": entry.name, "path": str(entry)})
            elif entry.suffix.lower() in SUPPORTED_IMAGE_EXTS or entry.suffix.lower() == ".pdf":
                files += 1
        except OSError:
            continue
    return {
        "path": str(base),
        "parent": str(base.parent) if base.parent != base else None,
        "dirs": dirs,
        # Supported files directly here; the scan also goes down into subfolders, and the UI
        # says so.
        "files": files,
        "truncated": seen > _BROWSE_LIMIT,
    }


@router.post("/api/system/fs/pick")
def pick_folder(start: str | None = None, _user: dict = Depends(_admin)) -> dict:
    """Open the system window to choose a folder on the backend machine and return its absolute
    path (`path: null` when cancelled).

    It complements `browse_folders`: when the server runs on the user's computer, the choice
    goes through the native dialog instead of the web window. It shows a GUI on the server, so
    it is reserved to administrators, like browsing. If the window cannot appear (headless
    server, no display) it answers 501 and the UI falls back to the web browser.
    """
    from ..services import native_picker

    try:
        return {"path": native_picker.pick_folder(start)}
    except native_picker.PickerUnavailable as exc:
        raise_mapped_error(501, "system_dialog_unavailable", exc, logger=logger)
