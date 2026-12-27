"""The ONNX Runtime environment that serves Indra OCR on this machine.

Indra needs neither vLLM nor PyTorch: `indra-ocr` (ONNX Runtime, OpenCV, pypdfium2)
plus FastAPI and Uvicorn for Tabularium's gateway. It gets its own small venv under
`TABULARIUM_ROOT/indra-runtime`, created the first time the model is served, like the
vLLM one (`local_runtime`). On a Linux machine with an NVIDIA GPU the CPU build of ONNX
Runtime is replaced by onnxruntime-gpu (the two install the same `onnxruntime` module
and cannot live side by side); everywhere else the CPU build stays.
"""

from __future__ import annotations

import platform
import subprocess
from pathlib import Path

from .. import config
from ..models import indra_lloyds as lloyds_spec
from ..models import indra_ocr as spec
from . import _runtime_venv

READY_CHECK = "import indra_ocr, fastapi, uvicorn, onnxruntime, PIL, numpy"


def _dir() -> Path:
    return config.ROOT_DIR / "indra-runtime"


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


def _read_state() -> dict:
    return _runtime_venv.read_state(_state_file())


def _write_state(**fields) -> None:
    _runtime_venv.write_state(_state_file(), **fields)


def wants_gpu(*, system: str | None = None, gpus: list | None = None) -> bool:
    """True when this machine should get onnxruntime-gpu: Linux with an NVIDIA GPU.

    The onnxruntime-gpu wheels on PyPI are CUDA builds for Linux and Windows; macOS
    has none, and Apple silicon runs Indra on the CPU, as the vendor tests it.
    """
    system = system or platform.system()
    if system != "Linux":
        return False
    if gpus is None:
        from . import hardware

        gpus = hardware.cuda_devices()
    return bool(gpus)


def packages(*, gpu: bool) -> list[list[str]]:
    """The pip steps, in order. `indra-ocr` depends on the CPU `onnxruntime`, and the
    GPU build installs the same module: installing both in one step leaves one half
    overwritten by the other. So the CPU build goes first, is removed, and the GPU
    build takes its place."""
    # One environment serves every model of the gateway: the line reader's own
    # imports are installed with it.
    steps = [[spec.INDRA_PACKAGE, *spec.GATEWAY_PACKAGES, *lloyds_spec.RUNTIME_PACKAGES]]
    if gpu:
        steps.append(["--uninstall", "onnxruntime"])
        steps.append([spec.ONNXRUNTIME_GPU_PACKAGE])
    return steps


def is_ready() -> bool:
    if not python_bin().exists():
        return False
    state = _read_state()
    gpu = wants_gpu()
    # A runtime built from an older package list (one without Pillow, say) is not
    # ready: it is rebuilt instead of failing at the gateway's first import.
    return (
        state.get("state") == "ready"
        and state.get("gpu") == gpu
        and state.get("packages") == packages(gpu=gpu)
    )


def install_state() -> dict:
    return _runtime_venv.install_state(_state_file(), ready=is_ready())


def ensure_ready() -> None:
    """Create the environment and install Indra if it is missing (blocking).

    A few hundred MB of wheels the first time (more with onnxruntime-gpu); later calls
    return at once. A machine that gains or loses a GPU is reinstalled, so the build
    always matches the hardware.
    """
    if is_ready():
        return
    gpu = wants_gpu()

    def _install(python: str, fh) -> None:
        for step in packages(gpu=gpu):
            if step[0] == "--uninstall":
                command = [python, "-m", "pip", "uninstall", "-y", *step[1:]]
            else:
                command = [python, "-m", "pip", "install", *step]
            subprocess.run(command, check=True, stdout=fh, stderr=subprocess.STDOUT)
        subprocess.run(
            [python, "-c", READY_CHECK],
            check=True,
            stdout=fh,
            stderr=subprocess.STDOUT,
        )

    _runtime_venv.provision_venv(
        _dir(),
        _install,
        log_file=_log_file(),
        log_header=f"[{{stamp}}] venv creato in {{target}} (gpu={gpu})\n",
        write_state=_write_state,
        state_extra={"gpu": gpu},
        venv_error_state="failed",
        install_error_state="failed",
        venv_error_message="creating the Indra OCR environment failed: {exc}",
        install_error_message=(
            "installing the Indra OCR environment failed (see the log in {log_file}): {exc}"
        ),
    )
    _write_state(state="ready", error=None, gpu=gpu, packages=packages(gpu=gpu))
