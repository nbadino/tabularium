"""Contracts for domain profiles and model adapters.

The database keeps rich, model-independent annotations. An adapter translates that schema into
the prompts, formats and constraints of the chosen model. MonkeyOCRv2 is the first adapter, not
the application's global contract.

Every adapter declares its identity and its OCR protocol. The download and serving recipes live
in `model_registry.py` and `serve_recipes.py`, so framework and flags depend on the selected
runtime. Support for inference and fine-tuning stays declared separately in the capabilities.
"""
from __future__ import annotations

import json
import math
import re
import shlex
from dataclasses import asdict, dataclass, field, replace
from html import escape
from html.parser import HTMLParser
from pathlib import Path
from typing import Protocol

from .. import config
from ..models import indra_lloyds as indra_lloyds_spec
from ..models import indra_ocr as indra_spec
from ..models import ocria_nano as ocria_nano_spec
from ..models import monkeyocrv2 as reference
from ..models.indra_ocr import INDRA_LABELS
from ..models.types import FAMILY_FORMULA, FAMILY_TABLE, FAMILY_TEXT, GLM_TRAIN_PROMPTS
from ..models.xiaomi_ocr import XIAOMI_PAGE_MAX_EDGE, XIAOMI_TASK_PROMPTS

from .model_labels import (
    DEEPSEEK_LABELS,
    GLM_LABELS,
    LLAMAINDEX_LABELS,
    LIGHTON_LABELS,
    SURYA_LABELS,
    UNLIMITED2_LABELS,
    MINERU_LAYOUT_LABELS,
    MINERU_NATIVE_LABELS,
    QWEN3_LABELS,
    TELEOCR_LABELS,
)


@dataclass(frozen=True)
class ModelCapabilities:
    """Capabilities declared by a training/inference backend."""

    adapter_id: str
    display_name: str
    tasks: tuple[str, ...]
    coordinate_system: str
    table_format: str | None
    training_types: tuple[str, ...]
    inference_modes: tuple[str, ...]
    hardware: tuple[str, ...]
    geometry: tuple[str, ...] = ("bbox",)
    reading_order: bool = True
    languages: tuple[str, ...] = ("en",)
    # --- installation/training recipe --------------------------------------
    hf_repo: str = ""
    hf_revision: str | None = None
    # The files that make the model's folder a complete installation, for a model
    # that is not a Hugging Face checkpoint. Empty = the checkpoint rule
    # (`config.json` plus weights), owned by `model_registry.is_installed`.
    install_files: tuple[str, ...] = ()
    approx_size_gb: float | None = None
    license_note: str = ""
    # Logical toolchain id: "ms-swift" | "llama-factory" | "unsloth" | "community" | "none" (no
    # training supported yet).
    train_toolchain: str = "none"
    # "vllm-openai" (OpenAI-compatible endpoint through a direct `vllm serve`) |
    # "teleocr-native" (official TeleOCR runner with `vllm-async-engine`) | "docker-vllm-openai"
    # (same endpoint, but launched inside a dedicated Docker image because the architecture is
    # not in the stable pip wheel) | "custom" | "none".
    serve_backend: str = "none"
    # Name the OpenAI-compatible client must pass in the request's "model" field (vLLM's
    # `--served-model-name`). `None` = decided elsewhere (MonkeyOCRv2 is configured from the UI
    # today, historically "MonkeyOCRv2").
    served_model_name: str | None = None
    # Hugging Face repo of the draft for speculative decoding, when the model publishes one
    # (MonkeyOCRv2: DFlash). Empty = no draft.
    draft_hf_repo: str = ""
    # Docker image serving requires, when the architecture is not in the stable pip wheel
    # (`serve_backend="docker-vllm-openai"`). Declaring it here instead of deducing it from the
    # argv lets `serve_manager` download it in an explicit phase, instead of leaving `docker
    # run` to do it in silence.
    serve_image: str = ""
    # Context the adapter serves the model with: the `serve_command`'s `--max-model-len` when it
    # sets one, otherwise the checkpoint's default. The client needs it so as not to ask for
    # more output tokens than exist: a request with `max_tokens` beyond the context is refused
    # by the server with a 400, not truncated.
    max_model_len: int = 16384
    # Maturity of the product path: a model can be downloadable without
    # inference/export/training being verified together yet.
    maturity: str = "catalog"
    # Where the model can be served *locally*. `vllm` is the CUDA path (Linux, or Windows
    # through WSL2); `mlx-vlm` is the Apple Silicon path, which covers only the architectures
    # really present in `mlx-vlm` — not all of them. A model without `mlx-vlm` does not run
    # locally on a Mac, and the UI says so instead of offering a button that fails.
    local_runtimes: tuple[str, ...] = ("vllm",)
    # Repository loaded by the declared MLX path. It can be a quantised Metal checkpoint or the
    # official repo loaded by the vendor's native backend; the manager chooses the runner from
    # the adapter.
    local_mlx_repo: str = ""
    # The advanced MLX controls in Settings correspond to mlx-vlm's CLI/API options. A vendor
    # backend that uses MLX internally does not expose them automatically (e.g. MinerUClient
    # `mlx-engine`).
    local_mlx_settings: bool = False
    # Cautious fraction of the source weights resident on MLX. Quantised MLX checkpoints use the
    # global factor; native non-quantised loaders can declare their own.
    local_mlx_weight_factor: float | None = None
    # Selectable MLX variants, as (label, Hugging Face repo) pairs. `local_mlx_repo` stays the
    # default; these are the published alternatives of the same conversion (e.g. an 8-bit
    # lighter than the bf16). Empty = a single choice, the default.
    local_mlx_repo_choices: tuple[tuple[str, str], ...] = ()
    # Weight factor per variant, as (repo, factor) pairs: how much that variant weighs compared
    # with the source weights. Without it every variant counts as `local_mlx_weight_factor` and
    # the 8-bit would look as large as the bf16: an 8 GB Mac was denied the model because of the
    # variant it does not use.
    local_mlx_variant_weight_factors: tuple[tuple[str, float], ...] = ()
    # Recommended repetition penalty for the MLX path. It serves models whose official recipe
    # rests on an n-gram logits processor that `mlx-vlm` does not provide (see Unlimited-OCR):
    # without it, long generation goes into a loop. None = no guard imposed, mlx-vlm's defaults
    # hold.
    local_mlx_repetition_penalty: float | None = None
    # Window over which the penalty looks back. mlx-vlm's default is 20 tokens: too short for a
    # repeated register row (~25 tokens), which slides out of the window and is never penalised.
    # 128 covers it.
    local_mlx_repetition_context_size: int = 0
    # Window of the *presence penalty*. Qwen3-VL officially prescribes it at 1.5 as the main
    # defence against repetitions, but mlx-vlm applies it over 20 tokens
    # (`DEFAULT_REPETITION_CONTEXT_SIZE`): shorter than a register row, so it does not see the
    # repetition. Raising it (128–256) is the only way to make the official penalty effective on
    # the MLX path. 0 = mlx-vlm's default.
    local_mlx_presence_context_size: int = 0
    # Does the adapter accept a text hint appended to the table prompt? True only for models
    # whose table prompt is a natural-language instruction (MonkeyOCRv2/GLM-OCR/TeleOCR). False
    # for those using a protocol token or a native pipeline (Qwen `qwenvl html`, Paddle/MinerU
    # `Table Recognition:`, DeepSeek grounded markdown) or without the table task: there an
    # addition would be out-of-distribution text or would break the mode. It is the gate that
    # keeps the project hint from ending up where it is not understood.
    accepts_prompt_hint: bool = False


class ModelAdapter(Protocol):
    adapter_id: str
    capabilities: ModelCapabilities

    def prompt_for(self, task: str, label: str | None = None) -> str | None: ...

    def serialize_target(self, task: str, value: object) -> str: ...

    def serve_command(self, model_path: str, port: int) -> list[str] | None: ...

    def request_overrides(self, task: str) -> dict: ...


class MonkeyOCRv2ParsingAdapter:
    """Adapter for the official MonkeyOCRv2-Parsing/ms-swift format."""

    adapter_id = "monkeyocrv2-parsing"
    # The official parsing CLI uses get_layout() followed by recognition per
    # block. END2END is an optional official prompt, not its default pipeline.
    native_prefill_mode = "two_stage"
    # Official cap: `parsing/parse.py --max-pixels` (default 1003520) is propagated as
    # `MOCR2_MAX_PIXELS` to every call, end2end included. On archival documents it is also what
    # keeps the decoder from looping on coordinates when it receives the original 11 MP.
    end2end_max_pixels = reference.PARSE_MAX_PIXELS
    end2end_max_tokens = 12_288
    # `core_runner.batch_inference_with_repeat_retry(..., max_tokens=5000)`.
    text_max_tokens = 5000
    # `core_runner._chat_completion` sends `"temperature": 0` on every call (only the
    # repeat retry raises it). Without it vLLM would apply the checkpoint's
    # generation_config.json, which samples at 0.6.
    recommended_generation = {"temperature": 0.0}
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="MonkeyOCRv2-Parsing",
        tasks=("layout", "text", "table", "formula"),
        coordinate_system="normalized-0-1000",
        table_format="otsl",
        training_types=("lora", "full"),
        inference_modes=("vllm", "cpu"),
        hardware=("cuda", "cpu-inference"),
        geometry=("bbox", "polygon"),
        reading_order=True,
        languages=("en", "multilingual-partial"),
        hf_repo=reference.HF_REPO,
        approx_size_gb=1.5,
        license_note="",
        train_toolchain="ms-swift",
        serve_backend="vllm-openai",
        # `scripts/serve_model.sh` delegates to the official repo's `serve.py`, which registers
        # the model on /v1/models as "MonkeyOCRv2" (the same default as `config.VLLM_MODEL`).
        # Without this field, starting from the model registry saved `adapter_id` as the
        # requested name and every call failed with "model 'monkeyocrv2-parsing' not exposed".
        served_model_name="MonkeyOCRv2",
        max_model_len=24576,  # see scripts/serve_model.sh
        # Official README (news 2026.07.24): DFlash enables vLLM serving with speculative
        # decoding, "up to 2x faster inference". Supported only for the B-Parsing variant.
        draft_hf_repo="zenosai/MonkeyOCRv2-B-Parsing-DFlash",
        maturity="supported",
        local_runtimes=("vllm",),
        # No local MLX path: the architecture is not in `mlx-vlm` (checked on the installed
        # modules), so on Apple Silicon this model does not run locally — and the UI says so.
    )

    _PROMPTS = {
        "layout": "Please output the categories and coordinates of the document elements in reading order.",
        "text": "Please output the text content from the image.",
        "table": "Please extract the table from the image and represent it in OTSL format.",
        "formula": "Please write out the expression of the formula in the image using LaTeX format.",
        "end2end": (
            "List the document elements in reading order, including their categories, "
            "coordinates, and the content of each element."
        ),
    }

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task == "text" and label in {"Column", "Picture"}:
            return None
        return self._PROMPTS.get(task)

    def serialize_target(self, task: str, value: object) -> str:
        if task == "layout":
            import json

            return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        if task == "formula":
            text = str(value).strip()
            return text if text.startswith("$") else f"${text}$"
        return str(value)

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        # The official repo exposes its own `serve.py` wrapper (not plain `vllm serve`), to be
        # run with the dedicated env (gcc-13, NVCC_PREPEND_FLAGS for flash-attn's JIT) from the
        # `parsing/` folder of the vendored checkout. Instead of reimplementing those variables
        # here, we delegate to the script already tried: an adapter can always return the
        # invocation of a wrapper instead of the bare command, and `serve_manager.py` stays
        # generic (`Popen(argv)`).
        script = config.RESOURCE_DIR / "scripts" / "serve_model.sh"
        return [str(script), model_path, str(port)]


class _StubAdapter:
    """Recipe-only adapter: declared capabilities + download, no real prompts/serving/training
    yet. `prompt_for`/`serialize_target` raise an explicit error if something tries to use
    them before the adapter is complete — better than a wrong prompt passed in silence to a
    model that does not understand it."""

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': prompts not implemented yet (only the download is "
            "available at this stage)"
        )

    def serialize_target(self, task: str, value: object) -> str:
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': training not implemented yet"
        )

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return None

    def request_overrides(self, task: str) -> dict:
        return {}


