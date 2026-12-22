"""Tests for the model registry: additional adapters, installation state, API."""
from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.services import model_adapters, model_registry


def test_supported_prefill_modes_probes_prompt_for_not_declared_tasks():
    # `capabilities.tasks` is not reliable for this (see the docstring of
    # `supported_prefill_modes`): MonkeyOCRv2 can do end2end though it does not declare it in
    # `tasks`, dots.ocr declares "layout" in `tasks` but its prompt_for refuses it. The probe
    # must mirror reality, not the declarative field. `supports_native` is what the prefill
    # offers today: one verified way is enough (end2end preferred to the two steps).
    monkey = model_adapters.get_adapter("monkeyocrv2-parsing")
    assert model_adapters.supported_prefill_modes(monkey) == {
        "supports_two_stage": True, "supports_end2end": True, "supports_native": True,
    }

    dots = model_adapters.get_adapter("dots-ocr")
    assert model_adapters.supported_prefill_modes(dots) == {
        "supports_two_stage": False, "supports_end2end": True, "supports_native": True,
    }

    mineru = model_adapters.get_adapter("mineru2.5")
    assert model_adapters.supported_prefill_modes(mineru) == {
        "supports_two_stage": True, "supports_end2end": False, "supports_native": True,
    }
    assert "mlx-vlm" in mineru.capabilities.local_runtimes
    assert mineru.capabilities.local_mlx_repo == "opendatalab/MinerU2.5-Pro-2605-1.2B"

    paddle = model_adapters.get_adapter("paddleocr-vl")
    # `supports_native` is True here not for a verified prompt, but for the declared fallback
    # `page_layout_fallback == "ocr"` (the local OCR detector segments, Paddle recognises the
    # crops) — see also `test_paddle_vl_exposes_gpu_recognition_with_explicit_layout_fallback`
    # in test_inference_adapters.py, same assertion.
    assert model_adapters.supported_prefill_modes(paddle) == {
        "supports_two_stage": False, "supports_end2end": False, "supports_native": True,
    }


def test_prefill_engines_endpoint_exposes_supported_modes_for_active_adapter():
    with TestClient(app) as client:
        res = client.get("/api/system/prefill-engines")
        assert res.status_code == 200
        model = res.json()["model"]
        assert "supports_two_stage" in model
        assert "supports_end2end" in model


def test_huggingface_auth_status_never_exposes_token():
    with TestClient(app) as client:
        res = client.get("/api/models/huggingface/auth")
        assert res.status_code == 200
        body = res.json()
        assert body["state"] in {"disconnected", "connected", "awaiting_authorization", "error"}
        assert "access_token" not in body
        assert "device_code" not in body


def test_supports_export_probes_prompt_for_per_family():
    # The builder calls `prompt_for` for layout/text/table (see `dataset_builder`): the export
    # is possible only where all three families have a prompt. GLM, DeepSeek and Qwen use
    # dedicated structured prompts; dots.ocr and PaddleOCR-VL have separate end-to-end paths.
    assert model_adapters.supports_export(model_adapters.get_adapter("monkeyocrv2-parsing"))
    assert model_adapters.supports_export(model_adapters.get_adapter("mineru2.5"))
    assert not model_adapters.supports_export(model_adapters.get_adapter("dots-ocr"))
    assert not model_adapters.supports_export(model_adapters.get_adapter("paddleocr-vl"))
    assert not model_adapters.supports_export(model_adapters.get_adapter("unlimited-ocr"))
    assert model_adapters.supports_export(model_adapters.get_adapter("glm-ocr"))
    assert model_adapters.supports_export(model_adapters.get_adapter("deepseek-ocr"))
    assert model_adapters.supports_export(model_adapters.get_adapter("qwen3-vl-8b"))
    assert not model_adapters.supports_export(model_adapters.get_adapter("teleocr"))


def test_model_adapters_endpoint_exposes_export_ready():
    with TestClient(app) as client:
        res = client.get("/api/system/model-adapters")
        assert res.status_code == 200
        items = {item["adapter_id"]: item for item in res.json()["items"]}
        assert items["monkeyocrv2-parsing"]["export_ready"] is True
        assert items["mineru2.5"]["export_ready"] is True
        assert items["glm-ocr"]["export_ready"] is True


