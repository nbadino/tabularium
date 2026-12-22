#!/usr/bin/env bash
# Start the vLLM inference server with the downloaded MonkeyOCRv2-Parsing checkpoint.
# Usage:  ./scripts/serve_model.sh [model] [port] [draft]
#       model = checkpoint (default: the repo's model_weight/MonkeyOCRv2-B-Parsing)
#       port  = default 8888
#       draft = DFlash checkpoint; alternatively the env
#               TABULARIUM_MONKEY_DFLASH_DRAFT. The VRAM budget stays that of
#               --gpu-memory-utilization: with the draft active vLLM also allocates
#               the draft's weights inside it, so the KV cache shrinks.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="${TABULARIUM_TRAIN_REPO:-/home/cappannonno/MonkeyOCRv2}"
ENV_DIR="${TABULARIUM_TRAIN_PYTHON:+$(dirname "$(dirname "$TABULARIUM_TRAIN_PYTHON")")}"
ENV_DIR="${ENV_DIR:-/home/cappannonno/anaconda3/envs/MonkeyOCRv2Parsing}"
MODEL="${1:-$REPO/model_weight/MonkeyOCRv2-B-Parsing}"
PORT="${2:-8888}"

if [ ! -d "$ENV_DIR" ] || [ ! -d "$MODEL" ]; then
  echo ">> env or checkpoint not found: ENV=$ENV_DIR MODEL=$MODEL"
  exit 1
fi

cd "$REPO/parsing"
export PATH="$ENV_DIR/bin:$PATH"
# CUDA-compatible gcc-13 + keep flashinfer from blocking the JIT. NOTE (see
# docs/guide/local-inference.md §2): these three variables are EMPIRICAL compiler/CUDA JIT
# workarounds on this installation, not requirements documented by the official MonkeyOCRv2 repo
# — serving through vLLM does not in itself require compiling flash-attn by hand. On a different
# machine they may not be needed, or different ones may be: when the server starts without them,
# do not add them "to be safe".
export CC="${CC:-gcc-13}" CXX="${CXX:-g++-13}"
export NVCC_PREPEND_FLAGS="-allow-unsupported-compiler"
export MAX_JOBS=2
GPU_MEMORY_UTILIZATION="${TABULARIUM_SERVE_GPU_MEMORY_UTILIZATION:-0.9}"
MAX_MODEL_LEN="${TABULARIUM_SERVE_MAX_MODEL_LEN:-24576}"
MAX_NUM_SEQS="${TABULARIUM_SERVE_MAX_NUM_SEQS:-8}"
MAX_NUM_BATCHED_TOKENS="${TABULARIUM_SERVE_MAX_NUM_BATCHED_TOKENS:-24576}"
DFLASH_TOKENS="${TABULARIUM_MONKEY_DFLASH_TOKENS:-}"

# DFlash (speculative decoding, up to ~2x according to the official README): active only when
# the draft is already downloaded. `serve.py` adds --speculative-config only when it receives
# -d, so without the draft the command stays identical to before. It requires vLLM >= 0.25; with
# the legacy 0.11 serve.py exits with an error, so the draft must be passed only when the
# environment supports it (see serve_manager).
DRAFT="${3:-${TABULARIUM_MONKEY_DFLASH_DRAFT:-}}"
DFLASH_ARGS=()
if [ -n "$DRAFT" ]; then
  if [ ! -d "$DRAFT" ]; then
    echo ">> DFlash requested but draft not found ($DRAFT): starting without DFlash"
  elif ! "$ENV_DIR/bin/python" - <<'PYEOF'
import sys
from importlib.metadata import version
try:
    parts = tuple(int(x) for x in version("vllm").split(".")[:2])
except Exception:
    sys.exit(1)
sys.exit(0 if parts >= (0, 12) else 1)
PYEOF
  then
    # serve.py does `parser.error` and does not start at all when it receives -d on vLLM < 0.12
    # (see parsing/serve.py). Better to serve without acceleration than not to serve.
    echo ">> DFlash not supported by this vLLM (<0.12): starting without DFlash"
  else
    echo ">> DFlash active: draft $DRAFT"
    DFLASH_ARGS=(-d "$DRAFT")
    if [ -n "$DFLASH_TOKENS" ]; then
      DFLASH_ARGS+=(--dflash-num-speculative-tokens "$DFLASH_TOKENS")
    fi
  fi
fi

# NOTE: recent versions of serve.py do not accept --generation-config; the checkpoint's
# generation_config.json file is read by vllm anyway.
echo ">> Servo $MODEL su :$PORT"
exec "$ENV_DIR/bin/python" serve.py -m "$MODEL" -p "$PORT" \
  "${DFLASH_ARGS[@]}" \
  --host 127.0.0.1 --gpu-memory-utilization "$GPU_MEMORY_UTILIZATION" \
  --max-model-len "$MAX_MODEL_LEN" --max-num-batched-tokens "$MAX_NUM_BATCHED_TOKENS" --max-num-seqs "$MAX_NUM_SEQS"
