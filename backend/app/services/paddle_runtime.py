"""Runtime ufficiale PaddleOCR per il document parser PaddleOCR-VL.

I pesi VLM e il pipeline Paddle hanno dipendenze diverse: il primo vive nel
runtime vLLM condiviso, il secondo in un ambiente isolato. L'installazione è
avviata dal monitor del download e resta osservabile su file, come il download
dei pesi.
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


# `status()` viene letto per ogni adapter mentre si costruisce il registro.
# Importare PaddleOCR in un processo separato è costoso; il risultato vale per
# tutta la risposta e per le aperture ravvicinate del registro.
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
    """Pacchetti Paddle ufficiali compatibili con l'host corrente.

    Il percorso non-GPU era finora sbagliato su Linux/Windows: installava la
    wheel CUDA 11.8 anche quando CUDA non esisteva. Inoltre la guida PaddleOCR
    ha un percorso dedicato per Blackwell (SM 12.0) con CUDA 12.9/cu129; usare
    cu118, come faceva il default precedente, non è una configurazione valida
    per la RTX PRO 4000 usata nei benchmark.
    """
    system = system or sys.platform
    machine = machine or platform.machine()
    if system == "darwin" and machine == "arm64":
        # La guida Apple Silicon non offre una wheel Paddle CUDA; il pipeline
        # ufficiale gira su CPU e il VLM può restare su MLX/server separato.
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


# PaddleOCR-VL-1.8 needs the 1.8 pipeline (PP-DocLayoutV4), which PaddleOCR has from 3.8
# (`_AVAILABLE_PIPELINE_VERSIONS` in `paddleocr/_pipelines/paddleocr_vl.py`). An older
# runtime still imports `PaddleOCRVL` but rejects "v1.8", so readiness checks the version
# too and an existing runtime is rebuilt.
PADDLEOCR_REQUIREMENT = "paddleocr[doc-parser]>=3.8.0"
READY_CHECK = (
    "from paddleocr import PaddleOCRVL; from importlib.metadata import version; "
    "parts = tuple(int(p) for p in version('paddleocr').split('.')[:2]); "
    "raise SystemExit(0 if parts >= (3, 8) else 1)"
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
    """Restituisce lo stato del runtime.

    Il catalogo modelli passa ``probe=False``: importare PaddleOCR in un
    processo separato durante una semplice apertura della pagina è lavoro di
    avvio, non lettura di catalogo. Il worker di installazione e il percorso
    di inferenza usano invece il probe reale.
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
    """Installa il pipeline ufficiale PaddleOCR document parser.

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
    # L'ambiente si crea **prima** di scrivere stato e log: `clear=True`
    # cancella il contenuto della cartella, quindi qualunque file scritto
    # prima viene rimosso insieme al venv precedente. Effetto osservato:
    # durante l'installazione la UI leggeva `absent` e il log era vuoto,
    # proprio nei minuti in cui servono.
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
                # PaddleOCR-VL richiede PaddlePaddle 3.x. Due build diverse a
                # seconda della macchina, e non è un dettaglio di gusto:
                # - su Linux con CUDA la build GPU dall'indice Paddle, perché
                #   il resolver PyPI sceglierebbe la vecchia 2.6, che fallisce
                #   dentro il document parser di PaddleX;
                # - su Apple Silicon la build GPU non esiste affatto (nessuna
                #   wheel macOS nell'indice CUDA): lì si prende la CPU arm64 da
                #   PyPI. Senza questo ramo il percorso ufficiale di
                #   PaddleOCR-VL su un Mac falliva con un errore di
                #   installazione, e l'utente restava in un vicolo cieco.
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
