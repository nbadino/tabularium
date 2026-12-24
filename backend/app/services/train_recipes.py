"""Registry of the training recipes, one per adapter (M18).

Twin of `serve_recipes.py`: it declares, for every **open-weights** model, how it is trained
according to its official documentation. The training center reads the recipe of the chosen
adapter and knows no model by name.

There is only one rule: **the recipe is the official doc**. For every model below there is a
vendor URL, the toolchain that document really uses, the data format that toolchain accepts and
its hyperparameters. When the vendor does not publish a number, the field says so
(`official_notes`) and the toolchain's defaults are used, not an invented number.

Maturity (like serving and eval): `verified` **only after a real run** documented in
`docs/guide/training.md`; otherwise `experimental`; `planned` when a theoretical recipe exists
but is not executable yet; `inference-only` when the vendor does not distribute training code.
Closed models do not appear at all: an empty `training_types` would already declare it.

Supported toolchains (one per model, the one in its doc):

- ``ms-swift`` — MonkeyOCRv2 (official fork in `parsing/train/ms-swift`), Qwen3-VL,
  Unlimited-OCR-2, DeepSeek-OCR-2, dots.ocr, MinerU2.5. MonkeyOCRv2 uses the official fork, where
  the flag is called ``--train_type``; upstream ms-swift uses ``--tuner_type``. The recipe
  declares which.
- ``llama-factory`` — GLM-OCR: the vendor documents LLaMA-Factory
  (`examples/finetune/README.md`), not ms-swift.
- ``paddleformers`` — PaddleOCR-VL: the vendor documents `paddleformers-cli` (before
  PaddleFormers, ERNIEKit was the only path and it was full-SFT only).
- ``paddlex`` — the PP-DocLayoutV3 layout detector (`models/pp_doclayoutv3.py`): PaddleX
  `main.py -c <module config> -o Global.mode=train`.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any

from .. import models as model_specs
from ..models import pp_doclayoutv3 as detector
from ..models.types import (
    ALL_FAMILIES,
    CANONICAL_TRAIN_PROMPTS,
    DATA_VIEWS,
    FAMILY_FORMULA,
    FAMILY_LAYOUT,
    FAMILY_TABLE,
    FAMILY_TEXT,
    GLM_TRAIN_PROMPTS,
    MONKEY_B_ARCH,
    PADDLE_TRAIN_PROMPTS,
    QWEN3_VL_8B_ARCH,
    RECOGNITION_FAMILIES,
)
from .model_adapters import get_adapter, list_adapters

@dataclass(frozen=True)
class TrainRecipe:
    adapter_id: str
    display_name: str
    hf_repo: str
    toolchain: str
    train_types: tuple[str, ...]
    data_view: str
    families: tuple[str, ...]
    official_doc: str
    maturity: str
    note: str = ""
    # Official hyperparameters. `defaults` holds for every training type; `type_defaults`
    # specialises it (PaddleFormers full 5e-6 / LoRA 5e-4, GLM full 1e-5 / LoRA 1e-4).
    defaults: dict[str, Any] = field(default_factory=dict)
    type_defaults: dict[str, dict[str, Any]] = field(default_factory=dict)
    # Behavioural flags of the toolchain, not hyperparameters: deepspeed, packing, freeze_*,
    # attn_impl. They are the ones that are NOT copied from one model to another.
    flags: dict[str, Any] = field(default_factory=dict)
    # Versions the model really requires, measured in a real run. It is not a hyperparameter and
    # is not copied: two models can require mutually incompatible transformers (Qwen3-VL ≥5,
    # DeepSeek-OCR-2 4.46.3), so every recipe declares its own environment.
    environment: dict[str, str] = field(default_factory=dict)
    # Official training prompts, when the vendor imposes its own (GLM-OCR and PaddleOCR-VL).
    # `None` = use the adapter's prompts, which are the ones the model is queried with at
    # inference.
    prompts: dict[str, str] | None = None
    # ms-swift
    swift_model_type: str = ""
    swift_template: str = ""
    tuner_flag: str = "--tuner_type"
    # LLaMA-Factory
    llamafactory_template: str = ""
    # PaddleFormers: official config per training type and for the LoRA merge.
    paddleformers_config: dict[str, str] = field(default_factory=dict)
    paddleformers_export: str = ""
    # Geometry for the VRAM estimate. `None` = the model has no config verified here: the
    # preflight does not block on an estimate it cannot make.
    architecture: dict[str, Any] | None = None
    # What the official doc says, in plain words, for the UI and for docs/guide/training.md.
    official_notes: tuple[str, ...] = ()
    # Date and machine of the last real run that promoted the recipe.
    verified_on: str = ""
    # The environment a one-click run evaluates its checkpoint in on the gold set
    # (`services/gold_eval.py`): image, digest, interpreter, stack, generation bounds.
    # `None`: the recipe declares none, and its runs are not gold-evaluated.
    gold_eval: dict[str, Any] | None = None

    @property
    def trainable(self) -> bool:
        return bool(self.train_types) and self.toolchain != "none"

    @property
    def script_ready(self) -> bool:
        """True when the generator can really produce the script."""
        if self.toolchain == "ms-swift":
            return bool(self.swift_model_type and self.swift_template)
        if self.toolchain == "llama-factory":
            return bool(self.llamafactory_template)
        if self.toolchain == "paddleformers":
            return bool(self.paddleformers_config.get("full") or self.paddleformers_config.get("lora"))
        if self.toolchain == "paddlex":
            return bool(self.flags.get("paddlex_config"))
        return False

    @property
    def merge_supported(self) -> bool:
        """Can the LoRA be merged into a full checkpoint with an official command?"""
        return self.toolchain in {"ms-swift", "llama-factory", "paddleformers"}

    def defaults_for(self, train_type: str) -> dict[str, Any]:
        """Official hyperparameters for the chosen training type."""
        merged = dict(self.defaults)
        merged.update(self.type_defaults.get(train_type, {}))
        return merged

    def to_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["trainable"] = self.trainable
        data["script_ready"] = self.script_ready
        data["merge_supported"] = self.merge_supported
        return data


# ---------------------------------------------------------------------------
# Specifications per adapter. Every value comes from a vendor doc listed in `official_doc`; the
# notes say what the vendor does NOT publish.
# ---------------------------------------------------------------------------
def _build() -> dict[str, TrainRecipe]:
    """Assemble the training registry from the model specs.

    A model without a training block (a closed model, a hosted API) has none; the
    explicit form is `NotApplicable(reason)`, and it is skipped here exactly like an
    absent block. Maturity and the date of the real run that verified the recipe are
    part of the model's own spec, not a table that has to be kept in step.
    """
    recipes: dict[str, TrainRecipe] = {}
    for cap in list_adapters():
        adapter_id = cap["adapter_id"]
        if adapter_id.startswith("custom-"):
            continue
        declared = model_specs.spec_for(adapter_id)
        spec = declared.value("train") if declared is not None else None
        if spec is None:
            continue
        adapter = get_adapter(adapter_id)
        # A model without weights (closed) has no training recipe.
        train_types = tuple(cap.get("training_types") or ())
        toolchain = str(spec.get("toolchain") or "none")
        if not train_types:
            toolchain = "none"
        recipes[adapter_id] = TrainRecipe(
            adapter_id=adapter_id,
            display_name=str(getattr(adapter.capabilities, "display_name", adapter_id)),
            hf_repo=str(getattr(adapter.capabilities, "hf_repo", "") or ""),
            toolchain=toolchain,
            train_types=train_types,
            data_view=str(spec.get("data_view") or DATA_VIEWS.get(toolchain, "none")),
            families=tuple(spec.get("families") or ()),
            official_doc=str(spec.get("official_doc") or ""),
            maturity=str(spec.get("maturity") or "planned"),
            note=str(spec.get("note") or ""),
            defaults=dict(spec.get("defaults") or {}),
            type_defaults={k: dict(v) for k, v in (spec.get("type_defaults") or {}).items()},
            flags=dict(spec.get("flags") or {}),
            environment=dict(spec.get("environment") or {}),
            prompts=dict(spec["prompts"]) if spec.get("prompts") else None,
            swift_model_type=str(spec.get("swift_model_type") or ""),
            swift_template=str(spec.get("swift_template") or ""),
            tuner_flag=str(spec.get("tuner_flag") or "--tuner_type"),
            llamafactory_template=str(spec.get("llamafactory_template") or ""),
            paddleformers_config=dict(spec.get("paddleformers_config") or {}),
            paddleformers_export=str(spec.get("paddleformers_export") or ""),
            architecture=dict(spec["architecture"]) if spec.get("architecture") else None,
            official_notes=tuple(spec.get("official_notes") or ()),
            verified_on=str(spec.get("verified_on") or ""),
            gold_eval=dict(spec["gold_eval"]) if spec.get("gold_eval") else None,
        )
    recipes[detector.DETECTOR_ID] = _detector_recipe()
    return recipes


def _detector_recipe() -> TrainRecipe:
    """PP-DocLayoutV3: a detector, not an OCR adapter, so its recipe is not in the loop."""
    spec = detector.TRAIN
    return TrainRecipe(
        adapter_id=detector.DETECTOR_ID,
        display_name=detector.DISPLAY_NAME,
        hf_repo="",
        toolchain=spec["toolchain"],
        train_types=tuple(spec["train_types"]),
        data_view=spec["data_view"],
        families=tuple(spec["families"]),
        official_doc=spec["official_doc"],
        maturity=spec["maturity"],
        note=spec["note"],
        defaults=dict(spec["defaults"]),
        flags=dict(spec["flags"]),
        environment=dict(spec["environment"]),
        official_notes=tuple(spec["official_notes"]),
    )


TRAIN_RECIPES: dict[str, TrainRecipe] = _build()


def get_recipe(adapter_id: str) -> TrainRecipe | None:
    return TRAIN_RECIPES.get(adapter_id)


# Runs started before the base model was recorded, for the recipes whose default has
# changed since: their LoRA belongs to the old base, not to today's default.
_UNRECORDED_BASE = {"paddleocr-vl": "PaddlePaddle/PaddleOCR-VL-1.6"}


def run_base_model(cfg: dict, recipe: TrainRecipe | None) -> str:
    """The base model a past run was trained on, from its saved config."""
    return str(
        cfg.get("model_path") or cfg.get("model")
        or _UNRECORDED_BASE.get(getattr(recipe, "adapter_id", ""))
        or getattr(recipe, "hf_repo", "") or ""
    )


def list_recipes() -> list[dict]:
    return [recipe.to_dict() for recipe in TRAIN_RECIPES.values()]


def trainable_adapters() -> list[str]:
    return [rid for rid, recipe in TRAIN_RECIPES.items() if recipe.trainable]
