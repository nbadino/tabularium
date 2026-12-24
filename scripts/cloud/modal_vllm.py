"""Modal: serverless deployment of the MonkeyOCRv2-Parsing vLLM server.

Template for the Tabularium dashboard: the default profile keeps a GPU warm (`min_containers=1`)
to favour latency; the cost is pay-per-use. Setting `TABULARIUM_MODAL_MIN_CONTAINERS=0` enables
scale-to-zero.

Requirements verified on the official repo `Yuliang-Liu/MonkeyOCRv2`:
  - `parsing/serve.py` requires vLLM >= 0.25 (registration of the model through
    `modeling.modeling_monkeyocrv2_vllm`) or vLLM == 0.11 (legacy).
  - The checkpoint is `zenosai/MonkeyOCRv2-B-Parsing` (or `-S-Parsing`) from HF.
  - The model runs in bfloat16: it needs an Ampere GPU or later (compute capability >= 8.0). The
    T4 is NOT usable: vLLM refuses bfloat16 on compute capability < 8.0. Default here: L4.

Usage:
  pip install modal
  modal setup                                   # only once (authentication)
  modal deploy scripts/cloud/modal_vllm.py      # creates/updates the endpoint

The endpoint's URL is printed by `modal deploy` and has the form:
  https://<WORKSPACE>--tabularium-vllm-serve.modal.run
In Tabularium's Modal connection form use:
  https://<WORKSPACE>--tabularium-vllm-serve.modal.run/v1

Reference costs (verified 2026-08, modal.com/pricing):
  L4  ≈ $0.80/h active  ·  A10 ≈ $1.10/h  ·  $0 at rest.
  Starter plan: $30 of free credits per month.

Optional configuration (env, read at deploy time):
  TABULARIUM_MODAL_GPU       Modal GPU (default "L4"; e.g. "A10G")
  TABULARIUM_MODAL_MODEL     HF checkpoint (default MonkeyOCRv2-B-Parsing)
  TABULARIUM_MODAL_DFLASH    1 (default): enables the official 2x draft
  TABULARIUM_MODAL_MIN_CONTAINERS 1 (default): eliminates the cold start
  TABULARIUM_MODAL_MAX_INPUTS 1 (default): concurrency per container; raise it after
                             measuring the model
  TABULARIUM_VLLM_API_KEY    when set, the server requires this Bearer key
"""

import os
import subprocess
from pathlib import Path

import modal

APP_NAME = "tabularium-vllm"
MODEL_ID = os.environ.get("TABULARIUM_MODAL_MODEL", "zenosai/MonkeyOCRv2-B-Parsing")
MODEL_VOLUME_PATH = os.environ.get("TABULARIUM_MODAL_MODEL_PATH", "").strip()
SERVED_MODEL_NAME = os.environ.get("TABULARIUM_MODAL_SERVED_MODEL", "").strip()
DFLASH_MODEL_ID = os.environ.get(
    "TABULARIUM_MODAL_DFLASH_MODEL", "zenosai/MonkeyOCRv2-B-Parsing-DFlash"
)
GPU = os.environ.get("TABULARIUM_MODAL_GPU", "L4")
PORT = 8888
USE_DFLASH = os.environ.get("TABULARIUM_MODAL_DFLASH", "1").strip() != "0"
# DFlash is documented by the MonkeyOCRv2 project with vLLM 0.25.1 + CUDA 12.9. The pin stays
# overridable for experiments, but a more recent wheel is not used by mistake with an
# incompatible DFlash recipe.
VLLM_VERSION = os.environ.get("TABULARIUM_VLLM_VERSION", "0.25.1")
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

DFLASH_TOKENS = os.environ.get("TABULARIUM_MODAL_DFLASH_TOKENS", "").strip()

# Persistent volume: the checkpoint (~3 GB) is downloaded only once.
weights = modal.Volume.from_name("monkeyocrv2-weights", create_if_missing=True)
vllm_cache = modal.Volume.from_name("monkeyocrv2-vllm-cache", create_if_missing=True)

image = (
    modal.Image.from_registry(
        "nvidia/cuda:12.9.0-devel-ubuntu22.04", add_python="3.11"
    )
    .apt_install("git", "gcc", "g++")
    # vLLM with CUDA dependencies; hf_transfer accelerates downloading the weights.
    .pip_install(
        f"vllm=={VLLM_VERSION}",
        "huggingface_hub[hf_transfer]",
        extra_index_url="https://wheels.vllm.ai/0.25.1/cu129",
    )
    # Official repo: it is NOT modified and is NOT a pip package (no setup.py/pyproject.toml at
    # the root). serve.py resolves its own imports from its folder: cloning it is enough.
    .run_commands(
        "git clone --depth 1 https://github.com/Yuliang-Liu/MonkeyOCRv2 /opt/MonkeyOCRv2",
    )
    .env({
        # This image contains the CUDA toolkit: we enable the FlashInfer sampler, avoiding the
        # bottleneck of the Python/native sampler.
        "VLLM_USE_FLASHINFER_SAMPLER": "1",
        "HF_XET_HIGH_PERFORMANCE": "1",
        "MAX_JOBS": "2",
    })
)

