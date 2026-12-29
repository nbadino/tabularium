FROM pytorch/pytorch:2.6.0-cuda12.4-cudnn9-runtime@sha256:77f17f843507062875ce8be2a6f76aa6aa3df7f9ef1e31d9d7432f4b0f563dee
ENV DEBIAN_FRONTEND=noninteractive PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 \
    HF_HOME=/root/.cache/huggingface
RUN apt-get update && apt-get install -y --no-install-recommends git curl ca-certificates python3-venv libgl1 libglib2.0-0 libgomp1 && rm -rf /var/lib/apt/lists/*
ARG LLAMA_FACTORY_REPO=https://github.com/hiyouga/LLaMA-Factory.git
ARG LLAMA_FACTORY_REF=6f0ec85c4aca070985c00aaf9f4984f6d84bc759
RUN mkdir -p /opt/tabularium/LLaMA-Factory \
    && cd /opt/tabularium/LLaMA-Factory \
    && git init -q && git remote add origin "${LLAMA_FACTORY_REPO}" \
    && git fetch -q --depth 1 origin "${LLAMA_FACTORY_REF}" \
    && git checkout -q FETCH_HEAD
RUN python -m venv --system-site-packages /opt/tabularium/venv
ENV PATH=/opt/tabularium/venv/bin:$PATH
RUN python -m pip install --upgrade pip
RUN python -m pip install -e /opt/tabularium/LLaMA-Factory
RUN python -m pip install -r /opt/tabularium/LLaMA-Factory/requirements/metrics.txt
RUN python -m pip install "transformers==5.8.0"
RUN python - <<'PY'
import json, pathlib
import torch, transformers
root=pathlib.Path('/opt/tabularium')
(root/'ready.json').write_text(json.dumps({
 'profile':'glm','adapter_id':'glm-ocr','python':str(root/'venv/bin/python'),
 'repo':str(root/'LLaMA-Factory'),'torch':torch.__version__,
 'transformers':transformers.__version__}, indent=2))
PY

CMD ["sleep","infinity"]
