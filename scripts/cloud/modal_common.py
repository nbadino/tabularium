"""Shared Modal serving helpers for the templates under `scripts/cloud/modal_*.py`.

Centralises deployment-time scaling environment variables, vLLM serving flag overrides,
Bearer API key wiring, subprocess launch, and `/health` readiness polling so all Modal
templates stay in sync without duplicating boilerplate.
"""

import os
import subprocess
import time
import urllib.request

MIN_CONTAINERS = int(os.environ.get("TABULARIUM_MODAL_MIN_CONTAINERS", "0"))
MAX_CONTAINERS = int(os.environ.get("TABULARIUM_MODAL_MAX_CONTAINERS", "2"))
MAX_INPUTS = int(
    os.environ.get(
        "TABULARIUM_MODAL_MAX_INPUTS", os.environ.get("TABULARIUM_SERVE_MAX_NUM_SEQS", "1")
    )
)
# `modal deploy` runs on this computer: a variable set here does not exist in the container
# unless it is sent. Every template passes these as a Modal secret. Listed by prefix, so that
# no unrelated TABULARIUM_* value (the vault key, for one) leaves the machine.
CONTAINER_ENV = {
    name: value
    for name, value in os.environ.items()
    if name.startswith(("TABULARIUM_MODAL_", "TABULARIUM_SERVE_", "TABULARIUM_GLM_"))
    or name
    in (
        "TABULARIUM_VLLM_API_KEY",
        "TABULARIUM_VLLM_VERSION",
        "TABULARIUM_MINERU_SETTINGS",
        "TABULARIUM_TELEOCR_SETTINGS",
    )
}
SERVING_OVERRIDES = {
    "--gpu-memory-utilization": os.environ.get("TABULARIUM_SERVE_GPU_MEMORY_UTILIZATION"),
    "--dtype": os.environ.get("TABULARIUM_SERVE_DTYPE"),
    "--max-model-len": os.environ.get("TABULARIUM_SERVE_MAX_MODEL_LEN"),
    "--max-num-seqs": os.environ.get("TABULARIUM_SERVE_MAX_NUM_SEQS"),
    "--max-num-batched-tokens": os.environ.get("TABULARIUM_SERVE_MAX_NUM_BATCHED_TOKENS"),
}


def apply_serving_overrides(argv, overrides=None):
    """Apply per-model settings captured by the local deploy command."""
    argv = list(argv)
    active_overrides = SERVING_OVERRIDES if overrides is None else overrides
    for flag, value in active_overrides.items():
        if value is None:
            continue
        if flag in argv:
            argv[argv.index(flag) + 1] = value
        else:
            # Wrapper commands may use `--` to separate their own flags from
            # vLLM flags; insert before that boundary when one is present.
            boundary = argv.index("--") if "--" in argv else len(argv)
            argv[boundary:boundary] = [flag, value]
    return argv


def start_and_wait_for_health(
    argv,
    port,
    *,
    api_key_separator=False,
    process_label="vllm serve",
    startup_timeout_s=10 * 60,
    check_exit_after_deadline=False,
):
    """Wire Bearer API key, apply serving overrides, launch subprocess, and poll /health."""
    argv = list(argv)
    print(">> Starting:", " ".join(argv))  # before the key: the log must not hold it
    api_key = os.environ.get("TABULARIUM_VLLM_API_KEY", "").strip()
    if api_key:
        if api_key_separator:
            argv.extend(["--", "--api-key", api_key])
        else:
            argv.extend(["--api-key", api_key])

    argv = apply_serving_overrides(argv)
    return _launch(argv, port, process_label, startup_timeout_s, check_exit_after_deadline)


def start_page_service(gateway, port, *, vllm_port=None, model=""):
    """Publish a vendor page service and, when it uses one, the vLLM started before it."""
    os.environ["TABULARIUM_PAGE_GATEWAY"] = gateway
    os.environ["TABULARIUM_PAGE_MODEL"] = model
    os.environ["TABULARIUM_PAGE_VLLM_URL"] = f"http://127.0.0.1:{vllm_port}" if vllm_port else ""
    os.environ["TABULARIUM_SERVER_API_KEY"] = os.environ.get("TABULARIUM_VLLM_API_KEY", "").strip()
    argv = ["python", "-m", "uvicorn", "modal_page_front:app", "--app-dir", "/root"]
    argv += ["--host", "0.0.0.0", "--port", str(port), "--no-access-log"]
    return _launch(argv, port, gateway, 15 * 60, True)


def _launch(argv, port, process_label, startup_timeout_s, check_exit_after_deadline):
    proc = subprocess.Popen(argv)

    deadline = time.monotonic() + startup_timeout_s
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"{process_label} exited with code {proc.returncode} during startup")
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2)
            print(">> vLLM ready on /health")
            break
        except Exception:  # noqa: BLE001
            time.sleep(2)

    if check_exit_after_deadline and proc.poll() is not None:
        raise RuntimeError(f"{process_label} exited with code {proc.returncode} during startup")

    return proc