def test_model_adapters_expose_maturity_without_equating_download_with_support():
    items = {item["adapter_id"]: item for item in model_adapters.list_adapters()}
    assert items["monkeyocrv2-parsing"]["maturity"] == "supported"
    # The alternative adapters can have a recipe or a download without having the complete
    # verified workflow yet.
    assert items["mineru2.5"]["maturity"] == "catalog"


def test_new_adapters_are_registered_alongside_monkeyocrv2():
    ids = {item["adapter_id"] for item in model_adapters.list_adapters()}
    assert "monkeyocrv2-parsing" in ids
    for expected in (
        "mineru2.5",
        "unlimited-ocr",
        "dots-ocr",
        "glm-ocr",
        "deepseek-ocr",
        "paddleocr-vl",
        "qwen3-vl-8b",
        "teleocr",
        "lightonocr-3",
        "gemini-argon",
        "surya-ocr-2.5",
        "xiaomi-ocr-0",
        "unlimited-ocr-2",
    ):
        assert expected in ids


def test_unknown_adapter_raises():
    try:
        model_adapters.get_adapter("does-not-exist")
        raise AssertionError("doveva sollevare ValueError")
    except ValueError:
        pass


def test_gemini_argon_is_remote_only_and_not_downloadable():
    """Argon has no weights: it is not downloaded, it does not run locally, and the only path is
    an external endpoint with Google's protocol."""
    row = {item["adapter_id"]: item for item in model_registry.list_models()}["gemini-argon"]
    assert row["hf_repo"] == ""
    assert row["downloadable"] is False
    assert row["download_only"] is False
    assert row["local"]["runnable"] is False
    assert row["local"]["reason"] == "model_unsupported_locally"
    assert row["cloud_serve_ready"] is False
    assert row["export_ready"] is False
    # END2END: bbox + label + content (masthead, number, date, table) in a single generation; no
    # two-stage.
    assert row["supports_native"] is True
    assert row["supports_two_stage"] is False
    assert row["supports_end2end"] is True
    assert row["serve_backend"] == "opencode-gateway"


def test_install_state_reflects_disk_without_weights():
    state = model_registry.install_state("mineru2.5")
    assert state["adapter_id"] == "mineru2.5"
    assert state["installed"] is False
    assert state["downloading"] is False


def test_dots_ocr_serves_but_only_end2end_prompt_is_verified():
    adapter = model_adapters.get_adapter("dots-ocr")
    # The only prompt confirmed on the official README is the end2end one.
    try:
        adapter.prompt_for("table")
        raise AssertionError("doveva sollevare NotImplementedError")
    except NotImplementedError:
        pass
    prompt = adapter.prompt_for("end2end")
    assert "layout information" in prompt
    assert "within the bbox" in prompt
    assert "Format its text as HTML" in prompt
    assert "single JSON object" in prompt
    assert "human reading order" in prompt
    # serve_command is verified: the README's official vLLM command.
    cmd = adapter.serve_command("/tmp/whatever", 8888)
    assert cmd[:3] == ["vllm", "serve", "/tmp/whatever"]
    assert "--trust-remote-code" in cmd
    assert cmd[cmd.index("--gpu-memory-utilization") + 1] == "0.90"


def test_mineru_serves_and_layout_table_prompts_are_implemented():
    adapter = model_adapters.get_adapter("mineru2.5")
    cmd = adapter.serve_command("/tmp/whatever", 8888)
    assert cmd == [
        "vllm", "serve", "/tmp/whatever", "--port", "8888",
        "--logits-processors", "mineru_vl_utils:MinerULogitsProcessor",
        "--served-model-name", "mineru2.5",
    ]
    # Reimplemented protocol (see the adapter's docstring): layout/text/table/formula verified
    # on the official client, end2end stays not implemented (no equivalent in mineru-vl-utils).
    assert adapter.prompt_for("layout") == "\nLayout Detection:"
    assert adapter.prompt_for("table") == "\nTable Recognition:"
    try:
        adapter.prompt_for("end2end")
        raise AssertionError("doveva sollevare NotImplementedError")
    except NotImplementedError:
        pass


