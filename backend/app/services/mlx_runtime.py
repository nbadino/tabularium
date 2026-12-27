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

import subprocess
from pathlib import Path

from .. import config
from . import _runtime_venv

# `mlx-vlm` is the only package needed: it brings along `mlx`, `mlx-lm`, `transformers` and the
# FastAPI server. Pinned to the release the MLX paths were measured on (Qwen3-VL,
# PaddleOCR-VL: mlx_vlm 0.7.1); mineru-vl-utils' [mlx] extra accepts 0.7.x too.
PACKAGES = ["mlx-vlm==0.7.1"]


def _dir() -> Path:
    return config.ROOT_DIR / "mlx-runtime"


def bin_dir() -> Path:
    return _runtime_venv.bin_dir(_dir())


def python_bin() -> Path:
    return _runtime_venv.python_bin(_dir())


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
    return _runtime_venv.read_log_tail(_log_file(), n)


def _write_state(**fields) -> None:
    _runtime_venv.write_state(_state_file(), **fields)


def install_state() -> dict:
    return _runtime_venv.install_state(_state_file(), ready=is_ready())


def ensure_ready() -> None:
    """Create the MLX venv and install `mlx-vlm` when missing. Blocking.

    The first time it downloads `mlx-vlm` and its dependencies (about a minute on a normal
    connection); later it finds `mlx_vlm` importable and returns at once.
    """
    if is_ready():
        return
    _runtime_venv.provision_venv(
        _dir(),
        lambda python, fh: subprocess.run(
            [python, "-m", "pip", "install", *PACKAGES],
            check=True,
            stdout=fh,
            stderr=subprocess.STDOUT,
        ),
        log_file=_log_file(),
        log_header="[{stamp}] venv MLX creato in {target}\n",
        write_state=_write_state,
        venv_error_state="error",
        install_error_state="error",
        venv_error_message="creating the MLX environment failed: {exc}",
        install_error_message="installing the MLX environment failed: {exc}",
        install_exceptions=(OSError, subprocess.CalledProcessError),
    )
    if not is_ready():
        _write_state(state="error", error="mlx_vlm cannot be imported after the installation")
        raise RuntimeError("incomplete installation of the MLX environment")
    _write_state(state="ready", error=None)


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
