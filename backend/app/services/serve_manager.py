"""Local serving, pluggable per adapter.

Every adapter describes its own start with `serve_command(model_path, port)` (see
`model_adapters.py`): a pure argv, with no assumptions about how this module runs it. An adapter
with special needs (dedicated env, cwd) can return the invocation of its own wrapper —
MonkeyOCRv2Parsing delegates to `scripts/serve_model.sh` this way — instead of requiring special
logic here: `serve_manager` stays the same for any adapter.

Same pattern already tried in `cloud_manager.py` for the SSH tunnel: a single active process at
a time (a consumer GPU cannot hold two), always stop before start, kill of the process group on
stop.

No manual step required of the user: when a vLLM environment is needed and none is already
configured (`TABULARIUM_SERVE_PYTHON`) or available on the `PATH`, `start()` prepares it by
itself (see `local_runtime.py`); when the adapter is MonkeyOCRv2-Parsing and the checkout of the
official repo is missing, it clones it by itself (see `vendor_repos.py`). The environment
variables remain only an override for those who already have an environment of their own, never
a requirement.
"""
from __future__ import annotations

import os
import json
import math
import re
import sqlite3
import shutil
import signal
import subprocess
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .. import config
from ..adapters import jobs as jobstore
from ..db import connect
from . import hardware, indra_runtime, local_runtime, mlx_runtime, ocria_runtime, process_probe, sglang_runtime, vendor_repos
from .model_adapters import get_adapter
from .model_registry import (
    ensure_draft,
    install_state,
    is_installed,
    mark_draft_unusable,
    model_path as model_weights_path,
    models_dir,
)

_ACTIVE_PROC: subprocess.Popen | None = None
# Keep the real Popen type even when tests replace subprocess.Popen with a
# fake. A fake PID is not provenance and must never be signalled.
_POpenHandle = subprocess.Popen
_ACTIVE_INFO: dict[str, Any] = {}
_STARTING_INFO: dict[str, Any] = {}
_STARTING_LOCK = threading.Lock()

# The start is long (vLLM venv, clone of the repo, weights on the GPU) and `start_async` takes
# it out of the HTTP request: `_STARTING_INFO` is the reservation of that work — who is doing
# it, for which port, how far it has got. It is the only source of the phase; `GET
# /serve/status` reads it while the thread works, so whoever is watching sees something progress
# instead of a stuck "Starting…" button.
#
# The phases the start goes through. They are not a "step N of M" count: which ones occur
# depends on what is really missing (repo, vLLM environment), and announcing five steps when two
# will be done would be a pretence.
PHASES = (
    "preparing",
    "preparing_repo",
    "preparing_runtime",
    "preparing_draft",
    "preparing_image",
    "launching",
    "loading",
    "ready",
)


@dataclass
class ServeStatus:
    running: bool
    starting: bool = False
    adapter_id: str | None = None
    port: int | None = None
    pid: int | None = None
    error: str | None = None
    phase: str | None = None
    log_tail: str = ""


def _set_phase(adapter_id: str, phase: str, error: str | None = None) -> None:
    """Note how far the start in progress has got.

    Only the reservation created by `start_async` is updated: a `start()` called directly
    (tests, synchronous use) has nobody watching while it works, and must not leave a "starting"
    state around.
    """
    with _STARTING_LOCK:
        if _STARTING_INFO.get("adapter_id") == adapter_id:
            _STARTING_INFO["phase"] = phase
            _STARTING_INFO["phase_since"] = time.time()
            if error is not None:
                _STARTING_INFO["error"] = error


def probe_ready(port: int | None, timeout: float = 1.5) -> bool:
    """Does the server really answer on the port? A live PID is not enough: vLLM loads the
    weights for minutes before accepting the first request, and saying "in service" in that
    window is a convenient lie."""
    if not port:
        return False
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/v1/models", timeout=timeout) as res:
            return 200 <= res.status < 500
    except urllib.error.HTTPError:
        return True  # it answers (401/404): the server is up
    except Exception:  # noqa: BLE001
        return False


def progress(status: ServeStatus | None = None) -> dict[str, Any]:
    """What the start is doing now, in a form that can be shown.

    It combines the phase declared by `start()` with the observed reality: live process,
    endpoint that answers. The log shown is that of the phase in progress (installation of the
    environment, or the server itself).
    """
    st = status if status is not None else get_status()
    with _STARTING_LOCK:
        booked = dict(_STARTING_INFO)
    adapter_id = st.adapter_id or booked.get("adapter_id")
    error = st.error or booked.get("error")

    if st.running:
        # A live PID is not enough: vLLM loads the weights for minutes before answering, and
        # calling it "in service" in that window is false.
        phase = "ready" if probe_ready(st.port) else "loading"
    elif booked.get("phase") == "failed" or (error and not st.starting):
        phase = "failed"
    elif st.starting:
        phase = booked.get("phase") or "launching"
    else:
        phase = "idle"

    if phase == "preparing_runtime":
        tail = local_runtime.log_tail(2000)
    elif adapter_id:
        tail = log_tail(adapter_id, 2000)
    else:
        tail = ""

    started_at = booked.get("started_at")
    return {
        "phase": phase,
        "adapter_id": adapter_id,
        "elapsed_s": round(time.time() - started_at, 1) if started_at else None,
        "error": error,
        "log_tail": tail,
    }