def test_teleocr_crop_prompts_and_vllm_recipe_are_explicitly_scoped():
    from app.services.serve_recipes import RECIPES

    adapter = model_adapters.get_adapter("teleocr")
    assert adapter.prompt_for("layout") == "\nAnalyze the image layout."
    assert adapter.prompt_for("text") == "\nPlease output the text content from the image."
    assert adapter.prompt_for("table") == "\nThis is the image of a table. Please output the table in OTSL format."
    assert adapter.prompt_for("formula").endswith("LaTeX format.")
    with pytest.raises(NotImplementedError):
        adapter.prompt_for("end2end")
    parsed = adapter.parse_layout(
        "<box:10 20 300 20 300 90 10 90><label:table><table>\n"
        "<box:invalid><label:text><text>"
    )
    assert parsed == [{"bbox": [10, 20, 300, 90], "label": "Table", "content": ""}]

    cmd = adapter.serve_command("/tmp/teleocr", 8888)
    assert cmd == [
        "vllm", "serve", "/tmp/teleocr", "--port", "8888",
        "--trust-remote-code", "--dtype", "bfloat16",
        "--gpu-memory-utilization", "0.95", "--max-model-len", "16384",
        "--max-num-seqs", "4",
        "--logits-processors",
        "TeleOCR.vlm_utils.vlm_client.vllm_v1_no_repeat_ngram:VllmV1NoRepeatNGramLogitsProcessor",
        "--served-model-name", "StarDoc-AI/TeleOCR",
    ]
    assert RECIPES["teleocr"].hf_repo == "StarDoc-AI/TeleOCR"
    assert RECIPES["teleocr"].vllm_version == "0.11.0"
    assert RECIPES["teleocr"].pip_extra == (
        "git+https://github.com/caipeng328/TeleOCR.git@main",
    )
    assert RECIPES["teleocr"].serve_args == (
        "--trust-remote-code", "--logits-processors",
        "TeleOCR.vlm_utils.vlm_client.vllm_v1_no_repeat_ngram:VllmV1NoRepeatNGramLogitsProcessor",
        "--dtype", "bfloat16",
        "--gpu-memory-utilization", "0.95", "--max-model-len", "16384",
    )
    assert "mlx-vlm" not in adapter.capabilities.local_runtimes
    assert not adapter.capabilities.local_mlx_repo

    from app.services.hardware import plan_local

    mac = {
        "apple_silicon": True,
        "cuda": False,
        "ram_gb": 32.0,
        "runtimes": {"vllm": {"supported": False}, "mlx-vlm": {"supported": True}},
        "usable_runtimes": ["mlx-vlm"],
    }
    assert plan_local(
        adapter.capabilities.local_runtimes,
        machine=mac,
        approx_size_gb=adapter.capabilities.approx_size_gb,
    )["runnable"] is False


def test_mineru_parse_layout_reads_special_token_format():
    adapter = model_adapters.get_adapter("mineru2.5")
    raw = (
        "<|box_start|>10 20 30 40<|box_end|><|ref_start|>table<|ref_end|>"
        "<|box_start|>0 0 999 999<|box_end|><|ref_start|>text<|ref_end|>hello"
    )
    items = adapter.parse_layout(raw)
    assert items == [
        {"bbox": [10, 20, 30, 40], "label": "Table", "content": ""},
        {"bbox": [0, 0, 999, 999], "label": "Text", "content": "hello"},
    ]


def test_mineru_parse_layout_falls_back_to_one_table_block_on_bare_otsl():
    # Verified live against the real endpoint: on a page entirely filled by a table (the normal
    # case for the Historic Shipping Index corpus) the model sometimes emits no
    # <|box_start|>/<|ref_start|> wrapper and returns the OTSL dump directly — it must be
    # treated as a full-page Table block, not as zero blocks.
    adapter = model_adapters.get_adapter("mineru2.5")
    raw = "<fcel>Vessel<fcel>Flag<nl><fcel>Almati<fcel>Du<nl>"
    items = adapter.parse_layout(raw)
    assert items == [{"bbox": [0, 0, 1000, 1000], "label": "Table", "content": ""}]


