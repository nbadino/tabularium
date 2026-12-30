"""Modal: TeleOCR through the official out-of-tree vLLM plugin.

The plugin of the TeleOCR repository registers the checkpoint's custom architecture and pins
vLLM 0.11.0 + Transformers 4.57.1. The remote Vast recipe and this image install the same
plugin; installing vLLM and enabling `trust_remote_code` is not enough.

Deploy:
  modal deploy scripts/cloud/modal_teleocr.py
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
    start_page_service,
)

APP_NAME = "tabularium-teleocr"
MODEL_ID = os.environ.get("TABULARIUM_MODAL_MODEL", "StarDoc-AI/TeleOCR")
GPU = os.environ.get("TABULARIUM_MODAL_GPU", "L4")
PORT = 8888
VLLM_VERSION = os.environ.get("TABULARIUM_VLLM_VERSION", "0.11.0")

TELEOCR_PACKAGE = "git+https://github.com/caipeng328/TeleOCR.git@main"

weights = modal.Volume.from_name("teleocr-weights", create_if_missing=True)

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("git", "gcc", "g++")
    .pip_install(
        f"vllm=={VLLM_VERSION}",
        "huggingface_hub[hf_transfer]",
        TELEOCR_PACKAGE,
        "transformers==4.57.1",
    )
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
        _SCRIPT_DIR / "teleocr_native_gateway.py",
        remote_path="/root/teleocr_native_gateway.py",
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
    """Start the vendor's client, which runs the model in its own process as on Vast.ai."""
    from huggingface_hub import snapshot_download

    os.environ["TABULARIUM_TELEOCR_MODEL"] = "StarDoc-AI/TeleOCR"
    os.environ["TABULARIUM_TELEOCR_MODEL_PATH"] = snapshot_download(MODEL_ID)
    start_page_service("teleocr_native_gateway", PORT, model="StarDoc-AI/TeleOCR")
