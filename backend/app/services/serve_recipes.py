"""Official serving recipes, one per model in the registry.

Every model wants *its own* framework and *its own* flags: they are what determines the
accuracy, not only the speed — the n-gram logits processor of DeepSeek/Unlimited, dots.mocr's
`--chat-template-content-format string`, PaddleOCR-VL's disabled prefix caching, GLM-OCR's MTP
speculative decoding. Serving a model with another's flags produces plausible and wrong output,
which is the worst way to be wrong.

Here appear the flags prescribed or documented by the model's upstream source. Application
limits on batch/VRAM the producer does not document stay empty and can be set per model in
Settings. The Modal templates share the recipe's flags; a test verifies that they support them.
"""

from __future__ import annotations

import math

from .. import models as model_specs
from ..models.types import ServeRecipe  # noqa: F401  (re-exported for call sites)

# One recipe per model, declared in the model's own spec (`app/models/<id>.py`).
# This is the derived view the rest of the application imports.
RECIPES: dict[str, ServeRecipe] = model_specs.declared_values("serve")


def recipe_for(adapter_id: str) -> ServeRecipe:
    recipe = RECIPES.get(str(adapter_id or "").strip())
    if recipe is None:
        raise ValueError(f"no serving recipe for the model '{adapter_id}'")
    return recipe


def resource_budget(recipe: ServeRecipe) -> dict[str, int]:
    """Conservative preflight estimates derived from the selected checkpoint.

    These are guardrails, not upstream model requirements: the app's model
    registry supplies the approximate weight size, while the runtime category
    supplies a conservative application-side allowance. Temporary wheel
    extraction and headroom are included so setup can refuse before it fills
    the disk.
    """
    from .model_adapters import get_adapter

    size_gb = get_adapter(recipe.adapter_id).capabilities.approx_size_gb
    if size_gb is None or size_gb <= 0:
        raise ValueError(f"model size not declared for {recipe.adapter_id}")
    runtime_disk_gb = 8 if recipe.runtime == "docker" else 16
    # When the exact framework environment already exists, setup only needs
    # headroom for model weights and their temporary download/extraction. Keep
    # the fresh-install budget conservative; the remote setup script chooses
    # this lower budget only after verifying the recipe venv is executable.
    reuse_runtime_disk_gb = math.ceil(size_gb * 1.5 + 2)
    return {
        "min_free_disk_gb": math.ceil(runtime_disk_gb + size_gb * 1.5 + 2),
        "min_free_disk_gb_reuse": reuse_runtime_disk_gb,
        # A complete checkpoint and an installed compatible runtime need only
        # operational headroom for logs, manifests and small metadata writes.
        "min_free_disk_gb_cached": 4,
        # Leave six GB over approximate weight size for CUDA context, kernels,
        # and a modest KV cache. GPU total and live free memory are both
        # checked separately by the remote setup script.
        "min_free_vram_gb": max(8, math.ceil(size_gb + 6)),
        # Host RAM backs tokenizer workers, weight staging and multimodal
        # preprocessing in addition to the GPU-resident model.
        "min_free_ram_gb": max(8, math.ceil(size_gb * 1.25 + 6)),
        "min_compute_capability": recipe.min_compute_capability,
        "min_cuda_driver": recipe.min_cuda_driver,
    }


def serve_argv(
    recipe: ServeRecipe,
    *,
    model_path: str,
    port: int,
    host: str = "0.0.0.0",
    api_key: str = "",
    lora_path: str = "",
    lora_name: str = "",
    served_model_name: str | None = None,
    draft_model_path: str = "",
    settings: dict | None = None,
) -> list[str]:
    """Complete serving command, recipe plus infrastructure.

    `api_key` appears only for SGLang. vLLM and the Indra gateway read it from the environment
    (`setup_cloud_vllm.sh` exports it): out of `ps` and the logs, whatever its first character.
    """
    if recipe.runtime == "teleocr-native":
        # The producer's pipeline owns the full document workflow in its
        # sidecar and constructs AsyncLLM directly.
        return []
    if recipe.runtime == "indra-native":
        return indra_gateway_argv(
            recipe,
            model_path=model_path,
            port=port,
            host=host,
            lora_path=lora_path,
            draft_model_path=draft_model_path,
            served_model_name=served_model_name,
            settings=settings,
        )
    if recipe.runtime == "monkeyocr":
        argv = ["serve.py", "--model-path", model_path]
    elif recipe.runtime == "sglang":
        if lora_path.strip() or draft_model_path.strip():
            raise ValueError(
                f"'{recipe.adapter_id}' is served by SGLang: the recipe provides neither LoRA nor draft"
            )
        argv = ["-m", "sglang.launch_server", "--model-path", model_path]
    else:
        # The "docker" runtime uses the vLLM CLI too: the difference is that the server is
        # already in the image instead of being installed with pip.
        argv = ["-m", "vllm.entrypoints.cli.main", "serve", model_path]
    argv += ["--host", host, "--port", str(int(port))]
    argv += list(recipe.serve_args)
    argv = apply_serving_overrides(argv, (settings or {}).get("serving") or {})
    workflow = (settings or {}).get("workflow") or {}
    use_dflash = bool(draft_model_path.strip() and workflow.get("dflash_enabled", True))
    if use_dflash:
        if recipe.adapter_id != "monkeyocrv2-parsing" or recipe.runtime != "monkeyocr":
            raise ValueError("the DFlash draft is available only for MonkeyOCRv2-Parsing")
        if lora_path.strip():
            raise ValueError("DFlash is not enabled for LoRA checkpoints")
        argv += ["-d", draft_model_path.strip()]
    workflow_overrides = (
        workflow
        if use_dflash
        else {
            key: value for key, value in workflow.items() if key != "dflash_num_speculative_tokens"
        }
    )
    argv = apply_workflow_overrides(recipe.adapter_id, argv, workflow_overrides)
    if lora_path.strip():
        argv += [
            "--enable-lora",
            "--lora-modules",
            f"{lora_name.strip() or recipe.served_model_name}={lora_path.strip()}",
        ]
    argv += ["--served-model-name", served_model_name or recipe.served_model_name]
    if api_key.strip() and recipe.runtime == "sglang":
        # One token: a key that starts with a dash would read as another option.
        argv.append(f"--api-key={api_key.strip()}")
    return argv