def _log_file(adapter_id: str) -> Path:
    return models_dir(adapter_id) / ".serve.log"


def log_tail(adapter_id: str, n: int = 4000) -> str:
    log_file = _log_file(adapter_id)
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


def _persisted_running() -> dict[str, Any] | None:
    """Recover a local server that survived the backend's restart."""
    row = jobstore.running("serve")
    if row is None:
        return None
    pid = int(row["pid"] or 0)
    try:
        if pid <= 0:
            raise OSError("server PID missing")
        os.kill(pid, 0)
    except OSError:
        try:
            jobstore.fail(row["id"], "server process no longer present after the restart")
        except sqlite3.OperationalError:
            pass
        return None
    try:
        command = json.loads(row["command_json"] or "{}")
    except (TypeError, ValueError):
        command = {}
    return {
        "id": row["id"],
        "pid": pid,
        "process_group": int(row["process_group"] or pid),
        "adapter_id": command.get("adapter_id"),
        "port": command.get("port"),
        "log_path": row["log_path"],
    }


def _mark_job(job_id: int | None, state: str, error: str | None = None, exit_code: int | None = None) -> None:
    if job_id is None:
        return
    try:
        jobstore.mark(job_id, state, error=error, exit_code=exit_code)
    except sqlite3.OperationalError:
        pass


def _local_runner(adapter_id: str):
    """The MLX runner this model declares, or the standard one.

    `serve_recipes` owns the declaration (`local_serve` on the recipe); this table maps
    the name to the module that implements it. Adding a model with its own MLX server is
    a declaration plus one entry here, not another branch in `start()`.
    """
    from . import mineru_mlx_runtime, mlx_runtime, serve_recipes

    def _standard(model_path: str, port: int, overrides: dict) -> list[str]:
        return mlx_runtime.serve_argv(model_path, port=port, settings=overrides)

    def _unlimited(model_path: str, port: int, overrides: dict) -> list[str]:
        # The standard MLX server does not inject the image for this architecture
        # (see `unlimited_ocr_mlx_server.py`): it needs the dedicated one, and below
        # 12 GB of memory the buffer cache must be off — on an 8 GB M1 with the
        # browser open the GPU timed out with the cache on.
        memory_gb = hardware.summary().get("memory_gb") or 0
        return mlx_runtime.unlimited_ocr_serve_argv(
            model_path, port=port, cache_limit_gb=0 if 0 < memory_gb <= 12 else None,
        )

    def _xiaomi(model_path: str, port: int, overrides: dict) -> list[str]:
        memory_gb = hardware.summary().get("memory_gb") or 0
        if 0 < memory_gb <= 16:
            cache_limit_gb: float | None = 0
        elif 16 < memory_gb <= 32:
            cache_limit_gb = 0.25
        elif 32 < memory_gb <= 48:
            cache_limit_gb = 0.5
        elif memory_gb > 48:
            cache_limit_gb = 1.0
        else:
            cache_limit_gb = None
        return mlx_runtime.xiaomi_ocr_serve_argv(
            model_path,
            port=port,
            settings=overrides,
            cache_limit_gb=cache_limit_gb,
        )

    kinds = {
        "": (mlx_runtime.log_tail, mlx_runtime.ensure_ready, _standard),
        "mlx": (mlx_runtime.log_tail, mlx_runtime.ensure_ready, _standard),
        "mlx-mineru": (
            mineru_mlx_runtime.log_tail,
            mineru_mlx_runtime.ensure_ready,
            lambda model_path, port, overrides: mineru_mlx_runtime.serve_argv(
                model_path, port=port, settings=overrides
            ),
        ),
        "mlx-unlimited": (local_runtime.log_tail, mlx_runtime.ensure_ready, _unlimited),
        "mlx-xiaomi": (mlx_runtime.log_tail, mlx_runtime.ensure_ready, _xiaomi),
    }
    recipe = serve_recipes.RECIPES.get(adapter_id)
    if recipe is None and adapter_id:
        try:
            base = getattr(get_adapter(adapter_id), "_base", None)
        except ValueError:
            base = None
        if base is not None:
            recipe = serve_recipes.RECIPES.get(base.adapter_id)
    kind = getattr(recipe, "local_serve", "") if recipe is not None else ""
    return kinds.get(kind, kinds[""])


def _recipe_runtime(adapter_id: str) -> str:
    from . import serve_recipes

    recipe = serve_recipes.RECIPES.get(adapter_id)
    return recipe.runtime if recipe is not None else ""


