"""Modal: serverless deployment of the VLM deepseek-ai/DeepSeek-OCR-2 through vLLM.

Same architecture as ``modal_vllm.py`` (MonkeyOCRv2): see that file for the rationale of
`subprocess.Popen` inside `@modal.web_server`.

Requirements verified on recipes.vllm.ai/deepseek-ai/DeepSeek-OCR-2 and on the Hugging Face card
(August 2026):
  - HF repo: ``deepseek-ai/DeepSeek-OCR-2`` (3B, ~6 GB on disk in BF16, Apache-2.0 licence — not
    MIT as stated in an earlier estimate).
  - requires **vLLM >= 0.12.0**: the architecture has a history of breaking changes between vLLM
    versions (issue vllm-project/vllm#33252, GH DeepSeek-OCR #231 on an earlier version) — check
    with `vllm serve --help` before a real deploy, do not trust the pin below blindly.
  - `--trust-remote-code` required (confirmed on README/model card).
  - dedicated logits processor to avoid generation loops on long documents, same principle as
    MinerU2.5.
  - "Gundam mode" (optical compression/crop tiling) is hardcoded in the vLLM integration: no
    flag controls it.
  - official card: "a single GPU >= 8GB is typically sufficient for BF16 inference" —
    comfortable margin on L4 (24 GB).

Usage:
  modal deploy scripts/cloud/modal_deepseek_ocr.py

The endpoint's URL is printed by `modal deploy` and has the form:
  https://<WORKSPACE>--tabularium-deepseek-ocr-serve.modal.run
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

APP_NAME = "tabularium-deepseek-ocr"
MODEL_ID = os.environ.get("TABULARIUM_MODAL_MODEL", "deepseek-ai/DeepSeek-OCR-2")
GPU = os.environ.get("TABULARIUM_MODAL_GPU", "L4")
PORT = 8888
VLLM_VERSION = os.environ.get("TABULARIUM_VLLM_VERSION", "0.16.0")


weights = modal.Volume.from_name("deepseek-ocr-weights", create_if_missing=True)

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("git", "gcc", "g++")
    .pip_install(f"vllm=={VLLM_VERSION}", "huggingface_hub[hf_transfer]")
    .env(
        {
            "HF_HOME": "/weights/hf-cache",
            "HF_XET_HIGH_PERFORMANCE": "1",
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
    """Start `vllm serve` with the flags verified for DeepSeek-OCR-2."""
    argv = [
        "vllm",
        "serve",
        MODEL_ID,
        "--host",
        "0.0.0.0",
        "--port",
        str(PORT),
        "--trust-remote-code",
        "--logits-processors",
        "vllm.model_executor.models.deepseek_ocr:NGramPerReqLogitsProcessor",
        "--no-enable-prefix-caching",
        "--mm-processor-cache-gb",
        "0",
        "--served-model-name",
        "deepseek-ocr-2",
    ]
    start_and_wait_for_health(argv, PORT)
