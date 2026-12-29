"""Modal: serverless deployment of the VLM dots.mocr (dots-studio) through vLLM.

Same architecture as ``modal_vllm.py`` (MonkeyOCRv2): see that file for the rationale of
`subprocess.Popen` inside `@modal.web_server`.

Requirements verified on Hugging Face dots-studio/dots.mocr and on the repo's official README
(originally rednote-hilab/dots.ocr, August 2026):
  - HF repo: ``dots-studio/dots.mocr`` (rebrand of the rednote-hilab org, same checkpoint). Real
    weights ~6.1 GB (two safetensors shards), not the 3.4 GB declared in an earlier estimate
    (that was the LLM component alone).
  - native architecture in **vLLM >= 0.11.0** (official merge, PR #24645): the historical pin
    `vllm==0.9.1` of the pre-integration versions is no longer needed.
  - command: `vllm serve <repo> --trust-remote-code --chat-template-content-format string` — the
    latter flag is **mandatory** according to the README (serialisation format of the content
    for the chat template, it does not interfere with sending images in OpenAI style).
  - GPU: no official VRAM recommendation. Default here: L4 (24 GB), comfortable for a checkpoint
    of 6+ GB.

Usage:
  modal deploy scripts/cloud/modal_dots_ocr.py

The endpoint's URL is printed by `modal deploy` and has the form:
  https://<WORKSPACE>--tabularium-dots-ocr-serve.modal.run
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

APP_NAME = "tabularium-dots-ocr"
MODEL_ID = os.environ.get("TABULARIUM_MODAL_MODEL", "dots-studio/dots.mocr")
GPU = os.environ.get("TABULARIUM_MODAL_GPU", "L4")
PORT = 8888
VLLM_VERSION = os.environ.get("TABULARIUM_VLLM_VERSION", "0.28.0")


weights = modal.Volume.from_name("dots-ocr-weights", create_if_missing=True)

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
    """Start `vllm serve` with the flags verified on the dots.mocr README."""
    argv = [
        "vllm",
        "serve",
        MODEL_ID,
        "--host",
        "0.0.0.0",
        "--port",
        str(PORT),
        "--gpu-memory-utilization",
        "0.9",
        "--trust-remote-code",
        "--chat-template-content-format",
        "string",
        "--served-model-name",
        "dots-mocr",
    ]
    start_and_wait_for_health(argv, PORT)