def test_mineru_parse_layout_returns_nothing_for_unrecognizable_output():
    adapter = model_adapters.get_adapter("mineru2.5")
    assert adapter.parse_layout("plain prose with no structure markers at all") == []


def test_mineru_sampling_matches_official_client_defaults():
    adapter = model_adapters.get_adapter("mineru2.5")
    base = {
        "temperature": 0.0,
        "top_p": 0.01,
        "top_k": 1,
        "skip_special_tokens": False,
        "vllm_xargs": {"no_repeat_ngram_size": 100},
    }
    assert adapter.sampling_for("layout") == base
    assert adapter.sampling_for("table") == {
        **base, "presence_penalty": 1.0, "frequency_penalty": 0.005, "max_tokens": 2048,
    }
    assert adapter.sampling_for("text") == {**base, "presence_penalty": 1.0, "frequency_penalty": 0.05}


def test_alternative_adapters_are_servable_and_have_structured_prompts():
    # Deployment and OCR integration are separate, but these adapters now expose specific
    # structured prompts besides the serving command.
    for adapter_id in ("glm-ocr", "deepseek-ocr", "qwen3-vl-8b"):
        adapter = model_adapters.get_adapter(adapter_id)
        assert adapter.serve_command("/tmp/whatever", 8888) is not None
        assert adapter.prompt_for("text")


def test_unlimited_ocr_serves_locally_via_dedicated_docker_image():
    # The architecture is not in vLLM's stable pip wheel: local serving goes through the
    # dedicated Docker image, not through `vllm serve` directly.
    adapter = model_adapters.get_adapter("unlimited-ocr")
    cmd = adapter.serve_command("/weights/unlimited-ocr", 8888)
    assert cmd[:2] == ["docker", "run"]
    assert "vllm/vllm-openai:unlimited-ocr" in cmd
    assert "/weights/unlimited-ocr:/model" in cmd


def test_unlimited_ocr_has_a_local_mlx_path_with_selectable_variants():
    # Since `mlx-vlm` 0.6.4 there is `unlimited_ocr` with upstream's R-SWA: so the model has a
    # local Apple Silicon path, unlike when its recipe (vLLM's n-gram processor) made it remote
    # only.
    adapter = model_adapters.get_adapter("unlimited-ocr")
    assert "mlx-vlm" in adapter.capabilities.local_runtimes
    assert adapter.capabilities.local_mlx_repo == "mlx-community/Unlimited-OCR-bf16"
    variants = dict(adapter.capabilities.local_mlx_repo_choices)
    assert variants == {
        "bf16": "mlx-community/Unlimited-OCR-bf16",
        "8bit": "mlx-community/Unlimited-OCR-8bit",
    }
    assert adapter.capabilities.local_mlx_repetition_penalty == 1.1
    assert adapter.capabilities.local_mlx_repetition_context_size == 128

    from app.services.hardware import plan_local

    mac = {
        "apple_silicon": True,
        "cuda": {"devices": []},
        "memory_gb": 24.0,
        "runtimes": {"vllm": {"supported": False}, "mlx-vlm": {"supported": True}},
        "usable_runtimes": ["mlx-vlm"],
    }
    plan = plan_local(
        adapter.capabilities.local_runtimes,
        machine=mac,
        approx_size_gb=adapter.capabilities.approx_size_gb,
        mlx_weight_factor=adapter.capabilities.local_mlx_weight_factor,
    )
    assert plan["runnable"] is True
    assert plan["runtime"] == "mlx-vlm"