class MinerU2_5Adapter(_StubAdapter):
    """MinerU2.5 adapter using the released MinerUClient on Vast.

    The default native workflow delegates page resize, layout, crop
    preparation, concurrent recognition and post-processing to OpenDataLab's
    ``MinerUClient``. Prompt/parser methods remain available only for an
    explicitly selected direct OpenAI-compatible workflow and diagnostics.
    """

    adapter_id = "mineru2.5"
    # Which client method runs this model's official pipeline (
    # `VllmClient.<runner>_native_page`). Declared once, here.
    native_runner = "mineru"
    native_prefill_mode = "official"
    page_layout_fallback = "official-pipeline"
    # The official MinerUClient prepares the layout at exactly 1036x1036 (not at a pixel cap
    # with the aspect ratio preserved). The checkpoint expects this representation; letting it
    # change with the scan's resolution alters the visual context.
    official_layout_size = (1036, 1036)
    # Text/table crops follow an image protocol of their own too: the official client sends them
    # at native resolution (`resize_by_need` does not resize, it only looks at edge ratio and
    # minimum edge). No client-side cap: the real cap is that of the preprocessor on the vLLM
    # side, read from the checkpoint's preprocessor_config (max_pixels=1605632). The client's
    # global 1 MP cap (meant for MonkeyOCRv2/MOCR2) does not apply here: on LSI_17186_015 it
    # shrank the layout to ~1001x1001 and the model hallucinated 175 `page_number` micro-blocks
    # in place of the 5 real blocks (reproduced live, 2026-09-02).
    native_image_resolution = True
    # The official client recognises the table crop whole. Bands remain an experimental fallback
    # of Tabularium for the adapters it was measured on; they are not applied to MinerU without
    # equivalent proof.
    table_recognition_strategy = "full_crop"
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="MinerU2.5",
        tasks=("layout", "text", "table", "formula"),
        coordinate_system="normalized-0-1000",
        table_format="html",
        training_types=("lora", "full"),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("en", "zh", "multilingual-partial"),
        hf_repo="opendatalab/MinerU2.5-Pro-2605-1.2B",
        approx_size_gb=2.5,
        license_note="",
        train_toolchain="ms-swift",
        serve_backend="vllm-openai-native-client",
        served_model_name="mineru2.5",
        # The current checkpoint declares max_position_embeddings=8192 in the text_config; vLLM
        # 0.28 correctly refuses 16384 without the dangerous VLLM_ALLOW_LONG_MAX_MODEL_LEN flag.
        max_model_len=8192,
        # The upstream MinerUClient 2.x has a native `mlx-engine` backend.
        # Tabularium runs it in its own pinned environment; it must not be
        # routed through the generic mlx-vlm OpenAI server.
        local_runtimes=("vllm", "mlx-vlm"),
        local_mlx_repo="opendatalab/MinerU2.5-Pro-2605-1.2B",
        local_mlx_weight_factor=1.0,
    )

    _PROMPTS = {
        "layout": "\nLayout Detection:",
        "text": "\nText Recognition:",
        "table": "\nTable Recognition:",
        "formula": "\nFormula Recognition:",
    }

    # Maps the mineru-vl-utils categories (BLOCK_TYPES, lower case) to Tabularium's public
    # taxonomy; what does not appear here falls back to "Text" further down in
    # `model_prelabel_pages` (existing behaviour for any unknown label, not specific to this
    # adapter).
    _LABEL_MAP = MINERU_LAYOUT_LABELS

    # Verified on mineru_client.py (August 2026): same pattern as the official client.
    # Coordinates on the 0-1000 scale (see the class docstring).
    _LAYOUT_RE = re.compile(
        r"<\|box_start\|>(\d+)\s+(\d+)\s+(\d+)\s+(\d+)"
        r"<\|box_end\|><\|ref_start\|>(\w+?)<\|ref_end\|>"
        r"(?:<\|rotate_(?:up|right|down|left)\|>)?"
        r"(.*?)(?=<\|box_start\|>|$)",
        re.DOTALL,
    )

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task in self._PROMPTS:
            return self._PROMPTS[task]
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': task '{task}' not supported by the verified protocol"
        )

    def parse_layout(self, raw: str) -> list[dict]:
        items = []
        for m in self._LAYOUT_RE.finditer(raw or ""):
            x1, y1, x2, y2, category, tail = m.groups()
            x1i, y1i, x2i, y2i = int(x1), int(y1), int(x2), int(y2)
            # As the official client's `_convert_bbox`: an inverted pair is swapped;
            # out-of-range or zero-area boxes are dropped, not clipped.
            x1i, x2i = min(x1i, x2i), max(x1i, x2i)
            y1i, y2i = min(y1i, y2i), max(y1i, y2i)
            if not (0 <= x1i < x2i <= 1000 and 0 <= y1i < y2i <= 1000):
                continue
            label = self._LABEL_MAP.get(category.lower(), category)
            items.append({
                "bbox": [x1i, y1i, x2i, y2i],
                "label": label,
                "content": (tail or "").strip(),
            })
        if items:
            return items
        # Verified live (not documented by the official guide): on a page dominated by a single
        # full-page table — the normal case for the Historic Shipping Index corpus — "Layout
        # Detection:" sometimes emits no `<|box_start|>`/`<|ref_start|>` wrapper and directly
        # returns the OTSL dump of the whole page. Treating it as noise (0 blocks) would lose a
        # whole page of data; it is treated instead as a single full-page Table block, and the
        # real recognition comes from the existing banded pass (`table_grid`), more accurate
        # than one unbanded OTSL on high-resolution scans (the same reason MonkeyOCRv2 already
        # does it, see `VllmClient.table_grid`).
        if "<fcel>" in raw or "<ecel>" in raw or "<nl>" in raw:
            return [{"bbox": [0, 0, 1000, 1000], "label": "Table", "content": ""}]
        return items

    def sampling_for(self, task: str) -> dict:
        # Verified live against the real endpoint (not only on the source): the first version
        # sent only temperature/top_p/top_k and produced a loop of repetitions — what was
        # missing were `vllm_xargs.no_repeat_ngram_size` (the parameter the custom
        # `--logits-processors` really reads: `presence_penalty`/`frequency_penalty` alone are
        # not enough) and `skip_special_tokens: false` (without it, vLLM strips
        # `<|box_start|>`/`<|ref_start|>` from the output before returning it, and
        # `parse_layout` finds nothing left to parse — reproduced: text-only output, zero
        # blocks). Default values verified on `MinerUSamplingParams` in mineru_client.py (August
        # 2026).
        base: dict = {
            "temperature": 0.0,
            "top_p": 0.01,
            "top_k": 1,
            "skip_special_tokens": False,
            "vllm_xargs": {"no_repeat_ngram_size": 100},
        }
        if task == "layout":
            return base
        if task == "table":
            # Verified live: max_tokens=8192 (`table_grid`'s default) alone, on a model with a
            # TOTAL context (input+output) of 8192, fills the whole budget leaving 0 tokens for
            # image+prompt — 400 "0 characters, which is the upper bound for 0 input tokens"
            # reproduced. MonkeyOCRv2 (context 24576) does not have this problem with the same
            # default; here it must be lowered to leave room for the band's image. Lower
            # frequency_penalty for tables: repeated cells (same column, equal values) are
            # legitimate, not a loop.
            return {**base, "presence_penalty": 1.0, "frequency_penalty": 0.005, "max_tokens": 2048}
        return {**base, "presence_penalty": 1.0, "frequency_penalty": 0.05}

    def parse_native_result(self, blocks: object) -> list[dict]:
        """Map MinerUClient's normalized ContentBlock list to app coordinates."""
        if not isinstance(blocks, list):
            return []
        labels = MINERU_NATIVE_LABELS
        items = []
        for block in blocks:
            if isinstance(block, dict):
                kind, bbox, content = block.get("type"), block.get("bbox"), block.get("content")
            else:
                kind = getattr(block, "type", None)
                bbox = getattr(block, "bbox", None)
                content = getattr(block, "content", None)
            if not isinstance(bbox, (list, tuple)) or len(bbox) != 4:
                continue
            try:
                coords = [round(float(value) * 1000) for value in bbox]
            except (TypeError, ValueError):
                continue
            if not (0 <= coords[0] < coords[2] <= 1000 and 0 <= coords[1] < coords[3] <= 1000):
                continue
            items.append({
                "bbox": coords,
                "label": labels.get(str(kind or "text").lower(), "Text"),
                "content": str(content or ""),
            })
        return items

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        # Match OpenDataLab's documented vLLM command. Hardware/context
        # limits are model/server settings and can be overridden explicitly.
        return [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--logits-processors", "mineru_vl_utils:MinerULogitsProcessor",
            "--served-model-name", self.capabilities.served_model_name,
        ]


class UnlimitedOcrAdapter(_StubAdapter):
    """baidu/Unlimited-OCR — descendant of DeepSeek-OCR (SAM-ViT-B + CLIP-L DeepEncoder,
    *gundam* mode for a single page), 3B parameters, MIT. One-shot parsing document →
    markdown with grounding tokens ``<|ref|>type<|/ref|>`` / ``<|det|>type [bbox]<|/det|>``
    per line. **Tables**, however, arrive as HTML inside the ``<|det|>table …`` block, not as
    markdown: verified on the official image on page `A` of the sample. It is the format
    `prefill` already converts with ``otsl.html_to_otsl``.

    Facts verified on the Hugging Face card and on the official vLLM recipe
    (recipes.vllm.ai/baidu/Unlimited-OCR, August 2026):
      - serving requires the **dedicated Docker image** ``vllm/vllm-openai:unlimited-ocr``:
        the architecture is NOT in vLLM's stable wheel yet, so ``pip install vllm`` is not
        enough. Locally, `serve_command` launches this image directly with `docker run --gpus
        all` (needs Docker + nvidia-container-toolkit on the machine), mounting the weights
        already downloaded by the model registry instead of downloading them again inside the
        container; for the cloud there is the Modal template ``modal_unlimited_ocr.py`` (uses
        `modal.Image.from_registry` on the same image). `serve_manager`'s `stop()` sends
        SIGTERM to the `docker run` process: Docker forwards it to the container to stop it,
        but it is not instantaneous like a native process — normal, not a bug. The HF card
        states that "a single GPU >= 8GB is enough for BF16 inference": a narrow margin, but
        declared feasible on an RTX 4060 Laptop;
      - on the server the logits processor
        ``vllm.model_executor.models.unlimited_ocr:NGramPerReqLogitsProcessor`` is
        **mandatory** (without it, long documents loop on the ``<|det|>`` tokens), with
        ``--no-enable-prefix-caching`` and ``--mm-processor-cache-gb 0``;
      - per request: the prompt must begin with the literal prefix ``<image>``,
        ``skip_special_tokens=False`` and ``vllm_xargs {ngram_size: 35, window_size: 128}``
        (1024 for multi-page). Tabularium sends these parameters and converts the ``<|det|>``
        markers into blocks with 0–1000 bboxes and editable content;
      - training: official **ms-swift** support announced on 2026/07/21 — the same toolchain
        as MonkeyOCRv2 — but the serialisation recipe is not verified on the repo yet and the
        training template is not integrated: `training_types` declares the intention, not a
        ready path.

    Measured on LSI_17186_015 (2864x3952) with the official image on an RTX 4060 Laptop 8 GB,
    weights offloaded (`--cpu-offload-gb 4`, 2.23 GiB resident in VRAM):
      - end2end whole page: 5 blocks, ~264 s. The coordinates match MonkeyOCRv2's at 1 MP,
        but the masthead is split into two `title` and — above all — the register is labelled
        **`table`**, which MonkeyOCRv2 never does on this corpus (it classifies it as `Text`,
        and `prefill._looks_like_table` promotes it to a table on geometric grounds);
      - throughput 13.3 tok/s against 152.6 for resident MonkeyOCRv2 and 16.7 for
        DeepSeek-OCR-2, also offloaded: the cost is the PCIe bandwidth, not the model.
    """

    adapter_id = "unlimited-ocr"
    native_prefill_mode = "end2end"
    # Unlimited-OCR ends with markdown and grounding markers, not with a JSON list: the client
    # must wait for the server's finish.
    end2end_output_format = "grounded-markdown"
    # The official vLLM recipe builds the message as text then image; the prompt contains the
    # literal token <image> before the content.
    multimodal_content_order = "text-image"
    end2end_max_tokens = 8192
    # Official greedy decoding (vLLM `unlimited_ocr.py` example and recipe):
    # the checkpoint's generation_config.json has no temperature, so without this
    # vLLM would sample at 1.0.
    recommended_generation = {"temperature": 0.0}
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="Unlimited-OCR",
        tasks=("layout", "text", "table"),
        coordinate_system="normalized-0-1000",
        # The model emits `<table>...</table>` for tables, not markdown: measured, not inferred
        # from the card.
        table_format="html",
        training_types=("lora", "full"),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("multilingual",),
        hf_repo="baidu/Unlimited-OCR",
        approx_size_gb=6.0,
        license_note="MIT.",
        train_toolchain="ms-swift",
        serve_backend="docker-vllm-openai",
        serve_image="vllm/vllm-openai:unlimited-ocr",
        # Serving and end2end inference verified in the field (see below), training and export
        # not: `experimental`, not `supported`.
        maturity="experimental",
        # The official recipe does not impose `--max-model-len`, so the checkpoint's default
        # would hold (32768, from `config.json`). On a single 8 GB GPU it does not fit even when
        # moving the weights to RAM: measured, 32768 tokens need 1.88 GiB of KV cache and 0.93
        # are left after the offload. The cap is tuned on that measurement (~0.057 GiB every
        # 1000 tokens) and stays well above the adapter's own budget (`end2end_max_tokens` 8192
        # + ~1300 image tokens + prompt). Same nature as the empirical flags already documented
        # for MonkeyOCRv2 in docs/guide/local-inference.md: machine tuning, not a vendor
        # requirement — on a large GPU it can be raised.
        max_model_len=12288,
        served_model_name="Unlimited-OCR",
        # Local Apple Silicon path. Up to `mlx-vlm` 0.6.4 the architecture was missing and the
        # model looped (`alpha.alpha.alpha…`); from 0.6.4 there is the `unlimited_ocr` model
        # with `RingSlidingKVCache`, that is, upstream's R-SWA (whole prefix + ring of the last
        # 128 tokens). Verified on 2026-10-13 on M5 Pro / 24 GB with `mlx_vlm 0.7.1`: LSI index
        # page (2816×3680) in `gundam` mode, 265.6 tok/s, TTFT 1.2 s, peak 5.8 GB,
        # grounded-markdown output with `<|det|>` and HTML `<table>` — the same format
        # `parse_layout` reads.
        #
        # Upstream's n-gram ban at 35 is **not** in `mlx-vlm` (the doc declares it opt-in and
        # does not provide it) and the MLX server does not accept `logits_processors` via JSON:
        # the practical defence is `repetition_penalty` (measured: without it, one row repeats
        # 23 times; with 1.3, zero). It must be set on the request side, not in `vllm_xargs`,
        # which hold only for vLLM. See `recommended_generation` below.
        local_runtimes=("vllm", "mlx-vlm"),
        # Default bf16 (clean measurement, the choice for maximum fidelity); the 8-bit is the
        # alternative for Macs with less unified memory.
        local_mlx_repo="mlx-community/Unlimited-OCR-bf16",
        local_mlx_repo_choices=(
            ("bf16", "mlx-community/Unlimited-OCR-bf16"),
            ("8bit", "mlx-community/Unlimited-OCR-8bit"),
        ),
        local_mlx_settings=True,
        # bf16 is ~6.2 GB against the estimated 6.0 GB of source weights: factor ~1.
        local_mlx_weight_factor=1.05,
        # 8-bit: 3.6 GB against 6.0 GB of source weights.
        local_mlx_variant_weight_factors=(
            ("mlx-community/Unlimited-OCR-bf16", 1.05),
            ("mlx-community/Unlimited-OCR-8bit", 0.6),
        ),
        # Anti-loop guard for the MLX path (see the comment above). Measured on the sample in
        # `gundam` mode, 3000 tokens: without a guard one row repeats 23 times; with context 20
        # the penalty is not enough (80 repetitions, the window does not cover the row); with
        # context 128 the generation closes by itself (finish=stop) without repetitions, at ~250
        # tok/s. The context is therefore part of the recipe, not a detail.
        local_mlx_repetition_penalty=1.1,
        local_mlx_repetition_context_size=128,
    )

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task == "end2end":
            return "<image>document parsing."
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': only the end2end path is supported"
        )

    def request_overrides(self, task: str) -> dict:
        if task != "end2end":
            return {}
        from . import model_settings

        workflow = model_settings.get_settings(self.adapter_id)["effective"]["workflow"]
        return {
            "skip_special_tokens": False,
            # SGLang and the vendor client read `images_config`; vLLM's processor
            # reads `crop_mode` from the multimodal kwargs (`unlimited_ocr.py`).
            "images_config": {"image_mode": workflow.get("image_mode", "gundam")},
            "mm_processor_kwargs": {"crop_mode": workflow.get("image_mode", "gundam") == "gundam"},
            "vllm_xargs": {
                "ngram_size": workflow.get("ngram_size", 35),
                "window_size": workflow.get("window_size", 128),
            },
        }

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return [
            "docker", "run", "--rm", "--gpus", "all",
            "--network", "host", "--ipc", "host",
            "-v", f"{model_path}:/model",
            "vllm/vllm-openai:unlimited-ocr",
            "/model",
            "--trust-remote-code",
            "--logits_processors", "vllm.model_executor.models.unlimited_ocr:NGramPerReqLogitsProcessor",
            "--no-enable-prefix-caching",
            "--mm-processor-cache-gb", "0",
            "--max-model-len", str(self.capabilities.max_model_len),
            "--port", str(port),
            "--gpu-memory-utilization", "0.85",
            "--served-model-name", self.capabilities.served_model_name,
        ]

    def parse_layout(self, raw: str) -> list[dict]:
        marker = re.compile(
            r"<\|det\|>\s*([^\[<\s]+)\s*\[([^\]]+)\]\s*<\|/det\|>(.*?)(?=<\|det\|>|\Z)",
            re.DOTALL,
        )
        items: list[dict] = []
        for match in marker.finditer(raw or ""):
            values = re.findall(r"-?\d+(?:\.\d+)?", match.group(2))
            if len(values) != 4:
                continue
            bbox = [float(value) for value in values]
            if bbox[0] >= bbox[2] or bbox[1] >= bbox[3]:
                continue
            content = re.sub(
                r"<\|ref\|>.*?<\|/ref\|>", "", match.group(3), flags=re.DOTALL
            ).strip()
            items.append({"bbox": bbox, "label": match.group(1), "content": content})
        return items


