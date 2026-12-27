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

import subprocess
import sys
import venv as venv  # re-exported for test monkeypatching
from pathlib import Path

from .. import config
from . import _runtime_venv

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
    return _runtime_venv.bin_dir(_dir())


def python_bin() -> Path:
    return _runtime_venv.python_bin(_dir())


def _vllm_bin() -> Path:
    return bin_dir() / ("vllm.exe" if sys.platform == "win32" else "vllm")


def is_ready() -> bool:
    return _vllm_bin().exists()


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
    """Create the dedicated venv and install vLLM (+ extra dependencies) when missing.

    Blocking: the very first call can take a few minutes (download of vLLM and the CUDA wheels);
    later it is an instant check (`is_ready()` already finds the executable and returns at
    once).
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
        log_header="[{stamp}] venv creato in {target}\n",
        write_state=_write_state,
        venv_error_state="error",
        install_error_state="failed",
        venv_error_message="creating the vLLM environment failed: {exc}",
        install_error_message=(
            "automatic installation of the vLLM environment failed "
            "(see the log in {log_file}): {exc}"
        ),
    )
    _write_state(state="ready", error=None)