def get_status() -> ServeStatus:
    global _ACTIVE_PROC, _ACTIVE_INFO, _STARTING_INFO
    with _STARTING_LOCK:
        starting = dict(_STARTING_INFO)
    if starting:
        adapter_id = starting.get("adapter_id") or ""
        runtime_log_tail = _local_runner(adapter_id)[0]
        if _recipe_runtime(adapter_id) == "indra-native":
            runtime_log_tail = get_adapter(adapter_id).gateway_runtime().log_tail
        return ServeStatus(
            running=False,
            starting=starting.get("phase") != "failed",
            adapter_id=adapter_id,
            port=starting.get("port"),
            error=starting.get("error"),
            phase=starting.get("phase", "preparing"),
            log_tail=(runtime_log_tail() if starting.get("phase") == "preparing_runtime" else log_tail(adapter_id or "")),
        )
    if _ACTIVE_PROC is not None:
        code = _ACTIVE_PROC.poll()
        if code is None:
            return ServeStatus(
                running=True,
                adapter_id=_ACTIVE_INFO.get("adapter_id"),
                port=_ACTIVE_INFO.get("port"),
                pid=_ACTIVE_PROC.pid,
            )
        # Process that ended by itself (crash, OOM, etc.): it does not stay "listening".
        adapter_id = _ACTIVE_INFO.get("adapter_id")
        error = _ACTIVE_INFO.get("last_error") or f"process ended with code {code}"
        _mark_job(_ACTIVE_INFO.get("job_id"), "failed", error, code)
        port = _ACTIVE_INFO.get("port")
        _ACTIVE_PROC = None
        _ACTIVE_INFO = {}
        # The failure stays until the next start or stop: told only once, it went to whichever
        # poll came first and the screen went back to "Stopped" with no reason.
        with _STARTING_LOCK:
            if not _STARTING_INFO:
                _STARTING_INFO = {"adapter_id": adapter_id, "port": port, "phase": "failed", "error": error}
        return ServeStatus(running=False, adapter_id=adapter_id, error=error)
    persisted = _persisted_running()
    if persisted is not None:
        return ServeStatus(
            running=True,
            adapter_id=persisted.get("adapter_id"),
            port=persisted.get("port"),
            pid=persisted["pid"],
        )
    return ServeStatus(running=False)


def _needs_registry_weights(adapter_id: str) -> bool:
    """True when serving requires the weights downloaded from the model registry.

    The MLX path does not: `mlx-vlm` takes its checkpoints from the Hugging Face cache on the
    first request. Asking for a download that is not needed would block the only local path that
    exists on a Mac.
    """
    adapter = get_adapter(adapter_id)
    return hardware.pick_serve_runtime(adapter.capabilities) != hardware.RUNTIME_MLX


def start_async(adapter_id: str, port: int = 8888, owner_id: int | None = None) -> ServeStatus:
    """Reserve the start and prepare vLLM outside the HTTP request."""
    global _STARTING_INFO
    get_adapter(adapter_id)
    if _needs_registry_weights(adapter_id) and not is_installed(adapter_id):
        raise ValueError(f"'{adapter_id}' is not installed: download it before serving it")
    with _STARTING_LOCK:
        if _STARTING_INFO:
            if _STARTING_INFO.get("phase") == "failed":
                _STARTING_INFO = {}
            elif _STARTING_INFO.get("adapter_id") == adapter_id:
                return ServeStatus(
                    running=False, starting=True, adapter_id=adapter_id,
                    port=port, phase=_STARTING_INFO.get("phase", "preparing"),
                )
            else:
                raise RuntimeError("another local server is already starting")
        _STARTING_INFO = {
            "adapter_id": adapter_id,
            "port": port,
            "phase": "preparing",
            "started_at": time.time(),
        }

    def worker() -> None:
        global _STARTING_INFO
        attempt_dflash: bool | None = None
        while True:
            try:
                start(adapter_id, port=port, owner_id=owner_id, dflash=attempt_dflash)
            except Exception as exc:  # noqa: BLE001
                with _STARTING_LOCK:
                    _STARTING_INFO["phase"] = "failed"
                    _STARTING_INFO["error"] = str(exc)
                return
            used_dflash = bool(_ACTIVE_INFO.get("dflash"))
            with _STARTING_LOCK:
                _STARTING_INFO = {}
            if not used_dflash or not _died_before_serving(port):
                return
            # The draft enters the `--gpu-memory-utilization` budget, so on a tight GPU it can
            # leave the KV cache less than `--max-model-len` needs (measured on an RTX 4060 8
            # GB: 2.53 GiB available against 3.09 required at 24576 tokens, ValueError in
            # `_check_enough_kv_cache_memory`). DFlash is an acceleration: when it does not fit
            # the server restarts without it, instead of leaving the user without a model.
            #
            # And it is remembered: without a marker every later start would pay again for the
            # same failed attempt (~90 s of weight loading before vLLM sizes the KV cache and
            # gives up).
            mark_draft_unusable(
                adapter_id,
                "the start with DFlash ended before serving: the draft does not fit this machine's "
                "VRAM budget",
            )
            attempt_dflash = False
            with _STARTING_LOCK:
                _STARTING_INFO = {
                    "adapter_id": adapter_id,
                    "port": port,
                    "phase": "launching",
                    "started_at": time.time(),
                }

    threading.Thread(target=worker, name=f"serve-start-{adapter_id}", daemon=True).start()
    return ServeStatus(running=False, starting=True, adapter_id=adapter_id, port=port, phase="preparing")