def test_unlimited_ocr_picks_the_largest_mlx_variant_that_fits_this_mac():
    # The verdict looked only at the default bf16: on an 8 GB Mac the model came out as
    # "insufficient memory" and "This Mac" stayed off, so the choice of the variant — which
    # comes afterwards — was never reached, even though the 8-bit one fits.
    from app.services.hardware import mlx_variant_fits, pick_mlx_repo, plan_local, mlx_variant_factor

    cap = model_adapters.get_adapter("unlimited-ocr").capabilities

    def mac(memory_gb: float) -> dict:
        return {
            "apple_silicon": True,
            "cuda": {"devices": []},
            "memory_gb": memory_gb,
            "runtimes": {"vllm": {"supported": False}, "mlx-vlm": {"supported": True}},
            "usable_runtimes": ["mlx-vlm"],
        }

    small, large = mac(8.0), mac(24.0)
    assert not mlx_variant_fits(cap, "mlx-community/Unlimited-OCR-bf16", small)
    assert mlx_variant_fits(cap, "mlx-community/Unlimited-OCR-8bit", small)

    # Without a saved choice: a large Mac stays on bf16, an 8 GB one moves to 8-bit.
    assert pick_mlx_repo(cap, large) == "mlx-community/Unlimited-OCR-bf16"
    picked = pick_mlx_repo(cap, small)
    assert picked == "mlx-community/Unlimited-OCR-8bit"
    plan = plan_local(
        cap.local_runtimes, machine=small, approx_size_gb=cap.approx_size_gb,
        mlx_weight_factor=mlx_variant_factor(cap, picked),
    )
    assert plan["runnable"] is True and plan["runtime"] == "mlx-vlm"

    # A saved choice always wins, even when it does not fit: the verdict will say so.
    assert pick_mlx_repo(cap, small, saved="mlx-community/Unlimited-OCR-bf16") == "mlx-community/Unlimited-OCR-bf16"
    # No variant fits: the default stays.
    assert pick_mlx_repo(cap, mac(4.0)) == cap.local_mlx_repo

def test_list_models_api_merges_capabilities_and_install_state():
    with TestClient(app) as client:
        res = client.get("/api/models")
        assert res.status_code == 200
        items = res.json()["items"]
        by_id = {item["adapter_id"]: item for item in items}
        assert "monkeyocrv2-parsing" in by_id
        assert "mineru2.5" in by_id
        assert by_id["mineru2.5"]["installed"] is False
        assert by_id["mineru2.5"]["hf_repo"] == "opendatalab/MinerU2.5-Pro-2605-1.2B"
        assert by_id["dots-ocr"]["hf_repo"] == "dots-studio/dots.mocr"
        assert by_id["dots-ocr"]["download_only"] is False
        assert by_id["unlimited-ocr"]["cloud_serve_ready"] is True
        assert by_id["unlimited-ocr"]["cloud_template"] == "unlimited-ocr"
        assert by_id["unlimited-ocr"]["download_only"] is False
        assert by_id["deepseek-ocr"]["hf_repo"] == "deepseek-ai/DeepSeek-OCR-2"
        # Now it can be served locally (generic vllm serve): no longer "download only".
        assert by_id["glm-ocr"]["download_only"] is False
        assert by_id["glm-ocr"]["local_serve_ready"] is True
        assert by_id["qwen3-vl-8b"]["cloud_template"] == "qwen3-vl"
        assert by_id["teleocr"]["cloud_serve_ready"] is True
        assert by_id["teleocr"]["cloud_template"] == "teleocr"
        assert by_id["teleocr"]["supports_native"] is True


def test_download_unknown_adapter_returns_400():
    with TestClient(app) as client:
        res = client.post("/api/models/does-not-exist/download")
        assert res.status_code == 400


def test_download_is_rejected_before_start_when_disk_space_is_insufficient(monkeypatch, tmp_path):
    """The Download click must not start a process destined to saturate the disk."""
    monkeypatch.setattr(model_registry.config, "MODELS_DIR", tmp_path / "models")
    monkeypatch.setattr(
        model_registry.shutil,
        "disk_usage",
        lambda _path: SimpleNamespace(free=2 * 1024**3),
    )

    with pytest.raises(ValueError, match="spazio disco insufficiente"):
        model_registry.start_download("glm-ocr")

    assert not (tmp_path / "models" / "glm-ocr").exists()


def test_delete_uninstalled_model_is_a_noop():
    with TestClient(app) as client:
        res = client.delete("/api/models/qwen3-vl-8b")
        assert res.status_code == 200
        assert res.json()["installed"] is False


def test_monkeyocrv2_declares_the_name_its_server_actually_exposes():
    """`scripts/serve_model.sh` delegates to `parsing/serve.py`, which registers the model as
    "MonkeyOCRv2" (`--served-model-name`, the repo's default). If the adapter did not declare
    it, the start from the registry would save `adapter_id` as the requested name and every call
    would fail with "model not exposed"."""
    from app.services.model_adapters import get_adapter

    caps = get_adapter("monkeyocrv2-parsing").capabilities
    assert caps.served_model_name == "MonkeyOCRv2"


