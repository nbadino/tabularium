"""The environment that runs OCRia-nano: LiteParse, ONNX Runtime and the gateway.

Separate from `indra_runtime`, which serves the same gateway: LiteParse needs ONNX
Runtime 1.24 or later and Indra's GPU build is pinned to 1.23.2. Created under
`TABULARIUM_ROOT/ocria-runtime` the first time the model is served.
"""

from __future__ import annotations

import subprocess
import venv as venv  # re-exported for test monkeypatching
from pathlib import Path

from .. import config
from ..models import ocria_nano as spec
from . import _runtime_venv

READY_CHECK = "import liteparse, fastapi, uvicorn, onnxruntime, PIL, numpy"


def _dir() -> Path:
    return config.ROOT_DIR / "ocria-runtime"


def python_bin() -> Path:
    return _runtime_venv.python_bin(_dir())


def _state_file() -> Path:
    return _dir() / ".install_state.json"


def _log_file() -> Path:
    return _dir() / ".install.log"


def log_tail(n: int = 4000) -> str:
    return _runtime_venv.read_log_tail(_log_file(), n)


def is_ready() -> bool:
    """True when the environment was completed with today's package list."""
    state = _runtime_venv.read_state(_state_file())
    return python_bin().exists() and state.get("packages") == list(spec.RUNTIME_PACKAGES)


def ensure_ready() -> None:
    """Create the environment if it is missing or outdated (blocking, about 100 MB)."""
    if is_ready():
        return

    def _install(python: str, log) -> None:
        for command in (
            ["-m", "pip", "install", *spec.RUNTIME_PACKAGES],
            ["-c", READY_CHECK],
        ):
            subprocess.run([python, *command], check=True, stdout=log, stderr=subprocess.STDOUT)

    error_msg = "installazione dell'ambiente OCRia-nano fallita (v. log in {log_file}): {exc}"
    _runtime_venv.provision_venv(
        _dir(),
        _install,
        log_file=_log_file(),
        venv_error_message=error_msg,
        install_error_message=error_msg,
    )
    _runtime_venv.write_state(_state_file(), packages=list(spec.RUNTIME_PACKAGES))
