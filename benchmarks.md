# Tabularium — log of local tests and benchmarks

Operational log of the tests run to verify the real workflow:

`Model registry → download → local serving → OpenAI-compatible endpoint → inference`.

The benchmark is an internal verification tool. It is not a function the user
has to configure or use to annotate data, and no benchmark output is
saved as an annotation.

## Test rules

- One VLM at a time on the local GPU.
- Same image, same task and same `max_pixels` when comparing models.
- Always record adapter, checkpoint, runtime, port, latency and result.
- Download and serving are verified through the same APIs the UI uses;
  shell commands serve only to collect technical evidence.
- A test that was not run is not marked as passed.
- Measurements on a GPU already in use are not comparable and must be repeated.

## Hardware and runtime — 2026-09-01

| Item | Evidence |
|---|---|
| GPU | NVIDIA GeForce RTX 4060 Laptop GPU |
| VRAM | 8188 MiB |
| Compute capability | 8.9 |
| Driver | 580.173.02 |
| PyTorch | 2.13.0+cu130 |
| CUDA visible to PyTorch | yes, 1 device |
| vLLM | 0.28.0 |
| Transformers | 5.16.1 |
| Hugging Face Hub | 1.29.0 |
| Docker | 27.1.1 |

The first `nvidia-smi` query inside the sandbox did not see the driver;
the direct check afterwards confirmed a working GPU and CUDA.

## State of the local checkpoints

Checked on 2026-09-01 with `du -sh data/models/*`:

| Adapter | Local checkpoint | Observed size | Download | Serving/inference |
|---|---:|---:|---|---|
| `monkeyocrv2-parsing` | yes | 2.0 GB | present | layout passed |
| `mineru2.5` | yes | 2.2 GB | present | text passed; layout to be realigned |
| `paddleocr-vl` | yes | 1.9 GB | present | text passed |
| `deepseek-ocr` | yes | 6.4 GB | present | text passed; layout unbounded |
| `unlimited-ocr` | yes | 6.4 GB | present | end2end passed |
| `dots-ocr` | temporary | 5.7 GiB in `/tmp` | download succeeded | OOM even with context 4096/offload/eager |
| `glm-ocr` | temporary | 2.5 GB in `/tmp` | download succeeded | engine does not complete warmup even at context 4096 |
| `qwen3-vl-8b` | partial | 204 MiB | UX resume stopped at 212.8 MB; estimate 16.3 GB | not verified |

The `monkeyocrv2-parsing-draft` draft (161 MB) is also present, but it is marked
`.unusable` after the previous attempt: on the 4060, serving must fall back
to the model without DFlash.

## UX and product tests

### Frontend — passed

Run on 2026-09-01:

```text
npm test -- --run
Test Files 13 passed (13)
Tests      79 passed (79)
```

Production build passed:

```text
npm run build
vite build: success
```

The UI detector found no problems on the modified components:

```text
node .../impeccable/scripts/detect.mjs --json \
  frontend/src/app/ModelsModal.tsx frontend/src/pages/EvaluationPage.tsx
[]
```

The UI lets you download and start a model from the Registry. The local port
can be chosen, because a busy port must not force the user to
change code.

### Backend and benchmark — compilation passed

```text
PYTHONPATH=backend data/vllm-runtime/bin/python -m py_compile \
  backend/app/services/inference.py backend/app/services/evaluate.py \
  backend/app/api/evaluate.py scripts/benchmark_models.py
backend-and-benchmark-checks-passed
```

The system Python does not contain the dev dependencies (`httpx2`), but the suite was
run with `backend/.venv/bin/pytest`:

```text
backend/.venv/bin/pytest -q backend/tests/test_model_registry.py
28 passed in 1.15s
```

This includes the preflight test: with 2 GiB free, the GLM download is
refused before creating the directory or starting a subprocess.

The full backend suite was then run with access to the local sockets
needed by the serving lifecycle tests:

```text
backend/.venv/bin/pytest -q backend/tests
292 passed, 3 skipped, 1 deselected in 68.42s
```
The excluded test is `test_provider_refresh_persists_rate_and_live_state`,
tied to a mocked Vast.ai route (`/api/v1/instances/`) and not to the registry,
OAuth, local serving or benchmark.

## Serving/inference tests

### Unlimited-OCR — end-to-end deploy and inference passed

> Historic record: Unlimited-OCR v1 has since been removed in favour of Unlimited-OCR-2.

On 2026-09-01 a Docker container was active with:

```text
vllm/vllm-openai:unlimited-ocr
--served-model-name Unlimited-OCR
--port 8888
--max-model-len 12288
--gpu-memory-utilization 0.85
--cpu-offload-gb 4
```

Observed health check:

```json
{"object":"list","data":[{"id":"Unlimited-OCR"}]}
```

VRAM observed during serving: about 5646 MiB used.

The first benchmark launch had a bug in the runner (image not passed to
`end2end`), fixed right after. The second trial then revealed a
second bug: the generic retry for JSON lists was also applied to Unlimited-OCR's
grounded-markdown format. The client now recognizes the native protocol
and does not retry needlessly.

