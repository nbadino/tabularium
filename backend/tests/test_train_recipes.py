"""M18 tests: registry of the training recipes per adapter."""

from __future__ import annotations

from app.main import app
from app.services import train_recipes
from fastapi.testclient import TestClient


def test_every_trainable_adapter_has_a_recipe_with_doc_and_data_view():
    for recipe in train_recipes.TRAIN_RECIPES.values():
        if not recipe.trainable:
            continue
        assert recipe.official_doc, f"{recipe.adapter_id}: recipe without an official doc"
        assert recipe.data_view != "none", f"{recipe.adapter_id}: no data view"
        assert recipe.train_types, f"{recipe.adapter_id}: no training type"


def test_closed_model_is_not_trainable():
    # Gemini 4 Argon has no weights: it does not appear among the trainable models.
    assert train_recipes.get_recipe("gemini-argon") is None
    assert "gemini-argon" not in train_recipes.trainable_adapters()


def test_known_trainable_set():
    trainable = set(train_recipes.trainable_adapters())
    assert {
        "monkeyocrv2-parsing",
        "unlimited-ocr-2",
        "qwen3-vl-8b",
        "paddleocr-vl",
        "deepseek-ocr",
        "glm-ocr",
        "mineru2.5",
        "dots-ocr",
    } <= trainable
    # Chiusi: niente ricetta.
    assert "gemini-argon" not in trainable


def test_every_toolchain_uses_its_vendor_documented_recipe():
    """The toolchain is not a detail: it is the one the model's doc uses."""
    assert train_recipes.get_recipe("monkeyocrv2-parsing").toolchain == "ms-swift"
    # GLM-OCR: the vendor documents LLaMA-Factory, not ms-swift.
    assert train_recipes.get_recipe("glm-ocr").toolchain == "llama-factory"
    # PaddleOCR-VL: PaddleFormers (full + LoRA), no longer the full-only ERNIEKit.
    paddle = train_recipes.get_recipe("paddleocr-vl")
    assert paddle.toolchain == "paddleformers"
    assert set(paddle.train_types) == {"lora", "full"}
    # MinerU: the vendor forbids `swift sft`; the official config is not public.
    mineru = train_recipes.get_recipe("mineru2.5")
    assert mineru.toolchain == "mineru-sft"
    assert not mineru.script_ready
    # No model without training code is declared trainable.
    for adapter_id in ("teleocr", "lightonocr-3"):
        recipe = train_recipes.get_recipe(adapter_id)
        assert recipe is not None and not recipe.trainable


def test_end2end_only_adapters_get_a_coherent_training_prompt():
    """Unlimited-OCR-2 and dots.mocr have no per-task prompts: the builder must not blow up."""
    from app.services.dataset_builder import _training_prompt
    from app.services.model_adapters import get_adapter

    for adapter_id in ("unlimited-ocr-2", "dots-ocr"):
        adapter = get_adapter(adapter_id)
        recipe = train_recipes.get_recipe(adapter_id)
        prompt = _training_prompt(recipe, adapter, "table")
        assert prompt.startswith("Please extract the table")
    # Qwen3-VL: the full-page preset `qwenvl html` is not a training prompt for a crop with an
    # OTSL target.
    qwen = get_adapter("qwen3-vl-8b")
    assert _training_prompt(train_recipes.get_recipe("qwen3-vl-8b"), qwen, "table").startswith(
        "Please extract the table"
    )


def test_official_hyperparameters_are_per_type():
    """GLM and PaddleFormers document different lrs for full and LoRA."""
    glm = train_recipes.get_recipe("glm-ocr")
    assert glm.defaults_for("lora")["learning_rate"] == 1e-4
    assert glm.defaults_for("full")["learning_rate"] == 1e-5
    paddle = train_recipes.get_recipe("paddleocr-vl")
    assert paddle.defaults_for("lora")["learning_rate"] == 5e-4
    assert paddle.defaults_for("full")["learning_rate"] == 5e-6
    # The defaults do not mix: MonkeyOCRv2 does not take Qwen's values.
    monkey = train_recipes.get_recipe("monkeyocrv2-parsing")
    assert monkey.defaults_for("lora")["learning_rate"] == 1e-5
    assert monkey.defaults_for("lora")["max_pixels"] == 1003520


