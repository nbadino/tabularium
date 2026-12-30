"""Modal: serverless deployment of the VLM MinerU2.5-Pro used by MinerU 3.4.x.

Same architecture as ``modal_vllm.py`` (MonkeyOCRv2): see that file for the rationale of
`subprocess.Popen` inside `@modal.web_server` (a blocking `subprocess.run` prevents Modal from
ever marking the container ready).

MinerU 3.4.5 is the complete runtime (API/CLI); this endpoint exposes its OpenAI-compatible VLM
component. Tabularium's client implements the same `MinerUClient.two_step_extract` protocol for
single images.

Requirements verified on github.com/opendatalab/mineru-vl-utils (August 2026):
  - command: `vllm serve <repo> --logits-processors mineru_vl_utils:MinerULogitsProcessor` — the
    flag is required by vLLM ≥0.10.1 (pinned here to 0.21.0, so always necessary) to activate
    the `no_repeat_ngram_size` that avoids repeated generations; without it the output degrades.
    It requires the base package `mineru-vl-utils` installed in the image (the flag is a Python
    path resolved by vLLM at runtime) — **not** the `[vllm]` extra: the published compatibility
    matrix declares vLLM <0.22.0; the logits processor is in the base package, the extra serves
    only its in-process engine, not used here (`vllm serve` is launched as a direct process).
  - checkpoint: the repo verified by the official guide is `opendatalab/MinerU2.5-2509-1.2B`;
    the default here is the latest "Pro" checkpoint of the same 1.2B family/architecture (more
    recent weights, identical serve command) — if the model's response gets worse, go back to
    the explicitly verified 2509 checkpoint with `TABULARIUM_MODAL_MODEL`.
  - **do NOT use the raw OpenAI-compatible endpoint**: the official guide prescribes the
    dedicated client (`mineru_vl_utils.MinerUClient`, method `two_step_extract`), which
    orchestrates layout+content in several calls with prompts and post-processing of its own —
    not a single text prompt. `MinerU2_5Adapter.prompt_for` in `model_adapters.py` therefore
    stays `NotImplementedError` on purpose: this template makes the model *reachable and
    deployable* from the UI, not yet *usable by the generic prefill* of Tabularium (which speaks
    raw `/chat/completions`). Integrating `mineru_vl_utils` on the client side is separate work,
    not done yet.
  - GPU/dtype: BF16 confirmed by the model card; compute capability not declared explicitly.
    Default here: L4 (same prudent cap as the other templates), overridable.

Usage:
  modal deploy scripts/cloud/modal_mineru.py

The endpoint's URL is printed by `modal deploy` and has the form:
  https://<WORKSPACE>--tabularium-mineru-serve.modal.run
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

APP_NAME = "tabularium-mineru"
MODEL_ID = os.environ.get("TABULARIUM_MODAL_MODEL", "opendatalab/MinerU2.5-Pro-2605-1.2B")
GPU = os.environ.get("TABULARIUM_MODAL_GPU", "L4")
PORT = 8888
VLLM_PORT = 8887  # inside the container only: PORT is the page service
VLLM_VERSION = os.environ.get("TABULARIUM_VLLM_VERSION", "0.21.0")


weights = modal.Volume.from_name("mineru-weights", create_if_missing=True)

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("git", "gcc", "g++")
    .pip_install(
        f"vllm=={VLLM_VERSION}",
        "huggingface_hub[hf_transfer]",
        # Only the base package: the logits processor that `--logits-processors` resolves at
        # runtime is here. The `[vllm]` extra declares vLLM <0.22.0, so the 0.21.0 pin avoids an
        # unsupported combination.
        "mineru-vl-utils==2.0.8",
    )
    .env(
        {
            "HF_HOME": "/weights/hf-cache",
            "HF_XET_HIGH_PERFORMANCE": "1",
            # As in modal_vllm.py / modal_paddleocr_vl.py: FlashInfer compiles the sampling kernels
            # with nvcc at runtime, absent from the image.
            "VLLM_USE_FLASHINFER_SAMPLER": "0",
        }
    )
    .add_local_file(_SCRIPT_DIR / "modal_common.py", remote_path="/root/modal_common.py")
    .add_local_file(_SCRIPT_DIR / "modal_page_front.py", remote_path="/root/modal_page_front.py")
    .add_local_file(
        _SCRIPT_DIR / "mineru_native_gateway.py",
        remote_path="/root/mineru_native_gateway.py",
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
    """Start `vllm serve` with the logits processor MinerU2.5 requires."""
    argv = [
        "vllm",
        "serve",
        MODEL_ID,
        "--host",
        "127.0.0.1",
        "--port",
        str(VLLM_PORT),
        "--logits-processors",
        "mineru_vl_utils:MinerULogitsProcessor",
        # It must coincide with the adapter and with the target set by the UI; the vLLM name is
        # case-sensitive.
        "--served-model-name",
        "mineru2.5",
    ]
    start_and_wait_for_health(argv, VLLM_PORT)
    os.environ["TABULARIUM_MINERU_VLLM_URL"] = f"http://127.0.0.1:{VLLM_PORT}"
    start_page_service("mineru_native_gateway", PORT, vllm_port=VLLM_PORT)
