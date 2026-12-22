"""Modal: serverless deployment of Unlimited-OCR (baidu) through vLLM.

Same architecture as ``modal_vllm.py`` (MonkeyOCRv2): the default profile keeps a GPU warm to
eliminate loading the weights at every request. Setting `TABULARIUM_MODAL_MIN_CONTAINERS=0`
enables scale-to-zero. See that file for the rationale of `subprocess.Popen` inside
`@modal.web_server`.

Decisive difference from the other templates: this model **requires** the dedicated Docker image
``vllm/vllm-openai:unlimited-ocr`` — the architecture (DeepSeek-OCR lineage with R-SWA) is not
yet in the stable vLLM wheel, so it cannot be ``pip install``ed. The image is loaded with
`modal.Image.from_registry` and its ENTRYPOINT is emptied (it is tuned for `docker run`, here we
launch the command ourselves).

Requirements verified on the official vLLM recipe (recipes.vllm.ai/baidu/Unlimited-OCR, August
2026):
  - HF repo: ``baidu/Unlimited-OCR`` (3B, BF16, MIT licence);
  - command: ``vllm serve <repo> --trust-remote-code --logits_processors
    vllm.model_executor.models.unlimited_ocr:NGramPerReqLogitsProcessor
    --no-enable-prefix-caching --mm-processor-cache-gb 0``. The logits processor is MANDATORY:
    without it, long documents loop on the ``<|det|>`` tokens. Disabling the two caches is
    deliberate (OCR does not reuse the image between requests);
  - on every request the client must send: a prompt that begins with the literal prefix
    ``<image>``, ``skip_special_tokens=False`` and ``vllm_xargs {ngram_size: 35, window_size:
    128}`` (1024 for multi-page input). Tabularium's adapter sends them in the end2end prefill
    and converts the grounding markers into editable block drafts.

Usage:
  modal deploy scripts/cloud/modal_unlimited_ocr.py

The endpoint's URL is printed by `modal deploy` and has the form:
  https://<WORKSPACE>--tabularium-unlimited-ocr-serve.modal.run

The historical application profile set batch and VRAM usage limits the upstream recipe does not
prescribe. When not configured in Settings, they are now left to vLLM's defaults; the controls
stay editable for this model.
"""

import os
import subprocess
import time
import urllib.request

import modal

APP_NAME = "tabularium-unlimited-ocr"
MODEL_ID = os.environ.get("TABULARIUM_MODAL_MODEL", "baidu/Unlimited-OCR")
GPU = os.environ.get("TABULARIUM_MODAL_GPU", "L4")
PORT = 8888
SERVED_NAME = "Unlimited-OCR"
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

# The recipe's official image (CUDA 13.0); for Hopper GPUs with a CUDA 12.9 driver there is the
# tag `unlimited-ocr-cu129` (override through env).
VLLM_IMAGE = os.environ.get(
    "TABULARIUM_MODAL_VLLM_IMAGE", "vllm/vllm-openai:unlimited-ocr"
)

weights = modal.Volume.from_name("unlimited-ocr-weights", create_if_missing=True)

image = (
    modal.Image.from_registry(VLLM_IMAGE, add_python="3.12")
    .entrypoint([])
    .env({
        # The weights (~6 GB) persist in the volume between deploys and cold starts.
        "HF_HOME": "/weights/hf-cache",
        "HF_XET_HIGH_PERFORMANCE": "1",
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
    """Start `vllm serve` with the logits processor Unlimited-OCR requires."""
    argv = [
        "vllm", "serve", MODEL_ID,
        "--host", "0.0.0.0",
        "--port", str(PORT),
        "--trust-remote-code",
        "--logits_processors",
        "vllm.model_executor.models.unlimited_ocr:NGramPerReqLogitsProcessor",
        "--no-enable-prefix-caching",
        "--mm-processor-cache-gb", "0",
        "--max-model-len", "32768",
        "--served-model-name", SERVED_NAME,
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
