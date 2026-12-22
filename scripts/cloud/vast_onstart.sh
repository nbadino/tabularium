#!/usr/bin/env bash
# ==============================================================================
# Vast.ai onstart script for MonkeyOCRv2 vLLM Inference
# Put this script in the "onstart" field of the Vast.ai template to start the GPU
# server automatically every time the instance starts or resumes.
# ==============================================================================
set -euo pipefail
LOG_FILE="/var/log/vllm_startup.log"
exec > >(tee -a "$LOG_FILE") 2>&1

echo ">> [Vast.ai onstart] $(date): starting the automatic configuration..."
: "${MONKEYOCR_REF:?MONKEYOCR_REF required: set a verified commit SHA or tag in the instance env}"
: "${TABULARIUM_REF:?TABULARIUM_REF required: set the commit SHA or tag of the Tabularium repository}"

TABULARIUM_RAW_BASE="${TABULARIUM_RAW_BASE:-https://raw.githubusercontent.com/nbadino/tabularium}"

# Download and run the setup script. The ref is passed explicitly: the server must not start
# from non-reproducible `main` code.
mkdir -p /root/scripts
curl --fail --silent --show-error --location \
  "${TABULARIUM_RAW_BASE}/${TABULARIUM_REF}/scripts/cloud/setup_cloud_vllm.sh" \
  --output /root/setup_cloud_vllm.sh
chmod 700 /root/setup_cloud_vllm.sh

# Start the vLLM setup script in the background
bash /root/setup_cloud_vllm.sh --port 8888 --gpu-mem 0.90 --ref "$MONKEYOCR_REF" &
echo ">> [Vast.ai onstart] Processo vLLM lanciato in background."
