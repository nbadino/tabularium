from __future__ import annotations

import pytest
from app import config
from app.db import init_db
from app.services import model_settings, serve_recipes
from fastapi import HTTPException


def test_model_settings_persist_validate_and_reset(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "settings.db")
    init_db()

    defaults = model_settings.get_settings("teleocr")
    assert defaults["recommended"]["serving"]["max_model_len"] == 16384
    assert defaults["recommended"]["serving"]["gpu_memory_utilization"] == 0.95
    assert defaults["recommended"]["serving"]["dtype"] == "bfloat16"
    assert defaults["recommended"]["image"]["max_pixels"] == 64_000_000
    assert defaults["recommended"]["workflow"]["layout_mode"] == "Detection"
    assert defaults["overrides"] == {}
    assert (
        model_settings.get_settings("monkeyocrv2-parsing")["recommended"]["image"]["max_pixels"]
        == 1_003_520
    )
    qwen_defaults = model_settings.get_settings("qwen3-vl-8b")["recommended"]["image"]
    assert qwen_defaults == {"min_pixels": 512 * 32 * 32, "max_pixels": 2048 * 32 * 32}
    dots_defaults = model_settings.get_settings("dots-ocr")["recommended"]
    assert dots_defaults["serving"]["gpu_memory_utilization"] == 0.9
    assert dots_defaults["generation"] == {
        "temperature": 0.1,
        "top_p": 1.0,
        "max_tokens": 32768,
    }
    assert dots_defaults["image"]["max_pixels"] == 11_289_600

    mineru_defaults = model_settings.get_settings("mineru2.5")
    assert mineru_defaults["recommended"]["workflow"]["layout_image_size"] == [1036, 1036]
    assert mineru_defaults["recommended"]["mlx"] == {}
    with pytest.raises(HTTPException, match="MLX settings are not available"):
        model_settings.save_settings("mineru2.5", {"mlx": {"kv_bits": 4}})
    mineru = model_settings.save_settings(
        "mineru2.5",
        {
            "generation": {"temperature": 0.15},
            "workflow": {"layout_image_size": [1200, 1200], "image_analysis": True},
        },
    )
    assert mineru["effective"]["generation"]["temperature"] == 0.15
    assert mineru["effective"]["workflow"]["layout_image_size"] == [1200, 1200]
    assert mineru["effective"]["workflow"]["image_analysis"] is True
    assert mineru["restart_required"] is True
    with pytest.raises(HTTPException, match="prepares images itself"):
        model_settings.save_settings("mineru2.5", {"image": {"max_pixels": 2_000_000}})
    with pytest.raises(HTTPException, match="layout_image_size must contain"):
        model_settings.save_settings("mineru2.5", {"workflow": {"layout_image_size": [100, 100]}})

    saved = model_settings.save_settings(
        "teleocr",
        {
            "serving": {"max_num_seqs": 2, "dtype": "half"},
            "generation": {"temperature": 0.1},
            "image": {"max_pixels": 2_000_000},
            "workflow": {"layout_mode": "Segmentation"},
        },
    )
    assert saved["effective"]["serving"]["max_num_seqs"] == 2
    assert saved["effective"]["serving"]["dtype"] == "half"
    assert (
        saved["effective"]["serving"]["dtype"] == "half"
    )  # consumed by TeleOCR's native AsyncLLM gateway
    argv = serve_recipes.serve_argv(
        serve_recipes.recipe_for("qwen3-vl-8b"),
        model_path="MODEL",
        port=8888,
        settings={"serving": {"dtype": "half"}},
    )
    assert argv[argv.index("--dtype") + 1] == "half"
    assert saved["effective"]["generation"]["temperature"] == 0.1
    assert saved["effective"]["image"]["max_pixels"] == 2_000_000
    assert saved["effective"]["workflow"]["layout_mode"] == "Segmentation"
    assert saved["restart_required"] is True

    with pytest.raises(HTTPException, match="max_model_len exceeds"):
        model_settings.save_settings("teleocr", {"serving": {"max_model_len": 32768}})
    with pytest.raises(HTTPException, match="between 0.2 and 0.98"):
        model_settings.save_settings("teleocr", {"serving": {"gpu_memory_utilization": 1.0}})
    with pytest.raises(HTTPException, match="invalid serving.dtype"):
        model_settings.save_settings("teleocr", {"serving": {"dtype": "int8"}})
    with pytest.raises(HTTPException, match="official MonkeyOCRv2 wrapper"):
        model_settings.save_settings("monkeyocrv2-parsing", {"serving": {"dtype": "half"}})
    with pytest.raises(HTTPException, match="leave room for the image"):
        model_settings.save_settings(
            "teleocr",
            {
                "serving": {"max_model_len": 4096},
                "generation": {"max_tokens": 4096},
            },
        )
    with pytest.raises(HTTPException, match="one of Detection, Segmentation"):
        model_settings.save_settings("teleocr", {"workflow": {"layout_mode": "automatic"}})
    with pytest.raises(HTTPException, match="exceeds the official limit"):
        model_settings.save_settings("teleocr", {"image": {"max_pixels": 71_372_800}})
    with pytest.raises(HTTPException, match="workflow parameter not recognised"):
        model_settings.save_settings("paddleocr-vl", {"workflow": {"layout_mode": "Segmentation"}})
    paddle_defaults = model_settings.get_settings("paddleocr-vl")["recommended"]["workflow"]
    assert paddle_defaults["layout_threshold"] is None
    assert paddle_defaults["layout_merge_bboxes_mode"] is None
    assert paddle_defaults["layout_shape_mode"] is None
    assert paddle_defaults["vl_rec_max_concurrency"] is None
    paddle = model_settings.save_settings(
        "paddleocr-vl",
        {
            "workflow": {
                "layout_threshold": 0.42,
                "layout_nms": True,
                "layout_merge_bboxes_mode": "union",
                "layout_shape_mode": "quad",
                "vl_rec_max_concurrency": 8,
            },
        },
    )
    assert paddle["effective"]["workflow"]["layout_threshold"] == 0.42
    assert paddle["effective"]["workflow"]["layout_nms"] is True
    assert paddle["effective"]["workflow"]["layout_merge_bboxes_mode"] == "union"
    assert paddle["effective"]["workflow"]["layout_shape_mode"] == "quad"
    assert paddle["effective"]["workflow"]["vl_rec_max_concurrency"] == 8
    with pytest.raises(HTTPException, match="layout_threshold must be a number between"):
        model_settings.save_settings("paddleocr-vl", {"workflow": {"layout_threshold": 1.1}})
    with pytest.raises(HTTPException, match="layout_merge_bboxes_mode must be one of"):
        model_settings.save_settings(
            "paddleocr-vl", {"workflow": {"layout_merge_bboxes_mode": "auto"}}
        )
    with pytest.raises(HTTPException, match="layout_shape_mode must be one of"):
        model_settings.save_settings("paddleocr-vl", {"workflow": {"layout_shape_mode": "polygon"}})
    with pytest.raises(HTTPException, match="vl_rec_max_concurrency must be an integer"):
        model_settings.save_settings("paddleocr-vl", {"workflow": {"vl_rec_max_concurrency": 1.5}})
    with pytest.raises(HTTPException, match="image.min_pixels is not exposed"):
        model_settings.save_settings("teleocr", {"image": {"min_pixels": 1000}})
    qwen = model_settings.save_settings(
        "qwen3-vl-8b",
        {
            "image": {"min_pixels": 100_000, "max_pixels": 2_000_000},
        },
    )
    assert qwen["effective"]["image"] == {"min_pixels": 100_000, "max_pixels": 2_000_000}
    with pytest.raises(HTTPException, match="greater than or equal"):
        model_settings.save_settings(
            "qwen3-vl-8b",
            {
                "image": {"min_pixels": 2_000_000, "max_pixels": 100_000},
            },
        )
    with pytest.raises(HTTPException, match="needs a logits processor"):
        model_settings.save_settings("paddleocr-vl", {"generation": {"no_repeat_ngram_size": 100}})
    unlimited = model_settings.get_settings("unlimited-ocr-2")
    assert unlimited["recommended"]["workflow"] == {
        "image_mode": "gundam",
        "ngram_size": 35,
        "window_size": 128,
        "max_page_tokens": 20000,
    }
    tuned = model_settings.save_settings(
        "unlimited-ocr-2",
        {
            "workflow": {"ngram_size": 40, "window_size": 1024, "image_mode": "base"},
        },
    )
    assert tuned["effective"]["workflow"] == {
        "image_mode": "base",
        "ngram_size": 40,
        "window_size": 1024,
        "max_page_tokens": 20000,
    }
    with pytest.raises(HTTPException, match="image_mode must be one of"):
        model_settings.save_settings("unlimited-ocr-2", {"workflow": {"image_mode": "crop"}})
    with pytest.raises(HTTPException, match="needs a logits processor"):
        model_settings.save_settings(
            "unlimited-ocr-2", {"generation": {"no_repeat_ngram_size": 35}}
        )

    reset = model_settings.save_settings("teleocr", {})
    assert reset["overrides"] == {}
    assert reset["effective"] == reset["recommended"]