# Margin observed between the loaded weights and the budget actually consumed (activations +
# CUDA graph) on this vLLM runtime, and the minimum KV cache for the model to serve anything
# useful. Measured on DeepSeek-OCR-2 / RTX 4060 8 GB: weights 6.33 GiB, budget 6.80 GiB (0.85 x
# 8 GB), resulting KV cache -1.03 GiB; with `--cpu-offload-gb 3` the weights on the GPU drop to
# 3.22 GiB and the KV cache rises to 2.08 GiB (36,368 tokens). The ratio is about 1:1 between
# GiB moved and GiB of cache recovered, hence the formula below.
_SERVE_OVERHEAD_GIB = 1.5
_SERVE_MIN_KV_GIB = 2.0
_SERVE_UTILIZATION = 0.85


def cpu_offload_gib(weights_bytes: int | None) -> int:
    """GiB of weights to keep in RAM for the model to fit in VRAM, or 0.

    vLLM's `--cpu-offload-gb` (UVA backend) maps part of the weights onto pinned CPU memory and
    reads them in zero-copy at every forward. It costs PCIe bandwidth, not quality: it is the
    difference between "does not start" and "starts more slowly". We compute it only when
    needed, so the models that fit pay nothing.
    """
    if not weights_bytes:
        return 0
    try:
        from . import trainer_metrics

        gpus = trainer_metrics.gpu_snapshot()
    except Exception:  # noqa: BLE001
        return 0
    if not gpus:
        return 0
    # Capacity of the card, not memory free now: `start()` always stops the previous server
    # before launching the new one (stop-before-start), and vLLM's `--gpu-memory-utilization` is
    # a fraction of the total anyway. Measuring the free memory here would give an offload
    # inflated by the model still in service, which is about to be stopped.
    total_gib = max(g["memory_total"] for g in gpus) / 1024
    weights_gib = weights_bytes / (1024 ** 3)
    budget_gib = total_gib * _SERVE_UTILIZATION
    deficit = weights_gib + _SERVE_OVERHEAD_GIB + _SERVE_MIN_KV_GIB - budget_gib
    if deficit <= 0:
        return 0
    offload = math.ceil(deficit)
    # Beyond the weights themselves it makes no sense: if that is not enough, the model is not
    # for this machine and the registry's VRAM warning already says so.
    return min(offload, int(weights_gib))


def docker_gpu_blocker() -> str | None:
    """Reason why an adapter served through Docker cannot start, or `None`.

    The typical failure is unreadable: `docker run --gpus all` exits with code 125 and "could
    not select device driver "" with capabilities: [[gpu]]". It happens when the `nvidia`
    runtime is declared in `daemon.json` but the NVIDIA Container Toolkit binary is not
    installed — a common situation after a system upgrade. Better to say so before spending the
    start.
    """
    if shutil.which("docker") is None:
        return "docker_missing"
    if shutil.which("nvidia-container-runtime") is None:
        return "nvidia_container_toolkit_missing"
    return None


def _port_in_use(port: int) -> bool:
    import socket

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(1.0)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def _port_holder(port: int) -> str | None:
    """PID that holds the port, when `ss` is available: it serves the user to close it, not us
    to decide it."""
    try:
        out = subprocess.run(
            ["ss", "-ltnp", f"sport = :{port}"],
            capture_output=True, text=True, timeout=5,
        )
    except Exception:  # noqa: BLE001
        return None
    match = re.search(r"pid=(\d+)", out.stdout or "")
    return match.group(1) if match else None


def _is_our_serving_process(pid: str | int) -> bool:
    """True when the process on the port is an inference server of ours.

    The attribution looks **only** at the live command line: `vllm serve`, the `serve.py`
    wrapper of the MonkeyOCRv2 repo, the `docker run` on an adapter's image, or in any case a
    command that contains the models folder. The `jobs` table is not trusted: PID numbers are
    recycled, and a PID recorded months ago may belong today to any process of the user.
    Everything else — a Jupyter, a server of the user's — is not touched.
    """
    pid = int(pid)
    cmdline = process_probe.process_cmdline(pid)
    if cmdline is None:
        return False
    if str(config.MODELS_DIR) in cmdline:
        return True
    markers = (
        "vllm serve", "serve.py", "vllm/vllm-openai", "mlx_vlm.server",
        "mineru_mlx_gateway.py", "unlimited_ocr_mlx_server.py", "xiaomi_mlx_server.py",
        "indra_native_gateway.py",
    )
    return any(marker in cmdline for marker in markers)


