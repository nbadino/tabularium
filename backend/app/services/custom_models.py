"""Models freely added by the user: any Hugging Face repo, not one of the adapters with a
verified OCR protocol in `model_adapters.py`.

Same principle as LM Studio: anyone can type a repo and try it. No block by size — only a
warning (see `model_registry.vram_warning`) when the checkpoint risks not fitting in the
detected GPU. Local download and serving reuse the existing `model_registry`/`serve_manager`:
the only difference is that the adapter is not one of the fixed singletons in `_ADAPTERS`,
but built on the fly from this table (see `model_adapters.get_adapter`).
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import uuid
from pathlib import Path

from .. import config
from ..adapters import custom_models as modelstore
from ..db import connect

_ID_PREFIX = "custom-"


def _is_python_console_script(path: str | Path) -> bool:
    """A pip command is a script with a shebang; `swift` on macOS is a binary.

    Without this check `shutil.which("swift")` finds Apple's compiler and the LoRA merge tries
    to run `swift export`, failing with an error that has nothing to do with ms-swift.
    """
    try:
        with Path(path).open("rb") as stream:
            return stream.read(2) == b"#!"
    except OSError:
        return False


def _toolchain_cli(directory: str, command: str) -> str | None:
    """The toolchain's command: first the checkout's `.venv`, then the PATH."""
    if directory:
        candidate = Path(directory) / ".venv" / "bin" / command
        if candidate.exists():
            return str(candidate)
    found = shutil.which(command)
    if found and command == "swift" and not _is_python_console_script(found):
        return None
    return found


def toolchain_status(recipe) -> dict:
    """Where to find the merge command *on this machine*.

    The LoRA merge is not a backend operation: it is the toolchain's official command and must
    exist where the dashboard runs. This probe lets the UI say so before offering a button that
    would fail.
    """
    toolchain = str(getattr(recipe, "toolchain", "ms-swift") or "ms-swift")
    if toolchain == "llama-factory":
        cli = _toolchain_cli(config.LLAMAFACTORY_DIR, "llamafactory-cli")
        return {
            "toolchain": toolchain,
            "available": bool(cli),
            "command": "llamafactory-cli",
            "hint": ""
            if cli
            else (
                "LLaMA-Factory is not installed here: set TABULARIUM_LLAMAFACTORY_DIR to the "
                "checkout used for training."
            ),
        }
    if toolchain == "paddleformers":
        cli = _toolchain_cli(config.PADDLEFORMERS_DIR, "paddleformers-cli")
        return {
            "toolchain": toolchain,
            "available": bool(cli),
            "command": "paddleformers-cli",
            "hint": ""
            if cli
            else (
                "PaddleFormers is not installed here: set TABULARIUM_PADDLEFORMERS_DIR to the "
                "checkout used for training."
            ),
        }
    python = str(config.TRAIN_PYTHON or "").strip()
    candidate = Path(python).with_name("swift") if python else None
    cli = (
        str(candidate)
        if candidate and candidate.exists() and _is_python_console_script(candidate)
        else _toolchain_cli("", "swift")
    )
    return {
        "toolchain": toolchain,
        "available": bool(cli),
        "command": "swift",
        "hint": ""
        if cli
        else (
            "ms-swift is not installed here: install the model's environment or run the merge on "
            "the remote GPU."
        ),
    }


def _has_weights(directory: Path) -> bool:
    return (directory / "config.json").exists() and any(
        path.is_file() for pattern in ("*.safetensors", "*.bin") for path in directory.glob(pattern)
    )


def _merged_checkpoint(
    adapter_path: Path, recipe, cfg: dict, *, log_file: Path | None = None
) -> Path:
    """Merge a LoRA adapter into an HF checkpoint that vLLM can serve.

    Every toolchain has its *own* merge command: `swift export` cannot read a LLaMA-Factory
    adapter and `llamafactory-cli export` cannot read an ms-swift one. Using the wrong command
    produces an obscure error when the model is served, so the merge is per recipe.
    """
    output = adapter_path.parent.parent / f"{adapter_path.name}-merged"
    if _has_weights(output):
        return output
    from . import train_recipes

    toolchain = getattr(recipe, "toolchain", "ms-swift")
    base_model = train_recipes.run_base_model(cfg, recipe)

    if toolchain == "llama-factory":
        cli = _toolchain_cli(config.LLAMAFACTORY_DIR, "llamafactory-cli")
        if not cli:
            raise ValueError(
                "llamafactory-cli not available: set TABULARIUM_LLAMAFACTORY_DIR to the checkout "
                "used for training, to merge the adapter"
            )
        output.mkdir(parents=True, exist_ok=True)
        command = [
            cli,
            "export",
            "--model_name_or_path",
            base_model,
            "--adapter_name_or_path",
            str(adapter_path),
            "--template",
            getattr(recipe, "llamafactory_template", "") or "glm_ocr",
            "--export_dir",
            str(output),
            "--trust_remote_code",
            "true",
        ]
        cwd = config.LLAMAFACTORY_DIR or None
    elif toolchain == "paddleformers":
        # The export config is a path relative to the checkout: without the folder the command
        # cannot work.
        if not config.PADDLEFORMERS_DIR:
            raise ValueError(
                "TABULARIUM_PADDLEFORMERS_DIR not set: the PaddleFormers checkout used for "
                "training is needed to merge the adapter"
            )
        cli = _toolchain_cli(config.PADDLEFORMERS_DIR, "paddleformers-cli")
        if not cli:
            raise ValueError(
                "paddleformers-cli not available: install PaddleFormers in the checkout "
                "TABULARIUM_PADDLEFORMERS_DIR points to"
            )
        export_config = getattr(recipe, "paddleformers_export", "") or ""
        if not export_config:
            raise ValueError("PaddleFormers recipe without an official export config")
        # The official export reads the checkpoint from `output_dir`: we pass the folder that
        # contains `checkpoint-N`, and the merged result ends up in `<output_dir>/export`.
        merged_root = adapter_path.parent
        command = [
            cli,
            "export",
            export_config,
            f"model_name_or_path={base_model}",
            f"output_dir={merged_root}",
        ]
        output = merged_root / "export"
        cwd = config.PADDLEFORMERS_DIR or None
    else:
        swift = _toolchain_cli("", "swift")
        if not swift:
            python = str(config.TRAIN_PYTHON or "").strip()
            candidate = Path(python).with_name("swift") if python else None
            swift = (
                str(candidate)
                if candidate and candidate.exists() and _is_python_console_script(candidate)
                else None
            )
        if not swift:
            raise ValueError("swift not available: cannot merge the LoRA checkpoint")
        output.mkdir(parents=True, exist_ok=True)
        command = [
            swift,
            "export",
            "--adapters",
            str(adapter_path),
            "--merge_lora",
            "true",
            "--output_dir",
            str(output),
        ]
        cwd = None

    detail = ""
    if log_file is not None:
        log_file.parent.mkdir(parents=True, exist_ok=True)
        with log_file.open("ab") as stream:
            stream.write(f">> local merge ({toolchain}) with the official command\n".encode())
            stream.flush()
            result = subprocess.run(
                command,
                stdout=stream,
                stderr=subprocess.STDOUT,
                text=True,
                timeout=3600,
                check=False,
                cwd=cwd,
            )
        try:
            detail = log_file.read_text(encoding="utf-8", errors="replace").strip()[-600:]
        except OSError:
            detail = ""
    else:
        result = subprocess.run(
            command, capture_output=True, text=True, timeout=3600, check=False, cwd=cwd
        )
        detail = (result.stderr or result.stdout).strip()[-600:]
    if result.returncode != 0 or not _has_weights(output):
        raise ValueError(f"LoRA merge failed ({toolchain}){': ' + detail if detail else ''}")
    return output


def _slug(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return slug[:40] or "model"


def _unique_id(conn, base_slug: str) -> str:
    candidate = f"{_ID_PREFIX}{base_slug}"
    if not modelstore.exists(candidate, conn):
        return candidate
    # Collision (same repo/name added twice): a short suffix is enough, a readable counter is
    # not needed.
    return f"{candidate}-{uuid.uuid4().hex[:6]}"


def _out(row) -> dict:
    d = dict(row)
    d["trust_remote_code"] = bool(d["trust_remote_code"])
    return d


def register_training_checkpoint(
    project_id: int,
    run_id: str,
    *,
    merged_path: Path | str | None = None,
    registered_type: str | None = None,
    log_file: Path | None = None,
) -> dict:
    """Register the last checkpoint of a finished run as a local model.

    The checkpoint stays in the run's folder: it is not duplicated and its provenance stays
    traceable. The base adapter keeps prompts and export format; only the path of the served
    weights changes.
    """
    run_id = str(run_id or "").strip()
    if not run_id or Path(run_id).name != run_id or run_id in {".", ".."}:
        raise ValueError("invalid training run")
    run_dir = (config.DATA_DIR / str(int(project_id)) / "runs" / run_id).resolve()
    runs_root = (config.DATA_DIR / str(int(project_id)) / "runs").resolve()
    if run_dir.parent != runs_root or not run_dir.is_dir():
        raise ValueError("training run not found")
    try:
        meta = json.loads((run_dir / "run.json").read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ValueError("run metadata not readable") from exc
    if meta.get("state") != "finished":
        raise ValueError("the checkpoint is available only for a run that finished successfully")
    cfg = meta.get("config") or {}
    base_id = str(cfg.get("adapter_id") or "").strip()
    if not base_id:
        raise ValueError("the run does not declare the base model's adapter")
    from .model_adapters import get_adapter

    try:
        base = get_adapter(base_id)
    except ValueError as exc:
        raise ValueError("the run's base adapter is not recognised") from exc
    checkpoint_root = (run_dir / "checkpoints").resolve()
    # LLaMA-Factory and PaddleFormers write the checkpoints in a subfolder
    # (`<output_dir>/<run>`), ms-swift with `--no_add_version` directly: the search is recursive
    # because the toolchain decides the structure.
    candidates = (
        [
            path
            for path in checkpoint_root.rglob("checkpoint-*")
            if path.is_dir()
            and (
                (path / "adapter_config.json").exists()
                and any(
                    path.glob(pattern)
                    for pattern in ("adapter_model*.safetensors", "adapter_model*.bin")
                )
                or (path / "config.json").exists()
                and any(path.glob(pattern) for pattern in ("*.safetensors", "*.bin"))
            )
        ]
        if checkpoint_root.is_dir()
        else []
    )
    if not candidates:
        raise ValueError("the run does not contain a complete checkpoint")
    checkpoint = max(
        candidates,
        key=lambda path: (
            int(path.name.split("-", 1)[1]) if path.name.split("-", 1)[1].isdigit() else -1
        ),
    )
    train_type = str(cfg.get("train_type") or "lora").strip().lower()
    source_path = checkpoint
    effective_type = train_type
    if train_type == "lora":
        from . import train_recipes

        recipe = train_recipes.get_recipe(base_id)
        if recipe is not None and not recipe.merge_supported:
            raise ValueError(
                f"the {recipe.toolchain} recipe documents no LoRA merge: a full-SFT checkpoint is "
                "needed"
            )
        if merged_path is not None:
            # The merge was already done elsewhere (typically on the remote GPU, where toolchain
            # and base weights live) and downloaded: here it is only registered, without running
            # the export command again.
            candidate = Path(merged_path).expanduser().resolve()
            if not _has_weights(candidate):
                raise ValueError(
                    "invalid merged checkpoint: the weights or config.json are missing"
                )
            source_path = candidate
        else:
            source_path = _merged_checkpoint(checkpoint, recipe, cfg, log_file=log_file)
        # After the merge the registered file is a complete model: serving must not try to apply
        # the adapter again.
        effective_type = "full"
    if registered_type:
        effective_type = registered_type
    with connect() as conn:
        existing = modelstore.by_source_run(run_id, conn)
        if existing:
            return _out(existing)
        adapter_id = _unique_id(conn, _slug(f"{base.capabilities.display_name}-{run_id}"))
        display_name = f"{base.capabilities.display_name} · fine-tuned {run_id}"
        served_name = f"tabularium-{_slug(base_id)}-{_slug(run_id)}"
        modelstore.insert(
            {
                "id": adapter_id,
                "display_name": display_name,
                "hf_repo": base.capabilities.hf_repo or base_id,
                "hf_revision": base.capabilities.hf_revision,
                "served_model_name": served_name,
                "trust_remote_code": 0,
                "max_model_len": base.capabilities.max_model_len,
                "gpu_memory_utilization": None,
                "extra_args": "",
                "source_path": str(source_path),
                "base_adapter_id": base_id,
                "source_run_id": run_id,
                "source_train_type": effective_type,
            },
            merged=True,
            conn=conn,
        )
        row = modelstore.get(adapter_id, conn)
    return _out(row)


def list_all() -> list[dict]:
    # `model_adapters.list_adapters()` calls this function also from contexts that never
    # initialised the DB (e.g. pure tests on the adapters): a DB not migrated yet means "no
    # custom models", not an error (same principle as `model_registry.install_state`).
    try:
        return [_out(row) for row in modelstore.list_all()]
    except Exception:  # noqa: BLE001
        return []


def get(adapter_id: str) -> dict | None:
    if not adapter_id.startswith(_ID_PREFIX):
        return None
    try:
        row = modelstore.get(adapter_id)
    except Exception:  # noqa: BLE001
        return None
    return _out(row) if row else None


def _validate_serving_params(payload: dict) -> tuple[int | None, float | None]:
    try:
        max_model_len = int(payload.get("max_model_len") or 0) or None
        gpu_memory_utilization = float(payload.get("gpu_memory_utilization") or 0) or None
    except (TypeError, ValueError) as exc:
        raise ValueError("max_model_len and gpu_memory_utilization must be numbers") from exc
    if max_model_len is not None and max_model_len < 1:
        raise ValueError("max_model_len must be positive")
    if gpu_memory_utilization is not None and not 0 < gpu_memory_utilization <= 1:
        raise ValueError("gpu_memory_utilization must be between 0 and 1")
    return max_model_len, gpu_memory_utilization


def allocate_id(name: str) -> str:
    """Reserve a unique `custom-*` adapter identifier derived from `name`."""
    with connect() as conn:
        return _unique_id(conn, _slug(name))


def create(payload: dict) -> dict:
    hf_repo = str(payload.get("hf_repo") or "").strip()
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", hf_repo):
        raise ValueError("hf_repo must be a Hugging Face repo in the form 'org/name'")
    display_name = str(payload.get("display_name") or hf_repo).strip()
    served_model_name = str(payload.get("served_model_name") or hf_repo.split("/")[-1]).strip()
    max_model_len, gpu_memory_utilization = _validate_serving_params(payload)
    with connect() as conn:
        adapter_id = _unique_id(conn, _slug(display_name or hf_repo))
        modelstore.insert(
            {
                "id": adapter_id,
                "display_name": display_name,
                "hf_repo": hf_repo,
                "hf_revision": str(payload.get("hf_revision") or "").strip() or None,
                "served_model_name": served_model_name,
                "trust_remote_code": 1 if payload.get("trust_remote_code") else 0,
                "max_model_len": max_model_len,
                "gpu_memory_utilization": gpu_memory_utilization,
                "extra_args": str(payload.get("extra_args") or "").strip(),
            },
            conn=conn,
        )
        row = modelstore.get(adapter_id, conn)
    return _out(row)


def create_local(payload: dict, *, adapter_id: str | None = None) -> dict:
    """Register a locally imported checkpoint without requiring a Hugging Face repo slug."""
    base_adapter_id = str(payload.get("base_adapter_id") or "").strip() or None
    base = None
    if base_adapter_id:
        from .model_adapters import get_adapter

        try:
            base = get_adapter(base_adapter_id)
        except ValueError as exc:
            raise ValueError(f"unknown base adapter: {base_adapter_id}") from exc
    display_name = str(payload.get("display_name") or "").strip()
    if not display_name:
        display_name = (
            f"{base.capabilities.display_name} · local"
            if base is not None
            else (adapter_id or "Local model")
        )
    hf_repo = str(payload.get("hf_repo") or "").strip()
    if not hf_repo and base is not None:
        hf_repo = base.capabilities.hf_repo or ""
    served_model_name = (
        str(payload.get("served_model_name") or "").strip() or f"tabularium-{_slug(display_name)}"
    )
    max_model_len, gpu_memory_utilization = _validate_serving_params(payload)
    if max_model_len is None and base is not None:
        max_model_len = base.capabilities.max_model_len
    source_path = str(payload.get("source_path") or "").strip() or None
    source_train_type = str(payload.get("source_train_type") or "full").strip().lower() or "full"
    source_run_id = str(payload.get("source_run_id") or "").strip() or None

    with connect() as conn:
        resolved_id = (
            adapter_id
            if adapter_id and not modelstore.exists(adapter_id, conn)
            else _unique_id(conn, _slug(display_name))
        )
        modelstore.insert(
            {
                "id": resolved_id,
                "display_name": display_name,
                "hf_repo": hf_repo,
                "hf_revision": str(payload.get("hf_revision") or "").strip() or None,
                "served_model_name": served_model_name,
                "trust_remote_code": 1 if payload.get("trust_remote_code") else 0,
                "max_model_len": max_model_len,
                "gpu_memory_utilization": gpu_memory_utilization,
                "extra_args": str(payload.get("extra_args") or "").strip(),
                "source_path": source_path,
                "base_adapter_id": base_adapter_id,
                "source_run_id": source_run_id,
                "source_train_type": source_train_type,
            },
            merged=True,
            conn=conn,
        )
        row = modelstore.get(resolved_id, conn)
    return _out(row)


def delete(adapter_id: str) -> None:
    row = get(adapter_id)
    if row is None:
        raise ValueError(f"unknown custom model: {adapter_id}")
    weights_dir = config.MODELS_DIR / adapter_id
    if weights_dir.exists():
        shutil.rmtree(weights_dir)
    modelstore.delete(adapter_id)