def _sglang_class_reference(module: str, name: str) -> str:
    """`CustomLogitProcessor.to_str()` for an importable class, without SGLang.

    SGLang serialises a processor as `json.dumps({"callable": dill.dumps(cls).hex()})`;
    dill pickles an importable class by reference, i.e. a pickle GLOBAL opcode. The
    server resolves it with `dill.loads`, so the stdlib form of the same reference is
    the same request.
    """
    payload = b"\x80\x02c" + f"{module}\n{name}\n".encode("ascii") + b"."
    return json.dumps({"callable": payload.hex()})


class UnlimitedOcr2Adapter(_StubAdapter):
    """baidu/Unlimited-OCR-2 — 3.3B (DeepseekV2 MoE, 6 of 64 experts active) on a
    SAM-ViT-B + CLIP-L encoder with DASH block-sparse attention, MIT.

    Facts from the model card (revision c14071b) and `utils/process_unlimitedOCR2.py`:
      - served with the vendor's SGLang build, not vLLM; one prompt for any page count,
        `"<PAGE><image>" * pages + "Multi page parsing."`, images before the text;
      - per request: temperature 0, `skip_special_tokens: false`, `images_config.crop_mode`
        (True = gundam tiles, the single-page default), and the
        `DeepseekOCRNoRepeatNGramLogitProcessor` with ngram 35, window 128 (single page),
        `page_token_id` 128827, `eos_token_id` 1, `max_page_tokens` 20000; output budget
        8000 tokens per page;
      - output is not Markdown: `<PAGE><BLOCK>label[x1,y1,x2,y2]<FORK>content`, with
        `title<LEVELn>`, `cross_`/`append_` prefixes for blocks that continue across pages,
        and `<MERGE>`. Coordinates are clamped to 0-1000 as the vendor's post-processor
        does (`_scale`); tables are HTML.
    No MLX path: only an unreleased fork of mlx-vlm runs it.
    """

    adapter_id = "unlimited-ocr-2"
    native_prefill_mode = "end2end"
    # Whole-document parsing (model card, "Multi-page inference"): consecutive pages
    # go out in one request so the model uses cross-page context, and blocks that
    # continue on the next page come back as `cross_<t>` / `append_<t>`.
    document_parsing = True
    # A page's prompt cost, first estimate (refitted from the server's usage):
    # `sparse_attention_config.per_page_image_tokens` = 273 in base mode; in gundam
    # mode 12 pages of a 300 DPI book measured 16,969 prompt tokens on the live
    # server (1,414 per page).
    document_page_tokens = 273
    document_page_tokens_gundam = 1450

    def document_page_cost(self) -> int:
        from . import model_settings

        mode = model_settings.get_settings(self.adapter_id)["effective"]["workflow"]["image_mode"]
        return self.document_page_tokens_gundam if mode == "gundam" else self.document_page_tokens
    end2end_output_format = "grounded-markdown"
    end2end_max_tokens = 8000
    recommended_generation = {"temperature": 0.0}
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="Unlimited-OCR-2",
        tasks=("layout", "text", "table", "formula"),
        coordinate_system="normalized-0-1000",
        table_format="html",
        training_types=("lora", "full"),
        inference_modes=("sglang",),
        hardware=("cuda",),
        languages=("multilingual",),
        hf_repo="baidu/Unlimited-OCR-2",
        approx_size_gb=6.7,
        license_note="MIT.",
        train_toolchain="ms-swift",
        serve_backend="sglang-openai",
        served_model_name="Unlimited-OCR-2",
        maturity="experimental",
        max_model_len=131_072,
        # "vllm" is the CUDA path of the local plan; this model's CUDA server is SGLang.
        local_runtimes=("vllm",),
    )

    _LABEL_MAP = UNLIMITED2_LABELS
    _NGRAM_PROCESSOR = _sglang_class_reference(
        "sglang.srt.sampling.custom_logit_processor", "DeepseekOCRNoRepeatNGramLogitProcessor"
    )
    # `process_unlimitedOCR2.BLOCK_RE`: LEVEL-first or bbox-first, FORK optional.
    _BLOCK = re.compile(
        r"<\s*BLOCK\s*>\s*([a-zA-Z_]+)"
        r"(?:"
        r"\s*<\s*/?\s*LEVEL\s*(\d*)\s*[>}]?(?:\s*\[\s*(-?\d+)\s*[,，]\s*(-?\d+)\s*[,，]\s*(-?\d+)\s*[,，]\s*(-?\d+)"
        r"(?:\s*[,，]\s*-?\d+)*\s*\])?"
        r"|"
        r"\s*\[\s*(-?\d+)\s*[,，]\s*(-?\d+)\s*[,，]\s*(-?\d+)\s*[,，]\s*(-?\d+)"
        r"(?:\s*[,，]\s*-?\d+)*\s*\](?:\s*<\s*/?\s*LEVEL\s*(\d*)\s*[>}]?)?"
        r")?"
        r"\s*(?:<\s*FORK\s*>)?",
        re.I,
    )
    # `_fix_bare_blocks`: a known label with a bbox but no `<BLOCK>` in front.
    _BARE = re.compile(
        r"(?:(?<=<FORK>)|(?<=<PAGE>)|(?<=\n)|^)(?:<[|｜]\s*det\s*[|｜]>)?"
        r"((?:[a-zA-Z_][a-zA-Z_0-9]*)(?:\s*<\s*/?\s*LEVEL\s*\d*\s*[>}]?)?\s*"
        r"\[\s*-?\d+(?:\s*[,，]\s*-?\d+){3,}[^\]]*\])",
        re.I,
    )
    _STRAY = re.compile(
        r"<[|｜]/?[a-zA-Z_]+[|｜]>|<image>"
        r"|<\s*/?\s*PAGE\s*\d*\s*>|<\s*/?\s*BLOCK\s*>|<\s*/?\s*FORK\s*>"
        r"|<\s*/?\s*LEVEL\s*\d*\s*[>}]?|<\s*/?\s*MERGE\s*>",
        re.I,
    )
    _SPAN = re.compile(r'\b(colspan|rowspan)\s*=\s*"([^"]*)"', re.I)

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task == "end2end":
            return "<PAGE><image>Multi page parsing."
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': only the end2end path is supported"
        )

    def request_overrides(self, task: str) -> dict:
        if task != "end2end":
            return {}
        from . import model_settings

        workflow = model_settings.get_settings(self.adapter_id)["effective"]["workflow"]
        return {
            "skip_special_tokens": False,
            "images_config": {"crop_mode": workflow["image_mode"] == "gundam"},
            "custom_logit_processor": self._NGRAM_PROCESSOR,
            "custom_params": {
                "ngram_size": workflow["ngram_size"],
                "window_size": workflow["window_size"],
                "page_token_id": 128827,
                "eos_token_id": 1,
                "max_page_tokens": workflow["max_page_tokens"],
            },
        }

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        from . import serve_recipes, sglang_runtime

        recipe = serve_recipes.recipe_for(self.adapter_id)
        return [
            str(sglang_runtime.python_bin(self.adapter_id)),
            *serve_recipes.serve_argv(recipe, model_path=model_path, port=port, host="127.0.0.1"),
        ]

    def _bare_blocks(self, text: str) -> str:
        known = set(self._LABEL_MAP) | {f"{p}{l}" for p in ("cross_", "append_") for l in self._LABEL_MAP}

        def repl(match: re.Match) -> str:
            label = re.match(r"[a-zA-Z_][a-zA-Z_0-9]*", match.group(1)).group(0)
            return f"<BLOCK>{match.group(1)}" if label.lower() in known else match.group(0)

        text = self._BARE.sub(repl, text)
        return re.sub(r"\n\s*<FORK>\s*(?=<BLOCK>)", "\n", text, flags=re.I)

    def _span_attrs(self, html: str) -> str:
        def repl(match: re.Match) -> str:
            if match.group(2).isdigit():
                return match.group(0)
            number = re.search(r"\d+", match.group(2))
            return f'{match.group(1)}="{number.group() if number else 1}"'

        return self._SPAN.sub(repl, html)

    def parse_layout(self, raw: str) -> list[dict]:
        text = self._bare_blocks(raw or "")
        matches = list(self._BLOCK.finditer(text))
        items = []
        for index, match in enumerate(matches):
            kind = match.group(1).lower()
            continuation = None
            for prefix in ("append_", "cross_"):
                if kind.startswith(prefix):
                    kind = kind[len(prefix):]
                    # `cross_` opens a block that goes on next page, `append_`
                    # continues the open one (process_unlimitedOCR2._build_groups).
                    continuation = prefix[:-1]
            label = self._LABEL_MAP.get(kind)
            coords = match.group(3, 4, 5, 6) if match.group(3) is not None else match.group(7, 8, 9, 10)
            if label is None or coords[0] is None:
                continue
            bbox = [max(0, min(1000, int(value))) for value in coords]
            if bbox[0] >= bbox[2] or bbox[1] >= bbox[3]:
                continue
            end = matches[index + 1].start() if index + 1 < len(matches) else len(text)
            content = self._STRAY.sub("", text[match.end():end]).strip()
            if label == "Picture":
                content = ""
            elif label == "Table":
                content = self._span_attrs(content)
            item = {"bbox": bbox, "label": label, "content": content}
            if continuation:
                item["continuation"] = continuation
            items.append(item)
        return items

    def document_request_overrides(self, pages: int) -> dict:
        """Per-request fields for `pages` pages at once: the single-page ones, with
        the n-gram window the vendor uses for multi-page documents (1024, model
        card `generate()` and `infer.py`)."""
        overrides = self.request_overrides("end2end")
        if pages > 1:
            params = dict(overrides.get("custom_params") or {})
            params["window_size"] = max(int(params.get("window_size") or 0), 1024)
            overrides["custom_params"] = params
        return overrides


class DotsOcrAdapter(_StubAdapter):
    """dots-studio/dots.mocr — single VLM for layout+content in one generation, tables in HTML
    (convertible with `otsl.html_to_otsl()`). The publisher moved the repository from
    ``rednote-hilab`` to ``dots-studio``: the registry points to the current repo, not to the
    historical redirect, so the model's download and display are consistent.

    `serve_command`, the full prompt, the `category`/`text` keys and the pixel coordinates are
    verified on the official parser and on a real vLLM.

    `approx_size_gb` corrected to 6.1 (verified from the two real safetensors shards on Hugging
    Face, August 2026): the previous estimate of 3.4 GB was the one declared for the LLM
    component alone (1.7B), not the whole checkpoint served by vLLM (~3B in total).
    `--chat-template-content-format string` and `--gpu-memory-utilization 0.9` are prescribed by
    the official README. The official parser uses temperature 0.1, top_p 1.0, at most 32768
    tokens and an image cap of 11289600 pixels. The upstream client sends a non-streaming OpenAI
    request and prefixes the prompt's text with `<|img|><|imgpad|><|endofimg|>` because vLLM v1
    otherwise inserts a newline in the wrong place. The adapter declares these wire details
    instead of inheriting Tabularium's generic conventions."""

    adapter_id = "dots-ocr"
    native_prefill_mode = "end2end"
    image_prompt_prefix = "<|img|><|imgpad|><|endofimg|>"
    stream_response = False
    # The server resizes with smart_resize (factor 28, 3136 … 11289600 pixels) and the
    # model answers in that space (`post_process_cells`, dots_mocr/utils/layout_utils.py).
    end2end_resize_grid = (28, 3136, 11_289_600)
    recommended_generation = {
        "temperature": 0.1,
        "top_p": 1.0,
        "max_tokens": 32768,
    }
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="dots.mocr",
        tasks=("layout", "text", "table"),
        coordinate_system="image-pixels",
        table_format="html",
        training_types=("lora", "full"),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("en", "multilingual-partial"),
        hf_repo="dots-studio/dots.mocr",
        approx_size_gb=6.1,
        license_note='Requires the notice "Built with dots.ocr" on redistributed weights/derivatives.',
        train_toolchain="ms-swift",
        serve_backend="vllm-openai",
        served_model_name="dots-mocr",
        local_runtimes=("vllm",),
        # MLX discarded after measuring, not out of caution: really served on Apple Silicon,
        # `dots.mocr` closes the END2END generation at 682 characters on a whole page
        # ("incomplete END2END output, finish=stop") and the run fails. The checkpoint loads,
        # the path does not work: it needs adapted prompts/template, not only the weights.
    )

    # Byte for byte `prompt_layout_all_en` from `dots_mocr/utils/prompts.py`.
    _PROMPTS = {
        "end2end": (
            "Please output the layout information from the PDF image, including each layout element's bbox, its category, and the corresponding text content within the bbox.\n"
            '\n'
            '1. Bbox format: [x1, y1, x2, y2]\n'
            '\n'
            "2. Layout Categories: The possible categories are ['Caption', 'Footnote', 'Formula', 'List-item', 'Page-footer', 'Page-header', 'Picture', 'Section-header', 'Table', 'Text', 'Title'].\n"
            '\n'
            '3. Text Extraction & Formatting Rules:\n'
            "    - Picture: For the 'Picture' category, the text field should be omitted.\n"
            '    - Formula: Format its text as LaTeX.\n'
            '    - Table: Format its text as HTML.\n'
            '    - All Others (Text, Title, etc.): Format their text as Markdown.\n'
            '\n'
            '4. Constraints:\n'
            '    - The output text must be the original text from the image, with no translation.\n'
            '    - All layout elements must be sorted according to human reading order.\n'
            '\n'
            '5. Final Output: The entire output must be a single JSON object.\n'
        ),
    }

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task in self._PROMPTS:
            return self._PROMPTS[task]
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': prompt for '{task}' not verified — only the end2end "
            "path is confirmed on the official README"
        )

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--tensor-parallel-size", "1",
            "--gpu-memory-utilization", "0.90",
            "--chat-template-content-format", "string",
            "--served-model-name", self.capabilities.served_model_name,
            "--trust-remote-code",
        ]


