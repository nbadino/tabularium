"""MLX environment managed automatically by Tabularium.

On Apple Silicon vLLM does not run (it is a CUDA-first project) and there is no CUDA path:
native local serving is **MLX**, exposed as an OpenAI-compatible endpoint by `mlx-vlm` (`python
-m mlx_vlm.server`). It is the same principle as `local_runtime.py` for vLLM: the user does not
prepare a venv by hand. The first time a model is served Tabularium creates `<root>/mlx-runtime`
and installs `mlx-vlm` in it; afterwards it is an instant check.

Why a separate environment: `mlx-vlm` brings `transformers`, `mlx` and its weights. The
dashboard process must not have them (docs/spec/30-stack.md: no PyTorch dependency in the
process that serves the UI); the MLX server is a subprocess, exactly like vLLM.

The environment is per *platform*, not per model: `mlx-vlm` downloads the weights into the
Hugging Face cache at the first request, so they do not go through the model registry
(`<root>/models`).
"""
from __future__ import annotations

import json
import subprocess
import sys
import venv
from datetime import datetime, timezone
from pathlib import Path

from .. import config

# `mlx-vlm` is the only package needed: it brings along `mlx`, `mlx-lm`, `transformers` and the
# FastAPI server. Pinned to the release the MLX paths were measured on (Unlimited-OCR, Qwen3-VL,
# PaddleOCR-VL: mlx_vlm 0.7.1); mineru-vl-utils' [mlx] extra accepts 0.7.x too.
PACKAGES = ["mlx-vlm==0.7.1"]


def _dir() -> Path:
    return config.ROOT_DIR / "mlx-runtime"


def bin_dir() -> Path:
    return _dir() / ("Scripts" if sys.platform == "win32" else "bin")


def python_bin() -> Path:
    return bin_dir() / ("python.exe" if sys.platform == "win32" else "python")


def is_ready() -> bool:
    """True when the environment exists and `mlx-vlm` can be imported from it."""
    if not python_bin().exists():
        return False
    probe = subprocess.run(
        [str(python_bin()), "-c", "import mlx_vlm.server"],
        capture_output=True,
        text=True,
        check=False,
    )
    return probe.returncode == 0


def _state_file() -> Path:
    return _dir() / ".install_state.json"


def _log_file() -> Path:
    return _dir() / ".install.log"


def log_tail(n: int = 4000) -> str:
    log_file = _log_file()
    if not log_file.exists():
        return ""
    try:
        with log_file.open("rb") as fh:
            fh.seek(0, 2)
            size = fh.tell()
            fh.seek(max(0, size - n))
            return fh.read().decode("utf-8", errors="replace")
    except OSError:
        return ""


def _write_state(**fields) -> None:
    path = _state_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    state: dict = {}
    if path.exists():
        try:
            state = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            state = {}
    state.update(fields, updated_at=datetime.now(timezone.utc).isoformat())
    path.write_text(json.dumps(state), encoding="utf-8")


def install_state() -> dict:
    stored: dict = {}
    if _state_file().exists():
        try:
            stored = json.loads(_state_file().read_text(encoding="utf-8"))
        except (OSError, ValueError):
            stored = {}
    ready = is_ready()
    return {
        "ready": ready,
        "state": "ready" if ready else stored.get("state", "absent"),
        "error": None if ready else stored.get("error"),
    }


