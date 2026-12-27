"""dots.mocr: model spec (program.md phase P1).

The data this model needs across the application: its serving recipe, its training
block, its native label map and its cloud template. The registries derive their
entries from here.
"""

from __future__ import annotations

from ..models.base import Declared, ModelSpec, NotApplicable, SettingsSpec
from ..models.types import (
    ALL_FAMILIES,
    CANONICAL_TRAIN_PROMPTS,
    ServeRecipe,
)

SPEC = ModelSpec(
    adapter_id="dots-ocr",
    serve=Declared(
        ServeRecipe(
            adapter_id="dots-ocr",
            hf_repo="dots-studio/dots.mocr",
            served_model_name="dots-mocr",
            runtime="vllm",
            vllm_version="0.28.0",
            serve_args=(
                "--gpu-memory-utilization",
                "0.9",
                "--trust-remote-code",
                "--chat-template-content-format",
                "string",
            ),
            source="dots.mocr README: without the string format the chat template does not match",
        )
    ),
    train=Declared(
        {
            "maturity": "verified",
            "verified_on": "2026-10-20 · Vast.ai A100 40 GB · 3-step LoRA (loss 2.170, eval 2.983, 16.9 GiB), checkpoint-3, merge 5.7 GB; transformers 4.57.1, flash-attn, max_pixels 1 MP",
            "toolchain": "ms-swift",
            "data_view": "ms-swift-jsonl",
            "families": ALL_FAMILIES,
            "official_doc": "https://github.com/modelscope/ms-swift/blob/main/docs/v4/source_en/Instruction/Supported-models-and-datasets.md",
            "swift_model_type": "dots_ocr",
            "swift_template": "dots_ocr",
            "defaults": {
                "learning_rate": 1e-4,
                "epochs": 1.0,
                "batch_size": 1,
                "grad_accum": 8,
                "max_length": 16384,
                "max_pixels": 1000000,
                "lora_rank": 8,
                "lora_alpha": 32,
                "eval_steps": 200,
                "save_steps": 500,
            },
            "flags": {
                # flash_attention_2 makes the import fail: DotsVisionTransformer does not declare
                # support and transformers refuses. The vision tower uses flash-attn inside anyway;
                # the LLM runs in eager.
                "attn_impl": "eager",
                "torch_dtype": "bfloat16",
                "packing": False,
                "padding_free": False,
                "gradient_checkpointing": True,
            },
            "environment": {"transformers": "==4.57.1", "flash-attn": "==2.8.3"},
            "prompts": CANONICAL_TRAIN_PROMPTS,
            "official_notes": (
                "ms-swift integrates `dots_ocr`; the model's repo publishes no official training.",
                "The community script (wjbmattingly/dots.ocr) uses 2e-5 full and 1e-4 LoRA: consistent "
                "with the defaults here, but it stays community, not vendor.",
                "Known limit: dots.mocr is end2end HTML; here the crops' target is OTSL. Per-task "
                "fine-tuning does not train the native format until the end2end family exists.",
                "Measured: transformers 4.57.1, flash-attn installed (the vision tower imports it), "
                "`--attn_impl eager` (flash_attention_2 is refused: the model does not declare "
                "support) and `max_pixels 1000000`: a full 11 MP page allocates 30 GiB and runs out of "
                "memory.",
            ),
        }
    ),
    labels=NotApplicable(
        "the official end2end prompt enumerates the public canonical labels (Caption, Footnote, Formula, List-item, Page-footer, Page-header, Picture, Section-header, Table, Text, Title)"
    ),
    cloud=Declared("dots-ocr"),
    settings=Declared(
        SettingsSpec(
            image={"min_pixels": None, "max_pixels": 11_289_600},
            image_fields=("max_pixels",),
        )
    ),
)