class GlmOcrAdapter(_StubAdapter):
    """zai-org/GLM-OCR — the best documented fine-tuning path of the group (official
    LLaMA-Factory tutorial, full-FT and LoRA).

    `serve_command` verified on the official GitHub README zai-org/GLM-OCR and on the vLLM
    recipe (docs.vllm.ai/projects/recipes, August 2026): `vllm serve` with
    `--speculative-config` for the official MTP draft (speeds up decoding, does not change
    the output). Requires vLLM >= 0.19.0. Native architecture (`model_type: glm_ocr`,
    Transformers >= 5.0.0): `--trust-remote-code` is not in the official command — if `vllm
    serve` refuses the architecture on an older wheel, adding it is the first thing to try.
    `approx_size_gb` measured from the single real `model.safetensors` file on Hugging Face
    (not declared by the card). `--max-num-batched-tokens 32768` avoids the known error
    "exceeds pre-allocated encoder cache size" on high-resolution images (community report,
    not in the README). `--gpu-memory-utilization`/`--max-model-len` are not officially
    recommended for specific hardware ("according to your machine"): values chosen here for a
    very small checkpoint (~2.7 GB) on an 8 GB GPU."""

    adapter_id = "glm-ocr"
    # The export is built from the training recipe's official prompts
    # (`GLM_TRAIN_PROMPTS`, recognition families only), not from `prompt_for`,
    # which has no layout prompt because the vendor has none.
    supports_dataset_export = True
    # Which client method runs this model's official pipeline (
    # `VllmClient.<runner>_native_page`). Declared once, here.
    native_runner = "glmocr"
    native_prefill_mode = "official"
    # Self-hosted SDK runs PP-DocLayout, parallel region OCR and its native
    # result formatter against the local vLLM server.
    page_layout_fallback = "official-pipeline"
    recommended_generation = {
        "max_tokens": 8192,
        "temperature": 0.0,
        "top_p": 0.00001,
        "top_k": 1,
        "repetition_penalty": 1.1,
    }
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="GLM-OCR",
        tasks=("layout", "text", "table"),
        coordinate_system="unverified",
        table_format="html",
        training_types=("lora", "full"),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("en", "zh", "multilingual-partial"),
        hf_repo="zai-org/GLM-OCR",
        approx_size_gb=2.7,
        license_note="Apache-2.0 code, MIT weights.",
        # The model's official doc (`examples/finetune/README.md`) uses LLaMA-Factory, not
        # ms-swift: the training center follows the vendor.
        train_toolchain="llama-factory",
        serve_backend="vllm-openai",
        served_model_name="glm-ocr",
        local_runtimes=("vllm",),
        # MLX discarded after measuring: `GLM-OCR` through MLX completes the run and inserts
        # **zero** blocks — an empty success, which is worse than an error because it says
        # nothing. Its output is Markdown/structured text: without bboxes the block path has
        # nothing to hook on to, and on MLX the prompt that asks for them is not the verified
        # one.
    )

    # The model card supports exactly these three prompts; layout comes from the
    # SDK's PP-DocLayout stage, not from a prompt. Same strings as training.
    _PROMPTS = {
        "text": GLM_TRAIN_PROMPTS[FAMILY_TEXT],
        "table": GLM_TRAIN_PROMPTS[FAMILY_TABLE],
        "formula": GLM_TRAIN_PROMPTS[FAMILY_FORMULA],
    }

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        prompt = self._PROMPTS.get(task)
        if prompt is None:
            raise NotImplementedError(
                f"adapter '{self.adapter_id}': task '{task}' has no official prompt "
                "(layout runs in the SDK pipeline)"
            )
        return prompt

    def sampling_for(self, task: str) -> dict:
        return dict(self.recommended_generation)

    def parse_native_result(self, pages: object) -> list[dict]:
        """Convert GLM-OCR SDK's normalized page regions into app blocks."""
        if not isinstance(pages, list) or not pages:
            return []
        regions = pages[0]
        if not isinstance(regions, list):
            return []
        labels = GLM_LABELS
        result = []
        for region in regions:
            if not isinstance(region, dict):
                continue
            bbox = region.get("bbox_2d")
            if not isinstance(bbox, (list, tuple)) or len(bbox) != 4:
                continue
            try:
                coords = [round(float(value)) for value in bbox]
            except (TypeError, ValueError):
                continue
            if not (0 <= coords[0] < coords[2] <= 1000 and 0 <= coords[1] < coords[3] <= 1000):
                continue
            # The SDK formatter collapses `label` to text/table/formula/image and
            # keeps the PP-DocLayoutV3 class in `native_label`.
            native = str(region.get("native_label") or "").strip().lower()
            kind = native or str(region.get("label") or "text").strip().lower()
            content = str(region.get("content") or "")
            # ... and prefixes titles with Markdown heading marks.
            if native == "doc_title" and content.startswith("# "):
                content = content[2:]
            elif native == "paragraph_title" and content.startswith("## "):
                content = content[3:]
            result.append({
                "bbox": coords,
                "label": labels.get(kind, labels.get(str(region.get("label") or "").lower(), "Text")),
                "content": content,
            })
        return result

    def serialize_target(self, task: str, value: object) -> str:
        return json.dumps(value, ensure_ascii=False, separators=(",", ":")) if task == "layout" else str(value)

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--speculative-config", '{"method": "mtp", "num_speculative_tokens": 3}',
            "--max-model-len", "16384",
            "--gpu-memory-utilization", "0.85",
            "--served-model-name", self.capabilities.served_model_name,
        ]


class DeepSeekOcrAdapter(_StubAdapter):
    """deepseek-ai/DeepSeek-OCR-2 — grounded OCR with a native end-to-end prompt.

    Inference requests use the official grounded Markdown protocol; layout/text/table remain
    dataset serialisation prompts and are not exposed as a two-stage inference workflow.

    `serve_command` verified on recipes.vllm.ai/deepseek-ai/DeepSeek-OCR-2 (August 2026): it
    requires **vLLM >= 0.16.0**, the first release with `deepseek_ocr2.py` (the architecture has
    a history of breaking changes between vLLM versions — check with `vllm serve --help` before
    deploying) and `--trust-remote-code`. The dedicated logits processor avoids generation loops
    on long documents, on the same principle as MinerU2.5/Unlimited-OCR. "Gundam mode" (crop
    tiling) is hardcoded in the vLLM integration, no flag controls it. Licence corrected to
    Apache-2.0 (the HF card is not MIT as stated before).
    `--max-model-len`/`--gpu-memory-utilization` are not official for specific hardware: the
    card states "a single GPU >= 8GB is typically sufficient for BF16 inference", so the margin
    on an 8GB one is narrow."""

    adapter_id = "deepseek-ocr"
    native_prefill_mode = "end2end"
    end2end_output_format = "grounded-markdown"
    # Official: max_tokens=8192 (vendor scripts, vLLM recipe). The client clamps it
    # to the served context minus the image and prompt (`_output_budget`).
    end2end_max_tokens = 8192
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="DeepSeek-OCR-2",
        tasks=("layout", "text", "table"),
        coordinate_system="unverified",
        table_format="markdown",
        training_types=("lora", "full"),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("en", "zh", "multilingual-partial"),
        hf_repo="deepseek-ai/DeepSeek-OCR-2",
        approx_size_gb=6.0,
        license_note="Apache-2.0.",
        train_toolchain="ms-swift",
        serve_backend="vllm-openai",
        served_model_name="deepseek-ocr-2",
        max_model_len=8192,
        local_runtimes=("vllm",),
        # Like Unlimited-OCR: the verified recipe requires vLLM's n-gram logits processor
        # (`deepseek_ocr:NGramPerReqLogitsProcessor`, "against loops"), which `mlx-vlm` does not
        # expose. On Apple Silicon this model stays remote: it needs a path that can constrain
        # decoding, not only sample it.
    )

    _PROMPTS = {
        # VLLM's OpenAI-compatible multimodal message carries the image as an
        # image_url part; the model-specific prompt is the vendor's grounding
        # task, without a second literal <image> token.
        "end2end": "<|grounding|>Convert the document to markdown.",
        # Target prompts for the per-task training exports; the working prefill uses only the
        # native end2end protocol above.
        "layout": "Return a JSON array of layout regions with normalized 0-1000 bounding boxes and labels.",
        "text": "Free OCR.",
        "table": "<|grounding|>Convert the document to markdown.",
    }
    supports_two_stage = False
    _LABEL_MAP = DEEPSEEK_LABELS

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        prompt = self._PROMPTS.get(task)
        if prompt is None:
            raise NotImplementedError(
                f"adapter '{self.adapter_id}': use the official grounded end-to-end protocol"
            )
        return prompt

    def parse_layout(self, raw: str) -> list[dict]:
        """Parse the model's native ref/det grounded-markdown protocol.

        As the vendor's `run_dpsk_ocr2_image.py`: the det part is a *list* of boxes
        (`eval(det)` → `for points in points_list`) on a 0-999 grid (`x / 999 * W`). A
        ref with several boxes gives one block per box; the text goes to the first, so
        it is not transcribed twice.
        """
        marker = re.compile(
            r"<\|ref\|>(.*?)<\|/ref\|>\s*<\|det\|>(.*?)<\|/det\|>(.*?)(?=<\|ref\|>|\Z)",
            re.DOTALL,
        )
        number = r"-?\d+(?:\.\d+)?"
        box = re.compile(rf"\[\s*({number})[, ]+({number})[, ]+({number})[, ]+({number})\s*\]")
        items = []
        for match in marker.finditer(raw or ""):
            label_key = re.sub(r"[^a-z0-9]+", "_", match.group(1).strip().lower()).strip("_")
            content = match.group(3).strip()
            for found in box.finditer(match.group(2)):
                bbox = [float(found.group(i)) * 1000 / 999 for i in range(1, 5)]
                if not (0 <= bbox[0] < bbox[2] <= 1000.5 and 0 <= bbox[1] < bbox[3] <= 1000.5):
                    continue
                items.append({
                    "bbox": [min(value, 1000.0) for value in bbox],
                    "label": self._LABEL_MAP.get(label_key, "Text"),
                    "content": content,
                })
                content = ""
        return items

    def sampling_for(self, task: str) -> dict:
        # Official vLLM recipe: deterministic OCR and preserve model markers;
        # the logits processor reads these exact request-scoped parameters.
        if task == "end2end":
            return {
                "temperature": 0.0,
                "skip_special_tokens": False,
                "vllm_xargs": {
                    "ngram_size": 30,
                    "window_size": 90,
                    "whitelist_token_ids": [128821, 128822],
                },
            }
        return {}

    def request_overrides(self, task: str) -> dict:
        if task != "end2end":
            return {}
        from . import model_settings

        workflow = model_settings.get_settings(self.adapter_id)["effective"]["workflow"]
        return {
            "skip_special_tokens": False,
            "vllm_xargs": {
                "ngram_size": workflow.get("ngram_size", 30),
                "window_size": workflow.get("window_size", 90),
                "whitelist_token_ids": [128821, 128822],
            },
        }

    def serialize_target(self, task: str, value: object) -> str:
        return json.dumps(value, ensure_ascii=False, separators=(",", ":")) if task == "layout" else str(value)

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--trust-remote-code",
            "--logits-processors", "vllm.model_executor.models.deepseek_ocr:NGramPerReqLogitsProcessor",
            "--no-enable-prefix-caching",
            "--mm-processor-cache-gb", "0",
            "--max-model-len", "8192",
            "--gpu-memory-utilization", "0.85",
            "--served-model-name", self.capabilities.served_model_name,
        ]


class PaddleOcrVlAdapter(_StubAdapter):
    """PaddlePaddle/PaddleOCR-VL-1.8 — highest OmniDocBench score among the candidates studied,
    0.9B, but the official fine-tuning goes through ERNIEKit (a toolchain different from
    ms-swift/LLaMA-Factory). Tabularium generates the ERNIEKit dataset and the PaddleX recipe;
    the start stays explicit after the preflight.

    `serve_command` and the recognition prompts are verified on the official vLLM guide
    (docs.vllm.ai/projects/recipes/en/stable/PaddlePaddle/PaddleOCR-VL.html, August 2026). In
    the standalone VLM there is no layout/detection task by prompt: it recognises the content of
    a crop. The full PaddleOCR-VL pipeline adds PP-DocLayoutV4 and produces
    layout, Markdown and HTML tables with merged cells. In Tabularium's prefill we use the
    official PaddleOCRVL pipeline with layout detection on and the VLM to recognise the blocks;
    we do not invent a layout prompt. `table_format="html"` is consistent with the documented
    structured output.

    `--max-model-len`/`--gpu-memory-utilization` added after checking: `config.json` declares
    `max_position_embeddings=131072`, and without an explicit cap vLLM uses it as the default,
    preallocating a huge KV cache (vLLM issue #31372, "Using max model len 131072") — out of
    proportion for OCR on crops. Neither threshold is officially recommended for a consumer GPU
    (the maintainers only confirm an RTX 3060 12GB as the minimum configuration tested): the
    values here are a cautious estimate for an 8GB one, to be validated empirically."""

    adapter_id = "paddleocr-vl"
    # PADDLEOCR_VL_MAX_NEW_TOKENS in the PaddleX vllm-server client; clamped to the
    # served context by `_output_budget`.
    text_max_tokens = 8192
    # Which client method runs this model's official pipeline (
    # `VllmClient.<runner>_native_page`). Declared once, here.
    native_runner = "paddle"
    # The official pipeline runs inside the Paddle runtime (`paddle_runtime`).
    official_runtime = "paddle"
    native_prefill_mode = "official"
    # The official pipeline already contains the PaddleX layout detector; the local OCR fallback
    # belongs only to the separate ocr mode.
    page_layout_fallback = "official-pipeline"
    # Long registers (e.g. LSI_17186_015) must be recognised as a single table crop. The generic
    # "OCR:" pass has a smaller budget and truncates the content before the bottom of the page.
    table_recognition_strategy = "full_crop"
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="PaddleOCR-VL-1.8",
        tasks=("layout", "text", "table", "formula"),
        coordinate_system="unverified",
        table_format="html",
        # Dataset and recipe are integrated; running them requires official checkout and config
        # supplied by the user. PaddleFormers (2026) documents both full-SFT and LoRA for
        # PaddleOCR-VL.
        training_types=("lora", "full"),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("en", "zh") + tuple(f"lang-{i}" for i in range(1)),  # 100+ declared, not listed
        hf_repo="PaddlePaddle/PaddleOCR-VL-1.8",
        approx_size_gb=1.8,
        license_note="",
        train_toolchain="paddleformers",
        serve_backend="vllm-openai",
        served_model_name="PaddleOCR-VL-1.8",
        max_model_len=12288,
        local_runtimes=("vllm", "mlx-vlm"),
        local_mlx_repo="mlx-community/PaddleOCR-VL-1.8-8bit",
        local_mlx_settings=True,
    )

    _PROMPTS = {
        "text": "OCR:",
        "table": "Table Recognition:",
        "formula": "Formula Recognition:",
    }

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task in self._PROMPTS:
            return self._PROMPTS[task]
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': task '{task}' not supported — the model only does "
            "recognition (OCR/Table/Formula), not layout/detection"
        )

    def sampling_for(self, task: str) -> dict:
        # Greedy, as the PaddleX vllm-server client and the vLLM recipe send it; the
        # checkpoint has no generation_config temperature, so vLLM would use 1.0.
        if task == "table":
            # PADDLEOCR_VL_MAX_NEW_TOKENS (PaddleX client): 8192. With the served
            # 12288 context that leaves ~4k tokens for the crop and the prompt.
            return {"temperature": 0.0, "max_tokens": 8192}
        return {"temperature": 0.0}

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--trust-remote-code",
            "--max-num-batched-tokens", "16384",
            "--no-enable-prefix-caching",
            "--mm-processor-cache-gb", "0",
            "--max-model-len", "12288",
            "--gpu-memory-utilization", "0.85",
            "--served-model-name", self.capabilities.served_model_name,
        ]


