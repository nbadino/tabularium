"""Types shared by the model specs and the registries that derive from them.

`ServeRecipe` lives here rather than in `serve_recipes.py` so that a spec module can
build one without importing the registry that consumes it (which would be a cycle:
registry -> specs -> registry). `serve_recipes.ServeRecipe` stays importable as a
re-export until phase P4.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from typing import Any


@dataclass(frozen=True)
class ServeRecipe:
    """How a model is served, according to its official documentation."""

    adapter_id: str
    hf_repo: str
    served_model_name: str
    # "vllm": `vllm serve <weights> <args>` — "teleocr-native": the official
    # TeleOCRClient on vllm-async-engine — "monkeyocr": the official wrapper
    # `parsing/serve.py` — "docker": a dedicated image, not pip-installable —
    # "sglang": `python -m sglang.launch_server` from the packages in `pip_extra` —
    # "indra-native": Tabularium's Indra OCR gateway on ONNX Runtime (no vLLM).
    runtime: str
    vllm_version: str = ""
    # Vast offer filters use Vast's documented `compute_cap` scale (e.g.
    # 750 = sm_75). This is the runtime floor, distinct from a model's
    # preferred dtype; BF16 recipes can use FP16 on older supported cards.
    min_compute_capability: float = 7.5
    # The pinned vLLM wheels used by the cloud recipes target CUDA 12.9.
    min_cuda_driver: float = 12.9
    # Empty means let the pinned vLLM release resolve its supported range.
    # Model plugins may constrain Transformers themselves (TeleOCR does).
    transformers_version: str = ""
    docker_image: str = ""
    # Optional model-owned HTTP bridge port (e.g. TeleOCR's official runner).
    native_remote_port: int | None = None
    pip_extra: tuple[str, ...] = ()
    # Process environment the vendor's launch command sets (SGLang knobs live there).
    serve_env: tuple[tuple[str, str], ...] = ()
    # Interpreter the runtime needs when it is not the host's (Unlimited-OCR-2: 3.10).
    python_version: str = ""
    # Flags after the model. `--host`, `--port` and `--served-model-name` are added
    # by `serve_argv`: they are infrastructure, not part of the recipe.
    serve_args: tuple[str, ...] = field(default_factory=tuple)
    source: str = ""
    # Which local runner starts this model on Apple Silicon: "" is the standard
    # MLX server, and the exceptions name themselves here instead of as an
    # `adapter_id ==` branch inside `serve_manager`.
    local_serve: str = ""
    # True when the model is served only on the machine that runs Tabularium: its
    # weights are installed from a local folder, so a rented GPU has nothing to
    # download. The recipe still owns the launch command.
    local_only: bool = False

    @property
    def needs_own_image(self) -> bool:
        """True when the architecture lives only inside a dedicated image.

        On Vast.ai that is not an obstacle: the container image is chosen when the
        instance is rented. On Modal it has to be built — the difference is who
        provides it, not whether it can be used.
        """
        return self.runtime == "docker"

    @property
    def installs_vllm(self) -> bool:
        """False when vLLM is already inside the image, or the runtime is not vLLM."""
        return self.runtime not in ("docker", "sglang", "indra-native")


# ---------------------------------------------------------------------------
# Dataset families, data views and vendor training presets.
#
# These live next to the types because a model spec needs them: the training
# block of a spec is written in terms of the families (`ALL_FAMILIES`,
# `RECOGNITION_FAMILIES`) and, for GLM/Paddle, of the vendor prompts. Keeping them
# in `train_recipes.py` would force every spec module to import the registry that
# consumes the specs, which is a cycle.
# ---------------------------------------------------------------------------
# Dataset families (see `dataset_builder.py`).
FAMILY_LAYOUT = "layout"
FAMILY_TEXT = "text_rec"
FAMILY_TABLE = "table"
FAMILY_FORMULA = "formula"

ALL_FAMILIES = (FAMILY_LAYOUT, FAMILY_TEXT, FAMILY_TABLE, FAMILY_FORMULA)
# Recognition tasks: layout excluded. These are the models that produce no bboxes (GLM-OCR,
# PaddleOCR-VL): training them on layout would teach an output their protocol does not have.
RECOGNITION_FAMILIES = (FAMILY_TEXT, FAMILY_TABLE, FAMILY_FORMULA)

# Data view per toolchain: where the training center writes the run's files.
DATA_VIEWS = {
    "ms-swift": "ms-swift-jsonl",
    "llama-factory": "llamafactory-sharegpt",
    "paddleformers": "paddleformers-messages",
    "paddlex": "paddlex-layout",
    "none": "none",
}

# ---------------------------------------------------------------------------
# Known geometries (for the VRAM estimate). Only where the checkpoint's `config.json` was really
# read; elsewhere `None` and the preflight does not estimate.
# ---------------------------------------------------------------------------
MONKEY_B_ARCH = {
    "hidden_size": 1024,
    "intermediate_size": 3072,
    "num_hidden_layers": 28,
    "vocab_size": 151936,
    "weights_mib": 2048,
}
QWEN3_VL_8B_ARCH = {
    "hidden_size": 4096,
    "intermediate_size": 12288,
    "num_hidden_layers": 36,
    "vocab_size": 151936,
    "weights_mib": 16300,
}

# ---------------------------------------------------------------------------
# Official training prompts. They are the ones the vendor puts in its SFT examples, not the
# inference prompts: if they change, the model learns a format it does not use at runtime (see
# docs/spec/10-official-conventions.md).
# ---------------------------------------------------------------------------
# Canonical training prompts for the models without per-task prompts (Unlimited-OCR-2 and
# dots.mocr are end2end-only; Qwen3-VL uses a full-page HTML preset). They are the official
# prompts of the same document, with the dataset's OTSL target: consistent with what the builder
# writes, even where native inference uses another protocol (known limit, see
# docs/guide/training.md).
CANONICAL_TRAIN_PROMPTS = {
    "layout": "Please output the categories and coordinates of the document elements in reading order.",
    "text_rec": "Please output the text content from the image.",
    "table": "Please extract the table from the image and represent it in OTSL format.",
    "formula": "Please write out the expression of the formula in the image using LaTeX format.",
}
CANONICAL_END2END_PROMPT = (
    "List the document elements in reading order, including their categories, "
    "coordinates, and the content of each element."
)

GLM_TRAIN_PROMPTS = {
    FAMILY_TEXT: "Text Recognition:",
    FAMILY_TABLE: "Table Recognition:",
    FAMILY_FORMULA: "Formula Recognition:",
}
PADDLE_TRAIN_PROMPTS = {
    FAMILY_TEXT: "OCR:",
    FAMILY_TABLE: "Table Recognition:",
    FAMILY_FORMULA: "Formula Recognition:",
}


# ---------------------------------------------------------------------------
# Vendor workflow vocabularies.
#
# These are the knobs each vendor's pipeline exposes. They live here because both
# sides need them from one source: a model's spec declares its workflow defaults in
# terms of these fields, and `model_settings` validates user overrides against the
# same declarations. A copy in each place is how a default and its validator drift.
# ---------------------------------------------------------------------------
PADDLE_BOOLEAN_WORKFLOW = {
    "use_layout_detection",
    "layout_nms",
    "use_doc_orientation_classify",
    "use_doc_unwarping",
    # 1.8: rectify crops with the page deformation PP-DocLayoutV4 estimates (off by default).
    "use_layout_deform",
    "use_chart_recognition",
    "use_seal_recognition",
    "use_ocr_for_image_block",
    "format_block_content",
    "merge_layout_blocks",
    "use_queues",
}
PADDLE_WORKFLOW_LIMITS = {
    "layout_threshold": (0.0, 1.0),
    "layout_unclip_ratio": (0.01, 10.0),
    "vl_rec_max_concurrency": (1, 128),
}
PADDLE_WORKFLOW_ENUMS = {
    "layout_merge_bboxes_mode": {"large", "small", "union"},
    "layout_shape_mode": {"auto", "rect", "quad", "poly"},
}
UNLIMITED_WORKFLOW_LIMITS = {"ngram_size": (1, 512), "window_size": (1, 2048)}
UNLIMITED_WORKFLOW_ENUMS = {"image_mode": {"gundam", "base"}}
PADDLE_WORKFLOW_FIELDS = (
    PADDLE_BOOLEAN_WORKFLOW | set(PADDLE_WORKFLOW_LIMITS) | set(PADDLE_WORKFLOW_ENUMS)
)

# LlamaParse's `ParsingLanguages` enum (`processing_options.ocr_parameters.languages`,
# API reference "parsing/methods/create", November 2026): short codes such as `en`,
# `it`, `la`, `ch_sim`. Keeping the documented set here gives the UI a bounded native
# vocabulary and prevents a typo from becoming a paid, failed parse job.
LLAMAINDEX_OCR_LANGUAGES = frozenset(
    {
        "abq",
        "ady",
        "af",
        "ang",
        "ar",
        "as",
        "ava",
        "az",
        "be",
        "bg",
        "bgc",
        "bh",
        "bho",
        "bn",
        "bs",
        "ch_sim",
        "ch_tra",
        "che",
        "cs",
        "cy",
        "da",
        "dar",
        "de",
        "en",
        "es",
        "et",
        "fa",
        "fr",
        "ga",
        "gom",
        "hi",
        "hr",
        "hu",
        "id",
        "inh",
        "is",
        "it",
        "ja",
        "kbd",
        "kn",
        "ko",
        "ku",
        "la",
        "lbe",
        "lez",
        "lt",
        "lv",
        "mah",
        "mai",
        "mi",
        "mn",
        "mni",
        "mr",
        "ms",
        "mt",
        "ne",
        "new",
        "nl",
        "no",
        "oc",
        "pi",
        "pl",
        "pt",
        "ro",
        "rs_cyrillic",
        "rs_latin",
        "ru",
        "sa",
        "sck",
        "sk",
        "sl",
        "sq",
        "sv",
        "sw",
        "ta",
        "tab",
        "te",
        "th",
        "tjk",
        "tl",
        "tr",
        "ug",
        "uk",
        "ur",
        "uz",
        "vi",
    }
)
# Tesseract codes Tabularium used to store before November 2026; they are not in the
# enum, so a saved setting is translated on read (and dropped when there is no match).
LLAMAINDEX_LEGACY_LANGUAGES = {
    "eng": "en",
    "ita": "it",
    "lat": "la",
    "fra": "fr",
    "deu": "de",
    "spa": "es",
    "por": "pt",
    "nld": "nl",
    "rus": "ru",
    "ara": "ar",
    "hin": "hi",
    "jpn": "ja",
    "kor": "ko",
    "chi_sim": "ch_sim",
    "chi_tra": "ch_tra",
    "pol": "pl",
    "ron": "ro",
    "swe": "sv",
    "tur": "tr",
    "ces": "cs",
    "dan": "da",
    "afr": "af",
    "aze": "az",
    "bel": "be",
    "bul": "bg",
    "ben": "bn",
    "bos": "bs",
    "cym": "cy",
    "est": "et",
    "fas": "fa",
    "gle": "ga",
    "hrv": "hr",
    "hun": "hu",
    "ind": "id",
    "isl": "is",
    "kan": "kn",
    "kmr": "ku",
    "lit": "lt",
    "lav": "lv",
    "mri": "mi",
    "mon": "mn",
    "mar": "mr",
    "msa": "ms",
    "mlt": "mt",
    "nep": "ne",
    "nor": "no",
    "oci": "oc",
    "san": "sa",
    "slk": "sk",
    "slv": "sl",
    "sqi": "sq",
    "swa": "sw",
    "tam": "ta",
    "tel": "te",
    "tha": "th",
    "ukr": "uk",
    "urd": "ur",
    "uzb": "uz",
    "vie": "vi",
    "uig": "ug",
    "asm": "as",
}


def normalize_llamaindex_languages(codes: Any) -> list[str]:
    """Saved codes in the vendor's vocabulary, in order, without duplicates."""
    result: list[str] = []
    for code in codes if isinstance(codes, list) else []:
        mapped = LLAMAINDEX_LEGACY_LANGUAGES.get(code, code)
        if mapped in LLAMAINDEX_OCR_LANGUAGES and mapped not in result:
            result.append(mapped)
    return result