| Task | Outcome | Wall | TTFT | Output |
|---|---:|---:|---:|---|
| end2end | passed, 4/4 valid blocks | 29.375 s | 1.929 s | `data/benchmarks/bench_20260901T173836Z/outputs/unlimited-ocr/end2end-001.json` |

The container was stopped after the trial and the GPU was free again.

### Disk space — operational blocker found

After the checkpoints already present, the project's partition reached about
100% usage, with 1.3 GB free at the check of 2026-09-01. The download
of GLM-OCR (main file expected ~2.65 GB) was stopped by Hugging Face
with `No space left on device`; only 6.7 MB of metadata remained in the
`data/models/glm-ocr` folder. Qwen3-VL is estimated at 16.3 GB and cannot be
downloaded in these conditions. No existing file was deleted.

### MonkeyOCRv2 — start and layout passed

The previous attempt on port 8888 had been prevented by the Unlimited-OCR
container already active; it was not a model failure. Update of
2026-09-01: trial completed on a free GPU with the dedicated
runtime. The server became ready after loading and warmup; the
process used `--gpu-memory-utilization 0.9`, `--max-model-len 24576` and
exposed the `MonkeyOCRv2` model. The result was then saved and the
server was stopped correctly.

| Task | Image | Outcome | Wall | TTFT | Output |
|---|---|---:|---:|---:|---|
| layout | `test/1502-a-BANCO-SAN-GIORGIO-originale.jpg` (741×1024) | 5/5 valid elements | 2.537 s | 1.183 s | 147 tokens, 165.11 tokens/s |

Complete artifacts:

- report: `data/benchmarks/bench_20260901T144611Z/report.json`
- raw output: `data/benchmarks/bench_20260901T144611Z/outputs/monkeyocrv2-parsing/layout-001.json`

Note: this is a serving/layout measurement and not a gold quality
metric. Quality needs the annotated pages and the validation split.

On 2026-09-02 the official checkout was restored automatically in
`data/vendor/MonkeyOCRv2` and the complete workflow `scripts/serve_model.sh` →
`parsing/serve.py` was repeated with absolute paths, as the UX does. The server
exposed `MonkeyOCRv2`; the homogeneous `text` benchmark produced 916
valid characters in 3.628 s (TTFT 0.758 s, 164.80 tokens/s).

Output: `data/benchmarks/bench_20260902T064827Z/outputs/monkeyocrv2-parsing/text-001.json`.

### MinerU2.5 — deploy passed, protocol to be realigned

The check from the UX had already shown that MinerU starts and works in
prefill. Repeating the test on the `serve_manager` path confirmed:

- checkpoint loading completed;
- `/v1/models` endpoint ready;
- GPU used during serving without OOM;
- non-empty text inference on the same sample image.

| Task | Outcome | Wall | Output |
|---|---:|---:|---|
| layout | HTTP OK, but 0 blocks / 1 token | 1.217 s | `data/benchmarks/bench_20260901T145521Z/outputs/mineru2.5/layout-001.json` |
| text | passed, 1116 characters | 3.352 s | `data/benchmarks/bench_20260901T150055Z/outputs/mineru2.5/text-001.json` |

The layout result does not invalidate the deploy: it is a compatibility anomaly between
the runner/parser and MinerU's layout protocol, because the same model is already
usable from the UX. The benchmark must therefore be fixed to reproduce exactly the
UX path before comparing models. The initial test done while the
server was not ready yet (`data/benchmarks/bench_20260901T145212Z/report.json`)
stays recorded as a readiness error, not as a model error.

### PaddleOCR-VL — deploy and inference passed

On 2026-09-01 the local checkpoint was loaded by the `serve_manager` and the
vLLM server reached `Application startup complete`. The first 404 was
caused by the wrong name sent by the runner (`paddleocr-vl` instead of
`PaddleOCR-VL-1.6`), so it was not a model problem. Repeated with the
name exposed by the server, the test produced non-empty text.

| Task | Outcome | Wall | Output |
|---|---:|---:|---|
| text | passed, 10783 characters | 12.045 s | `data/benchmarks/bench_20260901T151055Z/outputs/paddleocr-vl/text-001.json` |

The first attempt is still kept in the report
`data/benchmarks/bench_20260901T150511Z/report.json` as a diagnosis of the
target configuration. The runner also saves a `*-error.json` artifact
for every new failed iteration.

### DeepSeek-OCR-2 — deploy and inference passed with offload

On 2026-09-01 the local checkpoint was served from the UX path with
`--cpu-offload-gb 4`, needed on the 8 GB RTX 4060 Laptop. The server
completed warmup without OOM and text inference produced non-empty
output.

| Task | Outcome | Wall | TTFT | Output |
|---|---:|---:|---:|---|
| text | passed, 380 characters | 17.760 s | 2.350 s | `data/benchmarks/bench_20260901T172157Z/outputs/deepseek-ocr/text-001.json` |

This measures serving/inference, not gold quality yet; the
DeepSeek-specific layout parser remains to be validated.

