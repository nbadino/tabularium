"""Modal: serverless deployment of Qwen/Qwen3-VL-8B-Instruct through vLLM.

Same architecture as ``modal_vllm.py`` (MonkeyOCRv2): see that file for the rationale of
`subprocess.Popen` inside `@modal.web_server`.

Requirements verified on the Hugging Face model card and on the GitHub repo QwenLM/Qwen3-VL
(August 2026):
  - HF repo: ``Qwen/Qwen3-VL-8B-Instruct`` (~16.3 GB on disk in BF16 — the card's "9B" is the
    parameter count, not the size on disk).
  - native architecture in **vLLM >= 0.11.0**: no `--trust-remote-code` required.
  - generalist VLM, not specialised in documents: the dedicated Tabularium parser is not
    implemented yet, this template makes it reachable/deployable but not yet usable by the
    structured prefill.
  - the BF16 checkpoint does not fit in an 8GB consumer GPU (see the local note in
    `model_adapters.py`): on Modal L4 (24 GB) there is a comfortable margin, so here BF16 is
    used directly instead of the official FP8 variant (``Qwen/Qwen3-VL-8B-Instruct-FP8``, useful
    only to stay under 12 GB).
  - `--limit-mm-per-prompt` limits the images per request (JSON syntax valid in current vLLM
    releases).

Usage:
  modal deploy scripts/cloud/modal_qwen3_vl.py

The endpoint's URL is printed by `modal deploy` and has the form:
  https://<WORKSPACE>--tabularium-qwen3-vl-serve.modal.run
"""

import os
import subprocess
import time
import urllib.request

import modal

APP_NAME = "tabularium-qwen3-vl"
MODEL_ID = os.environ.get("TABULARIUM_MODAL_MODEL", "Qwen/Qwen3-VL-8B-Instruct")
GPU = os.environ.get("TABULARIUM_MODAL_GPU", "L4")
PORT = 8888
VLLM_VERSION = os.environ.get("TABULARIUM_VLLM_VERSION", "0.28.0")
MIN_CONTAINERS = int(os.environ.get("TABULARIUM_MODAL_MIN_CONTAINERS", "0"))
MAX_CONTAINERS = int(os.environ.get("TABULARIUM_MODAL_MAX_CONTAINERS", "2"))
MAX_INPUTS = int(os.environ.get("TABULARIUM_MODAL_MAX_INPUTS", os.environ.get("TABULARIUM_SERVE_MAX_NUM_SEQS", "1")))
SERVING_OVERRIDES = {
    "--gpu-memory-utilization": os.environ.get("TABULARIUM_SERVE_GPU_MEMORY_UTILIZATION"),
    "--dtype": os.environ.get("TABULARIUM_SERVE_DTYPE"),
    "--max-model-len": os.environ.get("TABULARIUM_SERVE_MAX_MODEL_LEN"),
    "--max-num-seqs": os.environ.get("TABULARIUM_SERVE_MAX_NUM_SEQS"),
    "--max-num-batched-tokens": os.environ.get("TABULARIUM_SERVE_MAX_NUM_BATCHED_TOKENS"),
}

def apply_serving_overrides(argv):
    """Apply per-model settings captured by the local deploy command."""
    argv = list(argv)
    for flag, value in SERVING_OVERRIDES.items():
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


weights = modal.Volume.from_name("qwen3-vl-weights", create_if_missing=True)

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("git", "gcc", "g++")
    .pip_install(f"vllm=={VLLM_VERSION}", "huggingface_hub[hf_transfer]")
    .env({
        "HF_HOME": "/weights/hf-cache",
        "HF_XET_HIGH_PERFORMANCE": "1",
        "VLLM_USE_FLASHINFER_SAMPLER": "0",
    })
)

app = modal.App(APP_NAME)


@app.function(
    image=image,
    gpu=GPU,
    timeout=3600,
    max_containers=MAX_CONTAINERS,
    min_containers=MIN_CONTAINERS,
    scaledown_window=900,
    volumes={"/weights": weights},
)
@modal.concurrent(max_inputs=MAX_INPUTS)
@modal.web_server(PORT, startup_timeout=1800)
def serve():
    """Start `vllm serve` with the flags verified for Qwen3-VL-8B-Instruct."""
    argv = [
        "vllm", "serve", MODEL_ID,
        "--host", "0.0.0.0",
        "--port", str(PORT),
        "--dtype", "bfloat16",
        "--max-model-len", "32768",
        "--limit-mm-per-prompt", '{"image":4,"video":0}',
        "--served-model-name", "qwen3-vl-8b",
    ]
    api_key = os.environ.get("TABULARIUM_VLLM_API_KEY", "").strip()
    if api_key:
        argv.extend(["--api-key", api_key])

    print(">> Starting:", " ".join(argv))
    argv = apply_serving_overrides(argv)
    proc = subprocess.Popen(argv)

    deadline = time.monotonic() + 10 * 60
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"vllm serve exited with code {proc.returncode} during startup")
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{PORT}/health", timeout=2)
            print(">> vLLM ready on /health")
            break
        except Exception:  # noqa: BLE001
            time.sleep(2)