LLAMAINDEX_WORKFLOW_BOOLEANS = {
    "aggressive_table_extraction",
    "disable_heuristics",
    "cost_optimizer",
    "ignore_diagonal_text",
    "ignore_hidden_text",
    "ignore_text_in_image",
    "camera_photo_correction",
    "crop_enabled",
    "extract_printed_page_number",
    "markdown_annotate_links",
    "markdown_annotate_revisions",
    "markdown_annotate_line_numbers",
    "markdown_compact_tables",
    "disable_cache",
}
LLAMAINDEX_WORKFLOW_LIMITS = {
    # API reference: base timeout max 7200 s, extra time per page max 300 s.
    "job_timeout_in_seconds": (30, 7_200),
    "job_timeout_extra_time_per_page_in_seconds": (0, 300),
    "allowed_page_failure_ratio": (0.0, 1.0),
}
LLAMAINDEX_WORKFLOW_ENUMS = {
    "tier": {"cost_effective", "agentic", "agentic_plus"},
    "confidence_score_effort": {"standard", "high"},
    "specialized_chart_parsing": {"off", "efficient", "agentic", "agentic_plus"},
    "watermark_handling": {"move_to_end", "move_to_start", "remove"},
}
LLAMAINDEX_WORKFLOW_FIELDS = (
    set(LLAMAINDEX_WORKFLOW_BOOLEANS)
    | set(LLAMAINDEX_WORKFLOW_LIMITS)
    | set(LLAMAINDEX_WORKFLOW_ENUMS)
    | {"version", "languages", "custom_prompt", "crop_box"}
)


