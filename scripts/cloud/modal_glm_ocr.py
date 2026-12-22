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
import subprocess
import time
import urllib.request

import modal

APP_NAME = "tabularium-glm-ocr"
MODEL_ID = os.environ.get("TABULARIUM_MODAL_MODEL", "zai-org/GLM-OCR")
GPU = os.environ.get("TABULARIUM_MODAL_GPU", "L4")
PORT = 8888
VLLM_VERSION = os.environ.get("TABULARIUM_VLLM_VERSION", "0.19.0")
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


weights = modal.Volume.from_name("glm-ocr-weights", create_if_missing=True)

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
    """Start `vllm serve` with the flags verified on the GLM-OCR README."""
    argv = [
        "vllm", "serve", MODEL_ID,
        "--host", "0.0.0.0",
        "--port", str(PORT),
        "--speculative-config", (
            '{"method": "mtp", "num_speculative_tokens": '
            + os.environ.get("TABULARIUM_GLM_SPECULATIVE_TOKENS", "3")
            + "}"
        ),
        "--served-model-name", "glm-ocr",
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