def ensure_ready() -> None:
    """Create the MLX venv and install `mlx-vlm` when missing. Blocking.

    The first time it downloads `mlx-vlm` and its dependencies (about a minute on a normal
    connection); later it finds `mlx_vlm` importable and returns at once.
    """
    if is_ready():
        return
    target = _dir()
    target.mkdir(parents=True, exist_ok=True)
    # `clear=True` deletes the folder's contents: the venv is created **before** writing state
    # and log, otherwise the files just written disappear and during the installation the UI
    # reads "absent" with an empty log — exactly in the minutes when they are needed.
    try:
        venv.EnvBuilder(with_pip=True, clear=True).create(str(target))
    except Exception as exc:  # noqa: BLE001
        _write_state(state="error", error=str(exc))
        raise RuntimeError(f"creating the MLX environment failed: {exc}") from exc
    _write_state(state="installing", error=None)
    with _log_file().open("ab") as fh:
        stamp = datetime.now(timezone.utc).isoformat()
        fh.write(f"[{stamp}] venv MLX creato in {target}\n".encode())
        fh.flush()
        try:
            subprocess.run(
                [str(python_bin()), "-m", "pip", "install", "--upgrade", "pip"],
                check=True,
                stdout=fh,
                stderr=subprocess.STDOUT,
            )
            subprocess.run(
                [str(python_bin()), "-m", "pip", "install", *PACKAGES],
                check=True,
                stdout=fh,
                stderr=subprocess.STDOUT,
            )
        except (OSError, subprocess.CalledProcessError) as exc:
            _write_state(state="error", error=str(exc))
            raise RuntimeError(f"installing the MLX environment failed: {exc}") from exc
    if not is_ready():
        _write_state(state="error", error="mlx_vlm cannot be imported after the installation")
        raise RuntimeError("incomplete installation of the MLX environment")
    _write_state(state="ready", error=None)


def unlimited_ocr_serve_argv(
    repo: str, *, port: int, host: str = "127.0.0.1", cache_limit_gb: float | None = None,
) -> list[str]:
    """Command of Unlimited-OCR's dedicated MLX server.

    It does not use `mlx_vlm.server`: for the `unlimited_ocr` architecture that server does not
    inject the image (see `unlimited_ocr_mlx_server.py`). The dedicated server exposes the same
    OpenAI interface but uses the `mlx_vlm.generate` API, which works. It still runs in the MLX
    venv, like the generic server.
    """
    script = Path(__file__).with_name("unlimited_ocr_mlx_server.py")
    return [
        str(python_bin()),
        str(script),
        "--model",
        repo,
        "--host",
        host,
        "--port",
        str(int(port)),
        *(["--cache-limit-gb", f"{cache_limit_gb:g}"] if cache_limit_gb is not None else []),
    ]


def xiaomi_ocr_serve_argv(
    repo: str,
    *,
    port: int,
    host: str = "127.0.0.1",
    settings: dict | None = None,
    cache_limit_gb: float | None = None,
) -> list[str]:
    """Command for Xiaomi-OCR-0's dedicated MLX OpenAI server (`xiaomi_mlx_server.py`).

    Activates Xiaomi-OCR-0's native `mtp.*` speculative decoding (including local
    grafting onto `ms-swift` fine-tuned checkpoints), fused surgical Q8 linear layers,
    and folded 2D vision encoding with an SHA-256 LRU feature cache.
    """
    script = Path(__file__).with_name("xiaomi_mlx_server.py")
    argv = [
        str(python_bin()),
        str(script),
        "--model",
        repo,
        "--host",
        host,
        "--port",
        str(int(port)),
    ]
    if cache_limit_gb is not None:
        argv.extend(["--cache-limit-gb", f"{cache_limit_gb:g}"])
    options = settings or {}
    for key, flag in (
        ("max_kv_size", "--max-kv-size"),
        ("vision_cache_size", "--vision-cache-size"),
        ("log_level", "--log-level"),
    ):
        value = options.get(key)
        if value is not None:
            argv.extend([flag, str(value)])
    return argv


def serve_argv(
    repo: str,
    *,
    port: int,
    host: str = "127.0.0.1",
    settings: dict | None = None,
) -> list[str]:
    """Command of the MLX server, OpenAI-compatible.

    `mlx-vlm` has no `--served-model-name`: the name the client must ask for is the checkpoint's
    id (the same that appears in `/v1/models`). The server downloads the weights from Hugging
    Face at the first request.
    """
    argv = [
        str(python_bin()),
        "-m",
        "mlx_vlm.server",
        "--model",
        repo,
        "--host",
        host,
        "--port",
        str(int(port)),
    ]
    options = settings or {}
    flags = {
        "kv_bits": "--kv-bits",
        "kv_group_size": "--kv-group-size",
        "max_kv_size": "--max-kv-size",
        "vision_cache_size": "--vision-cache-size",
        "kv_quant_scheme": "--kv-quant-scheme",
        "log_level": "--log-level",
    }
    for key, flag in flags.items():
        value = options.get(key)
        if value is not None:
            argv.extend([flag, str(value)])
    return argv