def test_serve_recipe_applies_only_explicit_supported_overrides():
    argv = serve_recipes.serve_argv(
        serve_recipes.recipe_for("mineru2.5"),
        model_path="opendatalab/MinerU2.5-Pro-2605-1.2B",
        port=8000,
        settings={"serving": {"max_num_seqs": 2, "max_model_len": 8192}},
    )
    assert argv[argv.index("--max-num-seqs") + 1] == "2"
    assert argv[argv.index("--max-model-len") + 1] == "8192"
    assert "--logits-processors" in argv

    # TeleOCR owns AsyncLLM inside its official runner; never construct a
    # generic OpenAI-server command for that recipe.
    assert (
        serve_recipes.serve_argv(
            serve_recipes.recipe_for("teleocr"),
            model_path="/models/TeleOCR",
            port=8000,
        )
        == []
    )

    monkey_recipe = serve_recipes.recipe_for("monkeyocrv2-parsing")
    monkey_argv = serve_recipes.serve_argv(
        monkey_recipe,
        model_path="/models/MonkeyOCRv2-B-Parsing",
        draft_model_path="/models/MonkeyOCRv2-B-Parsing-DFlash",
        port=8000,
        settings={
            "workflow": {
                "dflash_enabled": True,
                "dflash_num_speculative_tokens": 4,
            }
        },
    )
    assert monkey_argv[monkey_argv.index("-d") + 1] == "/models/MonkeyOCRv2-B-Parsing-DFlash"
    assert monkey_argv[monkey_argv.index("--dflash-num-speculative-tokens") + 1] == "4"
    without_draft = serve_recipes.serve_argv(
        monkey_recipe,
        model_path="/models/MonkeyOCRv2-B-Parsing",
        draft_model_path="/models/MonkeyOCRv2-B-Parsing-DFlash",
        port=8000,
        settings={"workflow": {"dflash_enabled": False}},
    )
    assert "-d" not in without_draft