def llamaindex_workflow_defaults() -> dict[str, Any]:
    return {
        # Every tier that runs a model. `fast` is rule-based and returns no
        # recognition; `agentic_plus` is a separate pipeline (45 credits/page).
        "tier": "agentic",
        "version": "latest",
        "confidence_score_effort": "standard",
        "languages": ["en"],
        "aggressive_table_extraction": True,
        "disable_heuristics": False,
        "specialized_chart_parsing": "off",
        "cost_optimizer": False,
        "ignore_diagonal_text": False,
        "ignore_hidden_text": False,
        "ignore_text_in_image": False,
        "camera_photo_correction": False,
        "crop_enabled": False,
        "crop_box": {"top": 0.0, "bottom": 0.0, "left": 0.0, "right": 0.0},
        "watermark_handling": "move_to_end",
        "extract_printed_page_number": False,
        "markdown_annotate_links": True,
        "markdown_annotate_revisions": False,
        "markdown_annotate_line_numbers": False,
        "markdown_compact_tables": True,
        "custom_prompt": "",
        "job_timeout_in_seconds": 300,
        "job_timeout_extra_time_per_page_in_seconds": 30,
        "allowed_page_failure_ratio": 0.0,
        "disable_cache": False,
    }


@dataclass(frozen=True)
class WorkflowField:
    """One knob of a vendor pipeline, in the shape the panel and the validator need.

    `kind` decides both how the value is validated and how the panel renders it:
    "bool", "int", "float", "enum", "version" (latest or YYYY-MM-DD), "str",
    "str_list", "int_pair", "crop_box", "layout_model" (`official` or a PP-DocLayoutV3
    training run, `<project_id>/<run_id>`). `nullable` means the user can leave it to the
    vendor ("auto"), which is the default for the Paddle knobs.
    """

    key: str
    kind: str
    default: Any = None
    minimum: float | None = None
    maximum: float | None = None
    step: float | None = None
    values: tuple[str, ...] = ()
    nullable: bool = False
    label: str = ""  # i18n key; empty = show the key itself
    hints: tuple[tuple[str, str], ...] = ()  # (value, i18n key) for enum options
    max_len: int | None = None
    max_items: int | None = None
    # Cross-field rule: this value may only be enabled when `requires` holds, e.g.
    # cost_optimizer requires tier in (agentic, agentic_plus).
    requires: tuple[str, tuple[str, ...]] | None = None
    # Shown at the panel's first level ("Essentials", docs/MODELS_UX.md): the vendor
    # knobs that change the result or the time per page.
    essential: bool = False


