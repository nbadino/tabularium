"""Estimate of the VRAM a training configuration requires.

The preflight checked the GPU in absolute terms — "less than 2 GB free: error, less than 6 GB:
warning" — without ever relating the *configuration* to the card. On an idle 8 GB 4060 that
check always passes, and then `swift sft` goes OOM after downloading the weights and building
the dataset: the mistake costs half an hour, not a second.

## Where the number comes from

With `train_type lora` and `gradient_checkpointing True` — that is, the official path — the four
terms that matter are listed below and they are **not** the ones you expect:

| Term | Formula | At 16384 tokens, batch 1 |
|---|---|---|
| **Logits** | `B × S × vocab × 2` | **4.6 GiB** |
| Weights | from disk, bf16 | 2.0 GiB |
| Saved activations | `L × B × S × H × 2` | 0.9 GiB |
| Recomputing one layer | `B × S × (H + 3·I) × 2` | 0.3 GiB |
| LoRA + Adam | depends on `r`, fp32 | ~0.1 GiB |

The dominant term is the **vocabulary**: `MonkeyOCRv2-B-Parsing` has `vocab_size` 151936 and
`hidden_size` 1024, so the logit matrix is 148 times wider than the hidden state. That is why
the intuition "it is a 0.7B model, it fits easily" is wrong: the *weights* fit easily, not the
output head at full length.

Practical consequence on the official preset (`batch_size 4`, `max_length 16384`): the logits
alone ask for 18 GiB. It is not a configuration an 8 GB card can run, and no trick downstream
saves it.

## What this estimate is not

A prediction. It is a **reasonable lower bound**: it ignores the allocator's fragmentation,
DeepSpeed's buffers, the peak of the cross-entropy in fp32 (which on some versions doubles the
logits term) and the CUDA context. It serves to say "this configuration does not fit" with
confidence, not "this one fits" with confidence: so the preflight uses it to block, and leaves a
margin before declaring that it is fine.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

MIB = 1024 * 1024

# Geometry of `zenosai/MonkeyOCRv2-B-Parsing`, read from the official checkout when present;
# these values are the fallback when it is not configured.
_DEFAULT_ARCH = {
    "hidden_size": 1024,
    "intermediate_size": 3072,
    "num_hidden_layers": 28,
    "vocab_size": 151936,
    "weights_mib": 2048,
}

# Margin above the estimate before declaring that a configuration fits: the estimate is a lower
# bound, not a prediction.
_HEADROOM = 1.25
# Fragmentation and CUDA context: they enter no formula but they exist.
_OVERHEAD_MIB = 640


@dataclass
class VramEstimate:
    """Estimate in MiB, broken down into the terms that make it up."""

    total_mib: int
    terms: dict[str, int]
    assumptions: dict[str, Any]

    def to_dict(self) -> dict[str, Any]:
        return {
            "total_mib": self.total_mib,
            "terms": self.terms,
            "assumptions": self.assumptions,
        }


def _architecture(model_path: str | None, known: dict[str, Any] | None = None) -> dict[str, Any]:
    """The model's geometry: local `config.json`, then the recipe, then the default.

    The recipe (`train_recipes.TrainRecipe.architecture`) is as authoritative as the disk: when
    the checkpoint has not been downloaded yet, the geometry declared there is used, instead of
    estimating a different model (before, MonkeyOCRv2's was always used, even for the 8B
    Qwen3-VL).
    """
    arch = dict(known or _DEFAULT_ARCH)
    if not model_path:
        return arch
    config_file = Path(model_path) / "config.json"
    if not config_file.is_file():
        return arch
    try:
        config = json.loads(config_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return arch
    for key in ("hidden_size", "intermediate_size", "num_hidden_layers", "vocab_size"):
        value = config.get(key)
        if isinstance(value, int) and value > 0:
            arch[key] = value
    # The real weight on disk is more honest than any parameter count.
    total = sum(f.stat().st_size for f in Path(model_path).glob("*.safetensors") if f.is_file())
    if total > 0:
        arch["weights_mib"] = int(total / MIB)
    return arch


def estimate(
    cfg: dict[str, Any],
    *,
    model_path: str | None = None,
    architecture: dict[str, Any] | None = None,
) -> VramEstimate:
    """VRAM required, in MiB, for the configuration `cfg` on **one** GPU."""
    arch = _architecture(model_path, architecture)
    hidden = int(arch["hidden_size"])
    inter = int(arch["intermediate_size"])
    layers = int(arch["num_hidden_layers"])
    vocab = int(arch["vocab_size"])

    batch = max(1, int(cfg.get("batch_size", 1) or 1))
    length = max(1, int(cfg.get("max_length", 16384) or 16384))
    lora = str(cfg.get("train_type", "lora")).lower() == "lora"
    tokens = batch * length

    # bf16 everywhere: it is `torch_dtype bfloat16` of the official hyperparameters.
    logits = tokens * vocab * 2 // MIB
    weights = int(arch["weights_mib"])
    # With gradient checkpointing the input of every layer is kept.
    saved = layers * tokens * hidden * 2 // MIB
    # And one layer at a time is recomputed: attention plus MLP.
    recompute = tokens * (hidden + 3 * inter) * 2 // MIB

    if lora:
        # Gradients and Adam states only on the adapters: negligible next to the rest, but they
        # must be counted because they are in fp32.
        rank = max(1, int(cfg.get("lora_rank", 8) or 8))
        adapters = layers * rank * (4 * hidden + 4 * inter)
        optimiser = adapters * 16 // MIB
    else:
        # Full-SFT: bf16 gradients plus fp32 Adam states on *all* the weights. It is why this is
        # not a path on an 8 GB card.
        params = weights * MIB // 2
        optimiser = params * 14 // MIB

    terms = {
        "logits": logits,
        "weights": weights,
        "activations_saved": saved,
        "activation_recompute": recompute,
        "optimizer": optimiser,
        "overhead": _OVERHEAD_MIB,
    }
    return VramEstimate(
        total_mib=sum(terms.values()),
        terms=terms,
        assumptions={
            "dtype": "bfloat16",
            "gradient_checkpointing": True,
            "train_type": "lora" if lora else "full",
            "tokens_per_step": tokens,
            **{k: arch[k] for k in ("hidden_size", "vocab_size", "num_hidden_layers")},
        },
    )


def largest_fitting_length(
    cfg: dict[str, Any],
    free_mib: int,
    *,
    model_path: str | None = None,
    architecture: dict[str, Any] | None = None,
) -> int:
    """The largest `max_length` that fits in `free_mib` at batch 1.

    It lets the preflight say *what to do*, not only that it does not fit. It bisects on the
    same estimate, so the advice cannot contradict it.
    """
    probe = dict(cfg)
    probe["batch_size"] = 1
    low, high = 256, max(512, int(cfg.get("max_length", 16384) or 16384))
    probe["max_length"] = low
    if (
        estimate(probe, model_path=model_path, architecture=architecture).total_mib * _HEADROOM
        > free_mib
    ):
        return 0
    while low < high:
        middle = (low + high + 256) // 2
        probe["max_length"] = middle
        if (
            estimate(probe, model_path=model_path, architecture=architecture).total_mib * _HEADROOM
            <= free_mib
        ):
            low = middle
        else:
            high = middle - 256
    return (low // 256) * 256


def fits(estimate_mib: int, free_mib: int) -> bool:
    """True when the estimate fits in `free_mib` with the safety margin."""
    return estimate_mib * _HEADROOM <= free_mib