def test_monkey_dflash_is_official_default_and_can_be_disabled(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "monkey-settings.db")
    init_db()

    settings = model_settings.get_settings("monkeyocrv2-parsing")
    assert settings["recommended"]["workflow"] == {
        "dflash_enabled": True,
        "dflash_num_speculative_tokens": None,
    }
    assert settings["effective"]["workflow"]["dflash_enabled"] is True
    disabled = model_settings.save_settings(
        "monkeyocrv2-parsing",
        {
            "workflow": {"dflash_enabled": False},
        },
    )
    assert disabled["effective"]["workflow"]["dflash_enabled"] is False
    assert disabled["restart_required"] is True
    tuned = model_settings.save_settings(
        "monkeyocrv2-parsing",
        {
            "workflow": {"dflash_num_speculative_tokens": 4},
        },
    )
    assert tuned["effective"]["workflow"]["dflash_num_speculative_tokens"] == 4
    with pytest.raises(HTTPException, match="must be a boolean"):
        model_settings.save_settings(
            "monkeyocrv2-parsing",
            {
                "workflow": {"dflash_enabled": "no"},
            },
        )
    with pytest.raises(HTTPException, match="integer between 1 and 16"):
        model_settings.save_settings(
            "monkeyocrv2-parsing",
            {
                "workflow": {"dflash_num_speculative_tokens": 17},
            },
        )


