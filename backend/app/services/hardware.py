"""What this machine can do, locally.

A single place decides which local serving runtimes exist for the machine Tabularium runs on.
The rest of the app — model registry, hub, recognition page — reads from here instead of
deducing the capabilities from the OS, scattered in `platform.system() == ...` checks.

Why it is needed: the same model in the registry is not local everywhere. vLLM is a CUDA-first
project (on Windows it is used through WSL2) and does not run natively on Apple Silicon; there
the native path is MLX, which covers the OCR architectures published for Metal but not all of
them. Saying "local model" without saying *where* produces a button that fails; saying "Linux
only" hides the models that run very well on a Mac.

The codes returned are stable and the UI translates them (R11 in AGENTS.md): there is no prose
meant for the screen here, only facts that can be checked on the machine.
"""

from __future__ import annotations

import os
import platform
import sys
from collections.abc import Iterable

RUNTIME_VLLM = "vllm"
RUNTIME_MLX = "mlx-vlm"
# ONNX Runtime (Indra OCR): CPU everywhere it ships wheels, CUDA when there is a GPU.
RUNTIME_ONNX = "onnxruntime"
LOCAL_RUNTIMES = (RUNTIME_VLLM, RUNTIME_MLX, RUNTIME_ONNX)
# The runtimes that need an accelerator: whether a machine has one of them decides
# between "this machine cannot serve models" and "this model has no local path here".
ACCELERATOR_RUNTIMES = (RUNTIME_VLLM, RUNTIME_MLX)

# Stable codes of the causes.
REASON_CUDA_REQUIRED = "cuda_required"
REASON_NO_NVIDIA_GPU = "no_nvidia_gpu"
REASON_APPLE_SILICON_REQUIRED = "apple_silicon_required"
REASON_NO_LOCAL_RUNTIME = "no_local_runtime"
REASON_MODEL_UNSUPPORTED = "model_unsupported_locally"
REASON_INSUFFICIENT_MEMORY = "insufficient_memory"

# Fraction of the memory left to the system, to the loaded weights and to the KV cache: the
# estimate below is deliberately cautious and serves to say "it does not fit" with confidence,
# not "it fits" with confidence.
_MEMORY_HEADROOM = 0.6


def is_apple_silicon() -> bool:
    """True on macOS with an arm64 CPU (M1 and later)."""
    return sys.platform == "darwin" and platform.machine() == "arm64"


def total_memory_gb() -> float | None:
    """The machine's physical memory in GB, or None when it cannot be determined.

    On Apple Silicon it is the *unified* memory: the same the GPU sees as VRAM. `sysctl` is not
    needed: `sysconf` is portable across macOS and Linux.
    """
    try:
        pages = os.sysconf("SC_PHYS_PAGES")
        page_size = os.sysconf("SC_PAGE_SIZE")
    except (AttributeError, OSError, ValueError):
        return None
    if not isinstance(pages, int) or not isinstance(page_size, int) or pages <= 0:
        return None
    return round(pages * page_size / (1024**3), 1)


def cuda_devices() -> list[dict]:
    """Visible NVIDIA GPUs, through `nvidia-smi` (empty list when absent).

    Reuses the training telemetry: it is the same measurement, not a second truth to keep
    aligned.
    """
    from . import trainer_metrics

    return trainer_metrics.gpu_snapshot()


def runtime_support() -> dict[str, dict]:
    """Which runtimes this machine can host, and why not when it cannot.

    "Supported" does not mean "already installed": local runtimes are provisioned by Tabularium
    at first start (`local_runtime`, `mlx_runtime`), so this answers the question the user
    really asks — can *this* computer do it, yes or no.
    """
    system = platform.system()
    devices = cuda_devices()
    cuda_ok = bool(devices)

    if system == "Linux":
        vllm = {
            "supported": cuda_ok,
            "reason": None if cuda_ok else REASON_NO_NVIDIA_GPU,
        }
    else:
        # Windows uses WSL2, macOS has no CUDA: outside Linux the vLLM path is not the native
        # one.
        vllm = {
            "supported": False,
            "reason": REASON_CUDA_REQUIRED,
            "wsl": system == "Windows",
        }

    mlx = {
        "supported": is_apple_silicon(),
        "reason": None if is_apple_silicon() else REASON_APPLE_SILICON_REQUIRED,
    }
    # Indra OCR's ONNX Runtime path: wheels for Linux (x86_64, aarch64) and macOS on
    # Apple silicon, the platforms the vendor tests; Windows is not documented.
    onnx_ok = system in ("Linux", "Darwin")
    onnx = {"supported": onnx_ok, "reason": None if onnx_ok else REASON_MODEL_UNSUPPORTED}
    return {RUNTIME_VLLM: vllm, RUNTIME_MLX: mlx, RUNTIME_ONNX: onnx}


def summary() -> dict:
    """Snapshot of the machine, with no decisions about the models."""
    support = runtime_support()
    return {
        "platform": platform.system(),
        "os_version": platform.mac_ver()[0] or platform.release(),
        "arch": platform.machine(),
        "apple_silicon": is_apple_silicon(),
        "memory_gb": total_memory_gb(),
        "cuda": {
            "available": support[RUNTIME_VLLM]["supported"],
            "devices": cuda_devices(),
        },
        "runtimes": support,
        "usable_runtimes": [name for name in LOCAL_RUNTIMES if support[name]["supported"]],
    }