def paddle_workflow_fields() -> tuple[WorkflowField, ...]:
    """The PaddleOCR-VL pipeline knobs, from the vendor vocabulary in this module."""
    fields: list[WorkflowField] = []
    for key in sorted(PADDLE_BOOLEAN_WORKFLOW):
        fields.append(
            WorkflowField(
                key,
                "bool",
                default=None,
                nullable=True,
                label=f"settings.paddleWorkflow.{key}",
            )
        )
    for key, (low, high) in PADDLE_WORKFLOW_LIMITS.items():
        kind = "int" if key == "vl_rec_max_concurrency" else "float"
        fields.append(
            WorkflowField(
                key,
                kind,
                default=None,
                minimum=low,
                maximum=high,
                nullable=True,
                label="settings.paddleConcurrency" if key == "vl_rec_max_concurrency" else "",
            )
        )
    for key, choices in PADDLE_WORKFLOW_ENUMS.items():
        fields.append(
            WorkflowField(
                key,
                "enum",
                default=None,
                values=tuple(sorted(choices)),
                nullable=True,
                label=f"settings.paddleWorkflow.{key}",
                hints=tuple(
                    (value, f"settings.paddleLayoutShape.{value}") for value in sorted(choices)
                )
                if key == "layout_shape_mode"
                else (),
            )
        )
    return tuple(fields)