def test_monkeyocrv2_declares_the_official_dflash_draft():
    """Official README (news 2026.07.24): DFlash accelerates vLLM serving and is published as a
    separate repo, only for the B-Parsing variant."""
    from app.services.model_adapters import get_adapter
    from app.services import model_registry

    caps = get_adapter("monkeyocrv2-parsing").capabilities
    assert caps.draft_hf_repo == "zenosai/MonkeyOCRv2-B-Parsing-DFlash"
    # The draft lives next to the weights but in a folder of its own: `is_installed()` must not
    # take its files for the checkpoint's.
    assert model_registry.draft_dir("monkeyocrv2-parsing") != model_registry.models_dir(
        "monkeyocrv2-parsing"
    )


def test_adapters_without_a_draft_never_trigger_a_download():
    from app.services import model_registry

    assert model_registry.ensure_draft("mineru2.5") is None


def test_a_draft_marked_unusable_is_not_downloaded_again():
    """On a GPU where the draft does not fit, the marker avoids paying for the attempt again at
    every start. Deleting or downloading the model again resets it."""
    from app.services import model_registry

    try:
        model_registry.mark_draft_unusable("monkeyocrv2-parsing", "niente VRAM")
        assert model_registry.draft_unusable_reason("monkeyocrv2-parsing") == "niente VRAM"
        assert model_registry.ensure_draft("monkeyocrv2-parsing") is None
    finally:
        model_registry._draft_unusable_marker("monkeyocrv2-parsing").unlink(missing_ok=True)
    assert model_registry.draft_unusable_reason("monkeyocrv2-parsing") is None


def test_declared_context_matches_the_serve_command_when_it_sets_one():
    """`max_model_len` describes the real context of the serving: when the command imposes
    `--max-model-len`, the two values must coincide, otherwise the client miscomputes the output
    budget and the server answers 400."""
    from app.services.model_adapters import get_adapter, list_adapters

    checked = 0
    for cap in list_adapters():
        argv = get_adapter(cap["adapter_id"]).serve_command("/m", 8888) or []
        if "--max-model-len" not in argv:
            continue
        checked += 1
        declared = cap["max_model_len"]
        served = int(argv[argv.index("--max-model-len") + 1])
        assert declared == served, f"{cap['adapter_id']}: dichiarato {declared}, servito {served}"
    assert checked, "no adapter imposes --max-model-len: the test verifies nothing"


def test_the_vram_warning_agrees_with_the_offload_decision(monkeypatch):
    """The warning and the serving must tell the same story: a model `cpu_offload_gib` can serve
    must not be announced as "does not start", and one that fits by itself must not carry a
    slowness warning."""
    from app.services import model_registry, serve_manager
    from app.services.model_adapters import get_adapter

    monkeypatch.setattr(
        "app.services.trainer_metrics.gpu_snapshot",
        lambda: [{"memory_total": 8188, "memory_used": 4986}],
    )
    gib = 1024 ** 3

    heavy = model_registry.vram_warning(get_adapter("deepseek-ocr"), int(6.32 * gib))
    assert heavy and "RAM" in heavy
    assert "non parte" not in heavy  # with the offload it does start
    assert serve_manager.cpu_offload_gib(int(6.32 * gib)) > 0

    light = model_registry.vram_warning(get_adapter("monkeyocrv2-parsing"), int(1.92 * gib))
    assert light is None
    assert serve_manager.cpu_offload_gib(int(1.92 * gib)) == 0


def test_the_warning_ignores_memory_held_by_the_model_being_replaced(monkeypatch):
    """Starting a model stops the one in service: measuring the free memory now would say "it
    does not fit" for a model that would fit perfectly well on its own."""
    from app.services import model_registry
    from app.services.model_adapters import get_adapter

    monkeypatch.setattr(
        "app.services.trainer_metrics.gpu_snapshot",
        lambda: [{"memory_total": 8188, "memory_used": 7000}],
    )
    assert model_registry.vram_warning(get_adapter("mineru2.5"), int(2.17 * 1024 ** 3)) is None