def test_glm_batch_budget_fits_the_largest_image_and_stays_adjustable(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "glm-settings.db")
    init_db()

    defaults = model_settings.get_settings("glm-ocr")["recommended"]["serving"]
    # The cloud recipe delegates max_model_len to vLLM; the local command's
    # conservative 16k cap is not a Vast recommendation.
    assert defaults["max_model_len"] is None
    # Not vLLM's default: with it, a page of 6120 image tokens was refused (limit 6084).
    assert defaults["max_num_batched_tokens"] == 8192
    glm = model_settings.get_settings("glm-ocr")["recommended"]
    assert glm["generation"] == {
        "max_tokens": 8192,
        "temperature": 0.0,
        "top_p": 0.00001,
        "top_k": 1,
        "repetition_penalty": 1.1,
    }
    assert glm["image"]["max_pixels"] == 71_372_800

    saved = model_settings.save_settings(
        "glm-ocr",
        {
            "serving": {"max_num_batched_tokens": 32768},
            "generation": {"top_p": 0.00001},
        },
    )
    assert saved["effective"]["serving"]["max_num_batched_tokens"] == 32768
    assert saved["effective"]["generation"]["top_p"] == 0.00001
    for field in ("presence_penalty", "frequency_penalty"):
        with pytest.raises(HTTPException, match="official glm-ocr workflow"):
            model_settings.save_settings("glm-ocr", {"generation": {field: 0.2}})


def test_model_settings_use_official_qwen_generation_and_deepseek_n_gram_defaults(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "official-generation.db")
    init_db()

    qwen = model_settings.get_settings("qwen3-vl-8b")
    assert qwen["recommended"]["generation"] == {
        "temperature": 0.7,
        "top_p": 0.8,
        "top_k": 20,
        "repetition_penalty": 1.0,
        "presence_penalty": 1.5,
    }

    deepseek = model_settings.get_settings("deepseek-ocr")
    assert deepseek["recommended"]["workflow"] == {"ngram_size": 30, "window_size": 90}
    saved = model_settings.save_settings(
        "deepseek-ocr", {"workflow": {"ngram_size": 40, "window_size": 120}}
    )
    assert saved["effective"]["workflow"] == {"ngram_size": 40, "window_size": 120}
    with pytest.raises(HTTPException, match="integer between 1 and 256"):
        model_settings.save_settings("deepseek-ocr", {"workflow": {"ngram_size": 0}})
    with pytest.raises(HTTPException, match="logits processor declared by the model recipe"):
        model_settings.save_settings("deepseek-ocr", {"generation": {"no_repeat_ngram_size": 30}})


def test_glm_mtp_tokens_are_model_specific_and_applied_to_cloud_recipe(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "glm-mtp.db")
    init_db()
    defaults = model_settings.get_settings("glm-ocr")
    # Vendor README: num_speculative_tokens 3.
    assert defaults["recommended"]["workflow"]["speculative_tokens"] == 3

    saved = model_settings.save_settings(
        "glm-ocr",
        {
            "workflow": {"speculative_tokens": 5},
        },
    )
    assert saved["effective"]["workflow"]["speculative_tokens"] == 5
    assert saved["restart_required"] is True
    argv = serve_recipes.serve_argv(
        serve_recipes.recipe_for("glm-ocr"),
        model_path="zai-org/GLM-OCR",
        port=8000,
        settings=saved["overrides"],
    )
    config_json = argv[argv.index("--speculative-config") + 1]
    assert '"num_speculative_tokens":5' in config_json
    with pytest.raises(HTTPException, match="integer between 1 and 16"):
        model_settings.save_settings("glm-ocr", {"workflow": {"speculative_tokens": 0}})
    with pytest.raises(HTTPException, match="not recognised"):
        model_settings.save_settings("teleocr", {"workflow": {"speculative_tokens": 5}})


def test_mlx_settings_are_validated_and_applied_to_local_server():
    from app.services import mlx_runtime

    settings = {
        "kv_bits": 4,
        "kv_group_size": 32,
        "max_kv_size": 4096,
        "vision_cache_size": 8,
        "kv_quant_scheme": "uniform",
        "log_level": "INFO",
    }
    argv = mlx_runtime.serve_argv("mlx-community/model", port=8080, settings=settings)
    for flag, value in (
        ("--kv-bits", "4"),
        ("--kv-group-size", "32"),
        ("--max-kv-size", "4096"),
        ("--vision-cache-size", "8"),
        ("--kv-quant-scheme", "uniform"),
        ("--log-level", "INFO"),
    ):
        assert argv[argv.index(flag) + 1] == value
    assert "--kv-bits" not in mlx_runtime.serve_argv("mlx-community/model", port=8080)