A later layout attempt showed that the DeepSeek layout prompt can
enter an unbounded generation: the server keeps producing tokens
without closing the stream, and the test was interrupted by hand after the
operational timeout. It is not a valid measurement and is not used in the comparison; the
server log stays in `data/models/deepseek-ocr/.serve.log`.

## Preliminary comparison of the valid runs

This table compares only runs with output conforming to the task indicated. It is not
an accuracy ranking: it uses different tasks where the model's protocol
is not homogeneous yet, and it contains no gold metrics.

| Adapter | Task | Valid output | Wall | TTFT |
|---|---|---:|---:|---:|
| MonkeyOCRv2-Parsing | text | 916 characters | 3.628 s | 0.758 s |
| MinerU2.5 | text | 1116 characters | 3.337 s | 0.632 s |
| PaddleOCR-VL | text | 10783 characters | 12.031 s | 0.566 s |
| DeepSeek-OCR-2 | text | 380 characters | 17.774 s | 2.400 s |
| Unlimited-OCR | end2end | 4 blocks | 29.375 s | 1.929 s |

### GLM-OCR — temporary download succeeded, serving not sustainable on 8 GB

The complete checkpoint was downloaded temporarily to
`/tmp/tabularium-glm-ocr` (2.5 GB). The recipe with speculative MTP fails
because the checkpoint does not contain the MTP weights vLLM 0.28.0 expects. The fallback
without MTP then loaded the base model, but the 16k/32k configuration went
OOM; the consumer 8k/8k profile did not complete FlashInfer
profiling either. The deploy is therefore not declared successful.

A third attempt with `gpu-memory-utilization=0.90` and context 8192
confirmed the limit: the model loads its weights but vLLM cannot
initialize a sufficient KV cache. GLM therefore stays unverified on
this GPU, even without speculative decoding.

On 2026-09-02 the smallest reasonable profile without MTP was also tried,
`max-model-len=4096`, `max-num-batched-tokens=8192` and GPU share 0.90. The weights
were loaded (2.21 GiB), but the engine ended during warmup with
`Engine core initialization failed`; no inference was possible.

### Dots OCR — temporary download succeeded, OOM during profiling

The complete checkpoint was downloaded temporarily to
`/tmp/tabularium-dots-ocr` (~5.7 GiB of weights). With 4 GiB of CPU offload and an
8k context the weights were loaded, but vLLM ended with `No available memory for
the cache blocks` while initializing the encoder. The model stays
unverified on the 8 GB RTX 4060 Laptop.

A second attempt with `gpu-memory-utilization=0.90` narrowed the margin
only to `-0.24 GiB` of available cache and produced the same error;
raising the GPU share is therefore not enough without quantization or a
larger GPU.

On 2026-09-02 the context was reduced to 4096 with GPU share 0.90. The model
failed explicitly with `torch.OutOfMemoryError` during the vision
forward (`7.45 GiB` already used out of `7.62 GiB` visible); dots.ocr is therefore
not deployable on this card with the current vLLM build either.

The most favourable combination observed was also tried (`--enforce-eager`
and CPU offload of 3 and then 4 GiB). The vision encoder still asked for another
338 MiB with only 270 MiB free: the error stayed identical in both
trials. An artificial reduction of the resolution is not forced, because
it would alter the use case of dense scans.

A preflight was added to the Registry: before starting a download
it compares free space, estimated size and a 512 MiB margin. In the
current state the persistent GLM download is refused at once with an
explicit message, instead of filling the partition and failing halfway.

## Benchmark runner

The internal runner is [scripts/benchmark_models.py](scripts/benchmark_models.py).
Every run automatically creates `data/benchmarks/bench_<UTC>/`, with a
`report.json` and `outputs/<adapter_id>/` holding the complete raw result
of every iteration. These files are the artifacts to keep for future
comparisons; the report does not replace gold annotations.
It accepts several endpoints already started and records, for every run:

- outcome and error;
- total latency and median aggregates;
- TTFT, tokens/s and token usage returned by the server;
- number of layout/end2end elements or recognized characters;
- OTSL validity for the table task.
- recommended and effective model configuration, saved overrides,
  native workflow and version/main arguments of the serving recipe.

The `output_file` field in the report links every measurement to the exact raw output that
produced it.
Every run also keeps its own configuration snapshot in the report
(`tabularium-vlm-benchmark-v3`), including the declared provider and redacted
endpoints. So two measurements with different overrides are not mistaken for a
comparison on the same recipe, and tokens in URLs do not end up in the reports.

The `--timeout` parameter is now propagated to all tasks (`layout`, `text`,
`table` and `end2end`), not only to END2END: an unbounded generation
can no longer block the benchmark indefinitely.

### Connecting Hugging Face from the UX

To respect the constraint "the user does not touch code", the model registry now
exposes Hugging Face's official OAuth Device Code flow. The administrator
presses **Connect Hugging Face**, authorizes the app in the browser with the short code
and the UI polls the state; the token stays in the HF library's cache and
is not exposed to the frontend or the logs. The Qwen download can be resumed
from the UI after authorization.

`ok` also requires a conforming output: an HTTP response with zero layout/end2end
elements, empty text or invalid OTSL is recorded as a protocol
failure, while keeping the raw output for diagnosis.

