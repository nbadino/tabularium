FROM paddlepaddle/paddle:3.3.0-gpu-cuda12.6-cudnn9.5@sha256:bb84347b6365c2980347cf784fc8be3eaa903472f5c40129cb65aaa634ebd776
ENV DEBIAN_FRONTEND=noninteractive PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 \
    HF_HOME=/root/.cache/huggingface
RUN apt-get update && apt-get install -y --no-install-recommends git curl ca-certificates python3-venv libgl1 libglib2.0-0 libgomp1 && rm -rf /var/lib/apt/lists/*
ARG PADDLEFORMERS_REPO=https://github.com/PaddlePaddle/PaddleFormers.git
ARG PADDLEFORMERS_REF=1d9f300811a6b11e249240953a145701c6f8df7f
RUN mkdir -p /opt/tabularium/PaddleFormers \
    && cd /opt/tabularium/PaddleFormers \
    && git init -q && git remote add origin "${PADDLEFORMERS_REPO}" \
    && git fetch -q --depth 1 origin "${PADDLEFORMERS_REF}" \
    && git checkout -q FETCH_HEAD
RUN python3 -m venv --system-site-packages /opt/tabularium/venv
ENV PATH=/opt/tabularium/venv/bin:$PATH
RUN python -m pip install --upgrade pip
RUN python -m pip install -e /opt/tabularium/PaddleFormers
RUN python -m pip install "triton>=3.1"
RUN python - <<'PY'
import json, pathlib
root=pathlib.Path('/opt/tabularium')
(root/'ready.json').write_text(json.dumps({
 'profile':'paddle','adapter_id':'paddleocr-vl','python':str(root/'venv/bin/python'),
 'repo':str(root/'PaddleFormers')}, indent=2))
PY

CMD ["sleep","infinity"]
