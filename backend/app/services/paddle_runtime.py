"""Official PaddleOCR runtime for the PaddleOCR-VL document parser.

The VLM weights and the Paddle pipeline have different dependencies: the first live in the
shared vLLM runtime, the second in an isolated environment. The installation is started by the
download monitor and stays observable on file, like the download of the weights.
"""
from __future__ import annotations

import json
import os
import platform
import re
import subprocess
import sys
import threading
import time
import venv
from datetime import datetime, timezone
from pathlib import Path

from .. import config


# `status()` is read for every adapter while the registry is built. Importing PaddleOCR in a
# separate process is expensive; the result holds for the whole response and for registry
# openings close in time.
_READY_CACHE_TTL = 15.0
_ready_cache: tuple[float, bool] | None = None


def _dir() -> Path:
    return config.ROOT_DIR / "paddle-runtime"


def python_bin() -> Path:
    return _dir() / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")


def _state_file() -> Path:
    return _dir() / ".install_state.json"


def log_path() -> Path:
    return _dir() / ".install.log"


def _write_state(**fields) -> None:
    path = _state_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    state = {}
    if path.exists():
        try:
            state = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass
    state.update(fields, updated_at=datetime.now(timezone.utc).isoformat())
    path.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")


def log_tail(n: int = 4000) -> str:
    path = log_path()
    if not path.exists():
        return ""
    try:
        with path.open("rb") as fh:
            fh.seek(0, 2)
            fh.seek(max(0, fh.tell() - n))
            return fh.read().decode("utf-8", errors="replace")
    except OSError:
        return ""


def cpu_unsupported_reason(
    *, system: str | None = None, machine: str | None = None, cpuinfo: str | None = None,
) -> str | None:
    """Why this CPU cannot run PaddlePaddle 3, or `None` when it can (or we cannot tell).

    The PaddlePaddle 3 wheels for x86-64 are built with AVX2 and the vendor
    publishes no "noavx" build of 3.x (checked on its package index, 2026-11-14):
    on an older CPU (e.g. Xeon E5 v2, AVX only) `import paddle` dies with SIGILL.
    Only Linux is checked, where `/proc/cpuinfo` says it for sure.
    """
    system = system or sys.platform
    machine = (machine or platform.machine()).lower()
    if not system.startswith("linux") or machine not in ("x86_64", "amd64"):
        return None
    try:
        text = cpuinfo if cpuinfo is not None else Path("/proc/cpuinfo").read_text(encoding="utf-8")
    except OSError:
        return None
    flags = next((line.split(":", 1)[1].split() for line in text.splitlines() if line.startswith("flags")), None)
    if flags is None or "avx2" in flags:
        return None
    return (
        "la CPU di questo server non supporta AVX2, richiesto da PaddlePaddle 3: il percorso "
        "ufficiale di PaddleOCR (layout e parser) non può girare qui. Usa un modello che non "
        "lo richiede, oppure Tabularium su una macchina con una CPU più recente"
    )


def default_paddle_packages(
    *, system: str | None = None, machine: str | None = None,
    driver_cuda: str | None = None, compute_cap: str | None = None,
) -> list[str]:
    """Official Paddle packages compatible with the current host.

    The non-GPU path was wrong on Linux/Windows until now: it installed the CUDA 11.8 wheel even
    when there was no CUDA. Moreover the PaddleOCR guide has a dedicated path for Blackwell (SM
    12.0) with CUDA 12.9/cu129; using cu118, as the previous default did, is not a valid
    configuration for the RTX PRO 4000 used in the benchmarks.
    """
    system = system or sys.platform
    machine = machine or platform.machine()
    if system == "darwin" and machine == "arm64":
        # The Apple Silicon guide offers no Paddle CUDA wheel; the official pipeline runs on CPU
        # and the VLM can stay on MLX/a separate server.
        return ["paddlepaddle==3.3.1"]

    if driver_cuda is None and system != "darwin":
        try:
            result = subprocess.run(
                ["nvidia-smi"], capture_output=True, text=True, timeout=5,
                check=False,
            )
            match = re.search(r"CUDA Version:\s*([0-9]+(?:\.[0-9]+)?)", result.stdout)
            driver_cuda = match.group(1) if result.returncode == 0 and match else None
        except (OSError, subprocess.TimeoutExpired):
            driver_cuda = None

    version = 0.0
    try:
        version = float(driver_cuda or 0)
    except (TypeError, ValueError):
        pass
    if compute_cap is None and system != "darwin":
        compute_cap = _compute_capability()
    try:
        blackwell = float(compute_cap or 0) >= 12.0
    except (TypeError, ValueError):
        blackwell = False
    if blackwell and 0 < version < 12.9:
        # PaddleOCR-VL-NVIDIA-Blackwell guide: driver with CUDA 12.9+ and the cu129
        # wheel. cu126 does not run on SM 12.0, so installing it only fails later.
        raise RuntimeError(
            f"GPU Blackwell con driver CUDA {driver_cuda}: PaddleOCR richiede un driver "
            "NVIDIA con CUDA 12.9 o superiore. Aggiorna il driver e riprova."
        )
    if version >= 12.9:
        cuda_index = "cu129"
    elif version >= 12.6:
        cuda_index = "cu126"
    elif version >= 11.8:
        cuda_index = "cu118"
    else:
        return ["paddlepaddle==3.2.1"]
    return [
        "paddlepaddle-gpu==3.2.1", "-i",
        f"https://www.paddlepaddle.org.cn/packages/stable/{cuda_index}/",
    ]