def _reclaim_port(port: int, settle: float = 10.0) -> str | None:
    """Free the port before the launch. Returns a reason only when it does not succeed.

    Two cases, both to be handled without asking the user anything: the process just stopped
    that is still closing the socket (wait), and a server of ours orphaned by a session that
    ended badly (terminate it). A process that is not ours is not touched: that one does have to
    be reported.
    """
    deadline = time.time() + settle
    while time.time() < deadline:
        if not _port_in_use(port):
            return None
        time.sleep(0.5)

    holder = _port_holder(port)
    if holder is None:
        return (
            f"port {port} is in use but the process holding it cannot be identified: free it and "
            "try again."
        )
    if not _is_our_serving_process(holder):
        return (
            f"port {port} is in use by process {holder}, which is not an inference server started "
            "by Tabularium: it is not stopped on our own initiative. Close it, or configure "
            "another port."
        )
    # A leftover of ours: we close it, it is exactly the job of stop-before-start when the job
    # registry has lost track of it.
    _terminate(int(holder))
    deadline = time.time() + 10.0
    while time.time() < deadline:
        if not _port_in_use(port):
            return None
        time.sleep(0.5)
    return (
        f"port {port} is still in use by process {holder} even after stopping it: free it and try "
        "again."
    )


def _docker_image_present(image: str) -> bool:
    try:
        return subprocess.run(
            ["docker", "image", "inspect", image],
            capture_output=True,
            timeout=30,
        ).returncode == 0
    except Exception:  # noqa: BLE001
        return False


def _docker_pull(image: str, adapter_id: str) -> None:
    """Download the image, recording the progress in the serving log.

    A failure does not raise: `docker run` will retry by itself and its error is more
    informative than ours (registry unreachable, disk space, permissions).
    """
    log_file = _log_file(adapter_id)
    log_file.parent.mkdir(parents=True, exist_ok=True)
    try:
        with log_file.open("wb") as fh:
            subprocess.run(
                ["docker", "pull", image],
                stdout=fh,
                stderr=subprocess.STDOUT,
                timeout=3600,
            )
    except Exception:  # noqa: BLE001
        pass


def _died_before_serving(port: int, deadline: float = 900.0) -> bool:
    """True when the process just started exited without ever answering.

    It tells the late failure — vLLM exits while sizing the KV cache, tens of seconds after the
    launch, so too late for the immediate check in `start()` — from the slow but successful
    start.
    """
    started = time.time()
    while time.time() - started < deadline:
        proc = _ACTIVE_PROC
        if proc is None:
            return False  # stopped by someone else: not a failure of ours
        if proc.poll() is not None:
            return not probe_ready(port)
        if probe_ready(port):
            return False
        time.sleep(2.0)
    return False


def reconcile_jobs() -> None:
    """Mark as failed the local servers no longer present at restart."""
    _persisted_running()