def test_monkey_uses_the_bundled_fork_flag():
    """The official fork calls the flag `--train_type`; upstream `--tuner_type`."""
    monkey = train_recipes.get_recipe("monkeyocrv2-parsing")
    qwen = train_recipes.get_recipe("qwen3-vl-8b")
    assert monkey.tuner_flag == "--train_type"
    assert qwen.tuner_flag == "--tuner_type"
    # Distinct geometry: before, the VRAM estimate always used MonkeyOCRv2.
    assert monkey.architecture["hidden_size"] != qwen.architecture["hidden_size"]


def test_monkeyocrv2_is_the_verified_reference():
    recipe = train_recipes.get_recipe("monkeyocrv2-parsing")
    assert recipe is not None and recipe.maturity == "verified"
    assert recipe.toolchain == "ms-swift" and recipe.data_view == "ms-swift-jsonl"


def test_generate_script_dispatches_by_recipe(tmp_path):
    import pytest
    from app.services import trainer_script

    def cfg(adapter_id):
        return {"adapter_id": adapter_id, "train_type": "lora", "model": "m", "model_path": ""}

    script = trainer_script.generate_script(
        cfg("monkeyocrv2-parsing"), tmp_path, tmp_path / "t.jsonl", tmp_path / "v.jsonl"
    )
    assert "--model_type monkeyocrv2" in script and "--template monkeyocrv2" in script

    script = trainer_script.generate_script(
        cfg("qwen3-vl-8b"), tmp_path, tmp_path / "t.jsonl", tmp_path / "v.jsonl"
    )
    assert "--model_type qwen3_vl" in script

    # Unlimited-OCR-2: ms-swift main, `unlimited-ocr` with a hyphen ("not a typo").
    script = trainer_script.generate_script(
        cfg("unlimited-ocr-2"), tmp_path, tmp_path / "t.jsonl", tmp_path / "v.jsonl"
    )
    assert "--model_type unlimited-ocr" in script and "--template unlimited_ocr" in script

    # PaddleOCR-VL: PaddleFormers, no longer an external toolchain that is not run.
    script = trainer_script.generate_script(
        cfg("paddleocr-vl"), tmp_path, tmp_path / "t.jsonl", tmp_path / "v.jsonl"
    )
    assert "paddleformers-cli train" in script
    assert "paddleocr-vl_lora_16k_config.yaml" in script

    # GLM-OCR: LLaMA-Factory, with the official template.
    script = trainer_script.generate_script(
        cfg("glm-ocr"), tmp_path, tmp_path / "t.jsonl", tmp_path / "v.jsonl"
    )
    assert "llamafactory-cli train" in script
    assert "template: glm_ocr" in script

    # Recipe documented but not executable (official bundle absent).
    with pytest.raises(NotImplementedError):
        trainer_script.generate_script(
            cfg("mineru2.5"), tmp_path, tmp_path / "t.jsonl", tmp_path / "v.jsonl"
        )
    # Closed model: no recipe.
    with pytest.raises(ValueError):
        trainer_script.generate_script(
            cfg("gemini-argon"), tmp_path, tmp_path / "t.jsonl", tmp_path / "v.jsonl"
        )


def test_train_recipes_endpoint():
    with TestClient(app) as client:
        res = client.get("/api/system/train-recipes")
        assert res.status_code == 200
        body = res.json()
        assert "monkeyocrv2-parsing" in body["trainable"]
        assert any(item["adapter_id"] == "monkeyocrv2-parsing" for item in body["items"])