class _QwenHtmlNode:
    def __init__(self, tag: str, attrs: dict[str, str | None]):
        self.tag = tag
        self.attrs = attrs
        self.children: list["_QwenHtmlNode | str"] = []


class _QwenHtmlTree(HTMLParser):
    """Small tolerant HTML tree for QwenVL's documented ``data-bbox`` output."""

    _VOID = {
        "area", "base", "br", "col", "embed", "hr", "img", "input", "link",
        "meta", "param", "source", "track", "wbr",
    }

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root = _QwenHtmlNode("document", {})
        self.stack = [self.root]

    def handle_starttag(self, tag, attrs):
        node = _QwenHtmlNode(tag.lower(), dict(attrs))
        self.stack[-1].children.append(node)
        if tag.lower() not in self._VOID:
            self.stack.append(node)

    def handle_startendtag(self, tag, attrs):
        self.stack[-1].children.append(_QwenHtmlNode(tag.lower(), dict(attrs)))

    def handle_endtag(self, tag):
        tag = tag.lower()
        for index in range(len(self.stack) - 1, 0, -1):
            if self.stack[index].tag == tag:
                del self.stack[index:]
                break

    def handle_data(self, data):
        self.stack[-1].children.append(data)


class Qwen3VlAdapter(_StubAdapter):
    """Qwen/Qwen3-VL-8B-Instruct — generalist VLM, not specialised in documents, but with the
    most mature fine-tuning ecosystem of all (LoRA on a single GPU, compatible with
    ms-swift's stock templates: the same toolchain already used for MonkeyOCRv2, with no new
    env needed). The current repo is ``Qwen/Qwen3-VL-8B-Instruct``; the model card declares
    it a BF16 checkpoint of about 9B parameters and documents vLLM serving. The dedicated
    Tabularium parser, however, remains to be implemented: it must not be promoted
    automatically to structured prefill.

    `serve_command` verified: native architecture in vLLM >= 0.11.0 (no `--trust-remote-code`
    required). `approx_size_gb` corrected to 16.3 (real bf16 weight measured from the files
    on Hugging Face, not the 9 GB of the "parameters" — the typical confusion between
    parameter count and size on disk in bf16, 2 bytes/parameter). On this checkpoint the
    weights alone exceed an 8 GB consumer GPU: there is an official FP8 variant
    (``Qwen/Qwen3-VL-8B-Instruct-FP8``, ~9.9 GB) and some community 4-bit AWQ ones (~7 GB,
    e.g. ``cyankiwi/Qwen3-VL-8B-Instruct-AWQ-4bit``), but none leaves real margin for KV
    cache + vision encoder on 8 GB — it can still be tried (no block), the size warning
    points it out. `--max-model-len 32768` is a practical default for documents, not the
    native cap (256K, extendable to 1M with YaRN)."""

    adapter_id = "qwen3-vl-8b"
    # Which client method runs this model's official pipeline (
    # `VllmClient.<runner>_native_page`). Declared once, here.
    native_runner = "qwen"
    native_prefill_mode = "official"
    page_layout_fallback = "official-pipeline"
    # The official Qwen3-VL card's VL sampling preset, surfaced in Settings
    # and used by default so this adapter does not inherit Tabularium's generic
    # greedy OCR sampling.
    recommended_generation = {
        "temperature": 0.7,
        "top_p": 0.8,
        "top_k": 20,
        "repetition_penalty": 1.0,
        "presence_penalty": 1.5,
    }
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="Qwen3-VL-8B",
        tasks=("layout", "text", "table", "formula"),
        coordinate_system="normalized-0-1000",
        # Qwen's documented document parser emits QwenVL HTML; Tabularium
        # converts its tables to the canonical OTSL grid after parsing.
        table_format="html",
        training_types=("lora", "full"),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("en", "zh", "multilingual-partial"),
        hf_repo="Qwen/Qwen3-VL-8B-Instruct",
        approx_size_gb=16.3,
        license_note="Apache-2.0.",
        train_toolchain="ms-swift",
        serve_backend="vllm-openai",
        served_model_name="qwen3-vl-8b",
        max_model_len=32768,
        local_runtimes=("vllm", "mlx-vlm"),
        local_mlx_repo="mlx-community/Qwen3-VL-8B-Instruct-4bit",
        local_mlx_settings=True,
        # Anti-loop guard for the MLX path. `recommended_generation` already includes the
        # official Qwen3-VL-Instruct parameters (top_p 0.8, top_k 20, temperature 0.7,
        # repetition_penalty 1.0, presence_penalty 1.5), but on mlx-vlm the two penalties look
        # only at the last 20 tokens — less than a register row (~25–40 tokens) — so the
        # repeated row stays invisible and the generation runs to the cap (measured: an `index`
        # page at 16384 tokens / 508 s, `finish_reason=length`). The windows are raised: the
        # presence penalty stays the official one, the window covers it. Values adjustable from
        # Settings (MLX section).
        local_mlx_repetition_penalty=1.1,
        local_mlx_repetition_context_size=128,
        local_mlx_presence_context_size=256,
        # Qwen3-VL is a generalist instruct model: its native `qwenvl html` parser is a preset,
        # but it can also receive an instruction about the content. It is the only model with
        # this property that runs locally on Apple Silicon, so the only one on which the table
        # schema hint can be tried without a CUDA GPU or a remote endpoint.
        accepts_prompt_hint=True,
    )

    _PROMPTS = {
        "layout": "qwenvl html",
        "text": "Transcribe the text in the image exactly. Return plain text only.",
        "table": "qwenvl html",
        "formula": "Transcribe the formula as LaTeX.",
    }

    @staticmethod
    def _node_text(node: _QwenHtmlNode) -> str:
        return "".join(
            child if isinstance(child, str) else Qwen3VlAdapter._node_text(child)
            for child in node.children
        ).strip()

    @staticmethod
    def _serialize_node(node: _QwenHtmlNode) -> str:
        attrs = "".join(
            f' {key}="{escape(str(value or ""), quote=True)}"'
            for key, value in node.attrs.items()
        )
        if node.tag in _QwenHtmlTree._VOID:
            return f"<{node.tag}{attrs}/>"
        body = "".join(
            escape(child, quote=False) if isinstance(child, str)
            else Qwen3VlAdapter._serialize_node(child)
            for child in node.children
        )
        return f"<{node.tag}{attrs}>{body}</{node.tag}>"

    def parse_native_result(self, raw: object) -> list[dict]:
        """Convert official QwenVL HTML blocks and 0–1000 ``data-bbox`` boxes."""
        if not isinstance(raw, str) or not raw.strip():
            return []
        parser = _QwenHtmlTree()
        try:
            parser.feed(raw)
            parser.close()
        except Exception:  # noqa: BLE001 - tolerate model-generated malformed HTML
            return []

        label_map = QWEN3_LABELS
        items: list[dict] = []

        def walk(node: _QwenHtmlNode) -> None:
            raw_bbox = node.attrs.get("data-bbox")
            if raw_bbox:
                values = re.findall(r"-?\d+(?:\.\d+)?", raw_bbox)
                if len(values) >= 4:
                    try:
                        bbox = [round(float(value)) for value in values[:4]]
                    except ValueError:
                        bbox = []
                    if (
                        len(bbox) == 4
                        and 0 <= bbox[0] < bbox[2] <= 1000
                        and 0 <= bbox[1] < bbox[3] <= 1000
                    ):
                        classes = str(node.attrs.get("class") or "").lower().replace("_", "-").split()
                        semantic = next((label_map[value] for value in classes if value in label_map), None)
                        if node.tag == "table" or "table" in classes:
                            label = "Table"
                            content = self._serialize_node(node)
                        elif node.tag in {"h1", "h2", "h3", "h4", "h5", "h6"}:
                            label, content = "Title", self._node_text(node)
                        elif node.tag in {"li"}:
                            label, content = "List-item", self._node_text(node)
                        else:
                            label = semantic or "Text"
                            content = self._node_text(node)
                        items.append({"bbox": bbox, "label": label, "content": content})
                        return
            for child in node.children:
                if isinstance(child, _QwenHtmlNode):
                    walk(child)

        walk(parser.root)
        return items

    def parse_layout(self, raw: str) -> list[dict]:
        return self.parse_native_result(raw)

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        prompt = self._PROMPTS.get(task)
        if prompt is None:
            raise NotImplementedError(f"adapter '{self.adapter_id}': task '{task}' not supported")
        return prompt

    def sampling_for(self, task: str) -> dict:
        return dict(self.recommended_generation)

    def serialize_target(self, task: str, value: object) -> str:
        return json.dumps(value, ensure_ascii=False, separators=(",", ":")) if task == "layout" else str(value)

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--dtype", "bfloat16",
            "--max-model-len", "32768",
            "--gpu-memory-utilization", "0.90",
            "--limit-mm-per-prompt", '{"image":4,"video":0}',
            "--served-model-name", self.capabilities.served_model_name,
        ]


class TeleOcrAdapter(_StubAdapter):
    """Cloud adapter for StarDoc-AI/TeleOCR with the native upstream runner."""

    adapter_id = "teleocr"
    # Which client method runs this model's official pipeline (
    # `VllmClient.<runner>_native_page`). Declared once, here.
    native_runner = "teleocr"
    # The cloud sidecar invokes TeleOCRClient.aio_batch_two_step_extract, which
    # owns layout, crop preparation, concurrent OCR and post-processing.
    native_prefill_mode = "official"
    page_layout_fallback = "official-pipeline"
    supports_dataset_export = False
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="TeleOCR",
        tasks=("layout", "text", "table", "formula"),
        coordinate_system="normalized-0-1000",
        table_format="otsl",
        training_types=(),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("en", "zh", "multilingual-partial"),
        hf_repo="StarDoc-AI/TeleOCR",
        approx_size_gb=2.85,
        license_note="Apache-2.0.",
        train_toolchain="none",
        serve_backend="vllm-openai",
        served_model_name="StarDoc-AI/TeleOCR",
        max_model_len=16384,
        local_runtimes=("vllm",),
    )

    # TeleOCR_client.py `DEFAULT_PROMPTS` / `LAYOUT_PROMPTS`: every prompt starts with "\n".
    _PROMPTS = {
        "layout": "\nAnalyze the image layout.",
        "text": "\nPlease output the text content from the image.",
        "table": "\nThis is the image of a table. Please output the table in OTSL format.",
        "formula": "\nPlease write out the expression of the formula in the image using LaTeX format.",
    }
    official_layout_size = (1036, 1036)
    system_prompt = "You are a helpful assistant."

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task == "layout":
            # TeleOCR officially exposes Detection and Segmentation. The
            # latter is recommended upstream for genuinely degraded scans;
            # load the persisted selection for each new prefill request.
            try:
                from . import model_settings

                mode = model_settings.get_settings(self.adapter_id)["effective"]["workflow"]["layout_mode"]
            except (ImportError, KeyError, ValueError):
                mode = "Detection"
            return (
                "\nMulti-point Layout Segmentation Analysis."
                if mode == "Segmentation"
                else "\nAnalyze the image layout."
            )
        prompt = self._PROMPTS.get(task)
        if prompt is None:
            raise NotImplementedError(
                f"adapter '{self.adapter_id}': task '{task}' not supported; use one of the prompts "
                "TeleOCR documents"
            )
        return prompt

    def parse_layout(self, raw: str) -> list[dict]:
        """Parse TeleOCR's documented <box:...><label:...><tag> line format."""
        import re

        items: list[dict] = []
        labels = TELEOCR_LABELS
        pattern = re.compile(r"^<box:([\d\s]+)><label:(\w+)><([^>]+)>$")
        for line in (raw or "").splitlines():
            match = pattern.match(line.strip())
            if not match:
                continue
            coords, raw_label, _tag = match.groups()
            try:
                values = [int(v) for v in coords.split()]
            except ValueError:
                continue
            if len(values) < 4 or len(values) % 2 or any(v < 0 or v > 1000 for v in values):
                continue
            xs, ys = values[0::2], values[1::2]
            items.append({
                "bbox": [min(xs), min(ys), max(xs), max(ys)],
                "label": labels.get(raw_label.lower(), "Text"),
                "content": "",
            })
        return items

    def parse_native_result(self, blocks: object) -> list[dict]:
        """Map official TeleOCR ContentBlock JSON into Tabularium's bbox scale.

        Upstream ContentBlock coordinates are normalized to 0–1 and may be a
        four-corner polygon. We retain its enclosing rectangle while keeping
        the vendor's label and post-processed content.
        """
        if not isinstance(blocks, list):
            return []
        labels = TELEOCR_LABELS
        items: list[dict] = []
        for block in blocks:
            if not isinstance(block, dict):
                continue
            raw_bbox = block.get("bbox")
            if not isinstance(raw_bbox, (list, tuple)) or len(raw_bbox) < 4:
                continue
            try:
                coords = [float(v) for v in raw_bbox]
            except (TypeError, ValueError):
                continue
            xs, ys = coords[0::2], coords[1::2]
            if not xs or not ys or any(v < 0 or v > 1 for v in coords):
                continue
            x1, y1 = round(min(xs) * 1000), round(min(ys) * 1000)
            x2, y2 = round(max(xs) * 1000), round(max(ys) * 1000)
            if x2 <= x1 or y2 <= y1:
                continue
            kind = str(block.get("type") or "unknown").lower()
            items.append({
                "bbox": [x1, y1, x2, y2],
                "label": labels.get(kind, "Text"),
                "content": str(block.get("content") or ""),
            })
        return items

    def serialize_target(self, task: str, value: object) -> str:
        return str(value)

    def sampling_for(self, task: str) -> dict:
        # TeleOCR/vlm_utils/TeleOCR_client.py DEFAULT_SAMPLING_PARAMS. The
        # native pipeline sets per-task frequency penalties and the V1 n-gram
        # processor; preserve those in Tabularium's cloud inference too.
        normalized = {"formula": "equation"}.get(task, task)
        if normalized not in {"text", "table", "equation", "layout"}:
            return {}
        sampling = {
            "temperature": 0.0,
            "top_p": 0.01,
            "top_k": 1,
            "repetition_penalty": 1.0,
            "no_repeat_ngram_size": 100,
        }
        if normalized == "layout":
            sampling.update({"presence_penalty": 0.0, "frequency_penalty": 0.0})
        else:
            sampling.update({
                "presence_penalty": 1.0,
                "frequency_penalty": 0.005 if normalized == "table" else 0.05,
            })
        # Keep the crop request budget conservative relative to the upstream
        # 16k context; full-page parsing is provided by TeleOCR's native runner.
        sampling["max_tokens"] = 4096 if normalized == "table" else 2048
        return sampling

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--trust-remote-code",
            "--dtype", "bfloat16",
            "--gpu-memory-utilization", "0.95",
            "--max-model-len", "16384",
            # Local-GPU cap (8 GB cards), not in the vendor command.
            "--max-num-seqs", "4",
            # The vendor's no-repeat n-gram guard, as in the cloud recipe.
            "--logits-processors",
            "TeleOCR.vlm_utils.vlm_client.vllm_v1_no_repeat_ngram:VllmV1NoRepeatNGramLogitsProcessor",
            "--served-model-name", self.capabilities.served_model_name,
        ]