def fits_in_memory(
    approx_size_gb: float | None,
    machine: dict,
    *,
    runtime: str | None = None,
    mlx_weight_factor: float | None = None,
) -> bool:
    """Cautious estimate: the weights must fit with a margin.

    `approx_size_gb` is the size of the source weights the adapter declares. MLX checkpoints
    published quantised take a fraction of it; a native MLX backend that loads the source
    weights can override that factor so the estimate does not give it as smaller than it is.
    Always comparing the full value with the machine's memory would produce a false "it does not
    fit" on the very models that run best on a Mac — and the user asked what is possible, not
    for a cautious but wrong answer.

    It remains an estimate, not a measurement: the KV cache and the prefill peak depend on the
    image. It serves to say "it does not fit" with confidence, not "it fits" with confidence.
    """
    if not approx_size_gb:
        return True
    device_vram = [
        gpu.get("memory_total")
        for gpu in machine.get("cuda", {}).get("devices", [])
        if gpu.get("memory_total")
    ]
    if device_vram:
        # nvidia-smi riporta MiB.
        available_gb = max(device_vram) / 1024 * _MEMORY_HEADROOM
    else:
        memory = machine.get("memory_gb")
        if not memory:
            return True
        available_gb = memory * _MEMORY_HEADROOM
    return approx_size_gb * weight_factor(runtime, mlx_weight_factor) <= available_gb


def weight_factor(runtime: str | None, mlx_weight_factor: float | None = None) -> float:
    """How much the served weights take compared with the repo's full weights.

    `mlx-vlm` serves the `mlx-community` checkpoints quantised to 4 bits (≈0.3× the bf16); vLLM
    serves the full weights, with a margin for the buffers.
    """
    if runtime == RUNTIME_MLX:
        return mlx_weight_factor if mlx_weight_factor is not None else 0.35
    return 1.2


def mlx_variant_factor(capabilities, repo: str | None) -> float | None:
    """Weight factor of the MLX variant `repo` (see `local_mlx_variant_weight_factors`)."""
    factors = dict(getattr(capabilities, "local_mlx_variant_weight_factors", ()) or ())
    return factors.get(repo, getattr(capabilities, "local_mlx_weight_factor", None))


def mlx_variant_fits(capabilities, repo: str | None, machine: dict) -> bool:
    return fits_in_memory(
        getattr(capabilities, "approx_size_gb", None),
        machine,
        runtime=RUNTIME_MLX,
        mlx_weight_factor=mlx_variant_factor(capabilities, repo),
    )


def pick_mlx_repo(
    capabilities, machine: dict | None = None, saved: str | None = None
) -> str | None:
    """The MLX variant to serve on this machine.

    The one saved in Settings wins. Otherwise the first of the declared variants that fits —
    they are listed from the most faithful to the lightest — so a large Mac stays on bf16 and an
    8 GB one moves to 8-bit by itself. If none fits the default stays, and the verdict will say
    why.
    """
    default = getattr(capabilities, "local_mlx_repo", "") or None
    if saved:
        return saved
    choices = [repo for _label, repo in (getattr(capabilities, "local_mlx_repo_choices", ()) or ())]
    if not choices:
        return default
    machine = machine or summary()
    return next(
        (repo for repo in choices if mlx_variant_fits(capabilities, repo, machine)), default
    )


def pick_serve_runtime(capabilities, machine: dict | None = None) -> str:
    """The local runtime to use to serve this model on this machine.

    It is not a verdict — that is `plan_local`, which can say "it does not run here" — it is the
    operational choice of whoever starts the server. On Apple Silicon, where vLLM does not run,
    MLX is used when the model has an MLX checkpoint; elsewhere the vLLM path stays, historical
    and verified. So adding the Apple path does not touch Linux and Windows, where the behaviour
    stays as before.
    """
    machine = machine or summary()
    mlx_repo = getattr(capabilities, "local_mlx_repo", "") or ""
    declares = tuple(getattr(capabilities, "local_runtimes", ()) or ())
    if machine["apple_silicon"] and RUNTIME_MLX in declares and mlx_repo:
        return RUNTIME_MLX
    if declares == (RUNTIME_ONNX,):
        # A model whose only local path is ONNX Runtime (Indra OCR): CPU or CUDA.
        return RUNTIME_ONNX
    return RUNTIME_VLLM


def plan_local(
    local_runtimes: Iterable[str],
    *,
    machine: dict | None = None,
    approx_size_gb: float | None = None,
    mlx_weight_factor: float | None = None,
) -> dict:
    """The local verdict for a model on this machine.

    `runnable` says whether the model can run here. `runtime` is the one that will be used.
    `reason` is the stable code of why not: a model may be impossible to run because *this
    machine* lacks the runtime (no CUDA, no Apple Silicon), because the model has no local path
    for any runtime the machine has, or because the weights do not fit.
    """
    machine = machine or summary()
    wanted = tuple(local_runtimes)
    if not wanted:
        return {"runnable": False, "runtime": None, "reason": REASON_MODEL_UNSUPPORTED}
    usable = [name for name in wanted if machine["runtimes"].get(name, {}).get("supported")]
    if not usable:
        # None of the model's runtimes can be hosted here: if the machine does not support a
        # single one the problem is the machine, otherwise it is the model that has no local
        # path on this platform.
        accelerators = [name for name in machine["usable_runtimes"] if name in ACCELERATOR_RUNTIMES]
        if not accelerators:
            return {"runnable": False, "runtime": None, "reason": REASON_NO_LOCAL_RUNTIME}
        return {"runnable": False, "runtime": None, "reason": REASON_MODEL_UNSUPPORTED}
    runtime = usable[0]
    if not fits_in_memory(
        approx_size_gb,
        machine,
        runtime=runtime,
        mlx_weight_factor=mlx_weight_factor,
    ):
        return {"runnable": False, "runtime": None, "reason": REASON_INSUFFICIENT_MEMORY}
    return {"runnable": True, "runtime": runtime, "reason": None}