app = modal.App(APP_NAME)


@app.function(
    image=image,
    gpu=GPU,
    timeout=3600,
    # Two containers allow rolling deploys and absorb a second request during a cold start; the
    # limit stays configurable for whoever wants a single GPU
    # (`TABULARIUM_MODAL_MAX_CONTAINERS=1`).
    max_containers=MAX_CONTAINERS,
    min_containers=MIN_CONTAINERS,
    # The container stays warm for 15 minutes after the last request: the cold starts (loading
    # the model, a few minutes) are not repeated at every call.
    scaledown_window=900,
    volumes={
        "/weights": weights,
        "/root/.cache/vllm": vllm_cache,
    },
)
@modal.concurrent(max_inputs=MAX_INPUTS)
@modal.web_server(PORT, startup_timeout=1800)
def serve():
    """Start the official repo's parsing/serve.py on 0.0.0.0:8888.

    `web_server` (see modal.com/docs/sdk/py/latest/web_server) probes the port from outside to
    know when the container is ready: the function must only START the process and return, as in
    the official example (modal.com/docs/guide/webhooks) and as all the `@app.server` examples
    with `@modal.enter()` do. It used to use `subprocess.run(check=True)`, which blocks until
    vLLM exits — that is, never, as long as it serves traffic: the function never returned and
    Modal did not mark the container ready (the dashboard stayed on "starting", every request
    stayed queued or got a redirect, though vLLM was really up and working in the logs —
    reproduced and confirmed: same behaviour at every deploy). With `Popen` the function starts
    the process and returns, leaving it alive in the background: exactly the pattern of the
    official examples.
    """
    from huggingface_hub import snapshot_download

    # MODEL_ID can also point to -S-Parsing or to a fine-tuned checkpoint: do not reuse a
    # hard-coded B folder, otherwise an env change silently goes on serving the previous
    # weights.
    model_dir = f"/weights/{MODEL_VOLUME_PATH}" if MODEL_VOLUME_PATH else f"/weights/{Path(MODEL_ID).name}"
    if MODEL_VOLUME_PATH:
        if not os.path.isdir(model_dir) or not os.listdir(model_dir):
            raise RuntimeError(f"custom checkpoint not found in the volume: {model_dir}")
    elif not os.path.isdir(model_dir) or not os.listdir(model_dir):
        print(f">> Downloading the checkpoint {MODEL_ID} to {model_dir}")
        snapshot_download(repo_id=MODEL_ID, local_dir=model_dir)
        weights.commit()

    draft_dir = f"/weights/{Path(DFLASH_MODEL_ID).name}"
    if USE_DFLASH and not MODEL_VOLUME_PATH:
        if MODEL_ID != "zenosai/MonkeyOCRv2-B-Parsing":
            raise RuntimeError(
                "DFlash is supported by the official recipe only with "
                "MonkeyOCRv2-B-Parsing; imposta TABULARIUM_MODAL_DFLASH=0 "
                "per un altro checkpoint"
            )
        if not os.path.isdir(draft_dir) or not os.listdir(draft_dir):
            print(f">> Downloading the DFlash draft {DFLASH_MODEL_ID} to {draft_dir}")
            snapshot_download(repo_id=DFLASH_MODEL_ID, local_dir=draft_dir)
            weights.commit()

    argv = [
        "python",
        "/opt/MonkeyOCRv2/parsing/serve.py",
        "--model-path",
        model_dir,
        "--host",
        "0.0.0.0",
        "--port",
        str(PORT),
        # serve.py forwards the rest of the arguments to `vllm serve`.
    ]
    if USE_DFLASH:
        # The official serve.py exposes the draft with the short option -d.
        argv.extend(["-d", draft_dir])
        if DFLASH_TOKENS:
            argv.extend(["--dflash-num-speculative-tokens", DFLASH_TOKENS])
    if SERVED_MODEL_NAME:
        argv.extend(["--served-model-name", SERVED_MODEL_NAME])
    api_key = os.environ.get("TABULARIUM_VLLM_API_KEY", "").strip()
    if api_key:
        argv.extend(["--", "--api-key", api_key])

    print(">> Starting:", " ".join(argv))
    argv = apply_serving_overrides(argv)
    proc = subprocess.Popen(argv)

    # We do not block on readiness (`startup_timeout` takes care of it by probing the port), but
    # an immediate crash (e.g. corrupt checkpoint, flag refused by vLLM) must be reported at
    # once instead of letting 30 minutes of waiting expire.
    import time
    import urllib.request

    deadline = time.monotonic() + 5 * 60
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"parsing/serve.py exited with code {proc.returncode} during startup")
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{PORT}/health", timeout=2)
            print(">> vLLM ready on /health")
            break
        except Exception:  # noqa: BLE001
            time.sleep(2)
