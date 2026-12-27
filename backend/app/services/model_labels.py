"""Native model vocabulary, seen from the canonical one.

The fine-tuning pipeline speaks one language: the canonical names in `labeling.py`.
Every model emits its own names (PP-DocLayout `number`, MinerU `doc_title`, ...), and
the translation is a property of the model, so the map lives in the model's spec
(`app/models/<id>.py`). This module is the derived view: the names the adapters import,
the union used to answer "which models already emit this class", and the bridge.

Why it matters for annotators: "already known" is not a property of a class, it is a
property of the pair **class + model**. The UI computes the badge against the active
model of the project.
"""

from __future__ import annotations

import re

from .. import models as model_specs

# Re-exported: `model_adapters` reads these maps while parsing vendor output. The
# data itself is in the specs, which is why nothing here has to be kept in step.
from ..models.deepseek_ocr import DEEPSEEK_LABELS as DEEPSEEK_LABELS
from ..models.glm_ocr import GLM_LABELS as GLM_LABELS
from ..models.llamaindex_ocria import LLAMAINDEX_LABELS as LLAMAINDEX_LABELS
from ..models.mineru2_5 import (
    MINERU_LAYOUT_LABELS as MINERU_LAYOUT_LABELS,
)
from ..models.mineru2_5 import (
    MINERU_NATIVE_LABELS as MINERU_NATIVE_LABELS,
)
from ..models.paddleocr_vl import PADDLE_LABELS as PADDLE_LABELS
from ..models.qwen3_vl_8b import QWEN3_LABELS as QWEN3_LABELS
from ..models.surya_ocr import SURYA_LABELS as SURYA_LABELS
from ..models.teleocr import TELEOCR_LABELS as TELEOCR_LABELS
from ..models.unlimited_ocr2 import UNLIMITED2_LABELS as UNLIMITED2_LABELS
from .labeling import PUBLIC_LABELS

LIGHTON_LABELS: dict[str, str] = model_specs.spec_for("lightonocr-3").value("labels")

# Union per adapter: only the derived view, used to compute the known classes.
NATIVE_LABELS: dict[str, dict[str, str]] = {
    adapter_id: spec.value("labels")
    for adapter_id, spec in model_specs.SPECS.items()
    if spec.value("labels")
}

# Canonical classes an adapter can emit without going through a native map (structural rules,
# HTML tags, a prompt that already lists the canonical ones).
EXTRA_CANONICAL: dict[str, frozenset[str]] = {
    "qwen3-vl-8b": frozenset({"Title", "List-item"}),
}

# Adapters that emit the public parsing classes **directly**: their native language matches the
# official taxonomy. Derived from the specs, where `labels=NotApplicable(reason)` is the
# explicit declaration.
DIRECT_CANONICAL: frozenset[str] = frozenset(model_specs.not_applicable_reasons("labels"))


def known_canonical(adapter_id: str) -> frozenset[str]:
    """Canonical classes the model `adapter_id` emits natively.

    Empty = the model has no declared vocabulary mapped to the canonical one (or emits markers
    of its own): every class is to be learned.
    """
    if adapter_id in DIRECT_CANONICAL:
        # A prompt that enumerates its classes bounds what the model can emit.
        from .model_adapters import get_adapter  # noqa: PLC0415 - model_adapters imports this module

        try:
            offered = getattr(get_adapter(adapter_id), "prompt_labels", None)
        except ValueError:
            offered = None
        return (
            frozenset(PUBLIC_LABELS) & frozenset(offered) if offered else frozenset(PUBLIC_LABELS)
        )
    mapped = NATIVE_LABELS.get(adapter_id)
    values = set(mapped.values()) if mapped else set()
    values |= EXTRA_CANONICAL.get(adapter_id, frozenset())
    return frozenset(values)


def known_models_for(name: str) -> list[str]:
    """Adapters (ids) that already emit the canonical class `name`."""
    # Deferred import: model_adapters imports this module for the maps.
    from .model_adapters import list_adapters  # noqa: PLC0415

    return sorted(
        cap["adapter_id"] for cap in list_adapters() if name in known_canonical(cap["adapter_id"])
    )


# --- native → canonical resolution (the "bridge") -----------------------------

_SEP_RE = re.compile(r"[\s_\-]+")


def normalize_label(name: object) -> str:
    """Lower case, separators (`space`, `_`, `-`) unified to a single space.

    `Table_document`, `table-document` and `Table Document` become the same key: the bridge does
    not depend on the model's spelling.
    """
    return _SEP_RE.sub(" ", str(name or "").strip().lower()).strip()


def resolve_native_label(
    native: object,
    schema_labels: list,
    adapter_id: str | None = None,
) -> str | None:
    """Translate a model's native label into one of the project's classes.

    Order of resolution, from the most specific to the most generic:
    1. **exact canonical name** (models that already speak the canonical one, e.g. MonkeyOCRv2);
    2. **the adapter's native map** (the model's semantics: wins over the generic);
    3. **project/class aliases** (declared synonyms, for custom classes too).

    Returns `None` when there is no match **or** when the resolved class is not in the project:
    a token outside the taxonomy must not enter the dataset in silence. The caller decides the
    fallback and declares it.
    """
    key = normalize_label(native)
    if not key:
        return None

    canonical: dict[str, str] = {}
    for label in schema_labels:
        canonical[normalize_label(label.name)] = label.name
    if key in canonical:
        return canonical[key]

    valid = set(canonical.values())
    mapped = NATIVE_LABELS.get(adapter_id or "", {})
    for native_key, target in mapped.items():
        if normalize_label(native_key) == key and target in valid:
            return target

    for label in schema_labels:
        for alias in getattr(label, "aliases", None) or []:
            if normalize_label(alias) == key:
                return label.name

    return None
