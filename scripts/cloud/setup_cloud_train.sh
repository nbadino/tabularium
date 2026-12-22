#!/usr/bin/env bash
# Prepare a GPU host for Tabularium's ms-swift training (M18).
#
# Idempotent and repeatable. It follows the official MonkeyOCRv2-Parsing recipe
# (`parsing/train/README.md`): venv, pinned dependencies, and the copy of ms-swift bundled in
# the repo (`pip install -e ./ms-swift` from the `parsing/train` folder). It does not touch the
# system and needs no privileges beyond the user's.
#
# Usage:
#   TABULARIUM_TRAIN_ROOT=$HOME/tabularium-train bash scripts/cloud/setup_cloud_train.sh
#
# Variables:
#   TABULARIUM_TRAIN_ROOT   root of the environment (default: $HOME/tabularium-train)
#   TABULARIUM_TRAIN_PYTHON base interpreter (default: python3)
#   TABULARIUM_MONKEY_REPO  URL of the official repo (default: GitHub Yuliang-Liu)
#   TABULARIUM_TRAIN_FLASH_ATTN=1  also installs flash-attn (long build, optional)
set -euo pipefail

ROOT="${TABULARIUM_TRAIN_ROOT:-$HOME/tabularium-train}"
PY="${TABULARIUM_TRAIN_PYTHON:-python3}"
MONKEY_REPO="${TABULARIUM_MONKEY_REPO:-https://github.com/Yuliang-Liu/MonkeyOCRv2}"

mkdir -p "$ROOT"
echo ">> environment: $ROOT"

# The official repo contains ms-swift as a submodule: it must be initialised, otherwise `pip
# install -e ./ms-swift` fails (setup.py reads README.md, absent).
if [ ! -d "$ROOT/MonkeyOCRv2/.git" ]; then
  echo ">> cloning the official MonkeyOCRv2 repo (with submodules)"
  git clone --depth 1 --recurse-submodules --shallow-submodules "$MONKEY_REPO" "$ROOT/MonkeyOCRv2"
fi
git -C "$ROOT/MonkeyOCRv2" submodule update --init --recursive --depth 1

if [ ! -x "$ROOT/venv/bin/python" ]; then
  echo ">> creating the venv"
  "$PY" -m venv "$ROOT/venv"
fi
# shellcheck disable=SC1091
source "$ROOT/venv/bin/activate"
python -m pip install --upgrade pip wheel >/dev/null

# Some vastai/pytorch images include `cuda-compat` (a userspace libcuda newer than the host's
# driver) and register it in ldconfig **before** the real driver mounted by Vast: torch loads
# that one and every CUDA query fails with `Error 803: unsupported display driver / cuda driver
# combination`, even when choosing a torch of the right version. When there is a real driver,
# the compat one must be moved out of the way: its directory and its ldconfig entry are
# disabled.
if [ -x "$(command -v nvidia-smi)" ] && nvidia-smi -L >/dev/null 2>&1; then
  for d in /usr/local/cuda*/compat; do
    [ -d "$d" ] || continue
    echo ">> disabilito cuda-compat: $d (driver reale $(nvidia-smi --query-gpu=driver_version --format=csv,noheader | head -1))"
    mv "$d" "$d.disabled" 2>/dev/null || true
  done
  grep -rl "cuda.*/compat" /etc/ld.so.conf.d/ 2>/dev/null | while read -r f; do
    rm -f "$f" 2>/dev/null || true
  done
  ldconfig 2>/dev/null || true
fi

# Dependencies pinned by the official recipe. Torch must be chosen **first** and from the right
# index: a "clean" venv does not inherit the image's torch, and `pip install transformers` alone
# pulls the latest torch (cu13x), which on an older driver does not initialise CUDA (`Error 803:
# unsupported display driver / cuda driver combination`). Torch's CUDA version must be
# compatible with the host's driver: the driver is read from nvidia-smi and the index chosen
# accordingly. `TABULARIUM_TORCH_INDEX` forces a choice.
if [ -n "${TABULARIUM_TORCH_INDEX:-}" ]; then
  TORCH_INDEX="$TABULARIUM_TORCH_INDEX"
else
  DRIVER="$(nvidia-smi --query-gpu=driver_version --format=csv,noheader 2>/dev/null | head -1 || true)"
  DRV_MAJOR="${DRIVER%%.*}"
  case "$DRV_MAJOR" in ''|*[!0-9]*) DRV_MAJOR=0 ;; esac
  if [ "$DRV_MAJOR" -ge 570 ]; then
    TORCH_INDEX="https://download.pytorch.org/whl/cu128"
  elif [ "$DRV_MAJOR" -ge 560 ]; then
    TORCH_INDEX="https://download.pytorch.org/whl/cu126"
  elif [ "$DRV_MAJOR" -ge 550 ]; then
    TORCH_INDEX="https://download.pytorch.org/whl/cu124"
  else
    TORCH_INDEX="https://download.pytorch.org/whl/cu121"
  fi
  echo ">> driver NVIDIA $DRIVER → torch index $TORCH_INDEX"
fi