def test_mlx_model_settings_reject_unsupported_models_and_values(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "mlx-settings.db")
    init_db()
    settings = model_settings.get_settings("paddleocr-vl")
    assert set(settings["recommended"]["mlx"]) == {
        "kv_bits",
        "kv_group_size",
        "max_kv_size",
        "vision_cache_size",
        "kv_quant_scheme",
        "log_level",
    }
    saved = model_settings.save_settings(
        "paddleocr-vl", {"mlx": {"kv_bits": 4, "kv_quant_scheme": "uniform"}}
    )
    assert saved["restart_required"] is True
    assert saved["effective"]["mlx"]["kv_bits"] == 4
    with pytest.raises(HTTPException, match="not available for this model"):
        model_settings.save_settings("teleocr", {"mlx": {"kv_bits": 4}})
    with pytest.raises(HTTPException, match="mlx.kv_bits"):
        model_settings.save_settings("paddleocr-vl", {"mlx": {"kv_bits": 9}})


def test_mlx_variant_and_repetition_guard(tmp_path, monkeypatch):
    # No built-in model declares both MLX variants and a repetition guard at the
    # moment: the options are generic, so they are exercised on a declaration made here.
    from dataclasses import replace

    from app.services import model_adapters

    monkeypatch.setattr(config, "DB_PATH", tmp_path / "mlx-variants.db")
    init_db()
    adapter = model_adapters.get_adapter("qwen3-vl-8b")
    monkeypatch.setattr(
        adapter,
        "capabilities",
        replace(
            adapter.capabilities,
            local_mlx_repo_choices=(
                ("bf16", "mlx-community/Example-bf16"),
                ("8bit", "mlx-community/Example-8bit"),
            ),
        ),
    )
    settings = model_settings.get_settings("qwen3-vl-8b")
    assert (
        settings["recommended"]["mlx"]["repetition_penalty"]
        == adapter.capabilities.local_mlx_repetition_penalty
    )
    assert (
        settings["recommended"]["mlx"]["repetition_context_size"]
        == adapter.capabilities.local_mlx_repetition_context_size
    )
    assert {choice["repo"] for choice in settings["mlx_repo_choices"]} == {
        "mlx-community/Example-bf16",
        "mlx-community/Example-8bit",
    }

    saved = model_settings.save_settings(
        "qwen3-vl-8b",
        {
            "mlx": {
                "repo": "mlx-community/Example-8bit",
                "repetition_penalty": 1.15,
                "repetition_context_size": 256,
            },
        },
    )
    assert saved["restart_required"] is True
    assert saved["effective"]["mlx"]["repo"] == "mlx-community/Example-8bit"
    assert saved["effective"]["mlx"]["repetition_penalty"] == 1.15
    assert saved["effective"]["mlx"]["repetition_context_size"] == 256

    with pytest.raises(HTTPException, match="available variant"):
        model_settings.save_settings("qwen3-vl-8b", {"mlx": {"repo": "mlx-community/nope"}})
    # A model that does not declare the guard does not accept its fields.
    with pytest.raises(HTTPException, match="unknown mlx parameter"):
        model_settings.save_settings("paddleocr-vl", {"mlx": {"repetition_penalty": 1.1}})


def test_qwen_mlx_guard_windows(tmp_path, monkeypatch):
    """Qwen3-VL carries the official penalties but on mlx-vlm their window is 20 tokens: the
    guard raises the windows (adjustable) without touching vLLM."""
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "qwen-mlx.db")
    init_db()
    mlx = model_settings.get_settings("qwen3-vl-8b")["recommended"]["mlx"]
    assert mlx["repetition_penalty"] == 1.1
    assert mlx["repetition_context_size"] == 128
    assert mlx["presence_context_size"] == 256

    saved = model_settings.save_settings("qwen3-vl-8b", {"mlx": {"presence_context_size": 512}})
    assert saved["effective"]["mlx"]["presence_context_size"] == 512
    # A model without the guard does not accept the presence penalty's window.
    with pytest.raises(HTTPException, match="unknown mlx parameter"):
        model_settings.save_settings("paddleocr-vl", {"mlx": {"presence_context_size": 256}})