def _compute_capability() -> str | None:
    """Highest compute capability reported by nvidia-smi, or None without a GPU."""
    try:
        result = subprocess.run(
            ["nvidia-smi", "--query-gpu=compute_cap", "--format=csv,noheader"],
            capture_output=True, text=True, timeout=5, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    caps = []
    for line in result.stdout.splitlines() if result.returncode == 0 else []:
        try:
            caps.append(float(line.strip()))
        except ValueError:
            continue
    return str(max(caps)) if caps else None


# PaddleOCR-VL-1.6 needs the 1.6 pipeline, which PaddleOCR makes its default only from
# 3.6 (vLLM recipe: `paddleocr[doc-parser]>=3.6.0` and `pipeline_version="v1.6"`). An
# older runtime still imports `PaddleOCRVL` and would run v1/v1.5 against the 1.6 server,
# so readiness checks the version too.
PADDLEOCR_REQUIREMENT = "paddleocr[doc-parser]>=3.6.0"
READY_CHECK = (
    "from paddleocr import PaddleOCRVL; from importlib.metadata import version; "
    "parts = tuple(int(p) for p in version('paddleocr').split('.')[:2]); "
    "raise SystemExit(0 if parts >= (3, 6) else 1)"
)


def ready(*, force: bool = False) -> bool:
    global _ready_cache
    now = time.monotonic()
    if not force and _ready_cache is not None and now - _ready_cache[0] < _READY_CACHE_TTL:
        return _ready_cache[1]
    try:
        check = subprocess.run(
            [str(python_bin()), "-c", READY_CHECK],
            capture_output=True,
            text=True,
            timeout=30,
        )
        result = check.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        result = False
    _ready_cache = (time.monotonic(), result)
    return result


def status(*, probe: bool = True) -> dict:
    """Return the state of the runtime.

    The model catalog passes ``probe=False``: importing PaddleOCR in a separate process when a
    page is merely opened is startup work, not a catalog read. The installation worker and the
    inference path use the real probe instead.
    """
    stored = {}
    if _state_file().exists():
        try:
            stored = json.loads(_state_file().read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass
    if probe:
        is_ready = ready()
    else:
        is_ready = stored.get("state") == "ready" or (
            _ready_cache is not None and _ready_cache[1]
        )
    return {
        "ready": is_ready,
        "state": "ready" if is_ready else stored.get("state", "absent"),
        "error": None if is_ready else stored.get("error"),
        "log_tail": log_tail(),
    }


_INSTALL_LOCK = threading.Lock()


def ensure_ready() -> None:
    """Install the official PaddleOCR document parser pipeline.

    One install at a time: several adapters share this runtime and each can start
    it, and two `EnvBuilder(clear=True)` on one folder break the venv. The second
    caller waits, then finds it ready.
    """
    with _INSTALL_LOCK:
        _ensure_ready_locked()


def _ensure_ready_locked() -> None:
    if ready():
        return
    global _ready_cache
    _ready_cache = None
    root = _dir()
    root.mkdir(parents=True, exist_ok=True)
    # The environment is created **before** writing state and log: `clear=True` deletes the
    # folder's contents, so any file written earlier is removed together with the previous venv.
    # Observed effect: during the installation the UI read `absent` and the log was empty,
    # exactly in the minutes when they are needed.
    try:
        venv.EnvBuilder(with_pip=True, clear=True).create(str(root))
    except Exception as exc:  # noqa: BLE001
        _write_state(state="failed", error=str(exc))
        raise RuntimeError(f"installazione PaddleOCR fallita: {exc}") from exc
    _write_state(state="installing", error=None)
    with log_path().open("ab") as log:
        log.write(b"\n== Tabularium: installazione PaddleOCR document parser ==\n")
        log.flush()
        try:
            subprocess.run(
                [str(python_bin()), "-m", "pip", "install", "--upgrade", "pip"],
                check=True, stdout=log, stderr=subprocess.STDOUT,
            )
            override = os.environ.get("TABULARIUM_PADDLE_PACKAGES")
            if override:
                subprocess.run(
                    [str(python_bin()), "-m", "pip", "install", *override.split()],
                    check=True, stdout=log, stderr=subprocess.STDOUT,
                )
            else:
                # PaddleOCR-VL requires PaddlePaddle 3.x. Two different builds depending on the
                # machine, and it is not a matter of taste:
                # - on Linux with CUDA the GPU build from the Paddle index, because the PyPI
                #   resolver would choose the old 2.6, which fails inside PaddleX's document
                #   parser;
                # - on Apple Silicon the GPU build does not exist at all (no macOS wheel in the
                #   CUDA index): there the arm64 CPU one is taken from PyPI. Without this branch
                #   PaddleOCR-VL's official path on a Mac failed with an installation error, and
                #   the user was left in a dead end.
                paddle_pin = default_paddle_packages()
                subprocess.run(
                    [str(python_bin()), "-m", "pip", "install", *paddle_pin],
                    check=True, stdout=log, stderr=subprocess.STDOUT,
                )
                subprocess.run(
                    [str(python_bin()), "-m", "pip", "install", "numpy<2.4", PADDLEOCR_REQUIREMENT],
                    check=True, stdout=log, stderr=subprocess.STDOUT,
                )
            subprocess.run(
                [str(python_bin()), "-c", READY_CHECK],
                check=True, stdout=log, stderr=subprocess.STDOUT,
            )
        except Exception as exc:  # noqa: BLE001
            _write_state(state="failed", error=str(exc))
            raise RuntimeError(f"installazione PaddleOCR fallita: {exc}") from exc
    _ready_cache = (time.monotonic(), True)
    _write_state(state="ready", error=None)