class LightOnOcr3Adapter(_StubAdapter):
    """lightonai/LightOnOCR-3-1B — end-to-end OCR with anchored layout ("grounding"),
    Apache-2.0.

    Facts verified on the model card and on the checkpoint's files (October 2026):
      - only two prompts: an image without text = Markdown transcription; the text
        ``grounding`` after the image = ``![label](x1,y1,x2,y2)`` blocks followed by the
        content. "Other instructions are out of distribution": no prompt for layout/table
        crops, so end2end only;
      - bboxes normalised 0–1000 as in docs/spec/10-official-conventions.md; tables and
        charts in HTML ``<table>``, which `prefill` converts with ``otsl.html_to_otsl``; the
        ``+`` suffix marks a block that continues the previous one, not a class;
      - the processor (Pixtral) brings every page to 1540 px on the long side: no client-side
        cap, the checkpoint decides the resolution;
      - context 16384 (``max_position_embeddings``), sampling from the ``generation_config``:
        temperature 0.2, top_p 0.9;
      - the 1B variant keeps the LightOnOCR-2 architecture
        (``LightOnOCRForConditionalGeneration``); 0.8B and 4B are Qwen3.5 and stay out until
        they are tried.
    No MLX path and no training: neither is verified.
    """

    adapter_id = "lightonocr-3"
    native_prefill_mode = "end2end"
    end2end_output_format = "grounded-markdown"
    # 16384 of context minus ~2.2k image tokens (1540 px, patch 14, merge 2) and a margin. A
    # dense register can exceed it: the last block arrives truncated, the others stay valid.
    end2end_max_tokens = 12_288
    recommended_generation = {"temperature": 0.2, "top_p": 0.9}
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="LightOnOCR-3-1B",
        tasks=("layout", "text", "table"),
        coordinate_system="normalized-0-1000",
        table_format="html",
        training_types=(),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("en", "fr", "multilingual-partial"),
        hf_repo="lightonai/LightOnOCR-3-1B",
        approx_size_gb=2.0,
        license_note="Apache-2.0.",
        train_toolchain="none",
        serve_backend="vllm-openai",
        served_model_name="lightonocr-3",
        max_model_len=16384,
        local_runtimes=("vllm",),
    )

    _LABEL_MAP = LIGHTON_LABELS
    # The vendor's `MARKER` (lightonocr/grounding.py): any label, anywhere in the text;
    # each marker owns the text up to the next one (`parse_blocks`).
    _MARKER = re.compile(
        r"!\[([A-Za-z_][\w-]*?)(\+?)\]\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)[ \t]*"
    )

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task == "end2end":
            return "grounding"
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': only the official 'grounding' prompt (end2end) is supported"
        )

    def parse_layout(self, raw: str) -> list[dict]:
        items = []
        raw = raw or ""
        marks = list(self._MARKER.finditer(raw))
        for index, match in enumerate(marks):
            kind = match.group(1).lower()
            bbox = [int(match.group(i)) for i in range(3, 7)]
            if not (0 <= bbox[0] < bbox[2] <= 1000 and 0 <= bbox[1] < bbox[3] <= 1000):
                continue
            label = self._LABEL_MAP.get(kind, "Text")
            end = marks[index + 1].start() if index + 1 < len(marks) else len(raw)
            content = raw[match.end():end].strip()
            if label == "Picture":
                # Description of the image or data of the chart: they are not a transcription
                # and must not become the block's content.
                content = ""
            elif label != "Table":
                content = re.sub(r"^#{1,6}[ \t]+", "", content, flags=re.MULTILINE)
            items.append({"bbox": bbox, "label": label, "content": content})
        return items

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--limit-mm-per-prompt", '{"image": 1}',
            "--mm-processor-cache-gb", "0",
            "--no-enable-prefix-caching",
            "--served-model-name", self.capabilities.served_model_name,
        ]


class XiaomiOcrAdapter(_StubAdapter):
    """xiaomi-research/Xiaomi-OCR-0 — 0.8B on Qwen3.5-0.8B-Base, Apache-2.0.

    Facts from the repository and the model card (2026-10-31):
      - the model emits no boxes. Its region mode (`mcp_ocr_server.ocr_image(mode="region")`,
        and the two-stage pipeline every published benchmark uses) detects layout with
        PaddleX PP-DocLayoutV3 (threshold 0.25 in the README), crops each region from its
        0-1000 box and sends one task prompt per crop; chart/image regions are not read;
      - the README recommends whole-page parsing, not regions, for "historical books, and
        irregular layouts". Whole-page output is Markdown without boxes, so it cannot
        become blocks: Tabularium uses the region mode and says so here;
      - prompts, sampling (temperature 0, top_p 0.8, presence/repetition penalty neutral,
        `enable_thinking: false`) and the 2048 px page edge are the vendor's; the region
        budget is the evaluation pipeline's 16384 tokens, not the MCP demo's per-task caps,
        which truncate long register tables;
      - served with stock vLLM (`--trust-remote-code --max-model-len 16384`). No vendor
        training code: the recipe is ms-swift's `qwen3_5` (see `models/xiaomi_ocr.py`);
      - no vendor MLX build, but `mlx-vlm` ships `qwen3_5` and loads the original weights.
        On Apple Silicon, `xiaomi_mlx_server.py` (`local_serve="mlx-xiaomi"`) combines a solo
        speculative `mtp.*` fastpath (~12.4 s per register table) with continuous ragged
        `BatchGenerator` batching (`B=8`, `KV=q8`), sustaining ~7–8 pages/min in bulk runs on
        M5 Pro at full 4096-token crop sharpness.
    """

    adapter_id = "xiaomi-ocr-0"
    native_runner = "xiaomi"
    native_prefill_mode = "official"
    page_layout_fallback = "official-pipeline"
    official_runtime = "paddle"
    region_max_tokens = 16_384
    page_max_edge = XIAOMI_PAGE_MAX_EDGE
    bulk_page_concurrency = 8
    recommended_generation = {
        "temperature": 0.0, "top_p": 0.8, "presence_penalty": 0.0, "repetition_penalty": 1.0,
    }
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="Xiaomi-OCR-0",
        tasks=("layout", "text", "table", "formula"),
        coordinate_system="normalized-0-1000",
        table_format="otsl",
        training_types=("lora", "full"),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("multilingual",),
        hf_repo="xiaomi-research/Xiaomi-OCR-0",
        approx_size_gb=1.8,
        license_note="Apache-2.0.",
        train_toolchain="ms-swift",
        serve_backend="vllm-openai",
        served_model_name="xiaomi-ocr-0",
        max_model_len=16_384,
        local_runtimes=("vllm", "mlx-vlm"),
        local_mlx_repo="xiaomi-research/Xiaomi-OCR-0",
        local_mlx_settings=True,
        # The original bf16 weights, loaded as they are.
        local_mlx_weight_factor=1.0,
    )

    _PROMPTS = XIAOMI_TASK_PROMPTS

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task in self._PROMPTS:
            return self._PROMPTS[task]
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': the layout comes from PP-DocLayoutV3, the model recognises only crops"
        )

    def request_overrides(self, task: str) -> dict:
        return {"chat_template_kwargs": {"enable_thinking": False}}

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        return [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--trust-remote-code",
            "--max-model-len", str(self.capabilities.max_model_len),
            "--served-model-name", self.capabilities.served_model_name,
        ]


