"""Modal: serverless deployment of the PaddleOCR-VL-1.8 vLLM server.

Same architecture as ``modal_vllm.py`` (MonkeyOCRv2): the GPU turns on at the first request and
off after the "warm" period. See that file for the rationale of `subprocess.Popen` (not
`subprocess.run`) inside the `@modal.web_server` function: a blocking `.run()` prevents Modal
from ever marking the container ready, even when the server is really up (bug reproduced and
confirmed on MonkeyOCRv2, same cause here).

Requirements verified on the official vLLM guide
(docs.vllm.ai/projects/recipes/en/stable/PaddlePaddle/PaddleOCR-VL.html and
github.com/vllm-project/recipes, August 2026):
  - HF repo: `PaddlePaddle/PaddleOCR-VL-1.8` (upgrade of the base card `PaddleOCR-VL` — a
    distinct repo, not just a revision).
  - command: `vllm serve <repo> --trust-remote-code --max-num-batched-tokens 16384
    --no-enable-prefix-caching --mm-processor-cache-gb 0` — the two caches are disabled
    deliberately: OCR tasks do not reuse the image between requests, the cache costs memory
    without a gain.
  - the standalone VLM receives recognition tasks on crops (prefixes "OCR:", "Table
    Recognition:", "Formula Recognition:", "Chart Recognition:"). The complete official pipeline
    adds PP-DocLayoutV4 for layout/bbox; this endpoint serves the VLM and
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
import sys
from pathlib import Path

import modal

_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))

from modal_common import (  # noqa: E402
    CONTAINER_ENV,
    MAX_CONTAINERS,
    MAX_INPUTS,
    MIN_CONTAINERS,
    start_and_wait_for_health,
)

APP_NAME = "tabularium-paddleocr-vl"
MODEL_ID = os.environ.get("TABULARIUM_MODAL_MODEL", "PaddlePaddle/PaddleOCR-VL-1.8")
GPU = os.environ.get("TABULARIUM_MODAL_GPU", "L4")
PORT = 8888
VLLM_VERSION = os.environ.get("TABULARIUM_VLLM_VERSION", "0.28.0")


weights = modal.Volume.from_name("paddleocr-vl-weights", create_if_missing=True)

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("git", "gcc", "g++")
    .pip_install(f"vllm=={VLLM_VERSION}", "huggingface_hub[hf_transfer]")
    .env(
        {
            "HF_HOME": "/weights/hf-cache",  # persists the weights (~1.8 GB) between deploys
            "HF_XET_HIGH_PERFORMANCE": "1",
            # As in modal_vllm.py: FlashInfer compiles the sampling kernels with nvcc at runtime,
            # but the image does not have the CUDA toolkit — the warmup crashed (reproduced: "Could
            # not find nvcc and default cuda_home=... doesn't exist"). vLLM's native sampler is
            # enough here.
            "VLLM_USE_FLASHINFER_SAMPLER": "0",
        }
    )
    .add_local_file(_SCRIPT_DIR / "modal_common.py", remote_path="/root/modal_common.py")
)

app = modal.App(APP_NAME)


@app.function(
    image=image,
    secrets=[modal.Secret.from_dict(CONTAINER_ENV)],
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
    """Start `vllm serve` with the flags verified for PaddleOCR-VL-1.8."""
    argv = [
        "vllm",
        "serve",
        MODEL_ID,
        "--host",
        "0.0.0.0",
        "--port",
        str(PORT),
        "--trust-remote-code",
        "--max-num-batched-tokens",
        "16384",
        "--no-enable-prefix-caching",
        "--mm-processor-cache-gb",
        "0",
        "--served-model-name",
        "PaddleOCR-VL-1.8",
    ]
    start_and_wait_for_health(argv, PORT)