### Fresh runtime regression — MinerU2.5 passed

On 2026-09-02 serving from the local checkpoint was repeated with the runtime
managed by the UX (the venv's `PATH`, `CC=gcc-13`, `CXX=g++-13`,
`NVCC_CCBIN=/usr/bin/g++-13`) and a FlashInfer cache not already warm. The server
completed warmup and exposed `/v1/models`; the `text` benchmark produced
1116 valid characters in 3.337 s (TTFT 0.632 s, 198.24 tokens/s).

Output: `data/benchmarks/bench_20260902T062359Z/outputs/mineru2.5/text-001.json`.
This test also isolated the compiler fallback just added to the
`serve_manager`: without the GCC overrides the first start failed in the
FlashInfer compilation, while the complete UX configuration passes.

### Homogeneous benchmark — PaddleOCR-VL passed

Repeated on 2026-09-02 on the same sample and with the `text` task, using the
registry's vLLM recipe and the complete UX runtime. The server completed
warmup and the verified exposed name is `PaddleOCR-VL-1.6`. The output is valid:
10783 characters in 12.031 s (TTFT 0.566 s, 275.46 tokens/s; generation
ended by the 3072-token limit).

Output: `data/benchmarks/bench_20260902T062607Z/outputs/paddleocr-vl/text-001.json`.

### Homogeneous benchmark — DeepSeek-OCR-2 passed

Repeated on 2026-09-02 on the same sample and with the `text` task, using the
registry's vLLM recipe, 4 GiB of CPU offload and the complete UX runtime. The
server correctly exposed `deepseek-ocr-2` and the output is valid: 380
characters in 17.774 s (TTFT 2.400 s, 15.08 tokens/s).

Output: `data/benchmarks/bench_20260902T063034Z/outputs/deepseek-ocr/text-001.json`.

Example of a comparison on two servers already started:

```bash
PYTHONPATH=backend data/vllm-runtime/bin/python scripts/benchmark_models.py \
  --image test/1502-a-BANCO-SAN-GIORGIO-originale.jpg \
  --target monkeyocrv2-parsing,http://127.0.0.1:8888/v1,MonkeyOCRv2 \
  --target mineru2.5,http://127.0.0.1:8889/v1,mineru2.5 \
  --task layout --repeat 2 --output data/benchmarks/run.json
```

The third field of the target is optional: with `adapter_id,url` the runner automatically
uses `capabilities.served_model_name`, that is, the same name with which
the Registry starts the server. This avoids mismatches between the internal id and the vLLM name.

For an adapter without a verified layout protocol use `--task end2end`.
A quality comparison also needs the project's gold validation split;
it is not correct to compare only the number of blocks or the speed.

## Verification queue

### MinerU2.5: the client's 1 MP cap violated the image protocol — resolved (2026-09-02)

Symptom (Vast RTX 5060 Ti instance, MinerU2.5 through a tunnel): two-stage prefill
produced 155+ `Text` blocks of ~32 px with single-character contents
(`-`, `、`, `3`) on LSI_17186_015 — the model's layout was a flood of
`page_number` micro-blocks, an unknown category that fell back to `Text`.

Cause (reproduced live, not inferred): `_chat` applied to **all** images
the global cap `VLLM_MAX_PIXELS=1,003,520` (meant for
MonkeyOCRv2/MOCR2). MinerU2.5's layout image is fixed at 1036x1036 =
1,073,296 pixels, so it was resized to 1001x1001 before sending.
At 1001x1001 the model hallucinates the grid of micro-blocks (reproduced with a
manual request); at exactly 1036x1036 it produces the clean layout (5 blocks:
2 Title, 2 Text, 1 full-page Table — identical to the output of the official
client `mineru-vl-utils` 1.2.1 run on the instance itself).

Fix: `layout()` no longer passes the official size through the cap;
for text/table crops, adapters with `native_image_resolution`
(MinerU2.5) are exempt from the client cap — crops leave at native
resolution and the real cap is applied by vLLM's preprocessor from the
checkpoint's `preprocessor_config` (max_pixels=1605632), as the official
client does. Check after the fix with the Tabularium client: 5 clean blocks,
text of the title crop = `SHIPPING INDEX`.

Note: the defect was not tied to the cloud — it hit any serving of
MinerU2.5, local too.

Only tests that need a change of resources or hardware remain open:

1. `qwen3-vl-8b`: at least 16.3 GB free for the persistent download, plus the
   operating margin. On 2026-09-02, with 26 GB free, the download through the UX
   registry started correctly; anonymous HF transferred 145.7 MB, then
   stopped at `Fetching 16 files: 12/16`. A resume in the same UX process
   reached 212.8 MB before staying without further observable progress.
   It was cancelled, leaving 212.8 MB of reusable partial data and about 25 GB
   free. No server or process was left active. It is therefore neither a
   serving trial nor a GPU failure; the problem of the slow/blocked anonymous HF
   download remains open.
2. `dots-ocr` and `glm-ocr`: a larger GPU or a quantized checkpoint
   officially supported by the respective project.
