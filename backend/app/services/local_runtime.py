"""vLLM environment managed automatically by Tabularium.

Generic local serving (`vllm serve ...`, see `model_adapters.py`) needs vLLM installed somewhere
the backend can reach. Before, the user had to create a venv by hand and export
`TABULARIUM_SERVE_PYTHON`: now, when there is no explicit override and `vllm` is not already on
the `PATH`, `serve_manager.start()` calls `ensure_ready()`, which creates a dedicated venv under
`TABULARIUM_ROOT/vllm-runtime` and installs what is needed — no manual step, no environment
variable to set.

One venv shared by all the generic adapters (not only the one active now): it avoids
installing/reinstalling packages at every change of model. The extra packages are those required
by the `serve_command`s verified in `model_adapters.py` (MinerU2.5, MonkeyOCRv2) — a custom
model that needs one more package passes it through `extra_args` on the vLLM flags side, not
through additional Python dependencies.
"""
from __future__ import annotations

import json
import subprocess
import sys
import venv
from datetime import datetime, timezone
from pathlib import Path

from .. import config

PACKAGES = [
    "vllm",
    "huggingface_hub[hf_transfer]",
    # MinerU2.5 (see MinerU2_5Adapter.serve_command): NOT the `[vllm]` extra, the published
    # compatibility matrix declares vLLM <0.22.0.
    "mineru-vl-utils",
    # `parsing/serve.py` of the official MonkeyOCRv2 repo: none of the three is a vLLM
    # dependency.
    "timm",
    "gradio",
    "pypdfium2",
]


def _dir() -> Path:
    return config.ROOT_DIR / "vllm-runtime"


def bin_dir() -> Path:
    return _dir() / ("Scripts" if sys.platform == "win32" else "bin")


def python_bin() -> Path:
    return bin_dir() / ("python.exe" if sys.platform == "win32" else "python")


def _vllm_bin() -> Path:
    return bin_dir() / ("vllm.exe" if sys.platform == "win32" else "vllm")


def is_ready() -> bool:
    return _vllm_bin().exists()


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
    """Create the dedicated venv and install vLLM (+ extra dependencies) when missing.

    Blocking: the very first call can take a few minutes (download of vLLM and the CUDA wheels);
    later it is an instant check (`is_ready()` already finds the executable and returns at
    once).
    """
    if is_ready():
        return
    target = _dir()
    target.mkdir(parents=True, exist_ok=True)
    # `clear=True`: an earlier failed attempt may have left an incomplete venv without `vllm`
    # installed — starting from scratch is more reliable than trying to repair in place. It is
    # created **before** writing state and log: `clear` deletes the folder's contents, so the
    # files written earlier disappeared, and the UI read "absent" with an empty log exactly
    # during the installation.
    try:
        venv.EnvBuilder(with_pip=True, clear=True).create(str(target))
    except Exception as exc:  # noqa: BLE001
        _write_state(state="error", error=str(exc))
        raise RuntimeError(f"creating the vLLM environment failed: {exc}") from exc
    _write_state(state="installing", error=None)
    log_file = _log_file()
    with log_file.open("ab") as fh:
        stamp = datetime.now(timezone.utc).isoformat()
        fh.write(f"[{stamp}] venv creato in {target}\n".encode())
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
        except Exception as exc:  # noqa: BLE001
            _write_state(state="failed", error=str(exc))
            raise RuntimeError(
                "automatic installation of the vLLM environment failed (see the log in "
                f"{log_file}): {exc}"
            ) from exc
    _write_state(state="ready", error=None)
