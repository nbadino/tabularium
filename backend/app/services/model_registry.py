"""Model registry: installation state and background download from Hugging Face.

Every adapter declares a download recipe (`capabilities.hf_repo` in `model_adapters.py`). The
download runs in a subprocess — the same pattern already tried in `trainer.start_run()` (Popen +
a thread that follows the log, state persisted on disk) — not in a thread that calls
`huggingface_hub` in-process: a separate process can be interrupted cleanly and does not block
the backend's event loop during a download of several GB.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import threading
import uuid
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path

from .. import config
from .. import models as model_specs
from ..models.benchmarks import public_benchmark
from . import _runtime_venv, hardware, paddle_runtime
from .model_adapters import get_adapter, list_adapters, supported_prefill_modes, supports_export

_ACTIVE: dict[str, dict] = {}  # adapter_id -> {"proc": Popen, "log_file": Path}
_RUNTIME_ACTIVE: set[str] = set()

# Modal templates the interface can deploy (`app/cloud/ModalPanel`). It is distinct from
# `local_serve_ready`: a model can be cloud-ready without starting with the standard
# local server. Modal template per model, declared in the model's own spec. A model
# without a template says so (`cloud=NotApplicable`), instead of being silently absent.
_CLOUD_TEMPLATES: dict[str, str] = model_specs.declared_values("cloud")


def _vast_serve_ready(adapter_id: str) -> bool:
    """Whether a rented Vast.ai GPU can serve the model from its serve recipe.

    Distinct from the Modal template: the Vast setup script runs the recipe itself
    (vLLM, the vendor's image, SGLang...), so a model without a Modal template can
    still be hosted there. Same list as `serve_recipes.remote_models()`, which the
    Vast picker offers.
    """
    from . import serve_recipes

    recipe = serve_recipes.RECIPES.get(adapter_id)
    return recipe is not None and not recipe.local_only


_DOWNLOAD_SCRIPT = (
    "import sys\n"
    "from huggingface_hub import snapshot_download\n"
    "snapshot_download(\n"
    "    repo_id=sys.argv[1],\n"
    "    revision=(sys.argv[2] or None),\n"
    "    local_dir=sys.argv[3],\n"
    ")\n"
    "print('__DOWNLOAD_DONE__')\n"
)


def _now() -> str:
    return datetime.now(UTC).isoformat()


def models_dir(adapter_id: str) -> Path:
    """Weights folder of an adapter. Validates `adapter_id` against the registry (`get_adapter`
    raises `ValueError` for unknown ids) before building the path: it keeps a malformed id in a
    URL from escaping `MODELS_DIR`."""
    get_adapter(adapter_id)
    return config.MODELS_DIR / adapter_id


def model_path(adapter_id: str) -> Path:
    """Actual path of the weights, registered local checkpoints included."""
    d = models_dir(adapter_id)
    if adapter_id.startswith("custom-"):
        from . import custom_models

        row = custom_models.get(adapter_id)
        source = str(row.get("source_path") or "").strip() if row else ""
        if source:
            candidate = Path(source).resolve()
            if candidate.is_dir():
                return candidate
    return d


def draft_dir(adapter_id: str) -> Path:
    """Folder of the draft for speculative decoding (DFlash on MonkeyOCRv2).

    It sits next to the main weights but in a separate directory: the official `serve.py` wants
    two distinct `-m`/`-d`, and `is_installed()` must not take the draft's files for the
    checkpoint's.
    """
    get_adapter(adapter_id)
    return config.MODELS_DIR / f"{adapter_id}-draft"


def draft_installed(adapter_id: str) -> bool:
    d = draft_dir(adapter_id)
    return (d / "config.json").exists() and bool(
        list(d.glob("*.safetensors")) or list(d.glob("*.bin"))
    )


def _draft_unusable_marker(adapter_id: str) -> Path:
    return draft_dir(adapter_id) / ".unusable"


def mark_draft_unusable(adapter_id: str, reason: str) -> None:
    """Remember that the draft cannot be used on this machine.

    Without memory, every start pays again for the failed attempt (~90 s on a GPU where the
    draft does not fit the VRAM budget) before falling back. The marker is in the draft's
    folder: deleting or downloading the model again resets it, and it is the right gesture after
    a GPU change.
    """
    marker = _draft_unusable_marker(adapter_id)
    try:
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.write_text(f"{_now()}\n{reason}\n", encoding="utf-8")
    except OSError:
        pass


def draft_unusable_reason(adapter_id: str) -> str | None:
    marker = _draft_unusable_marker(adapter_id)
    if not marker.exists():
        return None
    try:
        lines = marker.read_text(encoding="utf-8").splitlines()
    except OSError:
        return "draft marked as unusable"
    return lines[1] if len(lines) > 1 else "draft marked as unusable"


def ensure_draft(adapter_id: str) -> Path | None:
    """Download the draft when missing and return its folder, or `None`.

    Synchronous on purpose: it is ~170 MB and is called from the preparation phase of
    `serve_manager.start()`, which already runs in the background with observable state. `None`
    when the adapter has no draft or the download fails: in that case the server simply starts
    without DFlash.
    """
    repo = get_adapter(adapter_id).capabilities.draft_hf_repo
    if not repo:
        return None
    if draft_unusable_reason(adapter_id) is not None:
        return None
    target = draft_dir(adapter_id)
    if draft_installed(adapter_id):
        return target
    target.mkdir(parents=True, exist_ok=True)
    log_file = target / ".download.log"
    proc = subprocess.run(
        [sys.executable, "-u", "-c", _DOWNLOAD_SCRIPT, repo, "", str(target)],
        stdout=log_file.open("wb"),
        stderr=subprocess.STDOUT,
    )
    if proc.returncode != 0 or not draft_installed(adapter_id):
        return None
    return target


def _state_file(adapter_id: str) -> Path:
    return models_dir(adapter_id) / ".download_state.json"


def _log_file(adapter_id: str) -> Path:
    return models_dir(adapter_id) / ".download.log"


def _write_state(adapter_id: str, **fields) -> None:
    path = _state_file(adapter_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    state: dict = {}
    if path.exists():
        try:
            state = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            state = {}
    state.update(fields)
    path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")


def _read_state(adapter_id: str) -> dict:
    path = _state_file(adapter_id)
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _dir_size(path: Path) -> int:
    if not path.exists():
        return 0
    return sum(f.stat().st_size for f in path.rglob("*") if f.is_file())


def is_installed(adapter_id: str) -> bool:
    """True only when the checkpoint has both `config.json` and the weights: a download
    interrupted halfway must not look 'installed' (config.json arrives early, the large
    `.safetensors`/`.bin` files arrive last)."""
    d = model_path(adapter_id)
    if not d.is_dir():
        return False
    from . import custom_models

    row = custom_models.get(adapter_id) if adapter_id.startswith("custom-") else None
    if row and str(row.get("source_train_type") or "").lower() == "lora":
        # A LoRA adapter is valid only together with the base model's weights.
        if not (d / "adapter_config.json").exists():
            return False
        if not (list(d.glob("adapter_model*.safetensors")) or list(d.glob("adapter_model*.bin"))):
            return False
        base_id = str(row.get("base_adapter_id") or "").strip()
        return bool(base_id) and is_installed(base_id)
    install_files = get_adapter(adapter_id).capabilities.install_files
    if install_files:
        # A package that is not a Hugging Face checkpoint names its own files.
        return all((d / name).is_file() for name in install_files)
    if not (d / "config.json").exists():
        return False
    downloaded = _read_state(adapter_id).get("hf_repo")
    if row is None and downloaded and downloaded != get_adapter(adapter_id).capabilities.hf_repo:
        # Weights of the version this adapter pointed to before an update (PaddleOCR-VL
        # 1.6 under 1.8): serving them under the new name would be a silent lie.
        return False
    return bool(list(d.glob("*.safetensors")) or list(d.glob("*.bin")))


def install_state(adapter_id: str) -> dict:
    d = model_path(adapter_id)
    stored = _read_state(adapter_id)
    active = _ACTIVE.get(adapter_id)
    downloading = active is not None and active["proc"].poll() is None
    installed = is_installed(adapter_id)
    if installed:
        state_label = "installed"
    elif downloading:
        state_label = "downloading"
    else:
        state_label = stored.get("state", "absent")
    state = {
        "adapter_id": adapter_id,
        "installed": installed,
        "downloading": downloading,
        "path": str(d) if d.is_dir() else None,
        "size_bytes": _dir_size(d),
        # How much is expected in total: it is the estimate the adapter declares, not a
        # measurement of the remote repo. It serves the download's progress bar, which must
        # therefore be shown as approximate.
        "expected_bytes": _expected_bytes(adapter_id),
        "state": state_label,
        "error": None if installed or downloading else stored.get("error"),
        "updated_at": stored.get("updated_at"),
    }
    if _needs_paddle_runtime(adapter_id):
        runtime = paddle_runtime.status(probe=False)
        state["runtime_ready"] = runtime["ready"]
        state["runtime_state"] = runtime["state"]
        state["runtime_error"] = runtime["error"]
        state["runtime_log_tail"] = runtime["log_tail"]
        if state["state"] == "installed" and not runtime["ready"]:
            state["state"] = "runtime_" + runtime["state"]
    return state


def host_blocker(adapter_id: str) -> str | None:
    """Why this model cannot run with *this* Tabularium host, wherever its VLM is
    served, as a code the UI localises; `None` when nothing on the host stops it.

    Detected, not configured: a model whose official path runs the Paddle pipeline
    on this machine needs a CPU PaddlePaddle 3 can run on (AVX2 on x86-64).
    """
    if _needs_paddle_runtime(adapter_id) and paddle_runtime.cpu_unsupported_reason():
        return "cpu_no_avx2"
    return None


def _needs_paddle_runtime(adapter_id: str) -> bool:
    """The adapter's official pipeline runs inside the Paddle runtime (declared, not named)."""
    try:
        return getattr(get_adapter(adapter_id), "official_runtime", None) == "paddle"
    except ValueError:
        return False


def _will_serve_locally(adapter_id: str) -> bool:
    """True when this model is (or can be) served on this machine.

    It decides whether to prepare an adapter's official runtime: on a Mac PaddleOCR-VL runs
    through MLX without going through the weights registry, but its official path still needs
    the Paddle runtime.
    """
    try:
        adapter = get_adapter(adapter_id)
    except ValueError:
        return False
    plan = hardware.plan_local(
        getattr(adapter.capabilities, "local_runtimes", ()) or (),
        approx_size_gb=getattr(adapter.capabilities, "approx_size_gb", None),
        mlx_weight_factor=_mlx_factor(adapter.capabilities),
    )
    if not plan["runnable"]:
        return False
    runtime = hardware.pick_serve_runtime(adapter.capabilities)
    if runtime == hardware.RUNTIME_MLX:
        return True
    return is_installed(adapter_id)


def ensure_runtime_async(adapter_id: str) -> None:
    """Set up in the background the official runtime the adapter requires.

    The gate is not "the weights are in the registry": on Apple Silicon the local path is MLX
    and the weights do not go through there, so tying the installation to the download left
    PaddleOCR-VL's official path without a runtime — and every page failed with "complete the
    installation first", that is, with the instruction to do something nobody had started.
    """
    if host_blocker(adapter_id):
        return  # an install that cannot work would only cost minutes and disk
    if not _needs_paddle_runtime(adapter_id):
        return
    if not is_installed(adapter_id) and not _will_serve_locally(adapter_id):
        return
    runtime = paddle_runtime.status(probe=False)
    if runtime["ready"] or adapter_id in _RUNTIME_ACTIVE:
        return
    _RUNTIME_ACTIVE.add(adapter_id)

    def worker() -> None:
        try:
            _write_state(adapter_id, state="runtime_installing", error=None)
            paddle_runtime.ensure_ready()
            _write_state(adapter_id, state="installed", error=None)
        except Exception as exc:  # noqa: BLE001
            _write_state(adapter_id, state="runtime_failed", error=str(exc))
        finally:
            _RUNTIME_ACTIVE.discard(adapter_id)

    threading.Thread(target=worker, name=f"runtime-{adapter_id}", daemon=True).start()


def _saved_mlx_repo(adapter_id: str) -> str | None:
    try:
        from . import model_settings

        return (model_settings.get_settings(adapter_id)["effective"].get("mlx") or {}).get("repo")
    except Exception:  # noqa: BLE001 - the registry can be read without a DB
        return None


def _effective_mlx_repo(capabilities, machine: dict | None = None) -> str | None:
    """Effective MLX variant: the saved one, otherwise the largest that fits."""
    return hardware.pick_mlx_repo(
        capabilities, machine, saved=_saved_mlx_repo(capabilities.adapter_id)
    )


def _mlx_factor(capabilities, machine: dict | None = None) -> float | None:
    """Weight factor of the variant that would really be served here."""
    return hardware.mlx_variant_factor(capabilities, _effective_mlx_repo(capabilities, machine))


def _expected_bytes(adapter_id: str) -> int | None:
    try:
        approx = get_adapter(adapter_id).capabilities.approx_size_gb
    except (ValueError, AttributeError):
        return None
    return int(approx * 1024**3) if approx else None


def vram_warning(
    adapter,
    size_bytes: int | None = None,
    gpus: list[dict] | None = None,
) -> str | None:
    """Soft warning about the checkpoint's size vs. the free VRAM detected.

    It is not a blocking preflight like `services/vram.py` for training: here the user can serve
    locally whatever model they choose (including a custom model of unknown size), exactly like
    LM Studio's 'might not fit' — an informative warning, never a block. It uses the real size
    on disk when already downloaded (more accurate), otherwise the estimate the adapter
    declares.
    """
    size_gb = (size_bytes / (1024**3)) if size_bytes else adapter.capabilities.approx_size_gb
    if not size_gb:
        return None
    if gpus is None:
        try:
            from . import trainer_metrics

            gpus = trainer_metrics.gpu_snapshot()
        except Exception:  # noqa: BLE001
            gpus = []
    if not gpus:
        return None
    # Capacity of the card, not memory free now: starting a model always stops the one in
    # service, so the free memory of the moment would say "it does not fit" for a model that
    # would fit perfectly well on its own.
    total_mib = max(g["memory_total"] for g in gpus)
    # Estimation margin: weights + KV cache/activations, not an exact limit (see
    # `services/vram.py` for the precise estimate used in training).
    needed_mib = size_gb * 1024 * 1.35
    if needed_mib <= total_mib:
        return None
    # A single source of truth on "does it fit or not": the same function that decides how many
    # GiB to move to RAM at serving time. Duplicating a separate threshold here would only
    # guarantee that sooner or later the two diverge.
    from . import serve_manager

    if serve_manager.cpu_offload_gib(size_bytes or int(size_gb * 1024**3)) > 0:
        # The weights alone eat the budget. It is no longer a block: since the version with
        # automatic `--cpu-offload-gb` (see `serve_manager.cpu_offload_gib`) the model starts
        # anyway, keeping the excess in RAM. The cost is PCIe bandwidth, measured ~10x slower
        # than a resident model (DeepSeek-OCR-2 16.7 tok/s against MonkeyOCRv2's 152.6). It must be said, not hidden — but said as a cost, not as an
        # impediment.
        return (
            f"the checkpoint weighs about {size_gb:.1f} GB and the GPU has {total_mib / 1024:.1f}: "
            "the weights do not all fit. It will be served by moving the excess to RAM, so it "
            "starts but is about 10 times slower than a model that fits entirely in VRAM. To work "
            "at full speed use it on a remote GPU (Cloud)."
        )
    return (
        f"the checkpoint weighs about {size_gb:.1f} GB, the GPU has {total_mib / 1024:.1f}: tight "
        "margin for the context. You can try it anyway; if it runs out of memory, lower "
        "max-model-len (the KV cache per request) — not gpu-memory-utilization, which would shrink "
        "the available budget further."
    )


def _docker_gpu_blocker() -> str | None:
    from . import serve_manager

    return serve_manager.docker_gpu_blocker()


def list_models() -> list[dict]:
    # GPU telemetry can wait for nvidia-smi up to 8 seconds. The registry contains several
    # adapters, but there is only one machine: one measurement per response is enough for all
    # and prevents a delay multiplied by every row.
    try:
        from . import trainer_metrics

        gpus = trainer_metrics.gpu_snapshot()
    except Exception:  # noqa: BLE001
        gpus = []
    # A single snapshot of the machine for all the models: every row's local plan reuses it
    # instead of reading nvidia-smi and the runtimes again.
    local_machine = hardware.summary()
    items = []
    for cap in list_adapters():
        adapter = get_adapter(cap["adapter_id"])
        custom_checkpoint = False
        if cap["adapter_id"].startswith("custom-"):
            from . import custom_models

            custom_checkpoint = bool(
                (custom_models.get(cap["adapter_id"]) or {}).get("source_run_id")
            )
        ensure_runtime_async(cap["adapter_id"])
        modes = supported_prefill_modes(adapter)
        try:
            local_serve_ready = adapter.serve_command("", 8888) is not None
        except (NotImplementedError, TypeError):
            local_serve_ready = False
        state = install_state(cap["adapter_id"])
        items.append(
            {
                **cap,
                **state,
                **modes,
                "export_ready": supports_export(adapter),
                "local_serve_ready": local_serve_ready,
                "cloud_serve_ready": cap["adapter_id"] in _CLOUD_TEMPLATES,
                "cloud_template": _CLOUD_TEMPLATES.get(cap["adapter_id"]),
                "vast_serve_ready": _vast_serve_ready(cap["adapter_id"]),
                "downloadable": bool(cap.get("hf_repo")) and not custom_checkpoint,
                "checkpoint_detached": custom_checkpoint and not state.get("installed"),
                "download_only": (
                    bool(cap.get("hf_repo"))
                    and not local_serve_ready
                    and cap["adapter_id"] not in _CLOUD_TEMPLATES
                    and not modes["supports_native"]
                ),
                # Nothing on this host can run it, whatever the destination: the UI
                # greys it out with the reason instead of letting every page fail.
                "host_blocker": host_blocker(cap["adapter_id"]),
                # Parses consecutive pages in one request, with cross-page context: the
                # recognition form offers "read as one document" only for these.
                "document_parsing": bool(getattr(adapter, "document_parsing", False)),
                "vram_warning": vram_warning(adapter, state.get("size_bytes") or None, gpus),
                "draft_repo": cap.get("draft_hf_repo") or None,
                "draft_installed": bool(cap.get("draft_hf_repo"))
                and draft_installed(cap["adapter_id"]),
                "draft_unusable": draft_unusable_reason(cap["adapter_id"])
                if cap.get("draft_hf_repo")
                else None,
                # An adapter served through Docker depends on system prerequisites we cannot
                # install: declaring them before the click is better than an `exit code 125`
                # afterwards. Only when it would really be served through Docker here: on Apple
                # Silicon a model with an MLX path does not touch Docker, and
                # "docker_missing" was scary for no reason.
                "local_serve_blocker": (
                    _docker_gpu_blocker()
                    if cap.get("serve_backend") == "docker-vllm-openai"
                    and hardware.pick_serve_runtime(adapter.capabilities, local_machine)
                    != hardware.RUNTIME_MLX
                    else None
                ),
                # Where this model *really* runs on this machine, with the cause written when it
                # does not. It is the answer to "can I use it locally?": the UI must not deduce it
                # from the OS or from the mere fact that a serving command exists. Public score that
                # orders the catalog, with where it comes from.
                "benchmark": public_benchmark(cap["adapter_id"]),
                "local": {
                    **hardware.plan_local(
                        cap.get("local_runtimes") or (),
                        machine=local_machine,
                        approx_size_gb=cap.get("approx_size_gb"),
                        mlx_weight_factor=_mlx_factor(adapter.capabilities, local_machine),
                    ),
                    # Effective MLX variant: the one saved in Settings, otherwise the largest that
                    # fits this machine (e.g. bf16 vs 8-bit).
                    "mlx_repo": _effective_mlx_repo(adapter.capabilities, local_machine),
                    "mlx_repo_choices": [
                        {
                            "variant": variant,
                            "repo": repo,
                            "fits": hardware.mlx_variant_fits(
                                adapter.capabilities, repo, local_machine
                            ),
                        }
                        for variant, repo in (cap.get("local_mlx_repo_choices") or ())
                    ],
                    "mlx_repetition_penalty": cap.get("local_mlx_repetition_penalty"),
                },
            }
        )
    return items


def _replace_with_backup(staging: Path, dest: Path, on_installed: Callable[[], None]) -> None:
    """Atomically swap `staging` into `dest`, restoring the previous directory on error."""
    backup: Path | None = None
    installed = False
    if dest.exists():
        backup = dest.with_name(f"{dest.name}.backup-{uuid.uuid4().hex}")
        dest.rename(backup)
    try:
        staging.rename(dest)
        installed = True
        on_installed()
    except Exception:
        if installed and dest.exists():
            shutil.rmtree(dest, ignore_errors=True)
        if backup is not None and backup.exists():
            backup.rename(dest)
        raise
    if backup is not None and backup.exists():
        shutil.rmtree(backup, ignore_errors=True)


def import_local(adapter_id: str, source: str | Path, *, force: bool = False) -> dict:
    """Install a checkpoint from a directory, for machines that cannot download one.

    An air-gapped host never reaches Hugging Face: the checkpoint arrives on a disk (or
    through an internal mirror) and has to become exactly what a finished download
    leaves behind — the files under `<data>/models/<adapter>` and a state that the
    registry reads as installed. Nothing else in the application knows the difference.

    The copy is staged next to the destination and swapped in via backup/rollback, so an
    interrupted import or state write preserves any previously installed checkpoint.
    """
    from . import model_archive

    adapter = get_adapter(adapter_id)  # unknown id raises ValueError before touching the disk
    src = Path(source).expanduser().resolve()
    if not src.is_dir():
        raise ValueError(f"not a directory: {src}")
    checkpoint_kind = model_archive.validate_checkpoint_dir(
        src,
        install_files=adapter.capabilities.install_files,
        adapter_id=adapter_id,
    )
    if checkpoint_kind == "lora" and not adapter_id.startswith("custom-"):
        raise ValueError(f"{src} contains a LoRA adapter; import it as a custom model instead")
    dest = models_dir(adapter_id)
    if dest.exists() and any(dest.iterdir()) and not force:
        raise ValueError(f"{dest} already contains files: pass --force to replace them")

    staging = dest.with_name(f"{dest.name}.importing")
    if staging.exists():
        shutil.rmtree(staging)
    staging.parent.mkdir(parents=True, exist_ok=True)
    try:
        shutil.copytree(src, staging)
        _replace_with_backup(
            staging,
            dest,
            lambda: _write_state(
                adapter_id,
                installed=True,
                downloading=False,
                imported_from=str(src),
                imported_at=_now(),
                size_bytes=_dir_size(dest),
            ),
        )
    except Exception:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    return install_state(adapter_id)


def import_model_source(
    *,
    archive_path: Path | None = None,
    archive_filename: str | None = None,
    source_path: str | Path | None = None,
    adapter_id: str | None = None,
    display_name: str | None = None,
    base_adapter_id: str | None = None,
    served_model_name: str | None = None,
    trust_remote_code: bool | None = None,
    max_model_len: int | None = None,
    gpu_memory_utilization: float | None = None,
    extra_args: str | None = None,
    force: bool = False,
) -> dict:
    """Import a model from an uploaded `.zip`/`.tar.gz` archive or a local server directory.

    Stages files into a sibling `.importing` folder under `MODELS_DIR`, validates checkpoint
    structure and optional `tabularium-model.json` metadata, and atomically installs either
    into an existing `adapter_id` or a newly registered `custom-*` model.
    """
    from . import custom_models, model_archive

    if archive_path is None and not str(source_path or "").strip():
        raise ValueError("provide either an archive file or a local server folder path")
    if archive_path is not None and str(source_path or "").strip():
        raise ValueError("provide either an archive file or a local server folder path, not both")

    target_id = str(adapter_id or "").strip() or None
    target_adapter = get_adapter(target_id) if target_id else None

    explicit_base = str(base_adapter_id or "").strip() or None
    if explicit_base:
        # Validate explicit user choice before doing heavy extraction/copying.
        get_adapter(explicit_base)

    config.MODELS_DIR.mkdir(parents=True, exist_ok=True)
    staging = config.MODELS_DIR / f".import-{uuid.uuid4().hex}.importing"
    moved_to_dest: Path | None = None
    try:
        if archive_path is not None:
            model_archive.extract_archive_safely(
                archive_path,
                staging,
                filename=archive_filename,
            )
            imported_from = archive_filename or archive_path.name
        else:
            src = Path(str(source_path)).expanduser().resolve()
            if src.is_file():
                model_archive.extract_archive_safely(src, staging, filename=src.name)
            elif src.is_dir():
                shutil.copytree(src, staging)
            else:
                raise ValueError(f"path not found: {src}")
            imported_from = str(src)

        install_files = target_adapter.capabilities.install_files if target_adapter else ()
        checkpoint_kind = model_archive.validate_checkpoint_dir(
            staging,
            install_files=install_files,
            adapter_id=target_id,
        )
        manifest = model_archive.read_manifest(staging)

        if target_id is not None:
            if checkpoint_kind == "lora" and not target_id.startswith("custom-"):
                raise ValueError(
                    "a LoRA adapter cannot replace a built-in model; import it as a custom model"
                )
            dest = models_dir(target_id)
            if dest.exists() and any(dest.iterdir()) and not force:
                raise ValueError(f"{dest} already contains files: pass force=true to replace them")
            _replace_with_backup(
                staging,
                dest,
                lambda: _write_state(
                    target_id,
                    installed=True,
                    downloading=False,
                    imported_from=imported_from,
                    imported_at=_now(),
                    size_bytes=_dir_size(dest),
                ),
            )
            return {
                "adapter_id": target_id,
                "state": install_state(target_id),
            }

        # Creating a new custom-* model from local archive or directory.
        manifest_base = str(manifest.get("base_adapter_id") or "").strip() or None
        resolved_base = explicit_base
        if resolved_base is None and manifest_base:
            try:
                get_adapter(manifest_base)
                resolved_base = manifest_base
            except ValueError:
                resolved_base = None

        if checkpoint_kind == "lora" and not resolved_base:
            raise ValueError("a LoRA checkpoint requires a recognised base_adapter_id")

        fallback_name = (
            Path(archive_filename or imported_from)
            .name.removesuffix(".tar.gz")
            .removesuffix(".tgz")
            .removesuffix(".zip")
        )
        resolved_display = (
            str(display_name or "").strip()
            or str(manifest.get("display_name") or "").strip()
            or fallback_name
            or "Local model"
        )
        resolved_served = (
            str(served_model_name or "").strip()
            or str(manifest.get("served_model_name") or "").strip()
            or None
        )
        resolved_max_len = (
            max_model_len if max_model_len is not None else manifest.get("max_model_len")
        )
        resolved_gpu_util = (
            gpu_memory_utilization
            if gpu_memory_utilization is not None
            else manifest.get("gpu_memory_utilization")
        )
        source_train_type = (
            "lora"
            if checkpoint_kind == "lora"
            else str(manifest.get("source_train_type") or "full").strip().lower() or "full"
        )

        new_id = custom_models.allocate_id(resolved_display)
        dest = config.MODELS_DIR / new_id
        staging.rename(dest)
        moved_to_dest = dest

        row = custom_models.create_local(
            {
                "display_name": resolved_display,
                "base_adapter_id": resolved_base,
                "hf_repo": str(manifest.get("hf_repo") or "").strip(),
                "hf_revision": str(manifest.get("hf_revision") or "").strip() or None,
                "served_model_name": resolved_served,
                # Never from the manifest: whoever made the archive would choose to run its code
                # or change the server's command line. Only the administrator's request counts.
                "trust_remote_code": bool(trust_remote_code),
                "max_model_len": resolved_max_len,
                "gpu_memory_utilization": resolved_gpu_util,
                "extra_args": extra_args or "",
                "source_path": str(dest),
                "source_train_type": source_train_type,
            },
            adapter_id=new_id,
        )
        _write_state(
            row["id"],
            installed=True,
            downloading=False,
            imported_from=imported_from,
            imported_at=_now(),
            size_bytes=_dir_size(dest),
        )
        return {
            "adapter_id": row["id"],
            "model": row,
            "state": install_state(row["id"]),
        }
    except Exception:
        shutil.rmtree(staging, ignore_errors=True)
        if moved_to_dest is not None and target_id is None:
            shutil.rmtree(moved_to_dest, ignore_errors=True)
        raise


def export_model_archive(adapter_id: str):
    """Prepare a streaming `.tar.gz` export for an installed model."""
    from . import custom_models, model_archive

    adapter = get_adapter(adapter_id)
    weights_dir = model_path(adapter_id)
    if not weights_dir.is_dir() or not is_installed(adapter_id):
        raise FileNotFoundError(f"model '{adapter_id}' is not installed locally")

    row = custom_models.get(adapter_id) if adapter_id.startswith("custom-") else None
    manifest = model_archive.build_manifest(
        adapter_id=adapter_id,
        display_name=row["display_name"] if row else adapter.capabilities.display_name,
        base_adapter_id=(row.get("base_adapter_id") if row else None)
        or (None if adapter_id.startswith("custom-") else adapter_id),
        hf_repo=(row.get("hf_repo") if row else None) or adapter.capabilities.hf_repo,
        hf_revision=(row.get("hf_revision") if row else None) or adapter.capabilities.hf_revision,
        served_model_name=(row.get("served_model_name") if row else None)
        or adapter.capabilities.served_model_name,
        trust_remote_code=bool(row.get("trust_remote_code")) if row else False,
        max_model_len=(row.get("max_model_len") if row else None)
        or adapter.capabilities.max_model_len,
        gpu_memory_utilization=row.get("gpu_memory_utilization") if row else None,
        extra_args=str(row.get("extra_args") or "") if row else "",
        source_train_type=str(row.get("source_train_type") or "full") if row else "full",
        source_run_id=row.get("source_run_id") if row else None,
    )
    filename = model_archive.safe_archive_filename(adapter_id)
    return filename, model_archive.stream_checkpoint_archive(weights_dir, manifest)


def start_download(adapter_id: str) -> dict:
    adapter = get_adapter(adapter_id)
    if adapter_id.startswith("custom-"):
        from . import custom_models

        row = custom_models.get(adapter_id)
        if row and row.get("source_run_id"):
            raise ValueError(
                "a fine-tuned checkpoint is registered again from its run, not downloaded as a base model"
            )
    repo = adapter.capabilities.hf_repo
    if not repo:
        raise ValueError(f"adapter '{adapter_id}' has no Hugging Face repo configured")

    existing = _ACTIVE.get(adapter_id)
    if existing is not None and existing["proc"].poll() is None:
        return install_state(adapter_id)  # download already in progress, idempotent

    target = models_dir(adapter_id)
    expected = _expected_bytes(adapter_id)
    if expected:
        existing_bytes = _dir_size(target)
        free_bytes = shutil.disk_usage(target.parent).free
        # snapshot_download can temporarily have both the partial file and the final one; we
        # reserve 512 MiB for this double use and so as not to take the partition to 100% during
        # a download.
        reserve = 512 * 1024**2
        required = max(0, expected - existing_bytes) + reserve
        if free_bytes < required:
            raise ValueError(
                f"not enough disk space for '{adapter_id}': about {required / 1024**3:.1f} GB free "
                f"needed, {free_bytes / 1024**3:.1f} GB available"
            )
    target.mkdir(parents=True, exist_ok=True)
    log_file = _log_file(adapter_id)
    revision = adapter.capabilities.hf_revision or ""

    _write_state(adapter_id, state="downloading", error=None, updated_at=_now())
    proc = subprocess.Popen(
        [sys.executable, "-u", "-c", _DOWNLOAD_SCRIPT, repo, revision, str(target)],
        stdout=log_file.open("wb"),
        stderr=subprocess.STDOUT,
    )
    _ACTIVE[adapter_id] = {"proc": proc, "log_file": log_file}
    threading.Thread(target=_monitor, args=(adapter_id,), daemon=True).start()
    return install_state(adapter_id)


def _monitor(adapter_id: str) -> None:
    handle = _ACTIVE.get(adapter_id)
    if not handle:
        return
    code = handle["proc"].wait()
    if code == 0:
        # Recorded only now: until the download ends, the folder may hold the files of
        # the repository this adapter used before.
        _write_state(adapter_id, hf_repo=get_adapter(adapter_id).capabilities.hf_repo)
    ok = code == 0 and is_installed(adapter_id)
    _write_state(
        adapter_id,
        state="installed" if ok else "failed",
        error=None if ok else f"download ended with exit code {code}",
        updated_at=_now(),
    )
    if ok and _needs_paddle_runtime(adapter_id):
        try:
            _write_state(adapter_id, state="runtime_installing", error=None)
            paddle_runtime.ensure_ready()
            _write_state(adapter_id, state="installed", error=None)
        except Exception as exc:  # noqa: BLE001
            _write_state(adapter_id, state="runtime_failed", error=str(exc))
    _ACTIVE.pop(adapter_id, None)


def download_log_tail(adapter_id: str, n: int = 4000) -> str:
    return _runtime_venv.read_log_tail(_log_file(adapter_id), n)


def cancel_download(adapter_id: str) -> dict:
    get_adapter(adapter_id)
    handle = _ACTIVE.get(adapter_id)
    if handle and handle["proc"].poll() is None:
        handle["proc"].terminate()
        try:
            handle["proc"].wait(timeout=10)
        except subprocess.TimeoutExpired:
            handle["proc"].kill()
    _ACTIVE.pop(adapter_id, None)
    _write_state(adapter_id, state="cancelled", updated_at=_now())
    return install_state(adapter_id)


def delete_model(adapter_id: str) -> dict:
    get_adapter(adapter_id)
    if _ACTIVE.get(adapter_id) and _ACTIVE[adapter_id]["proc"].poll() is None:
        raise ValueError("download in progress: stop it before deleting")
    d = models_dir(adapter_id)
    if d.exists():
        shutil.rmtree(d)
    if adapter_id.startswith("custom-"):
        # A checkpoint produced by training lives in the run and must not be lost when the model
        # is removed from the Registry: only the reference serving uses is deleted, so it can be
        # registered again.
        from . import custom_models

        row = custom_models.get(adapter_id)
        if row and row.get("source_path"):
            from ..adapters import models as modelstore

            modelstore.clear_source_path(adapter_id)
    # The draft follows the checkpoint: leaving it behind would also keep alive the `.unusable`
    # marker, which must be resettable by downloading again.
    draft = draft_dir(adapter_id)
    if draft.exists():
        shutil.rmtree(draft)
    return install_state(adapter_id)
