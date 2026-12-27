"""OCRia-nano-1.5 (LlamaIndex): a 32M-parameter CPU pipeline run by LiteParse.

Not a VLM and not a standalone checkpoint: a text detector, a script router, four
recognizers and LayoutNet (layout, reading order, table structure), which only LiteParse
runs. Not to be confused with `llamaindex-ocria-1`, the hosted parser.

Facts from huggingface.co/llamaindex/OCRia-nano (README and LICENSE at tag `v1.5.2`),
liteparse 2.26.0 (`types.py`, `parser.py`) and a local run, 2026-12-20:
  - CPU only, on Linux, macOS and Windows; `pip install liteparse`, Python 3.10+;
  - LiteParse reads the models from `$LITEPARSE_MODEL_DIR/ocria-nano` and ONNX Runtime from
    `$ORT_DYLIB_PATH`; it refuses a version below 1.24, hence an environment apart from
    Indra's, whose GPU build is pinned to 1.23.2;
  - blocks carry a kind, a box in 72-DPI points and, for tables, cells with spans;
  - the models' licence is not open source: research is free, see `LICENSE_NOTE`.
Measured on 11 approved Lloyd's pages (2026-12-20, Apple M5 Pro): 82% of the words of the
tables read, against 66% for Indra OCR 1.1.2, in 1.7 s a page; few whole cells are right
(12%), because columns of these borderless registers are often merged.
"""

from __future__ import annotations

from ..models.base import Declared, ModelSpec, NotApplicable, SettingsSpec
from ..models.types import ServeRecipe, WorkflowField
from .indra_ocr import GATEWAY_PACKAGES

# LiteParse looks for a folder with this name: the model folder is named after the adapter.
ADAPTER_ID = "ocria-nano"
HF_REPO = "llamaindex/OCRia-nano"
HF_REVISION = "v1.5.2"
SERVED_MODEL_NAME = "ocria-nano-1.5"
READER = "ocria_nano_reader.py"
RUNTIME_PACKAGES = ("liteparse==2.26.0", "onnxruntime==1.32.0", "numpy", *GATEWAY_PACKAGES)
INSTALL_FILES = (
    "config.json",
    "det.onnx",
    "router.onnx",
    "tablenet.onnx",
    "tablenet_axial.bin",
    "rec_latin.onnx",
    "rec_cjk.onnx",
    "rec_rtl.onnx",
    "rec_world.onnx",
)
LICENSE_NOTE = (
    "LiteParse Apache-2.0; models under the OCRia-nano licence, not open source: free for "
    "research, teaching and personal use, otherwise only under $2M of revenue and of funding, "
    "never in a product competing with LlamaIndex. Output may not train a derivative of the model "
    "outside research."
)

# `LayoutBlock.kind` in liteparse/types.py, and LayoutNet's page regions.
LABELS: dict[str, str] = {
    "title": "Title",
    "heading": "Section-header",
    "paragraph": "Text",
    "code": "Text",
    "grid_fallback": "Text",
    "list_item": "List-item",
    "table": "Table",
    "caption": "Caption",
    "formula": "Formula",
    "figure": "Picture",
    "page_header": "Page-header",
    "page_footer": "Page-footer",
}

WORKFLOW = (
    WorkflowField(
        "threads",
        "int",
        default=4,
        minimum=1,
        maximum=64,
        label="settings.indraThreads",
        essential=True,
    ),
    WorkflowField(
        "workers", "int", default=1, minimum=1, maximum=32, label="settings.indraWorkers"
    ),
)

SPEC = ModelSpec(
    adapter_id=ADAPTER_ID,
    serve=Declared(
        ServeRecipe(
            adapter_id=ADAPTER_ID,
            hf_repo=HF_REPO,
            served_model_name=SERVED_MODEL_NAME,
            # The Indra gateway, reading pages with `scripts/cloud/ocria_nano_reader.py`.
            runtime="indra-native",
            serve_args=("--line-reader", READER, "--device", "cpu"),
            pip_extra=RUNTIME_PACKAGES,
            # CPU only: nothing to gain from a rented GPU.
            local_only=True,
            source="huggingface.co/llamaindex/OCRia-nano README; liteparse 2.26.0 parser.py",
        )
    ),
    train=NotApplicable("the vendor publishes no training code for OCRia-nano"),
    labels=Declared(LABELS),
    cloud=NotApplicable("a CPU pipeline: no Modal template"),
    settings=Declared(
        SettingsSpec(
            image={"min_pixels": None, "max_pixels": None},
            image_fields=(),
            workflow=WORKFLOW,
            workflow_intro="settings.ocriaNanoWorkflowIntro",
            sections=("workflow",),
            serving_dtype=False,
            workflow_needs_restart=True,
        )
    ),
)
