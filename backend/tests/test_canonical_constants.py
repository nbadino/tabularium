"""Single-owner invariants for canonical prompts and model geometry (AGENTS.md R4).

`backend/app/models/types.py` is the canonical owner of MonkeyOCRv2's parsing prompts
(`CANONICAL_TRAIN_PROMPTS`, `CANONICAL_END2END_PROMPT`) and default fallback geometry
(`MONKEY_B_ARCH`). Every service and domain module derives from it rather than
redeclaring literal copies.
"""

from __future__ import annotations

import ast
from pathlib import Path

from app.domain import vram
from app.models import types as model_types
from app.services import dataset_builder, inference, labeling, model_adapters

APP = Path(__file__).resolve().parents[1] / "app"
TYPES_PATH = APP / "models" / "types.py"


def test_service_prompt_aliases_match_canonical_types() -> None:
    prompts = model_types.CANONICAL_TRAIN_PROMPTS
    end2end = model_types.CANONICAL_END2END_PROMPT

    assert dataset_builder.LAYOUT_PROMPT == prompts["layout"]
    assert dataset_builder.TEXT_PROMPT == prompts["text_rec"]
    assert dataset_builder.TABLE_PROMPT == prompts["table"]
    assert dataset_builder.FORMULA_PROMPT == prompts["formula"]

    assert inference.LAYOUT_PROMPT == prompts["layout"]
    assert inference.TEXT_PROMPT == prompts["text_rec"]
    assert inference.TABLE_PROMPT == prompts["table"]
    assert inference.END2END_PROMPT == end2end

    assert labeling._PROMPT_TEXT == prompts["text_rec"]
    assert labeling._PROMPT_TABLE == prompts["table"]
    assert labeling._PROMPT_FORMULA == prompts["formula"]

    adapter_prompts = model_adapters.MonkeyOCRv2ParsingAdapter._PROMPTS
    assert adapter_prompts["layout"] == prompts["layout"]
    assert adapter_prompts["text"] == prompts["text_rec"]
    assert adapter_prompts["table"] == prompts["table"]
    assert adapter_prompts["formula"] == prompts["formula"]
    assert adapter_prompts["end2end"] == end2end


def test_vram_default_arch_matches_canonical_monkey_b_arch() -> None:
    assert vram._DEFAULT_ARCH == model_types.MONKEY_B_ARCH
    assert vram._DEFAULT_ARCH is model_types.MONKEY_B_ARCH


def test_no_duplicate_canonical_prompt_literals_outside_models_types() -> None:
    canonical_strings = {
        *model_types.CANONICAL_TRAIN_PROMPTS.values(),
        model_types.CANONICAL_END2END_PROMPT,
    }
    offenders: list[str] = []
    for path in sorted(APP.rglob("*.py")):
        if path == TYPES_PATH:
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                if node.value in canonical_strings:
                    rel = path.relative_to(APP.parent)
                    offenders.append(f"{rel}:{node.lineno}: {node.value!r}")
    assert not offenders, (
        "Canonical MonkeyOCRv2 prompt strings must only be declared in "
        "app/models/types.py:\n  " + "\n  ".join(offenders)
    )


def test_vram_does_not_redeclare_monkey_b_arch_literal() -> None:
    vram_path = APP / "domain" / "vram.py"
    tree = ast.parse(vram_path.read_text(encoding="utf-8"))
    arch_keys = set(model_types.MONKEY_B_ARCH)
    for node in ast.walk(tree):
        if isinstance(node, ast.Dict):
            keys = {
                k.value
                for k in node.keys
                if isinstance(k, ast.Constant) and isinstance(k.value, str)
            }
            assert keys != arch_keys, (
                f"app/domain/vram.py:{node.lineno} redeclares MONKEY_B_ARCH "
                "instead of importing it from app.models.types"
            )