# CUDA expected from the index (cu124 → 12.4): when the venv already has a torch with that CUDA
# the (re)installation is skipped, so a second run does not download 800 MB again.
WANT_CUDA="$(printf '%s' "$TORCH_INDEX" | sed -nE 's#.*/cu([0-9]{2})([0-9])[^0-9]*$#\1.\2#p')"
HAVE_CUDA="$(python -c 'import torch;print(torch.version.cuda)' 2>/dev/null || true)"
HAVE_VISION="$(python -c 'import torchvision;print(torchvision.__version__)' 2>/dev/null || true)"
if [ -n "$HAVE_CUDA" ] && [ "$HAVE_CUDA" = "$WANT_CUDA" ] && [ -n "$HAVE_VISION" ]; then
  echo ">> torch/torchvision already present (CUDA $HAVE_CUDA, vision $HAVE_VISION): skipping"
else
  echo ">> installing torch/torchvision from the index $TORCH_INDEX (CUDA $WANT_CUDA, found '$HAVE_CUDA')"
  if [ -n "$HAVE_CUDA" ] && [ "$HAVE_CUDA" = "$WANT_CUDA" ]; then
    # Right torch, only torchvision is missing (imported by the model/preprocessor).
    python -m pip install torchvision --index-url "$TORCH_INDEX"
  else
    # `pip install torch` alone is NOT enough: when a torch has the same version published on
    # the index, pip says "already satisfied" and does not replace it. And the `nvidia-*`
    # packages of an earlier attempt stay next to the new ones (cu13 next to cu12), torch
    # preloads them all → mismatch. torch/triton/nvidia are purged and reinstalled clean.
    python -m pip freeze 2>/dev/null | grep -iE "^(nvidia-|triton==|torch==|torchvision==)" | cut -d= -f1 \
      | xargs -r python -m pip uninstall -y >/dev/null 2>&1 || true
    rm -rf "$ROOT/venv/lib"/python*/site-packages/nvidia
    python -m pip install torch torchvision --index-url "$TORCH_INDEX"
  fi
fi

echo ">> installing the recipe's dependencies (transformers/accelerate/qwen_vl_utils)"
python -m pip install "transformers==4.57.1" "accelerate==1.11.0" "qwen_vl_utils==0.0.14"
# The official lora.sh script passes `--deepspeed zero1`: without the package `swift sft` dies
# at once with PackageNotFoundError, before reading the data.
python -m pip install "deepspeed==0.17.1"

if [ "${TABULARIUM_TRAIN_FLASH_ATTN:-0}" = "1" ]; then
  echo ">> installing flash-attn (optional, long build)"
  python -m pip install flash-attn==2.8.3 --no-build-isolation || echo ">> flash-attn not installed: the training will use attn_impl=eager"
fi

# Bundled ms-swift: `pip install -e ./ms-swift` from the `parsing/train` folder.
TRAIN_DIR="$ROOT/MonkeyOCRv2/parsing/train"
if [ -d "$TRAIN_DIR/ms-swift" ]; then
  # The bundled `setup.py` opens `README.md`, which the repo does not include (404): without it
  # the editable build fails with FileNotFoundError.
  [ -f "$TRAIN_DIR/ms-swift/README.md" ] || printf '# ms-swift (bundled with MonkeyOCRv2)\n' > "$TRAIN_DIR/ms-swift/README.md"
  # The fork does not version `swift/llm/dataset/data/dataset_info.json`, but
  # `swift.llm.dataset.__init__` calls `register_dataset_info()` at import: without the file,
  # `json.loads(<path>)` blows up and `swift sft` does not start (`JSONDecodeError`).
  # Tabularium's datasets are local paths, so the empty list is the valid definition: it
  # registers no remote datasets and overwrites nothing. The file is generated, not edited by
  # hand.
  DATASET_INFO="$TRAIN_DIR/ms-swift/swift/llm/dataset/data/dataset_info.json"
  if [ ! -f "$DATASET_INFO" ]; then
    mkdir -p "$(dirname "$DATASET_INFO")"
    printf '[]\n' > "$DATASET_INFO"
    echo ">> created an empty dataset_info.json (absent from the fork; datasets come from local paths)"
  fi
  echo ">> installing the bundled ms-swift ($TRAIN_DIR/ms-swift)"
  ( cd "$TRAIN_DIR" && python -m pip install -e ./ms-swift )
else
  echo ">> bundled ms-swift absent: installing the pip wheel 'ms-swift'"
  python -m pip install "ms-swift"
fi

echo ">> verification"
# `swift --version` does not exist in this version of ms-swift: the import is verified. And we
# check that torch really sees the GPU: a container without `/dev/nvidia*` imports torch but
# cannot train.
python -c "import swift" || { echo "ERROR: ms-swift cannot be imported"; exit 1; }
python -c "import torch; assert torch.cuda.is_available()" \
  || { echo "ERROR: torch does not see the GPU (container without an NVIDIA device?)"; exit 1; }
# Readiness marker: the backend can say "prepared" only when it exists, not when the onstart has
# been launched (the installation lasts minutes).
date -u +"%Y-%m-%dT%H:%M:%SZ" > "$ROOT/.train_ready"
echo "__TRAIN_ENV_READY__ $ROOT"
