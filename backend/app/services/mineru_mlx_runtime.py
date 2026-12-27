"""Pinned native MinerU MLX runtime for Apple Silicon.

Keep the producer's runtime isolated so preparing MinerU cannot downgrade or
otherwise change the shared Paddle/Qwen MLX environment. The official 2.0
extra carries its compatible mlx-vlm and Transformers requirements.
"""

from __future__ import annotations

import json
import math
import shutil
import subprocess
from pathlib import Path

from .. import config
from . import _runtime_venv

MINERU_VL_UTILS_VERSION = "2.0.8"
PACKAGES = ["fastapi", "uvicorn", f"mineru-vl-utils[mlx]=={MINERU_VL_UTILS_VERSION}"]
_GIB = 1024**3


def _dir() -> Path:
    return config.ROOT_DIR / "mineru-mlx-runtime"


def bin_dir() -> Path:
    return _runtime_venv.bin_dir(_dir())


def python_bin() -> Path:
    return _runtime_venv.python_bin(_dir())


def _state_file() -> Path:
    return _dir() / ".install_state.json"


def _log_file() -> Path:
    return _dir() / ".install.log"


def log_tail(n: int = 4000) -> str:
    return _runtime_venv.read_log_tail(_log_file(), n)


def _write_state(**fields) -> None:
    _runtime_venv.write_state(_state_file(), **fields)


def is_ready() -> bool:
    if not python_bin().exists():
        return False
    try:
        probe = subprocess.run(
            [
                str(python_bin()),
                "-c",
                "import importlib.metadata as m,importlib.util,sys; "
                "names=('mlx_vlm','mineru_vl_utils','fastapi','uvicorn'); "
                "ok=all(importlib.util.find_spec(n) for n in names); "
                f"ok=ok and m.version('mineru-vl-utils')=='{MINERU_VL_UTILS_VERSION}'; "
                "ok=ok and m.version('mlx-vlm').split('.')[0]=='0' and "
                "m.version('mlx-vlm').split('.')[1]=='7'; sys.exit(0 if ok else 1)",
            ],
            capture_output=True,
            text=True,
            check=False,
            timeout=15,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return probe.returncode == 0


def install_state() -> dict:
    return _runtime_venv.install_state(_state_file(), ready=is_ready())


def ensure_ready() -> None:
    """Install the versioned producer MLX extra into an isolated venv."""
    if is_ready():
        return
    from .model_adapters import get_adapter

    weight_size = get_adapter("mineru2.5").capabilities.approx_size_gb or 2.5
    # Estimate source weights + download/extraction staging + the isolated MLX
    # Python wheels. This is an application preflight, not an upstream limit.
    min_free_gb = math.ceil(weight_size * 1.5 + 6)
    free_gb = shutil.disk_usage(config.ROOT_DIR).free / _GIB
    if free_gb < min_free_gb:
        raise RuntimeError(
            f"Disk preflight failed for MinerU MLX: {free_gb:.1f} GB free; at least {min_free_gb} "
            "GB needed. No package or weights were downloaded."
        )
    _runtime_venv.provision_venv(
        _dir(),
        lambda python, fh: subprocess.run(
            [python, "-m", "pip", "install", *PACKAGES],
            check=True,
            stdout=fh,
            stderr=subprocess.STDOUT,
        ),
        log_file=_log_file(),
        log_header="[{stamp}] venv MinerU MLX creato in {target}\n",
        write_state=_write_state,
        venv_error_state="error",
        install_error_state="error",
        venv_error_message="creating the MLX MinerU environment failed: {exc}",
        install_error_message="installing the MLX MinerU environment failed: {exc}",
        install_exceptions=(OSError, subprocess.CalledProcessError),
    )
    if not is_ready():
        _write_state(
            state="error", error="mineru_vl_utils/MLX cannot be imported after the installation"
        )
        raise RuntimeError("incomplete installation of the MLX MinerU environment")
    _write_state(state="ready", error=None)


def serve_argv(model_path: str, *, port: int, settings: dict | None = None) -> list[str]:
    settings = settings or {}
    return [
        str(python_bin()),
        str(config.RESOURCE_DIR / "scripts" / "local" / "mineru_mlx_gateway.py"),
        "--model",
        model_path,
        "--port",
        str(int(port)),
        "--settings",
        json.dumps(settings, separators=(",", ":")),
    ]