def test_teleocr_sampling_preserves_upstream_task_defaults():
    from app.services.model_adapters import get_adapter

    adapter = get_adapter("teleocr")
    text = adapter.sampling_for("text")
    table = adapter.sampling_for("table")
    formula = adapter.sampling_for("formula")
    assert text["temperature"] == table["temperature"] == 0.0
    assert text["top_p"] == table["top_p"] == 0.01
    assert text["top_k"] == table["top_k"] == 1
    assert text["presence_penalty"] == table["presence_penalty"] == 1.0
    assert text["frequency_penalty"] == 0.05
    assert table["frequency_penalty"] == 0.005
    assert formula["frequency_penalty"] == 0.05
    assert table["no_repeat_ngram_size"] == 100


def test_teleocr_layout_prompt_obeys_saved_official_mode(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "teleocr-workflow.db")
    init_db()
    from app.services.model_adapters import get_adapter

    adapter = get_adapter("teleocr")
    assert adapter.prompt_for("layout") == "\nAnalyze the image layout."
    model_settings.save_settings("teleocr", {"workflow": {"layout_mode": "Segmentation"}})
    assert adapter.prompt_for("layout") == "\nMulti-point Layout Segmentation Analysis."


def test_paddle_predict_options_reach_the_official_pipeline(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "paddle-workflow.db")
    init_db()
    model_settings.save_settings(
        "paddleocr-vl",
        {
            "workflow": {
                "use_layout_detection": True,
                "use_queues": False,
                "layout_threshold": 0.4,
                "layout_nms": True,
                "layout_merge_bboxes_mode": "union",
                "layout_shape_mode": "quad",
                "vl_rec_max_concurrency": 8,
            },
            "generation": {"temperature": 0.1, "top_p": 0.8, "max_tokens": 5000, "top_k": 3},
            "image": {"min_pixels": 1000, "max_pixels": 2_000_000},
        },
    )

    from app.services.paddle_official import _RUNNER, _predict_options

    assert _predict_options() == {
        "use_layout_detection": True,
        "use_queues": False,
        "layout_threshold": 0.4,
        "layout_nms": True,
        "layout_merge_bboxes_mode": "union",
        "layout_shape_mode": "quad",
        "vl_rec_max_concurrency": 8,
        "max_pixels": 2_000_000,
        "min_pixels": 1000,
        "temperature": 0.1,
        "top_p": 0.8,
        "max_new_tokens": 5000,
        "vlm_extra_args": {"top_k": 3},
    }
    mlx_options = _predict_options("mlx-vlm-server")
    assert "min_pixels" not in mlx_options
    assert "max_pixels" not in mlx_options
    assert mlx_options["layout_threshold"] == 0.4
    compile(_RUNNER, "paddle_official_runner", "exec")
    assert "pipeline.predict(image, **predict_options)" in _RUNNER
    assert 'predict_options.pop("vl_rec_max_concurrency", None)' in _RUNNER
    assert 'constructor_options["vl_rec_max_concurrency"] = vl_rec_max_concurrency' in _RUNNER


def test_recommended_serving_values_only_come_from_remote_recipes():
    for adapter_id in serve_recipes.RECIPES:
        settings = model_settings.get_settings(adapter_id)
        recipe_args = list(serve_recipes.RECIPES[adapter_id].serve_args)
        for flag, key, cast in (
            ("--dtype", "dtype", str),
            ("--gpu-memory-utilization", "gpu_memory_utilization", float),
            ("--max-model-len", "max_model_len", int),
            ("--max-num-seqs", "max_num_seqs", int),
            ("--max-num-batched-tokens", "max_num_batched_tokens", int),
        ):
            if flag in recipe_args:
                assert settings["recommended"]["serving"][key] == cast(
                    recipe_args[recipe_args.index(flag) + 1]
                )
            else:
                assert settings["recommended"]["serving"][key] is None

    # These adapters have local hardware caps that the cloud recipe omits.
    # The Settings panel must leave those fields automatic for Vast.
    for adapter_id in ("mineru2.5", "glm-ocr", "deepseek-ocr", "paddleocr-vl"):
        recommended = model_settings.get_settings(adapter_id)["recommended"]["serving"]
        if "--gpu-memory-utilization" not in serve_recipes.recipe_for(adapter_id).serve_args:
            assert recommended["gpu_memory_utilization"] is None
        if "--max-model-len" not in serve_recipes.recipe_for(adapter_id).serve_args:
            assert recommended["max_model_len"] is None