def indra_gateway_argv(
    recipe: ServeRecipe,
    *,
    model_path: str,
    port: int,
    host: str,
    lora_path: str = "",
    draft_model_path: str = "",
    served_model_name: str | None = None,
    settings: dict | None = None,
) -> list[str]:
    """Indra OCR's gateway: the script name first, as `serve.py` is for MonkeyOCRv2.

    Whoever launches it puts the interpreter and the script's path in front: the
    local runtime (`IndraOcrAdapter.serve_command`) and the Vast setup script, which
    writes the gateway into the instance's environment.
    """
    from ..models.indra_ocr import GATEWAY_SCRIPT

    if lora_path.strip() or draft_model_path.strip():
        raise ValueError(
            f"'{recipe.adapter_id}' has neither LoRA checkpoints nor a draft: it is an ONNX pipeline"
        )
    argv = [GATEWAY_SCRIPT, "--model-dir", model_path, "--host", host, "--port", str(int(port))]
    argv += list(recipe.serve_args)
    argv = apply_workflow_overrides(recipe.adapter_id, argv, (settings or {}).get("workflow") or {})
    argv += ["--served-model-name", served_model_name or recipe.served_model_name]
    return argv


def apply_serving_overrides(argv: list[str], serving: dict) -> list[str]:
    """Apply user overrides to the recipe argv without changing other flags."""
    argv = list(argv)
    flag_for = {
        "dtype": "--dtype",
        "gpu_memory_utilization": "--gpu-memory-utilization",
        "max_model_len": "--max-model-len",
        "max_num_seqs": "--max-num-seqs",
        "max_num_batched_tokens": "--max-num-batched-tokens",
    }
    for key, flag in flag_for.items():
        value = serving.get(key)
        if value is None:
            continue
        if flag in argv:
            argv[argv.index(flag) + 1] = str(value)
        else:
            argv += [flag, str(value)]
    return argv


# The models served by `indra_native_gateway.py`: their workflow fields are its flags.
INDRA_GATEWAY_MODELS = (
    model_specs.indra_ocr.ADAPTER_ID,
    model_specs.indra_lloyds.ADAPTER_ID,
    model_specs.ocria_nano.ADAPTER_ID,
)


def apply_workflow_overrides(adapter_id: str, argv: list[str], workflow: dict) -> list[str]:
    """Apply only model-specific performance controls to the vendor command."""
    argv = list(argv)
    if (
        adapter_id == "monkeyocrv2-parsing"
        and workflow.get("dflash_num_speculative_tokens") is not None
    ):
        flag = "--dflash-num-speculative-tokens"
        value = str(int(workflow["dflash_num_speculative_tokens"]))
        if flag in argv:
            argv[argv.index(flag) + 1] = value
        else:
            argv += [flag, value]
    if adapter_id in INDRA_GATEWAY_MODELS:
        # The gateway's flags (`indra_native_gateway.py`); a value left to the default
        # is not written, so the gateway's default (Indra's own) applies.
        for key in ("device", "threads", "workers"):
            if workflow.get(key) is None:
                continue
            flag, value = f"--{key}", str(workflow[key])
            if flag in argv:
                argv[argv.index(flag) + 1] = value
            else:
                argv += [flag, value]
        if workflow.get("math") is not None:
            argv = [arg for arg in argv if arg not in ("--math", "--no-math")]
            argv.append("--math" if workflow["math"] else "--no-math")
    if adapter_id == "glm-ocr" and workflow.get("speculative_tokens") is not None:
        import json

        flag = "--speculative-config"
        config = {"method": "mtp", "num_speculative_tokens": int(workflow["speculative_tokens"])}
        encoded = json.dumps(config, separators=(",", ":"))
        if flag in argv:
            argv[argv.index(flag) + 1] = encoded
        else:
            argv += [flag, encoded]
    return argv


def remote_models() -> list[dict[str, object]]:
    """List for the UI: what can be served on a rented GPU and what cannot."""
    return [
        {
            "adapter_id": recipe.adapter_id,
            "hf_repo": recipe.hf_repo,
            "served_model_name": recipe.served_model_name,
            "runtime": recipe.runtime,
            "supported": True,
            "needs_own_image": recipe.needs_own_image,
            "docker_image": recipe.docker_image,
            "native_remote_port": recipe.native_remote_port,
            "gpu_helps": recipe.gpu_helps,
            **resource_budget(recipe),
        }
        for recipe in RECIPES.values()
        if not recipe.local_only
    ]
