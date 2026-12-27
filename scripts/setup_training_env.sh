#!/usr/bin/env bash
# Automatic setup of the TRAINING environment for MonkeyOCRv2 (ms-swift + torch cu126) and
# download of the parsing model's weights.
#
# Usage:  TABULARIUM_REPO=/path/to/MonkeyOCRv2 ./scripts/setup_training_env.sh
set -euo pipefail

REPO="${TABULARIUM_REPO:-/home/cappannonno/MonkeyOCRv2}"
ENV_NAME="${TABULARIUM_TRAIN_ENV:-monkeyocrv2-train}"
CUDA_INDEX="https://download.pytorch.org/whl/cu126"

if [ ! -d "$REPO/parsing/train/ms-swift" ]; then
  echo ">> checkout of the repo in $REPO not found. Cloning..."
  git clone --depth 1 https://github.com/Yuliang-Liu/MonkeyOCRv2.git "$REPO"
fi

echo ">> creating conda env '$ENV_NAME' (Python 3.11)..."
conda create -y -n "$ENV_NAME" python=3.11
PYBIN="$CONDA_PREFIX/envs/$ENV_NAME/bin/python"
# when CONDA_PREFIX is not active, deduce the base
if [ ! -x "$PYBIN" ]; then
  BASE="$(conda info --base 2>/dev/null || echo "$HOME/anaconda3")"
  PYBIN="$BASE/envs/$ENV_NAME/bin/python"
fi

echo ">> PyTorch cu126 (download lungo)..."
"$PYBIN" -m pip install torch torchvision torchaudio --index-url "$CUDA_INDEX"

echo ">> dipendenze ms-swift..."
"$PYBIN" -m pip install transformers==4.57.1 accelerate==1.11.0 qwen_vl_utils==0.0.14
# optional flash-attn: uncomment it when your hardware supports it
# "$PYBIN" -m pip install flash-attn==2.8.3 --no-build-isolation
"$PYBIN" -m pip install -e "$REPO/parsing/train/ms-swift"

echo ">> downloading the model weights (HF)..."
cd "$REPO"
"$PYBIN" download_model.py -n MonkeyOCRv2-B-Parsing

echo ">> checking CUDA/GPU..."
"$PYBIN" -c "import torch; print('torch', torch.__version__, '| cuda:', torch.cuda.is_available())"

cat <<EOF

Setup complete. Configure the dashboard in the tabularium/.env file:
  TABULARIUM_TRAIN_REPO=$REPO
  TABULARIUM_TRAIN_ENV=$ENV_NAME
EOF