class _SuryaCells(HTMLParser):
    """The cells of a Surya table, in the order the model wrote them."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.rows: list[list[dict]] = []
        self._cell: dict | None = None

    def handle_starttag(self, tag, attrs):
        if tag == "tr":
            self.rows.append([])
            self._cell = None
        elif tag in ("td", "th") and self.rows:
            values = dict(attrs)
            self._cell = {"tag": tag, "kind": values.get("data-kind"), "text": []}
            self.rows[-1].append(self._cell)
        elif tag == "br" and self._cell is not None:
            self._cell["text"].append(" ")

    def handle_endtag(self, tag):
        if tag in ("td", "th", "tr"):
            self._cell = None

    def handle_data(self, data):
        if self._cell is not None:
            self._cell["text"].append(data)


class _SuryaText(HTMLParser):
    """Block HTML to the plain text an annotator edits: tags dropped, line breaks kept."""

    _BREAKS = {"br", "p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []

    def handle_starttag(self, tag, attrs):
        if tag in self._BREAKS:
            self.parts.append("\n")

    handle_startendtag = handle_starttag

    def handle_data(self, data):
        self.parts.append(data)

    def text(self) -> str:
        lines = "".join(self.parts).split("\n")
        return "\n".join(line.strip() for line in lines if line.strip())


class SuryaOcrAdapter(_StubAdapter):
    """datalab-to/surya-ocr-2.5 — a 0.7B Qwen3.5 VLM (layout, OCR and tables in one
    model). Weights under a modified OpenRAIL-M licence, code Apache-2.0.

    Facts from the model card and the `surya` package (2026-10-31):
      - the full-page path (`RecognitionPredictor(full_page=True)`, the CLI default and
        "the more accurate path") is one request with `HIGH_ACCURACY_BBOX_PROMPT`,
        temperature 0.0, top_p 0.1, up to 12288 tokens (`SURYA_MAX_TOKENS_FULL_PAGE`);
      - the server must return special tokens: each block is `<|Label|>` plus four
        coordinate tokens (0-1000), `</td></th></tr>` and the block `</div>` are left
        out, and merged cells are a `data-kind="parent"` cell followed by `ghost` cells
        (`surya/inference/compact.py`, `merged_cells.py`). The parser below decodes that
        format into the blocks and `<table>` HTML the rest of the pipeline reads;
      - images are capped by the server (`--mm-processor-kwargs` max_pixels 6291456,
        the same 3072x2048 budget as the client's `scale_to_fit`).
    No MLX path: the vendor publishes no MLX checkpoint, only a conversion script
    (`build_mlx.py`) that repairs the tokenizer after `mlx_vlm convert`.
    """

    adapter_id = "surya-ocr-2.5"
    native_prefill_mode = "end2end"
    end2end_output_format = "grounded-markdown"
    end2end_max_tokens = 12_288
    recommended_generation = {"temperature": 0.0, "top_p": 0.1}
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="Surya OCR 2.5",
        tasks=("layout", "text", "table", "formula"),
        coordinate_system="normalized-0-1000",
        table_format="html",
        training_types=(),
        inference_modes=("vllm",),
        hardware=("cuda",),
        languages=("multilingual",),
        hf_repo="datalab-to/surya-ocr-2.5",
        approx_size_gb=1.4,
        license_note=(
            "Code Apache-2.0; weights under a modified OpenRAIL-M licence: free for research, "
            "personal use and organisations under $5M revenue and funding, not for products "
            "competing with Datalab."
        ),
        train_toolchain="none",
        serve_backend="docker-vllm-openai",
        serve_image="vllm/vllm-openai:v0.25.1",
        served_model_name="surya-ocr-2.5",
        max_model_len=24_576,
        local_runtimes=("vllm",),
    )

    _LABEL_MAP = SURYA_LABELS
    _BLOCK = re.compile(
        r"<\|([A-Za-z-]+)\|><\|(\d{1,4})\|><\|(\d{1,4})\|><\|(\d{1,4})\|><\|(\d{1,4})\|>"
        r'|<div data-bbox="(\d{1,4}) (\d{1,4}) (\d{1,4}) (\d{1,4})" data-label="([A-Za-z-]+)">'
    )
    # A data-bbox on a nested tag (`<|box|>` + four coordinates) and the end-of-turn
    # token are protocol, not content.
    _NOISE = re.compile(r"<\|box\|>(?:<\|\d{1,4}\|>){4}|<\|im_end\|>|<\|endoftext\|>")

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task == "end2end":
            return (
                "OCR this image to HTML. Each block is a div with data-label and data-bbox "
                "(x0 y0 x1 y1, normalized 0-1000)."
            )
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': only the official full-page path (end2end) is supported"
        )

    def request_overrides(self, task: str) -> dict:
        return {"skip_special_tokens": False} if task == "end2end" else {}

    @staticmethod
    def _table_html(html: str) -> str:
        """Parent/ghost cells to colspan/rowspan, as `merged_cells.convert_merged_cells`."""
        parser = _SuryaCells()
        parser.feed(html)
        parser.close()
        grid = parser.rows
        width = max((len(row) for row in grid), default=0)
        kind = lambda r, c: grid[r][c]["kind"] if c < len(grid[r]) else None  # noqa: E731
        rows_html = []
        for r, row in enumerate(grid):
            cells = []
            for c, cell in enumerate(row):
                if cell["kind"] == "ghost":
                    continue
                colspan = rowspan = 1
                if cell["kind"] == "parent":
                    while c + colspan < width and kind(r, c + colspan) == "ghost":
                        colspan += 1
                    while r + rowspan < len(grid) and all(
                        kind(r + rowspan, c + dc) == "ghost" for dc in range(colspan)
                    ):
                        rowspan += 1
                spans = (f' colspan="{colspan}"' if colspan > 1 else "") + (
                    f' rowspan="{rowspan}"' if rowspan > 1 else ""
                )
                text = escape(" ".join("".join(cell["text"]).split()))
                cells.append(f"<{cell['tag']}{spans}>{text}</{cell['tag']}>")
            rows_html.append("<tr>" + "".join(cells) + "</tr>")
        return "<table>" + "".join(rows_html) + "</table>"

    def parse_layout(self, raw: str) -> list[dict]:
        text = self._NOISE.sub("", raw or "")
        matches = list(self._BLOCK.finditer(text))
        items = []
        for index, match in enumerate(matches):
            if match.group(1):
                kind, coords = match.group(1), match.group(2, 3, 4, 5)
            else:
                kind, coords = match.group(10), match.group(6, 7, 8, 9)
            end = matches[index + 1].start() if index + 1 < len(matches) else len(text)
            body = re.sub(r"</div>\s*$", "", text[match.end():end].strip())
            label = self._LABEL_MAP.get(kind)
            bbox = [int(value) for value in coords]
            if label is None or not (0 <= bbox[0] < bbox[2] <= 1000 and 0 <= bbox[1] < bbox[3] <= 1000):
                continue
            if label == "Table" and "<table" in body.lower():
                content = self._table_html(body)
            elif label == "Picture":
                content = ""
            else:
                parser = _SuryaText()
                parser.feed(body)
                parser.close()
                content = parser.text()
            items.append({"bbox": bbox, "label": label, "content": content})
        return items


class GeminiArgonAdapter(_StubAdapter):
    """Gemini 4 Argon (Google), reached through a gateway, not locally.

    Argon has no public weights: it exists only as an API. Tabularium queries it through an
    endpoint that speaks Google's `generateContent` protocol (`chat_protocol =
    "google-generatecontent"`), typically the OpenCode gateway (Zen or Go) — which exposes the
    Gemini models on `.../inference/<scope>/google/v1beta` and authenticates with an OpenCode
    key.

    Verified live on the corpus (a page of the sample, October 2026):
      - with the **END2END** prompt below it returns the whole page in a single generation —
        `Page-header` (number), `Title`, `Issue-date` and the table — with bboxes normalised
        0–1000 and the project's taxonomy: it is the path used by prefill/Recognize and by the
        Playground;
      - the Table prompt constrains the output to the canonical tokens: without it the model
        invents `<ched>/<splt>/<uched>`, which `otsl.otsl_to_grid` (and the official oracle
        `otsl_to_html`) do not recognise.

    Declared limits, which the prompt cannot work around:
      - the layout is the one the model *declares*, not a geometric segmentation: reliable on
        the masthead and the table, to be corrected at the edges like any proposal;
      - no fine-tuning: `training_types` is empty, it cannot be trained.
    """

    adapter_id = "gemini-argon"
    # END2END: bbox + label + content in one generation. It is this model's native path, not
    # two-stage (which would need a separate layout prompt).
    native_prefill_mode = "end2end"
    chat_protocol = "google-generatecontent"
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="Gemini 4 Argon",
        tasks=("layout", "text", "table"),
        coordinate_system="normalized-0-1000",
        table_format="otsl",
        training_types=(),
        inference_modes=("opencode",),
        hardware=(),
        geometry=("bbox",),
        reading_order=True,
        languages=("en", "multilingual"),
        hf_repo="",
        approx_size_gb=None,
        license_note="Closed Google model: used only through the API, with the key of the OpenCode gateway or of AI Studio.",
        train_toolchain="none",
        # External endpoint with Google's `generateContent` protocol: neither a local vLLM
        # server nor a Modal/Vast template.
        serve_backend="opencode-gateway",
        served_model_name="gemini-4-argon",
        max_model_len=1_048_576,
        maturity="experimental",
        # No local path: there are no weights to serve.
        local_runtimes=(),
    )

    # Taxonomy of the Historic Shipping Index project, listed by name: the model does not know
    # it, so it is declared. A project's custom classes stay out and the native→canonical bridge
    # counts them among the `unmapped` (see prefill), without inventing labels. The classes the
    # prompt offers: also what the label UI says this model knows.
    prompt_labels = (
        "Title", "Page-header", "Issue-number", "Issue-date", "Section-header", "Headline",
        "Text", "List-item", "Table", "Picture", "Advertisement", "Column", "Note", "Formula",
    )
    _END2END_PROMPT = (
        "You are given one scanned page of an old newspaper register. Return ONLY a JSON array "
        "(no prose, no markdown fences) of the document elements in reading order. Each element "
        'is an object: {"bbox": [x1, y1, x2, y2], "label": "<class>", "content": "<text>"} '
        "where bbox is normalized 0-1000 relative to the full image (x and y independently), "
        f"x1<x2 and y1<y2. Allowed labels (use exactly these): {', '.join(prompt_labels)}. "
        "For Table, content must be OTSL using ONLY these tokens with no "
        "closing tags: <fcel>text, <ecel>, <lcel>, <ucel>, <xcel>, <nl>. Include EVERY visible "
        "element, including the masthead/title, the issue number and the date at the top; do not "
        "merge them into the table."
    )

    _PROMPTS = {
        "text": "Please output the text content from the image.",
        # The constraint on the tokens is not cosmetic: measured, without it the model emits
        # `<ched>/<splt>/<uched>`, which `otsl.otsl_to_grid` (and the official oracle
        # `otsl_to_html`) do not recognise.
        "table": (
            "Please extract the table from the image and represent it in OTSL format. "
            "Use ONLY these tokens and no closing tags: <fcel>text, <ecel>, <lcel>, "
            "<ucel>, <xcel>, <nl>. Do not emit <ched>, <splt>, <uched> or any other tag. "
            "End each row with <nl>."
        ),
        "end2end": _END2END_PROMPT,
    }

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if task == "text" and label in {"Column", "Picture"}:
            return None
        if task in self._PROMPTS:
            return self._PROMPTS[task]
        # A separate layout prompt is not verified: the native path is end2end. An explicit
        # error is better than the "download only" default.
        raise NotImplementedError(
            f"adapter '{self.adapter_id}': the verified path is end2end (bbox + label + content in "
            "one generation); separate layout is not supported"
        )


# The least height (share of the page) the band of an item without a box may have;
# a following item starting higher overlaps the region and does not bound it.
MIN_GAP_BAND = 0.1


class LlamaIndexOcriaAdapter(_StubAdapter):
    """OCRia-1 through LlamaCloud's native asynchronous parsing API.

    OCRia is a hosted parser, not an OpenAI-compatible chat model. The client
    uploads one page, starts a parse job and maps the native page items back to
    Tabularium's normalized block contract. LlamaParse coordinates are pixels
    in the uploaded page; they are converted per page before this parser
    returns them.
    """

    adapter_id = "llamaindex-ocria-1"
    # Which client method runs this model's official pipeline (
    # `VllmClient.<runner>_native_page`). Declared once, here.
    native_runner = "llamaindex"
    native_prefill_mode = "official"
    page_layout_fallback = "official-pipeline"
    supports_dataset_export = False
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="OCRia-1 (LlamaIndex)",
        tasks=("layout", "text", "table"),
        coordinate_system="normalized-0-1000",
        table_format="html",
        training_types=(),
        inference_modes=("api",),
        hardware=("remote-api",),
        languages=("multilingual",),
        hf_repo="",
        approx_size_gb=None,
        license_note="LlamaCloud service: an API key of the user's is required.",
        train_toolchain="none",
        serve_backend="llamaindex-api",
        served_model_name="ocria-1",
        local_runtimes=(),
        maturity="experimental",
    )

    @staticmethod
    def _content(item: dict) -> str:
        value = item.get("value")
        if isinstance(value, str) and value.strip():
            return value.strip()
        if isinstance(value, dict):
            for key in ("text", "content", "markdown", "md"):
                text = value.get(key)
                if isinstance(text, str) and text.strip():
                    return text.strip()
        for key in ("content", "text", "md"):
            text = item.get(key)
            if isinstance(text, str) and text.strip():
                return text.strip()
        return ""

    @classmethod
    def _nested_content(cls, items: object) -> str:
        if not isinstance(items, list):
            return ""
        parts: list[str] = []
        for item in items:
            if not isinstance(item, dict):
                continue
            own = cls._content(item)
            if own:
                parts.append(own)
            nested = cls._nested_content(item.get("items"))
            if nested:
                parts.append(nested)
        return "\n".join(dict.fromkeys(parts))

    @staticmethod
    def _rotated_box(box: dict) -> tuple[float, float, float, float] | None:
        try:
            x = float(box.get("x"))
            y = float(box.get("y"))
            width = float(box.get("w", box.get("width")))
            height = float(box.get("h", box.get("height")))
        except (TypeError, ValueError):
            return None
        if width <= 0 or height <= 0:
            return None
        try:
            angle = math.radians(float(box.get("r", box.get("rotation", 0)) or 0))
        except (TypeError, ValueError):
            angle = 0.0
        cx, cy = x + width / 2, y + height / 2
        cos_a, sin_a = math.cos(angle), math.sin(angle)
        points = []
        for dx, dy in ((-width / 2, -height / 2), (width / 2, -height / 2),
                       (width / 2, height / 2), (-width / 2, height / 2)):
            points.append((cx + dx * cos_a - dy * sin_a, cy + dx * sin_a + dy * cos_a))
        xs = [point[0] for point in points]
        ys = [point[1] for point in points]
        return min(xs), min(ys), max(xs), max(ys)

    @classmethod
    def _bbox_union(cls, raw: object) -> tuple[float, float, float, float] | None:
        if isinstance(raw, dict):
            raw = [raw]
        if not isinstance(raw, (list, tuple)):
            return None
        if len(raw) == 4 and all(isinstance(value, (int, float)) for value in raw):
            values = [float(value) for value in raw]
            if values[2] > values[0] and values[3] > values[1]:
                return values[0], values[1], values[2], values[3]
            return None
        boxes = [cls._rotated_box(box) for box in raw if isinstance(box, dict)]
        boxes = [box for box in boxes if box is not None]
        if not boxes:
            return None
        return (
            min(box[0] for box in boxes),
            min(box[1] for box in boxes),
            max(box[2] for box in boxes),
            max(box[3] for box in boxes),
        )

    def parse_native_result(
        self,
        pages: object,
        image_width: int | None = None,
        image_height: int | None = None,
    ) -> list[dict]:
        """Map LlamaParse pages/items to blocks normalized to 0–1000."""
        if isinstance(pages, dict):
            pages = pages.get("pages")
        if not isinstance(pages, list):
            return []

        result: list[dict] = []
        for page in pages:
            if not isinstance(page, dict):
                continue
            try:
                page_width = float(page.get("page_width") or image_width or 0)
                page_height = float(page.get("page_height") or image_height or 0)
            except (TypeError, ValueError):
                page_width = page_height = 0.0
            if page_width <= 0 or page_height <= 0:
                continue

            page_items = page.get("items")
            # Horizontal extent of everything LlamaParse did place on the page:
            # the width given to an item that came back without a box.
            placed = [
                box for box in (
                    self._bbox_union(item.get("bbox"))
                    for item in (page_items if isinstance(page_items, list) else [])
                    if isinstance(item, dict)
                )
                if box is not None
            ]
            span_x = (
                (min(b[0] for b in placed), max(b[2] for b in placed)) if placed else (0.0, page_width)
            )
            # Placed items that cover little of the width say nothing about it: on
            # Lloyd's p. 13 only the centred running head was placed, and the
            # register got the head's third of the page. Then the page's width.
            if span_x[1] - span_x[0] < 0.6 * page_width:
                span_x = (0.0, page_width)

            def gap_box(items: list, index: int) -> tuple[float, float, float, float]:
                """The band between the nearest placed siblings around `items[index]`.

                LlamaParse's layout model can miss a region its vision model still
                reads: a dense register comes back as a full `table` item (html,
                md, rows) with `bbox: null` and a `layout_lvm_disagreement`
                concern. Dropping it lost the whole table; the band it sits in,
                between the item before and the item after, is where it is.
                """
                top, bottom = 0.0, page_height
                for prev in reversed(items[:index]):
                    box = self._bbox_union(prev.get("bbox")) if isinstance(prev, dict) else None
                    if box is not None:
                        top = box[3]
                        break
                for nxt in items[index + 1:]:
                    box = self._bbox_union(nxt.get("bbox")) if isinstance(nxt, dict) else None
                    # An item that starts right under (or above) the top overlaps the
                    # region instead of following it: on Lloyd's p. 106 a strip of the
                    # facing page, placed from the header to the foot, left the
                    # register a 2/1000 band and it was dropped. Look further down.
                    if box is not None and box[1] >= top + MIN_GAP_BAND * page_height:
                        bottom = box[1]
                        break
                if bottom <= top:
                    top, bottom = 0.0, page_height
                return span_x[0], top, span_x[1], bottom

            def has_placed_child(item: dict) -> bool:
                children = item.get("items")
                return isinstance(children, list) and any(
                    isinstance(child, dict)
                    and (self._bbox_union(child.get("bbox")) is not None or has_placed_child(child))
                    for child in children
                )

            def walk(items: object, *, suppress_children: bool = False) -> None:
                if not isinstance(items, list):
                    return
                for index, item in enumerate(items):
                    if not isinstance(item, dict):
                        continue
                    kind = str(item.get("type") or "").strip().lower().replace(" ", "_")
                    box = self._bbox_union(item.get("bbox"))
                    if suppress_children:
                        continue
                    if box is None:
                        if has_placed_child(item):
                            # A container without its own box can still contain
                            # placeable children; never discard the whole subtree.
                            walk(item.get("items"))
                            continue
                        has_content = kind == "table" and (item.get("html") or item.get("md")) or self._content(item)
                        if not has_content:
                            continue
                        box = gap_box(items, index)

                    if kind == "table":
                        label = "Table"
                        content = str(item.get("html") or item.get("md") or self._content(item)).strip()
                    elif kind == "image":
                        label = "Picture"
                        content = ""
                    elif kind == "heading":
                        raw_level = item.get("level", item.get("depth", 1))
                        try:
                            level = int(raw_level)
                        except (TypeError, ValueError):
                            level = 1
                        label = "Title" if level <= 2 else "Section-header"
                        content = self._content(item)
                    elif kind in {"header", "page_header"}:
                        label = "Page-header"
                        content = self._content(item) or self._nested_content(item.get("items"))
                    elif kind in {"footer", "page_footer"}:
                        label = "Page-footer"
                        content = self._content(item) or self._nested_content(item.get("items"))
                    elif kind in {"list", "list_item"}:
                        label = "List-item"
                        content = self._content(item) or self._nested_content(item.get("items"))
                    else:
                        label = LLAMAINDEX_LABELS.get(kind, kind or "Text")
                        content = self._content(item)

                    x1, y1, x2, y2 = box
                    values = [
                        max(0, min(1000, round(x1 / page_width * 1000))),
                        max(0, min(1000, round(y1 / page_height * 1000))),
                        max(0, min(1000, round(x2 / page_width * 1000))),
                        max(0, min(1000, round(y2 / page_height * 1000))),
                    ]
                    if values[0] >= values[2] or values[1] >= values[3]:
                        continue
                    result.append({"bbox": values, "label": label, "content": content})

                    # Header/footer/list containers and their children describe
                    # the same region. Keeping both would create duplicate
                    # drafts that cannot be distinguished in the Studio.
                    walk(item.get("items"), suppress_children=kind in {
                        "header", "page_header", "footer", "page_footer", "list", "list_item",
                    })

            walk(page_items)
        return result


class IndraOcrAdapter(_StubAdapter):
    """datalab-to/indra-ocr — Datalab's CPU-first OCR pipeline on ONNX Runtime.

    Not a chat model: the page goes whole to Tabularium's gateway
    (`scripts/cloud/indra_native_gateway.py`), which runs the vendor's
    `indra_ocr.load(...).ocr(gray)` and returns the `Page` as JSON: layout blocks in
    reading order (`{"label", "bbox" (pixels), "text"}`, `layout_post.page_blocks`)
    and the page markdown, where a table block of two or more lines is written as
    HTML (`layout_post._block_part`). The same gateway serves the local machine (CPU,
    or CUDA through onnxruntime-gpu), a rented Vast.ai GPU and any server the user
    starts by hand; it also answers `/v1/models`, so readiness is probed as for vLLM.
    """

    adapter_id = "indra-ocr"
    native_runner = "indra"
    native_prefill_mode = "official"
    page_layout_fallback = "official-pipeline"
    # The pipeline has no prompts and no published training format.
    supports_dataset_export = False
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="Indra OCR",
        tasks=("layout", "text", "table"),
        coordinate_system="normalized-0-1000",
        table_format="html",
        training_types=(),
        inference_modes=("onnxruntime",),
        hardware=("cpu", "cuda", "apple-silicon"),
        languages=("multilingual",),
        hf_repo=indra_spec.HF_REPO,
        hf_revision=indra_spec.HF_REVISION,
        # The `v1.1.0` snapshot: 76 MB of default models, 20 MB of math models,
        # 5 MB of `model.safetensors` (for the Hub's count, never loaded), assets.
        approx_size_gb=0.1,
        license_note=(
            "Code Apache-2.0; weights under a modified OpenRAIL-M licence: free for research, "
            "personal use and startups under $20M funding/revenue, not for products competing "
            "with Datalab's API."
        ),
        train_toolchain="none",
        serve_backend="indra-native",
        served_model_name=indra_spec.SERVED_MODEL_NAME,
        maturity="experimental",
        local_runtimes=("onnxruntime",),
    )

    _LABEL_MAP = INDRA_LABELS
    _TABLE_HTML = re.compile(r"<table>.*?</table>", re.S)

    def gateway_runtime(self):
        """The module that owns the environment this model's gateway runs in."""
        from . import indra_runtime

        return indra_runtime

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        """The gateway on this machine, inside Tabularium's ONNX Runtime environment."""
        from . import serve_recipes

        argv = serve_recipes.serve_argv(
            serve_recipes.recipe_for(self.adapter_id),
            model_path=model_path, port=port, host="127.0.0.1",
        )
        script = config.RESOURCE_DIR / "scripts" / "cloud" / indra_spec.GATEWAY_SCRIPT
        return [str(self.gateway_runtime().python_bin()), str(script), *argv[1:]]

    def parse_native_result(
        self,
        payload: object,
        image_width: int | None = None,
        image_height: int | None = None,
    ) -> list[dict]:
        """The gateway's page to Tabularium blocks, boxes normalized to 0-1000."""
        if not isinstance(payload, dict):
            return []
        try:
            width = float(payload.get("width") or image_width or 0)
            height = float(payload.get("height") or image_height or 0)
        except (TypeError, ValueError):
            return []
        blocks = payload.get("blocks")
        if width <= 0 or height <= 0 or not isinstance(blocks, list):
            return []
        blocks = [block for block in blocks if isinstance(block, dict)]
        # A table block of several lines is a `<table>` in the markdown, in the same
        # order; a one-line table is plain text there. When the counts disagree the
        # pairing cannot be trusted and every table keeps its lines.
        tables = self._TABLE_HTML.findall(str(payload.get("markdown") or ""))
        multiline = [
            block for block in blocks
            if block.get("label") == "Table" and "\n" in str(block.get("text") or "")
        ]
        html_for = (
            {id(block): html for block, html in zip(multiline, tables)}
            if len(multiline) == len(tables) else {}
        )
        items = []
        for block in blocks:
            raw = block.get("bbox")
            if not isinstance(raw, (list, tuple)) or len(raw) != 4:
                continue
            try:
                x1, y1, x2, y2 = (float(value) for value in raw)
            except (TypeError, ValueError):
                continue
            bbox = [
                max(0, min(1000, round(x1 / width * 1000))),
                max(0, min(1000, round(y1 / height * 1000))),
                max(0, min(1000, round(x2 / width * 1000))),
                max(0, min(1000, round(y2 / height * 1000))),
            ]
            if bbox[0] >= bbox[2] or bbox[1] >= bbox[3]:
                continue
            label = self._LABEL_MAP.get(str(block.get("label") or ""), "Text")
            if label == "Picture":
                content = ""
            elif label == "Table":
                content = html_for.get(id(block)) or str(block.get("text") or "").strip()
            else:
                content = str(block.get("text") or "").strip()
            items.append({"bbox": bbox, "label": label, "content": content})
        return items


class IndraLloydsAdapter(IndraOcrAdapter):
    """Indra line reader for Lloyd's registers: a fine-tuned Indra recognizer with its
    own pipeline, installed as a package folder (`models/indra_lloyds.py`).

    It runs in the Indra gateway and answers in the same shape, so the client and the
    block parsing are Indra's. What differs is declared here: the table is written as
    OTSL, the blocks carry Tabularium's own labels, and the weights are imported,
    never downloaded.
    """

    adapter_id = indra_lloyds_spec.ADAPTER_ID
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="Indra · Lloyd's registers",
        tasks=("layout", "text", "table"),
        coordinate_system="normalized-0-1000",
        table_format="otsl",
        training_types=(),
        inference_modes=("onnxruntime",),
        hardware=("cpu", "cuda", "apple-silicon"),
        languages=("en",),
        hf_repo="",
        install_files=indra_lloyds_spec.INSTALL_FILES,
        # A 16 MB recognizer and its metadata.
        approx_size_gb=0.02,
        license_note=(
            "A fine-tune of the Indra recognizer: the weights stay under Datalab's modified "
            "OpenRAIL-M licence. Measured only on the Lloyd's Shipping Index; installed with "
            "`tabularium models import`."
        ),
        train_toolchain="none",
        serve_backend="indra-native",
        served_model_name=indra_lloyds_spec.SERVED_MODEL_NAME,
        maturity="experimental",
        local_runtimes=("onnxruntime",),
    )

    _LABEL_MAP = indra_lloyds_spec.LABELS

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        """Indra's gateway command, plus where the stock Indra models are: a whole-page
        package reads the text outside the table with them."""
        from .model_registry import models_dir

        argv = super().serve_command(model_path, port)
        return [*argv, "--stock-model-dir", str(models_dir(indra_spec.ADAPTER_ID))]


class OcriaNanoAdapter(IndraOcrAdapter):
    """llamaindex/OCRia-nano: LlamaIndex's CPU pipeline, run by LiteParse.

    Served by the same gateway as Indra, with a reader of its own
    (`scripts/cloud/ocria_nano_reader.py`) and in its own environment, so the client and
    the block parsing are Indra's. Tables arrive as HTML in the block text.
    """

    adapter_id = ocria_nano_spec.ADAPTER_ID
    capabilities = ModelCapabilities(
        adapter_id=adapter_id,
        display_name="OCRia-nano-1.5",
        tasks=("layout", "text", "table"),
        coordinate_system="normalized-0-1000",
        table_format="html",
        training_types=(),
        inference_modes=("onnxruntime",),
        hardware=("cpu", "apple-silicon"),
        languages=("multilingual",),
        hf_repo=ocria_nano_spec.HF_REPO,
        hf_revision=ocria_nano_spec.HF_REVISION,
        install_files=ocria_nano_spec.INSTALL_FILES,
        approx_size_gb=0.08,
        license_note=ocria_nano_spec.LICENSE_NOTE,
        train_toolchain="none",
        serve_backend="indra-native",
        served_model_name=ocria_nano_spec.SERVED_MODEL_NAME,
        maturity="experimental",
        local_runtimes=("onnxruntime",),
    )

    _LABEL_MAP = ocria_nano_spec.LABELS

    def gateway_runtime(self):
        from . import ocria_runtime

        return ocria_runtime


class CustomVllmAdapter(_StubAdapter):
    """A model freely added by the user (any Hugging Face repo), a row of the `custom_models`
    table — same principle as LM Studio: no verified OCR protocol (prompts/parsing stay
    `NotImplementedError`, inherited from `_StubAdapter`), only download and generic serving
    through `vllm serve`. It is not a singleton in `_ADAPTERS`: `get_adapter`/`list_adapters`
    build it on the fly by reading the DB row, so the rest of the model registry (download,
    serve_manager, compute profiles) treats it like any adapter without knowing."""

    def __init__(self, row: dict) -> None:
        self.adapter_id = row["id"]
        self._row = row
        self._base = None
        base_id = str(row.get("base_adapter_id") or "").strip()
        if base_id:
            try:
                self._base = get_adapter(base_id)
            except ValueError:
                self._base = None
        if self._base is not None:
            self.native_runner = getattr(self._base, "native_runner", None)
            self.native_prefill_mode = getattr(self._base, "native_prefill_mode", None)
            self.page_layout_fallback = getattr(self._base, "page_layout_fallback", None)
            self.official_runtime = getattr(self._base, "official_runtime", None)
            if hasattr(self._base, "region_max_tokens"):
                self.region_max_tokens = self._base.region_max_tokens
            if hasattr(self._base, "page_max_edge"):
                self.page_max_edge = self._base.page_max_edge
            if hasattr(self._base, "bulk_page_concurrency"):
                self.bulk_page_concurrency = self._base.bulk_page_concurrency
            if hasattr(self._base, "recommended_generation"):
                self.recommended_generation = dict(self._base.recommended_generation or {})
            self.capabilities = replace(
                self._base.capabilities,
                adapter_id=row["id"],
                display_name=row["display_name"],
                served_model_name=row["served_model_name"],
                hf_revision=row.get("hf_revision") or self._base.capabilities.hf_revision,
                **self._mlx_from_row(self._base.capabilities, row),
            )
        else:
            self.capabilities = ModelCapabilities(
                adapter_id=row["id"],
                display_name=row["display_name"],
                tasks=(),
                coordinate_system="unverified",
                table_format=None,
                training_types=(),
                inference_modes=("vllm",),
                hardware=("cuda",),
                hf_repo=row["hf_repo"],
                hf_revision=row.get("hf_revision"),
                approx_size_gb=None,
                license_note="Check the licence on the repo's Hugging Face card.",
                train_toolchain="none",
                serve_backend="vllm-openai",
                served_model_name=row["served_model_name"],
            )

    @staticmethod
    def _mlx_from_row(base: ModelCapabilities, row: dict) -> dict:
        """The MLX checkpoint of this model, never the base's.

        Inherited as is, `local_mlx_repo` would serve the vendor's weights under the
        fine-tune's name. mlx-vlm loads this model's own weights only when the base's
        MLX checkpoint is its original one (not a separate port such as a 4-bit
        conversion) and the weights are complete (a LoRA adapter is not).
        """
        source = str(row.get("source_path") or "").strip()
        if source:
            own = "" if str(row.get("source_train_type") or "").lower() == "lora" else source
        else:
            own = str(row.get("hf_repo") or "").strip()
        if own and base.local_mlx_repo and base.local_mlx_repo == base.hf_repo:
            return {"local_mlx_repo": own, "local_mlx_repo_choices": (), "local_mlx_variant_weight_factors": ()}
        return {
            "local_runtimes": tuple(r for r in base.local_runtimes if r != "mlx-vlm"),
            "local_mlx_repo": "", "local_mlx_repo_choices": (), "local_mlx_variant_weight_factors": (),
        }

    def prompt_for(self, task: str, label: str | None = None) -> str | None:
        if self._base is None:
            return super().prompt_for(task, label)
        return self._base.prompt_for(task, label)

    def serialize_target(self, task: str, value: object) -> str:
        if self._base is None:
            return super().serialize_target(task, value)
        return self._base.serialize_target(task, value)

    def request_overrides(self, task: str) -> dict:
        if self._base is None:
            return super().request_overrides(task)
        return self._base.request_overrides(task)

    def serve_command(self, model_path: str, port: int) -> list[str] | None:
        if str(self._row.get('source_train_type') or '').lower() == 'lora':
            if self._base is None:
                raise ValueError("LoRA adapter without a recognised base model")
            from .model_registry import model_path as registered_model_path
            base_path = registered_model_path(self._base.adapter_id)
            return [
                "vllm", "serve", str(base_path),
                "--port", str(port),
                "--served-model-name", self.capabilities.served_model_name,
                "--enable-lora",
                "--lora-modules", f"{self.capabilities.served_model_name}={model_path}",
                "--gpu-memory-utilization", str(self._row.get("gpu_memory_utilization") or 0.9),
            ]
        argv = [
            "vllm", "serve", model_path,
            "--port", str(port),
            "--served-model-name", self.capabilities.served_model_name,
            "--gpu-memory-utilization", str(self._row.get("gpu_memory_utilization") or 0.9),
        ]
        if self._row.get("max_model_len"):
            argv += ["--max-model-len", str(self._row["max_model_len"])]
        if self._row.get("trust_remote_code"):
            argv.append("--trust-remote-code")
        extra = (self._row.get("extra_args") or "").strip()
        if extra:
            argv += shlex.split(extra)
        return argv


_ADAPTERS: dict[str, ModelAdapter] = {
    adapter.adapter_id: adapter
    for adapter in (
        MonkeyOCRv2ParsingAdapter(),
        MinerU2_5Adapter(),
        UnlimitedOcrAdapter(),
        UnlimitedOcr2Adapter(),
        DotsOcrAdapter(),
        GlmOcrAdapter(),
        DeepSeekOcrAdapter(),
        PaddleOcrVlAdapter(),
        Qwen3VlAdapter(),
        TeleOcrAdapter(),
        LlamaIndexOcriaAdapter(),
        LightOnOcr3Adapter(),
        SuryaOcrAdapter(),
        IndraOcrAdapter(),
        IndraLloydsAdapter(),
        OcriaNanoAdapter(),
        XiaomiOcrAdapter(),
        GeminiArgonAdapter(),
    )
}


def list_adapters() -> list[dict]:
    from . import custom_models  # import locale: evita un ciclo a livello modulo

    items = [asdict(adapter.capabilities) for adapter in _ADAPTERS.values()]
    items += [asdict(CustomVllmAdapter(row).capabilities) for row in custom_models.list_all()]
    return items


def get_adapter(adapter_id: str) -> ModelAdapter:
    if adapter_id in _ADAPTERS:
        return _ADAPTERS[adapter_id]
    from . import custom_models  # import locale: evita un ciclo a livello modulo

    row = custom_models.get(adapter_id)
    if row is not None:
        return CustomVllmAdapter(row)
    raise ValueError(f"unknown model adapter: {adapter_id}")


def supported_prefill_modes(adapter: ModelAdapter) -> dict[str, bool]:
    """Which "two-stage"/"end2end" prefill modes the adapter can REALLY do, probing `prompt_for`
    instead of trusting `capabilities.tasks` — that field describes the model in the abstract
    and is not reliable for this: MonkeyOCRv2 can do end2end but "end2end" is not in its `tasks`
    tuple; dots.ocr has "layout" in `tasks` but its `prompt_for` refuses it (only end2end is
    verified). An interface that showed "two-stage"/"end2end" from `tasks` in these two cases
    would show a button that always fails — reproduced: MinerU2.5 left "end2end" visible without
    implementing it."""
    modes = {}
    for mode, task in (
        ("supports_two_stage", "layout"),
        ("supports_end2end", "end2end"),
    ):
        if getattr(adapter, mode, None) is False:
            modes[mode] = False
            continue
        try:
            adapter.prompt_for(task)
            modes[mode] = True
        except NotImplementedError:
            modes[mode] = False
    # The native path is what prefill offers today: the adapter only needs a verified prompt for
    # one way (the `_native_mode` resolver chooses end2end when it exists, otherwise the
    # two-step protocol).
    native_mode = getattr(adapter, "native_prefill_mode", None)
    modes["supports_native"] = (
        native_mode == "two_stage" and modes["supports_two_stage"]
        or native_mode == "end2end" and modes["supports_end2end"]
        or native_mode == "official"
        and getattr(adapter, "page_layout_fallback", None) == "official-pipeline"
    )
    return modes


def supports_export(adapter: ModelAdapter) -> bool:
    """Can the adapter receive the dataset export (prompts for layout/text/table all verified)?
    Same principle as `supported_prefill_modes`: the builder calls `prompt_for` for every family
    (see `dataset_builder`), so a recipe-only adapter (`_StubAdapter`) — and any without a
    prompt for even one family, e.g. dots.ocr and PaddleOCR-VL — would produce an export that
    always ends in `NotImplementedError`. The UI must filter the export selector, not offer dead
    options."""
    declared = getattr(adapter, "supports_dataset_export", None)
    if declared is not None:
        return bool(declared)
    for task in ("layout", "text", "table"):
        try:
            adapter.prompt_for(task)
        except NotImplementedError:
            return False
    return True