def llamaindex_workflow_fields() -> tuple[WorkflowField, ...]:
    """The LlamaCloud job knobs, from the vendor vocabulary and their defaults."""
    defaults = llamaindex_workflow_defaults()
    fields: list[WorkflowField] = []
    for key, default in defaults.items():
        if key in LLAMAINDEX_WORKFLOW_BOOLEANS:
            fields.append(WorkflowField(key, "bool", default=default))
        elif key in LLAMAINDEX_WORKFLOW_ENUMS:
            fields.append(
                WorkflowField(
                    key,
                    "enum",
                    default=default,
                    values=tuple(sorted(LLAMAINDEX_WORKFLOW_ENUMS[key])),
                )
            )
        elif key in LLAMAINDEX_WORKFLOW_LIMITS:
            low, high = LLAMAINDEX_WORKFLOW_LIMITS[key]
            fields.append(
                WorkflowField(
                    key,
                    "float" if key == "allowed_page_failure_ratio" else "int",
                    default=default,
                    minimum=low,
                    maximum=high,
                )
            )
        elif key == "version":
            fields.append(WorkflowField(key, "version", default=default))
        elif key == "languages":
            fields.append(
                WorkflowField(
                    key,
                    "str_list",
                    default=list(default),
                    values=tuple(sorted(LLAMAINDEX_OCR_LANGUAGES)),
                    max_items=10,
                )
            )
        elif key == "custom_prompt":
            fields.append(WorkflowField(key, "str", default=default, max_len=4000))
        elif key == "crop_box":
            fields.append(WorkflowField(key, "crop_box", default=dict(default)))
    # The vendor rejects cost_optimizer outside the agentic tiers; declare it, do not
    # special-case the model in the validator.
    fields = [
        replace(field, requires=("tier", ("agentic", "agentic_plus")))
        if field.key == "cost_optimizer"
        else field
        for field in fields
    ]
    fields = [
        replace(field, essential=True) if field.key in {"tier", "languages"} else field
        for field in fields
    ]
    return tuple(fields)


@dataclass(frozen=True)
class SettingsSpec:
    """What the settings panel exposes for this model, declared once.

    `workflow` is the vendor pipeline's field schema; the defaults, the validation and
    (in P2c) the panel are all derived from it. `image_fields` says which image caps the
    model actually honours, `sections` which settings groups exist at all (a hosted API
    that only accepts job options declares just "workflow").
    """

    image: dict[str, int | None] = field(
        default_factory=lambda: {"min_pixels": None, "max_pixels": None}
    )
    workflow: tuple[WorkflowField, ...] = ()
    workflow_intro: str = ""
    image_fields: tuple[str, ...] = ("max_pixels",)
    image_cap: int | None = None
    sections: tuple[str, ...] = ("serving", "generation", "image", "workflow", "mlx")
    serving_dtype: bool = True
    generation_unsupported: frozenset[str] = frozenset()
    no_repeat_ngram: bool = False
    workflow_needs_restart: bool = False

    def workflow_defaults(self) -> dict[str, Any]:
        return {field.key: field.default for field in self.workflow}

    def workflow_fields(self) -> tuple[WorkflowField, ...]:
        return self.workflow
