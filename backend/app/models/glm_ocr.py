"""GLM-OCR: model spec (program.md phase P1).

The data this model needs across the application: its serving recipe, its training
block, its native label map and its cloud template. The registries derive their
entries from here.
"""

from __future__ import annotations

from ..models.base import Declared, ModelSpec, SettingsSpec
from ..models.types import (
    GLM_TRAIN_PROMPTS,
    RECOGNITION_FAMILIES,
    ServeRecipe,
    WorkflowField,
)

GLM_LABELS: dict[str, str] = {
    "title": "Title",
    "text": "Text",
    "table": "Table",
    "figure": "Picture",
    "formula": "Formula",
    "header": "Page-header",
    "footer": "Page-footer",
    "page_number": "Page-footer",
    "seal": "Picture",
    "reference": "Text",
    "chart": "Picture",
    "image": "Picture",
    "display_formula": "Formula",
    "inline_formula": "Formula",
    # PP-DocLayoutV3 classes, which the SDK formatter keeps in `native_label`.
    "doc_title": "Title",
    "paragraph_title": "Section-header",
    "figure_title": "Caption",
    "abstract": "Text",
    "content": "Text",
    "reference_content": "Text",
    "aside_text": "Text",
    "vertical_text": "Text",
    "algorithm": "Text",
    "number": "Page-footer",
    "footnote": "Footnote",
    "vision_footnote": "Footnote",
    "formula_number": "Formula",
    "header_image": "Picture",
    "footer_image": "Picture",
}

SPEC = ModelSpec(
    adapter_id="glm-ocr",
    serve=Declared(
        ServeRecipe(
            adapter_id="glm-ocr",
            hf_repo="zai-org/GLM-OCR",
            served_model_name="glm-ocr",
            runtime="vllm",
            vllm_version="0.19.0",
            # glmocr imports PPDocLayoutV3ImageProcessor, which exists from Transformers 5.4.0:
            # its own ">=5.3.0" is one version too low.
            transformers_version="5.4.0",
            native_remote_port=8890,
            pip_extra=("glmocr[selfhosted]==0.1.5", "fastapi", "uvicorn"),
            serve_args=(
                "--speculative-config",
                '{"method": "mtp", "num_speculative_tokens": 3}',
                # glmocr sends images of up to 6144 tokens; vLLM's own estimate stops at 6084
                # and refuses the larger ones, which a full newspaper page reaches.
                "--max-num-batched-tokens",
                "8192",
                # An image (6144) plus the longest answer glmocr asks for (8192). The model's own
                # 131072 needs 8.5 GB for one request and does not start on a 12 GB GPU.
                "--max-model-len",
                "16384",
                # The vendor's layout model shares the GPU and needs up to 2 GB: with 0.8, vLLM
                # took 9.5 GB of an 11 GB GPU and no page could be read.
                "--gpu-memory-utilization",
                "0.6",
                # At start-up vLLM builds a dummy video of 600 frames (17 GB of RAM) even with a
                # limit of 0 videos: the size must be given too, or a 16 GB machine kills it.
                "--limit-mm-per-prompt",
                '{"image": 1, "video": {"count": 0, "num_frames": 2, "width": 112, "height": 112}}',
            ),
            source="README GLM-OCR: vLLM MTP ufficiale + SDK self-hosted PP-DocLayout/OCR",
        )
    ),
    train=Declared(
        {
            "maturity": "verified",
            "verified_on": "2026-10-20 · Vast.ai A100 40 GB · 2-step LoRA (loss 5.406, eval 0.682), checkpoint-2, llamafactory-cli export 2.1 GB",
            "toolchain": "llama-factory",
            "data_view": "llamafactory-sharegpt",
            "families": RECOGNITION_FAMILIES,
            "official_doc": "https://github.com/zai-org/GLM-OCR/blob/main/examples/finetune/README.md",
            "llamafactory_template": "glm_ocr",
            "defaults": {
                "learning_rate": 1e-4,
                "epochs": 3.0,
                "batch_size": 4,
                "grad_accum": 4,
                "max_length": 16384,
                "lora_rank": 8,
                "lora_alpha": 32,
                "eval_steps": 200,
                "save_steps": 500,
            },
            "type_defaults": {
                "full": {
                    "learning_rate": 1e-5,
                    "grad_accum": 2,
                },
                "lora": {
                    "learning_rate": 1e-4,
                    "grad_accum": 4,
                },
            },
            "flags": {
                "bf16": True,
                "freeze_vision_tower": True,
                "freeze_multi_modal_projector": True,
                "freeze_language_model": False,
                "lora_target": "all",
                "lr_scheduler_type": "cosine",
                "warmup_ratio": 0.1,
                "trust_remote_code": True,
                "deepspeed": "",
            },
            "environment": {"transformers": "==5.8.0"},
            "prompts": GLM_TRAIN_PROMPTS,
            "official_notes": (
                "The vendor documents LLaMA-Factory, not ms-swift: `template: glm_ocr`, ShareGPT, "
                "`freeze_vision_tower`/`freeze_multi_modal_projector` true, LoRA rank 8 target `all`.",
                "Full: lr 1e-5, accum 2. LoRA: lr 1e-4, accum 4. Both: 4 per device, 3 epochs.",
                "The official config is minimal (`cutoff_len: 2048`, `max_samples: 1000`); here the "
                "length goes up to 16384 because a table register does not fit in 2048 tokens.",
                "The official prompts are `Text Recognition:` / `Table Recognition:` / `Formula "
                "Recognition:`; GLM-OCR does not produce bboxes, so layout does not enter the training "
                "dataset.",
            ),
        }
    ),
    labels=Declared(GLM_LABELS),
    cloud=Declared("glm-ocr"),
    settings=Declared(
        SettingsSpec(
            image={"min_pixels": None, "max_pixels": 71_372_800},
            image_fields=("max_pixels",),
            workflow=(
                WorkflowField(
                    "speculative_tokens",
                    "int",
                    default=3,
                    minimum=1,
                    maximum=16,
                    label="settings.glmSpeculativeTokens",
                ),
            ),
            workflow_intro="settings.glmWorkflowIntro",
            generation_unsupported=frozenset({"presence_penalty", "frequency_penalty"}),
            workflow_needs_restart=True,
        )
    ),
)
