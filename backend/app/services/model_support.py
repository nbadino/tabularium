"""Where each built-in model runs and whether it can be fine-tuned, as the user reads it.

One derivation from the registries for every view that shows it: the tables generated in the
docs (`scripts/surfaces.py`) and the About page (`GET /api/models/support`). Values are codes;
each view words them. `unavailable` is a declared value, never a missing key (AGENTS.md R5).
"""

from __future__ import annotations

from . import custom_models, model_adapters, serve_recipes, train_recipes

UNAVAILABLE = "unavailable"
HOSTED = "hosted"
_TRAINING = ("verified", "experimental", "planned")


def _support(item: dict) -> dict:
    adapter_id = item["adapter_id"]
    runtimes = set(item["local_runtimes"])
    serve = serve_recipes.RECIPES.get(adapter_id)
    train = train_recipes.TRAIN_RECIPES.get(adapter_id)
    if serve is None and not runtimes:
        nvidia = apple = rented = HOSTED
    elif "onnxruntime" in runtimes:
        nvidia = apple = "onnxruntime"
        rented = "rented" if serve is not None and not serve.local_only else UNAVAILABLE
    else:
        backend = "sglang" if item["serve_backend"] == "sglang" else "vllm"
        nvidia = backend if "vllm" in runtimes else UNAVAILABLE
        apple = "mlx" if "mlx-vlm" in runtimes else UNAVAILABLE
        rented = "rented" if serve is not None and not serve.local_only else UNAVAILABLE
    return {
        "adapter_id": adapter_id,
        "display_name": item["display_name"],
        "nvidia": nvidia,
        "apple": apple,
        "rented": rented,
        "training": train.maturity if train and train.maturity in _TRAINING else UNAVAILABLE,
    }


def support_rows() -> list[dict]:
    """One row per built-in model, by name. Models a user registered are not part of the claim."""
    custom = {row["id"] for row in custom_models.list_all()}
    items = [i for i in model_adapters.list_adapters() if i["adapter_id"] not in custom]
    return [_support(i) for i in sorted(items, key=lambda x: x["display_name"].lower())]
