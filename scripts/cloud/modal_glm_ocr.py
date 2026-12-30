"""Modal: serverless deployment of the VLM zai-org/GLM-OCR through vLLM.

Same architecture as ``modal_vllm.py`` (MonkeyOCRv2): see that file for the rationale of
`subprocess.Popen` inside `@modal.web_server`.

Requirements verified on the official GitHub README zai-org/GLM-OCR and on the vLLM recipe
(docs.vllm.ai/projects/recipes/en/stable/GLM/GLM-OCR.html, August 2026):
  - HF repo: ``zai-org/GLM-OCR`` (0.9B declared, real checkpoint ~2.7 GB bf16, native `glm_ocr`
    architecture on Transformers >= 5.0.0).
  - requires **vLLM >= 0.19.0**. `--trust-remote-code` does not appear in the official command
    (native architecture) — if the deploy fails with "unsupported architecture" on a less recent
    wheel, it is the first flag to add.
  - the official command uses `--speculative-config` for the MTP draft (it accelerates decoding,
    it does not change the output): kept here.
  - problem known in the community (not in the README): the image encoder's default cache (4000
    tokens) is not enough for high-resolution images ("exceeds pre-allocated encoder cache
    size") — reported fix: `--max-num-batched-tokens 32768`.
  - native context length 131072, but the repo does not recommend a value for specific hardware
    ("according to your own machine").

Usage:
  modal deploy scripts/cloud/modal_glm_ocr.py

The endpoint's URL is printed by `modal deploy` and has the form:
  https://<WORKSPACE>--tabularium-glm-ocr-serve.modal.run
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
    start_page_service,
)

APP_NAME = "tabularium-glm-ocr"
MODEL_ID = os.environ.get("TABULARIUM_MODAL_MODEL", "zai-org/GLM-OCR")
GPU = os.environ.get("TABULARIUM_MODAL_GPU", "L4")
PORT = 8888
VLLM_PORT = 8887  # inside the container only: PORT is the page service
VLLM_VERSION = os.environ.get("TABULARIUM_VLLM_VERSION", "0.19.0")


weights = modal.Volume.from_name("glm-ocr-weights", create_if_missing=True)

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("git", "gcc", "g++")
    # vLLM 0.19 alone brings Transformers 4, which does not know the `glm_ocr` architecture. A
    # separate step, as in the Vast recipe: vLLM's own metadata refuses Transformers 5.
    .pip_install(f"vllm=={VLLM_VERSION}", "huggingface_hub[hf_transfer]")
    .pip_install("transformers==5.4.0", "glmocr[selfhosted]==0.1.5")
    .env(
        {
            "HF_HOME": "/weights/hf-cache",
            "HF_XET_HIGH_PERFORMANCE": "1",
            "VLLM_USE_FLASHINFER_SAMPLER": "0",
        }
    )
    .add_local_file(_SCRIPT_DIR / "modal_common.py", remote_path="/root/modal_common.py")
    .add_local_file(_SCRIPT_DIR / "modal_page_front.py", remote_path="/root/modal_page_front.py")
    .add_local_file(
        _SCRIPT_DIR / "glmocr_native_gateway.py",
        remote_path="/root/glmocr_native_gateway.py",
    )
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
    """Start `vllm serve` with the flags verified on the GLM-OCR README."""
    argv = [
        "vllm",
        "serve",
        MODEL_ID,
        "--host",
        "127.0.0.1",
        "--port",
        str(VLLM_PORT),
        # The vendor's layout model shares the GPU.
        "--gpu-memory-utilization",
        "0.8",
        "--speculative-config",
        (
            '{"method": "mtp", "num_speculative_tokens": '
            + os.environ.get("TABULARIUM_GLM_SPECULATIVE_TOKENS", "3")
            + "}"
        ),
        # glmocr sends images of up to 6144 tokens: vLLM's own estimate refuses above 6084.
        "--max-num-batched-tokens",
        "8192",
        # An image plus the longest answer glmocr asks for (8192).
        "--max-model-len",
        "16384",
        # Without a size, vLLM builds a dummy video that takes 17 GB of RAM at start-up.
        "--limit-mm-per-prompt",
        '{"image": 1, "video": {"count": 0, "num_frames": 2, "width": 112, "height": 112}}',
        "--served-model-name",
        "glm-ocr",
    ]
    start_and_wait_for_health(argv, VLLM_PORT)
    os.environ["TABULARIUM_GLMOCR_VLLM_PORT"] = str(VLLM_PORT)
    start_page_service("glmocr_native_gateway", PORT, vllm_port=VLLM_PORT)
