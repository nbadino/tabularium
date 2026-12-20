"""The environment that runs OCRia-nano: LiteParse, ONNX Runtime and the gateway.

Separate from `indra_runtime`, which serves the same gateway: LiteParse needs ONNX
Runtime 1.24 or later and Indra's GPU build is pinned to 1.23.2. Created under
`TABULARIUM_ROOT/ocria-runtime` the first time the model is served.
"""
from __future__ import annotations

import json
import subprocess
import sys
import venv
from pathlib import Path

from .. import config
from ..models import ocria_nano as spec

READY_CHECK = "import liteparse, fastapi, uvicorn, onnxruntime, PIL, numpy"


def _dir() -> Path:
    return config.ROOT_DIR / "ocria-runtime"


def python_bin() -> Path:
    return _dir() / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")


def _state_file() -> Path:
    return _dir() / ".install_state.json"


def _log_file() -> Path:
    return _dir() / ".install.log"


def log_tail(n: int = 4000) -> str:
    try:
        return _log_file().read_text(encoding="utf-8", errors="replace")[-n:]
    except OSError:
        return ""


def is_ready() -> bool:
    """True when the environment was completed with today's package list."""
    try:
        state = json.loads(_state_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return python_bin().exists() and state.get("packages") == list(spec.RUNTIME_PACKAGES)


def ensure_ready() -> None:
    """Create the environment if it is missing or outdated (blocking, about 100 MB)."""
    if is_ready():
        return
    target = _dir()
    target.mkdir(parents=True, exist_ok=True)
    try:
        # `clear` removes the old state file: it comes back only after a full install.
        venv.EnvBuilder(with_pip=True, clear=True).create(str(target))
        with _log_file().open("ab") as log:
            for command in (
                ["-m", "pip", "install", "--upgrade", "pip"],
                ["-m", "pip", "install", *spec.RUNTIME_PACKAGES],
                ["-c", READY_CHECK],
            ):
                subprocess.run([str(python_bin()), *command], check=True, stdout=log, stderr=subprocess.STDOUT)
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(
            f"installazione dell'ambiente OCRia-nano fallita (v. log in {_log_file()}): {exc}"
        ) from exc
    _state_file().write_text(json.dumps({"packages": list(spec.RUNTIME_PACKAGES)}), encoding="utf-8")