def start(
    adapter_id: str,
    port: int = 8888,
    owner_id: int | None = None,
    dflash: bool | None = None,
) -> ServeStatus:
    """Start the local server for `adapter_id`, stopping the active one first.

    It prepares the missing environment by itself (vLLM venv, MonkeyOCRv2 checkout): it may take
    a few minutes on the very first call for a given adapter, and is instantaneous afterwards.

    `dflash=False` forces the start without speculative decoding even when it is enabled in the
    configuration: it serves the fallback restart of `start_async()` when the draft does not fit
    the VRAM budget.
    """
    global _ACTIVE_PROC, _ACTIVE_INFO
    adapter = get_adapter(adapter_id)  # ValueError se sconosciuto
    from . import model_settings
    model_config = model_settings.get_settings(adapter_id)
    workflow = model_config["effective"].get("workflow", {})
    configured_dflash = workflow.get("dflash_enabled")
    use_dflash = (
        bool(configured_dflash) if configured_dflash is not None else config.MONKEY_DFLASH
    ) if dflash is None else bool(dflash)
    draft = None
    # vLLM does not run on Apple Silicon: the local path is MLX. `mlx-vlm` downloads the weights
    # from the Hugging Face cache on the first request, so they do not go through the model
    # registry and `is_installed()` does not apply.
    local_runtime_id = hardware.pick_serve_runtime(adapter.capabilities)
    if local_runtime_id == hardware.RUNTIME_MLX:
        _set_phase(adapter_id, "preparing_runtime")
        _local_runner(adapter_id)[1]()
        # The MLX variant is a per-model choice (e.g. bf16 vs 8-bit): the one saved in Settings
        # wins, otherwise the largest that fits this machine — the same criterion as the
        # registry's verdict.
        mlx_choice = (model_config["effective"].get("mlx") or {}).get("repo")
        model_path = hardware.pick_mlx_repo(adapter.capabilities, saved=mlx_choice)
    else:
        if not is_installed(adapter_id):
            raise ValueError(f"'{adapter_id}' is not installed: download it before serving it")
        model_path = str(model_weights_path(adapter_id))
    env = os.environ.copy()
    _set_phase(adapter_id, "launching")

    try:
        if local_runtime_id == hardware.RUNTIME_MLX:
            # `repo` and `repetition_penalty` are per-request choices (the first is already
            # resolved into `model_path`, the second is applied by the client), not server
            # flags: they must not be passed to `serve_argv`.
            mlx_overrides = {
                key: value
                for key, value in model_settings.get_settings(adapter_id)["overrides"].get("mlx", {}).items()
                if key not in {"repo", "repetition_penalty"}
            }
            argv = _local_runner(adapter_id)[2](model_path, port, mlx_overrides)
        elif adapter_id == "monkeyocrv2-parsing":
            # `scripts/serve_model.sh` reads these two env vars: when the user has not already
            # set them (advanced use/existing environment), we prepare them ourselves.
            # `env[...]` holds only for this subprocess, it does not touch the global config nor
            # overwrite an existing setup.
            if not config.TRAIN_REPO:
                _set_phase(adapter_id, "preparing_repo")
                env["TABULARIUM_TRAIN_REPO"] = str(vendor_repos.ensure_monkeyocrv2_repo())
            if not config.TRAIN_PYTHON and not config.SERVE_PYTHON:
                _set_phase(adapter_id, "preparing_runtime")
                local_runtime.ensure_ready()
                env["TABULARIUM_TRAIN_PYTHON"] = str(local_runtime.python_bin())
            if use_dflash:
                # Official DFlash: `serve.py -d <draft>` (README §Document Parsing / vLLM
                # Serving). The draft is ~170 MB, so we download it here the first time the
                # model goes into service instead of asking the user for it. When it is missing
                # or the download fails, `ensure_draft` returns None and the server runs without
                # acceleration: it is an optimisation, not a requirement.
                _set_phase(adapter_id, "preparing_draft")
                draft = ensure_draft(adapter_id)
                if draft is not None:
                    env["TABULARIUM_MONKEY_DFLASH_DRAFT"] = str(draft)

        if local_runtime_id != hardware.RUNTIME_MLX:
            argv = adapter.serve_command(model_path, port)
            if argv is None:
                raise ValueError(
                    f"adapter '{adapter_id}' has no serving command implemented yet"
                )
            from . import serve_recipes
            saved_overrides = model_settings.get_settings(adapter_id)["overrides"]
            serving_overrides = saved_overrides.get("serving", {})
            if adapter_id == "monkeyocrv2-parsing":
                # The official wrapper owns MonkeyOCRv2's serve.py arguments;
                # pass user overrides as process-local env, never edit the
                # wrapper command or the user's shell environment.
                for key, env_name in (
                    ("gpu_memory_utilization", "TABULARIUM_SERVE_GPU_MEMORY_UTILIZATION"),
                    ("max_model_len", "TABULARIUM_SERVE_MAX_MODEL_LEN"),
                    ("max_num_seqs", "TABULARIUM_SERVE_MAX_NUM_SEQS"),
                    ("max_num_batched_tokens", "TABULARIUM_SERVE_MAX_NUM_BATCHED_TOKENS"),
                ):
                    if key in serving_overrides:
                        env[env_name] = str(serving_overrides[key])
                dflash_tokens = (saved_overrides.get("workflow") or {}).get("dflash_num_speculative_tokens")
                if dflash_tokens is not None:
                    env["TABULARIUM_MONKEY_DFLASH_TOKENS"] = str(dflash_tokens)
            else:
                argv = serve_recipes.apply_serving_overrides(argv, serving_overrides)
                argv = serve_recipes.apply_workflow_overrides(
                    adapter_id, argv, saved_overrides.get("workflow", {})
                )

        for onnx_runtime in (indra_runtime, ocria_runtime):
            # The ONNX Runtime environments of the gateway: small venvs of their own,
            # installed the first time, as the vLLM one below.
            if argv[0] == str(onnx_runtime.python_bin()) and not onnx_runtime.is_ready():
                _set_phase(adapter_id, "preparing_runtime")
                onnx_runtime.ensure_ready()

        if argv[0] == str(sglang_runtime.python_bin(adapter_id)):
            # Vendor-built SGLang (Unlimited-OCR-2): its own interpreter and pins, and
            # the knobs the vendor sets in the environment rather than as flags.
            if not sglang_runtime.is_ready(adapter_id):
                _set_phase(adapter_id, "preparing_runtime")
                sglang_runtime.ensure_ready(adapter_id)
            from . import serve_recipes

            env.update(dict(serve_recipes.recipe_for(adapter_id).serve_env))

        if argv[0] == "vllm" and not config.SERVE_PYTHON and not shutil.which("vllm"):
            # Generic serve command (any adapter with `vllm serve`, custom models included): it
            # prepares the shared environment the first time, without any manual step.
            _set_phase(adapter_id, "preparing_runtime")
            local_runtime.ensure_ready()

        if argv[0] == "docker":
            blocker = docker_gpu_blocker()
            if blocker == "docker_missing":
                raise RuntimeError(
                    f"'{adapter_id}' is served only inside the official Docker image (its "
                    "architecture is not in the stable vLLM wheel), but Docker is not installed on "
                    "this machine."
                )
            if blocker == "nvidia_container_toolkit_missing":
                raise RuntimeError(
                    f"'{adapter_id}' runs in a container with GPU access, but NVIDIA Container "
                    'Toolkit is not installed: `docker run --gpus all` fails with "could not '
                    'select device driver". Install it with `sudo apt install '
                    "nvidia-container-toolkit && sudo nvidia-ctk runtime configure "
                    "--runtime=docker && sudo systemctl restart docker`, or serve the model on a "
                    "remote GPU (Cloud)."
                )

        image = adapter.capabilities.serve_image
        if image and argv[0] == "docker":
            # The dedicated vLLM image (Unlimited-OCR) weighs about ten GB and on the first
            # start `docker run` downloads it in silence: without this phase the user would see
            # "launching" stuck for several minutes, without knowing why. We download it
            # ourselves, and say so.
            if not _docker_image_present(image):
                _set_phase(adapter_id, "preparing_image")
                _docker_pull(image, adapter_id)

        if "--gpu-memory-utilization" in argv and "--cpu-offload-gb" not in argv:
            # A checkpoint larger than the available VRAM does not start at all ("No available
            # memory for the cache blocks"). Moving the excess part to RAM makes it servable:
            # slower, but servable — and it does not touch quality. An adapter that already
            # declares its own `--cpu-offload-gb` decides by itself.
            #
            # The condition is the presence of `--gpu-memory-utilization`, not `argv[0] ==
            # "vllm"`: it also holds for the adapters that launch vLLM inside the official
            # Docker image (Unlimited-OCR), where the arguments after the image name are still
            # those of `vllm serve`. MonkeyOCRv2's wrapper does not expose that flag in the argv
            # and stays out, correctly: it fits in VRAM by itself.
            offload = cpu_offload_gib(install_state(adapter_id).get("size_bytes"))
            if offload:
                argv = [*argv, "--cpu-offload-gb", str(offload)]

        # FlashInfer can compile CUDA kernels on the first start. On Ubuntu the default compiler
        # may be newer than the one the installed CUDA supports (here GCC 15 vs GCC 13): without
        # these overrides the process ends with code 1 before exposing /v1/models.
        if argv[0] == "vllm":
            if shutil.which("gcc-13"):
                env.setdefault("CC", "gcc-13")
            if shutil.which("g++-13"):
                env.setdefault("CXX", "g++-13")
                # CUDA 12.x/nvcc selects the host compiler through NVCC_CCBIN, not through
                # CC/CXX. Without this parameter it uses the system gcc (GCC 15 on recent
                # Ubuntu) and FlashInfer fails during JIT compilation.
                env.setdefault("NVCC_CCBIN", shutil.which("g++-13") or "g++-13")
            # When the compiler CUDA supports is not installed, nvcc must be able to use the
            # system one (GCC 15 on this machine). Without the flag the first FlashInfer kernel
            # fails; models already cached hide the problem, making the error look intermittent
            # to the user.
            env.setdefault("NVCC_PREPEND_FLAGS", "-allow-unsupported-compiler")
    except Exception as exc:  # noqa: BLE001
        _set_phase(adapter_id, "failed", str(exc))
        raise

    _set_phase(adapter_id, "launching")
    stop()  # stop-before-start: a single model served at a time

    blocked = _reclaim_port(port)
    if blocked:
        _set_phase(adapter_id, "failed", blocked)
        raise RuntimeError(blocked)

    if config.SERVE_PYTHON:
        env["PATH"] = f"{Path(config.SERVE_PYTHON).parent}:{env.get('PATH', '')}"
    elif argv[0] == "vllm" and local_runtime.is_ready():
        env["PATH"] = f"{local_runtime.bin_dir()}:{env.get('PATH', '')}"

    log_file = _log_file(adapter_id)
    log_file.parent.mkdir(parents=True, exist_ok=True)
    try:
        proc = subprocess.Popen(
            argv,
            stdout=log_file.open("wb"),
            stderr=subprocess.STDOUT,
            env=env,
            preexec_fn=os.setsid if hasattr(os, "setsid") else None,
        )
    except Exception as exc:  # noqa: BLE001
        _set_phase(adapter_id, "failed", str(exc))
        raise RuntimeError(f"cannot start the server: {exc}") from exc

    # Short wait to catch an immediate failure (argv not executable, port busy): the user sees
    # it without having to query the state a second time.
    time.sleep(0.6)
    if proc.poll() is not None:
        _ACTIVE_PROC = None
        _ACTIVE_INFO = {}
        error = f"server start failed, exit code {proc.returncode} — see {log_file}"
        _set_phase(adapter_id, "failed", error)
        raise RuntimeError(error)

    # The process is alive but not serving yet: the weights are loading now.
    _set_phase(adapter_id, "loading")

    process_group = proc.pid
    if hasattr(os, "getpgid"):
        try:
            process_group = os.getpgid(proc.pid)
        except OSError:
            # The tests use fake processes without a system PID.
            process_group = proc.pid
    try:
        job_id = jobstore.start_process_job(
            kind="serve",
            owner_id=owner_id,
            provider="local",
            pid=proc.pid,
            process_group=process_group,
            state="running",
            command={"adapter_id": adapter_id, "port": port, "argv": argv},
            log_path=str(log_file),
        )
    except sqlite3.OperationalError as exc:
        try:
            proc.terminate()
        except Exception:  # noqa: BLE001
            pass
        raise RuntimeError("jobs table not available: run init_db()") from exc
    _ACTIVE_PROC = proc
    _ACTIVE_INFO = {
        "adapter_id": adapter_id,
        "port": port,
        "job_id": job_id,
        "dflash": draft is not None,
    }
    return get_status()