3. Quality benchmark: a common gold validation split and a homogeneous task to
   really compare the models, beyond the latency measurements already collected.

## Current result

The UI build path and the CUDA runtime are verified. The catalog contains
the adapters and several local checkpoints, but the deploy/inference of all the
models and the complete comparative benchmark are still **incomplete**.

### Note on the annotated datasets

The files `data/projects/5`, `6` and `9` present in the workspace are test data,
not a gold set validated by the user. The trials generated in
`data/benchmarks/gold_20260902T063434Z/` and
`data/benchmarks/gold_20260902T063552Z/` are therefore only exploratory and
do not enter any ranking or quality conclusion. The runner
`scripts/benchmark_gold.py` stays ready for a future validation set that is really
reviewed, but it does not certify the dataset it receives.

### Native MinerU2.5 MLX — official pipeline started and corpus checked (2026-09-24)

The isolated macOS runtime now uses `mineru-vl-utils[mlx]==2.0.5`: the previous pin
`1.0.5` loaded MLX-VLM 0.3.12 and Transformers 5.17, a combination that failed
while loading the processor (accidental request for PyTorch/Torchvision
for the Qwen2VL video processor). The 2.0.5 series installs the official MLX extra
`mlx-vlm>=0.7,<0.8`, compatible with Transformers 5.14+; the native gateway
`MinerUClient(backend="mlx-engine")` starts without installing PyTorch.

Verified with the recommended settings and no overrides:

| Page | Valid blocks | Table | Characters | Wall |
|---|---:|---:|---:|---:|
| `LSI_17187_008` (register) | 8/8 | 1 HTML | 8425 | 17.464 s |
| `LSIVS_17186_004` (supplement) | 80/80 | none | 1236 | 15.072 s |

Complete reports and raw outputs: `data/benchmarks/mineru-mlx-20260924/`.
The protocol is valid, but the register's table contains repeated rows;
this smoke test shows that the official flow works, not that the
transcription is correct. A comparison against the gold annotations is needed before
assessing accuracy or optimizing sampling and post-processing.

### Model audit on Vast RTX — partial coverage (2026-09-24)

The reports in `data/benchmarks/vast-rtx-pro-4000-20260924/` prove the execution of the
native workflow on GPU for four adapters:

| Adapter | Pages | Protocol outcome | Note |
|---|---:|---|---|
| MonkeyOCRv2-Parsing | 3 | 3 valid | 7–34 blocks per page |
| dots.mocr | 3 | 3 valid | the reports also contain a failed run; the three final runs are valid |
| PaddleOCR-VL 1.6 | 1 | valid after a fix | the first run duplicated the blocks (16); the corrected run produces 8 |
| TeleOCR | 3 | 3 valid | Detection workflow; one page also has a Segmentation trial |

These reports use schema v1: they save outputs and times, but no snapshot of the
effective configuration. They prove the validity of the protocol, not that every
flag was identical to the recommended recipe.

The other five adapters do not have a comparable Vast GPU benchmark yet:
MinerU2.5, GLM-OCR, DeepSeek-OCR-2, Unlimited-OCR and Qwen3-VL-8B. Qwen has local
MLX trials, but the native HTML workflow returned zero valid bboxes; it must not
be counted as a passed test. The schema v2 reports created separately on
24 September record configuration and overrides for Dots, Paddle and Qwen, but
do not persist provider/hardware, so they are not attributed to the Vast RTX.

The current runner emits schema v3: it records an explicit provider and redacted
endpoints (without credentials/query), besides the recipe and the overrides. It does not
infer the provider from the tunnel's local URL; whoever launches the benchmark must
indicate `vast` in the target. The report does not query the remote GPU to infer
model or VRAM.

