"""Modal: serverless deployment of the PaddleOCR-VL-1.6 vLLM server.

Same architecture as ``modal_vllm.py`` (MonkeyOCRv2): the GPU turns on at the first request and
off after the "warm" period. See that file for the rationale of `subprocess.Popen` (not
`subprocess.run`) inside the `@modal.web_server` function: a blocking `.run()` prevents Modal
from ever marking the container ready, even when the server is really up (bug reproduced and
confirmed on MonkeyOCRv2, same cause here).

Requirements verified on the official vLLM guide
(docs.vllm.ai/projects/recipes/en/stable/PaddlePaddle/PaddleOCR-VL.html and
github.com/vllm-project/recipes, August 2026):
  - HF repo: `PaddlePaddle/PaddleOCR-VL-1.6` (upgrade of the base card `PaddleOCR-VL` — a
    distinct repo, not just a revision).
  - command: `vllm serve <repo> --trust-remote-code --max-num-batched-tokens 16384
    --no-enable-prefix-caching --mm-processor-cache-gb 0` — the two caches are disabled
    deliberately: OCR tasks do not reuse the image between requests, the cache costs memory
    without a gain.
  - the standalone VLM receives recognition tasks on crops (prefixes "OCR:", "Table
    Recognition:", "Formula Recognition:", "Chart Recognition:"). The complete official pipeline
    adds PP-DocLayoutV3/PP-DocLayoutV2 for layout/bbox; this endpoint serves the VLM and
    Tabularium uses the local OCR detector as the prefill's first stage, then the Paddle VLM for
    the crops.
  - GPU/dtype: NOT documented explicitly by the official guide. Default here: L4 (same prudent
    cap as MonkeyOCRv2), overridable.
  - The Paddle pipeline documents HTML tables; the Tabularium adapter converts them to
    OTSL/internal grid for the editor. The format has to be verified on the first real endpoint
    after the redeploy.

Usage:
  modal deploy scripts/cloud/modal_paddleocr_vl.py

The endpoint's URL is printed by `modal deploy` and has the form:
  https://<WORKSPACE>--tabularium-paddleocr-vl-serve.modal.run
"""

import os
import subprocess
import time
import urllib.request

import modal

APP_NAME = "tabularium-paddleocr-vl"
MODEL_ID = os.environ.get("TABULARIUM_MODAL_MODEL", "PaddlePaddle/PaddleOCR-VL-1.6")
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


weights = modal.Volume.from_name("paddleocr-vl-weights", create_if_missing=True)

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("git", "gcc", "g++")
    .pip_install(f"vllm=={VLLM_VERSION}", "huggingface_hub[hf_transfer]")
    .env({
        "HF_HOME": "/weights/hf-cache",  # persists the weights (~1.8 GB) between deploys
        "HF_XET_HIGH_PERFORMANCE": "1",
        # As in modal_vllm.py: FlashInfer compiles the sampling kernels with nvcc at runtime,
        # but the image does not have the CUDA toolkit — the warmup crashed (reproduced: "Could
        # not find nvcc and default cuda_home=... doesn't exist"). vLLM's native sampler is
        # enough here.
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
    """Start `vllm serve` with the flags verified for PaddleOCR-VL-1.6."""
    argv = [
        "vllm", "serve", MODEL_ID,
        "--host", "0.0.0.0",
        "--port", str(PORT),
        "--trust-remote-code",
        "--max-num-batched-tokens", "16384",
        "--no-enable-prefix-caching",
        "--mm-processor-cache-gb", "0",
        "--served-model-name", "PaddleOCR-VL-1.6",
    ]
    api_key = os.environ.get("TABULARIUM_VLLM_API_KEY", "").strip()
    if api_key:
        argv.extend(["--api-key", api_key])

    print(">> Starting:", " ".join(argv))
    argv = apply_serving_overrides(argv)
    proc = subprocess.Popen(argv)

    deadline = time.monotonic() + 10 * 60  # downloading the weights can lengthen the start
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"vllm serve exited with code {proc.returncode} during startup")
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{PORT}/health", timeout=2)
            print(">> vLLM ready on /health")
            break
        except Exception:  # noqa: BLE001
            time.sleep(2)