def _pid_alive(pid: int) -> bool:
    """True when the process is still running. A zombie is not.

    A child that ended but has not been reaped yet stays visible to `os.kill(pid, 0)` until
    someone reads its exit status: without this check `_terminate`'s wait always expired — the
    process was dead but the PID looked "alive".
    """
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True  # it exists, but it is not ours
    except Exception:  # noqa: BLE001
        return False
    return not process_probe.is_zombie(pid)


def _terminate(
    pid: int,
    process_group: int | None = None,
    timeout: float = 20.0,
    process: subprocess.Popen | None = None,
) -> bool:
    """SIGTERM, a real wait, then SIGKILL. Returns True when the process is dead.

    The wait is not cosmetic: `stop()` is called by `start()` as *stop-before-start*, and vLLM
    takes a few seconds to close the socket after SIGTERM. Returning at once meant launching the
    new model on a port still busy, and seeing it die with `OSError: [Errno 98] Address already
    in use`.
    """
    group = process_group
    if group is None and hasattr(os, "getpgid"):
        try:
            group = os.getpgid(pid)
        except Exception:  # noqa: BLE001
            group = None

    def signal_all(sig: int) -> None:
        sent = False
        if group is not None and hasattr(os, "killpg"):
            try:
                os.killpg(group, sig)
                sent = True
            except Exception:  # noqa: BLE001
                sent = False
        if not sent:
            try:
                os.kill(pid, sig)
            except Exception:  # noqa: BLE001
                pass

    signal_all(signal.SIGTERM)
    deadline = time.time() + timeout
    while time.time() < deadline:
        # We can reap a Popen child directly. Besides being more reliable than
        # repeated `ps` probes on macOS, poll() prevents a terminated child
        # from looking alive until the full timeout expires.
        exited = process.poll() is not None if process is not None else not _pid_alive(pid)
        if exited:
            return True
        time.sleep(0.3)
    # It did not close the gentle way: one model at a time is a VRAM constraint, not a
    # preference.
    signal_all(getattr(signal, "SIGKILL", signal.SIGTERM))
    deadline = time.time() + 5.0
    while time.time() < deadline:
        exited = process.poll() is not None if process is not None else not _pid_alive(pid)
        if exited:
            return True
        time.sleep(0.3)
    return False