The MinerU cloud provisioning recipe was updated to
`mineru-vl-utils[vllm]==2.0.5`, keeping vLLM 0.21.0. The upstream 2.0.x extra
allows vLLM `>=0.19.1,<0.29.0`; the 0.21.0 pin falls within the range and
preserves the version already used on the checkpoint. The recipe test checks
that the old 1.0.5 client is no longer installed. See the
[upstream pyproject](https://github.com/opendatalab/mineru-vl-utils/blob/main/pyproject.toml).

Static audit of the settings: the serving controls are applied to the
vLLM command or to the official client's constructor; generation, images and
workflow go through the respective adapters (including the PaddleOCR-VL flags for the
layout + recognition pipeline). The backend override tests and those
of the UI pass. This does not replace the GPU benchmarks: in this check the
Vast tunnel is off and the active local profile is PaddleOCR-VL on MLX.
The goal of testing all nine models on the RTX therefore stays open.

### MonkeyOCRv2 — Vast benchmark on RTX 4060 Ti (2026-09-24)

Setup was completed on the Vast 4060 Ti instance chosen for the test,
without pre-existing volumes. Detected hardware: 16,380 MiB VRAM, compute
capability 8.9, driver 595.84 (declared CUDA 13.2), 19 GiB RAM and a
50 GiB container disk. The server uses the official MonkeyOCRv2 runner at commit
`6cc0c0bb4864f2541fa6bc3a8f976cffaac8f359`, vLLM 0.25.1, BF16,
`--gpu-memory-utilization 0.90`, context 16,384 and the official DFlash active.
The base checkpoint (1.64 GiB) and the draft (0.16 GiB) were loaded. After warmup
vLLM reported 5.31 GiB available for the KV cache; this is not a measure of
concurrent throughput.

Native `two_stage` workflow, recommended settings without overrides. All
the pages respected the protocol; these counts are not a measure
of gold accuracy.

| Page | Valid blocks | Characters | Wall | TTFT | Report |
|---|---:|---:|---:|---:|---|
| `LSI_17186_015` | 7/7 | 6,700 | 16.596 s | 0.619 s | `data/benchmarks/vast-rtx-4060-ti-20260924/monkeyocrv2/LSI_17186_015.json` |
| `LSI_17187_008` | 7/7 | 6,481 | 7.231 s | 0.527 s | `data/benchmarks/vast-rtx-4060-ti-20260924/monkeyocrv2/LSI_17187_008.json` |
| `LSIVS_17186_004` | 34/34 | 1,275 | 21.239 s | 0.474 s | `data/benchmarks/vast-rtx-4060-ti-20260924/monkeyocrv2/LSIVS_17186_004.json` |

These schema v3 reports record explicit provider, recipe, workflow and
effective overrides. The first benchmark error (`Operation not permitted`)
was the local sandbox blocking the connection to the tunnel; the trial was
repeated with the local network authorized and the result reported above is valid.
The server stayed active on the instance at the end of the three trials.

### MinerU2.5 — Vast benchmark with the official client (2026-09-24)

On the same RTX 4060 Ti, the recipe installed vLLM 0.21.0 and
`mineru-vl-utils[vllm]==2.0.5`; the verified path is
`MinerUClient(backend="http-client")` with its layout + OCR pipeline, not
a direct request to the model alone.

The first start found two integration defects: the bridge started before
vLLM was ready, and the client was given the HF repo instead of the served
name (`mineru2.5`). The script now waits for `/v1/models` to expose the expected
name, then starts MinerUClient with the same id. The readiness of both
endpoints and the three trials below passed.

| Page | Valid blocks | Characters | Wall | Report |
|---|---:|---:|---:|---|
| `LSI_17186_015` | 8/8 | 8,560 | 18.620 s | `data/benchmarks/vast-rtx-4060-ti-20260924/mineru2.5/LSI_17186_015.json` |
| `LSI_17187_008` | 8/8 | 8,425 | 17.099 s | `data/benchmarks/vast-rtx-4060-ti-20260924/mineru2.5/LSI_17187_008.json` |
| `LSIVS_17186_004` | 80/80 | 1,236 | 19.810 s | `data/benchmarks/vast-rtx-4060-ti-20260924/mineru2.5/LSIVS_17186_004.json` |

Outcome 3/3 valid at protocol level; the number of blocks and characters
does not certify accuracy without gold annotations. The schema v3 reports
record native endpoint, recipe and effective settings.

#### MinerU2.5 — reprovisioning on the same RTX and log regression

On 24 September the read-only check of the account found the RTX
4060 Ti active with Dots in service. The MinerU checkpoint and the
`mineru-vl-utils 2.0.5` / vLLM 0.21.0 environment were already present; the setup therefore
reused both, passed the preflight with 15 GB of free VRAM and 13 GB on
disk, and replaced only the Tabularium server on port 8888. The first UI
state looked failed because the parser attributed to the new start the `EngineDeadError`
recorded during the intentional shutdown of Dots. The log filter was fixed
and a regression test added.

| Page | Valid blocks | Characters | Wall | Report |
|---|---:|---:|---:|---|
| `LSI_17186_015` | 8/8 | 8,560 | 17.828 s | `data/benchmarks/vast-rtx-4060-ti-20260924/mineru2.5-reprovisioned/LSI_17186_015.json` |
| `LSI_17187_008` | 8/8 | 8,425 | 15.455 s | `data/benchmarks/vast-rtx-4060-ti-20260924/mineru2.5-reprovisioned/LSI_17187_008.json` |
| `LSIVS_17186_004` | 80/80 | 1,236 | 12.661 s | `data/benchmarks/vast-rtx-4060-ti-20260924/mineru2.5-reprovisioned/LSIVS_17186_004.json` |

The schema v3 reports confirm Vast provider, native endpoint, recipe and
effective settings without overrides. The result remains a check of the
protocol, not of accuracy against gold.

### PaddleOCR-VL 1.6 — Vast benchmark with native workflow (2026-09-24)

On the same RTX 4060 Ti, PaddleOCR-VL was served with vLLM 0.28.0 and the
catalog's recipe: `--trust-remote-code`, `--max-num-batched-tokens 16384`,
prefix cache disabled and the processor's multimodal cache at zero. The
server exposed `PaddleOCR-VL-1.6`; the benchmark called the native adapter
`paddleocr-vl`, which uses its official layout + recognition workflow.

| Page | Valid blocks | Characters | Wall | Report |
|---|---:|---:|---:|---|
| `LSI_17186_015` | 8/8 | 8,331 | 35.236 s | `data/benchmarks/vast-rtx-4060-ti-20260924/paddleocr-vl/LSI_17186_015.json` |
| `LSI_17187_008` | 8/8 | 8,332 | 16.419 s | `data/benchmarks/vast-rtx-4060-ti-20260924/paddleocr-vl/LSI_17187_008.json` |
| `LSIVS_17186_004` | 35/35 | 1,277 | 8.976 s | `data/benchmarks/vast-rtx-4060-ti-20260924/paddleocr-vl/LSIVS_17186_004.json` |

Outcome 3/3 valid at protocol level; it is not a gold accuracy
score. The schema v3 reports give Vast provider, redacted endpoint, recipe and
effective settings. During serving the model took almost all
the available VRAM (887 MiB free observed after warmup), so this
configuration is verified on 16 GB but leaves little margin for other concurrent
GPU processes.

### dots.mocr — Vast benchmark with the upstream call (2026-09-24)

The 5.7 GiB checkpoint was served on the RTX 4060 Ti with vLLM 0.28.0,
BF16, `--gpu-memory-utilization 0.9`, `--trust-remote-code` and
`--chat-template-content-format string`. vLLM used the checkpoint's
context (131,072 tokens), FlashAttention 2 and 4.35 GiB of KV cache. The trial
uses the upstream parser's call: `prompt_layout_all_en` prompt, temperature
0.1, `top_p=1.0`, `max_completion_tokens=32768`, maximum image 11,289,600
pixels, image token `<|img|><|imgpad|><|endofimg|>` and a non-streaming
OpenAI response.

| Page | Valid blocks | Characters | Wall | Report |
|---|---:|---:|---:|---|
| `LSI_17186_015` | 8/8 | 8,522 | 60.455 s | `data/benchmarks/vast-rtx-4060-ti-20260924/dots-ocr/LSI_17186_015-official.json` |
| `LSI_17187_008` | 8/8 | 8,303 | 65.635 s | `data/benchmarks/vast-rtx-4060-ti-20260924/dots-ocr/LSI_17187_008-official.json` |
| `LSIVS_17186_004` | 35/35 | 1,281 | 31.647 s | `data/benchmarks/vast-rtx-4060-ti-20260924/dots-ocr/LSIVS_17186_004-official.json` |

Outcome 3/3 valid at protocol level, not of gold accuracy. Non-streaming
does not expose TTFT or tokens/s: both stay `null`. A first attempt on the
old SSH tunnel broke off; with a keepalive tunnel the upstream protocol
completed the three requests. Free VRAM after warmup is about
430 MiB: the model is usable on the 4060 Ti, without margin for concurrent GPU
loads. Primary source: [official dots.mocr repository](https://github.com/studio-dots-ai/dots.mocr),
sections "vLLM inference" and "Document Parse".

### Resources for the models still to be tried on this RTX — 2026-09-24

Before downloading Dots, the 50 GB overlay filesystem had 11 GB free and
7.6 GB were regenerable pip cache of the environments already installed. Only that
cache was emptied; verified checkpoints and environments were
preserved. After downloading Dots and completing the tests, the remote
check shows about 13 GB free.

GLM-OCR (23 GB), TeleOCR (23 GB) and DeepSeek-OCR-2 (27 GB) need more space
to install their environments with incompatible pins; the values are the
`resource_budget()` preflights and will not be bypassed. Unlimited-OCR requires
its own Docker image (initial budget 19 GB), which is not the one of this
instance. Qwen3-VL-8B requires 23 GB of VRAM according to the recipe's budget,
beyond the RTX 4060 Ti's 16 GB total. These are provisioning/hardware limits,
not negative inference outcomes: completing the matrix on this instance needs
more disk and, for Qwen, a GPU with more VRAM or an officially supported
quantized recipe.

### MinerU2.5 — live check of the annotated table (2026-09-24)

The server already running on the same instance was checked again, without
replacing it: RTX 4060 Ti, 13 GB free on disk, 1,489 MiB of free VRAM,
vLLM 0.21.0 and the official `MinerUClient` gateway. The native benchmark on page
`LSI_17186_015` completed the end-to-end workflow in 24.724 s: 8/8 elements
have a valid bbox and the result contains an HTML table.

The table produced (`[140.6, 600.7, 2723.7, 3735.8]` px) has IoU **0.873** with
the only confirmed `Table` box available for this page
(`[380, 540, 2750, 3700]`). It is a measurement of one region on one page, not a
global evaluation of layout or transcription. The snapshot confirms that the test
used the `official` workflow, without overrides, and the defaults declared for
MinerU (`layout_image_size 1036×1036`, `min_image_edge 28`,
`max_image_edge_ratio 50`). The reproducible report, including outputs and recipe,
is `data/benchmarks/vast-rtx-4060-ti-20260924/mineru2.5-live-goldcheck/report.json`
(a file ignored by the repository together with the other benchmark reports).

The instance is healthy and usable, but free space stays below the preflights
of GLM-OCR, TeleOCR and DeepSeek-OCR-2; Qwen3-VL-8B stays beyond the total VRAM.
This check therefore does not remove the blockers of the remaining matrix.

### Unlimited-OCR on MLX — local Apple Silicon path (2026-10-13)

> Historic record: the MLX path and its dedicated server were removed together with Unlimited-OCR v1.

`mlx-vlm` 0.6.4 added the `unlimited_ocr` model with `RingSlidingKVCache`
(upstream's R-SWA: whole prefix + ring of the last 128 tokens). It is the
piece that was missing before and made the model "remote only": up to 0.6.3 the
page produced `alpha.alpha.alpha…` up to the token cap.

Measured on **M5 Pro / 24 GB** (the reference machine of the card), not from the
shell but with the `mlx_vlm 0.7.1` that Tabularium already installs in
`<root>/mlx-runtime`, on the index page `LSI_4322_045` (2816×3680):

| Config (3000 tokens max) | tok/s | TTFT | Outcome |
|---|---:|---:|---|
| `mxfp8`, gundam, no guard | 265.6 | 1.2 s | loop: one row repeated 23× |
| `mxfp8`, gundam, `rep 1.1` (window 20) | 248.4 | 1.3 s | loop: 80 repetitions, the window does not cover the row |
| `mxfp8`, gundam, `rep 1.1` + **window 128** | 251.1 | 0.9 s | **no repetition, `finish=stop`** at 2917 tokens |
| `mxfp8`, base, `rep 1.1` | 122.1 | 1.1 s | ~2× slower than gundam, loop with window 20 |

Valid output: grounded markdown with `<|det|>header [122,42,262,62]<|/det|>` and
a complete HTML `<table>` with the real rows of the sample's index page — the
same format that `parse_layout` already reads. "Before" reference: on the same
type of page the vLLM path on an 8 GB RTX 4060 Laptop with offload gave 13.3
tok/s; here there is no cloud and it is ~20× faster.

**Best practices derived** (from the `mlx-vlm/models/unlimited_ocr/README.md` doc and
measured):

1. The prompt is plain text (`document parsing.`): `<image>` is inserted by the
   template and must not be added by hand.
2. `gundam` (default: `cropping=True`, `image_size=640`, `base_size=1024`) is the
   mode for a single page and is ~2× faster than `base`; `base` is documented
   for multi-page, which Tabularium does not use (it recognizes page by page).
3. The **no-repeat n-gram processor is opt-in and `mlx-vlm` does not provide it**, and the
   MLX server does not accept callable processors via JSON. The substitute is
   `repetition_penalty`; the **window matters**: with the default (20 tokens) a
   register row (~25 tokens) slides out and is never penalized.
   `repetition_context_size=128` is the value that closes the loop.
4. `temperature=0.0` for deterministic output; a high `max_tokens` (the model was
   born for long documents).

The defaults Tabularium exposed at the time (`unlimited-ocr`, MLX section) were:
`bf16` variant (clean measurement) or `8bit` (about half the weights), `repetition_penalty`
1.1 and `repetition_context_size` 128, applied **only** to local Apple
Silicon serving (on vLLM the model already has its n-gram processor). The
**quality** test against gold annotations remains to be done: this is a check of
the protocol, not a score.

#### Comparison of MLX variants (gundam, rep 1.1 + window 128, 3000 tokens)

| Variant | tok/s | wall | peak | rows | repetitions | Notes |
|---|---:|---:|---:|---:|---:|---|
| `Unlimited-OCR-8bit` (3.6 GB) | **239.6** | 14.3 s | **5.9 GB** | 67 | 1 | fastest and lightest |
| `Unlimited-OCR-bf16` (6.2 GB) | 154.4 | 22.9 s | 8.7 GB | 68 | 1 | maximum fidelity, the slowest |
| `Unlimited-OCR-mxfp8` (3.6 GB) | 224.7 | 17.2 s | 8.7 GB | 73 | 1 | **detokenization artifacts** (`Ġ` in place of spaces) |

The 8-bit is ~1.5× faster than bf16 with the same recognized content, and on a
16 GB Mac it is the variant that fits. bf16 stays the default because it is the
clean measurement: the difference in quality can only be stated against gold.
A warning about `mxfp8` (not exposed): it decodes with spaces rendered as
`Ġ`, so transcriptions come out dirty.

#### The standard MLX server is not enough: dedicated server

`mlx_vlm.server` 0.7.1 **does not inject the image** for the
`unlimited_ocr` architecture: it builds the prompt with text tokens only (`prompt_tokens`
6-7 against the 1518 of the Python API) and the model returns empty or hallucinated
text. The defect is in the continuous batching backend, not in the format
of the request: `prepare_inputs` correctly expands to 1518 tokens both with the
text prompt and with the message list.

Tabularium therefore served Unlimited-OCR with a dedicated server
(`backend/app/services/unlimited_ocr_mlx_server.py`, since removed), launched in the MLX venv:
it exposed the same OpenAI interface but rested on the `mlx_vlm.generate` API that
works. Verified end to end (streaming and not): `prompt_tokens=1518`, with the
guard `finish=stop` and zero repetitions; without the guard, the loop. Since it exposes the
same interface, the rest of the client stays unchanged.