def stop() -> ServeStatus:
    global _ACTIVE_PROC, _ACTIVE_INFO, _STARTING_INFO
    with _STARTING_LOCK:
        if _STARTING_INFO.get("phase") == "failed":
            _STARTING_INFO = {}
    proc = _ACTIVE_PROC
    managed_proc = proc if isinstance(proc, _POpenHandle) else None
    job_id = _ACTIVE_INFO.get("job_id")
    persisted = None if proc is not None else _persisted_running()
    pid = managed_proc.pid if managed_proc is not None else (persisted or {}).get("pid")
    process_group = (persisted or {}).get("process_group") if managed_proc is None else None
    # A live Popen handle is provenance: this process was launched by this
    # manager, even when macOS rewrites or truncates its command line so the
    # persisted-command heuristic cannot recognize it. Apply the PID reuse
    # guard only after a backend restart, when we have lost that handle.
    if pid and managed_proc is None and not _is_our_serving_process(pid):
        # A process that cannot be attributed is not signalled. The PID may come from a row in
        # `jobs` written before the machine restarted, and PID numbers are recycled: without
        # this check a SIGKILL could land on any process of the user. Marking the job as stopped
        # is fine all the same: the server is no longer there.
        _mark_job(job_id or (persisted or {}).get("id"), "stopped")
        _ACTIVE_PROC = None
        _ACTIVE_INFO = {}
        return get_status()
    if pid:
        _terminate(pid, process_group, process=managed_proc)
        if managed_proc is not None:
            try:
                managed_proc.wait(timeout=1.0)
            except Exception:  # noqa: BLE001
                pass
        _mark_job(job_id or (persisted or {}).get("id"), "stopped")
        _ACTIVE_PROC = None
    elif proc is not None and job_id:
        # Test doubles and adapters that don't return a real Popen handle have
        # no signalable process identity; close their bookkeeping only.
        _mark_job(job_id, "stopped")
        _ACTIVE_PROC = None
    _ACTIVE_INFO = {}
    return get_status()
