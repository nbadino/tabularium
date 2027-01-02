"""Inference client through vLLM (OpenAI-compatible endpoint).

Used by evaluation (M6) and playground: full layout, text recognition, table recognition (OTSL).
The bboxes the model emits are on the 0-1000 scale.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import re
import threading
import time
import uuid
from collections import Counter
from collections.abc import Callable, Iterable, Mapping
from typing import Any
from urllib.parse import urljoin, urlsplit

import requests
from PIL import Image

from .. import config
from ..adapters import inference_config as configstore
from ..domain import inference as protocol
from ..domain import otsl, table_headers
from ..domain.inference import (
    LLAMAINDEX_BASE_URL,  # noqa: F401  (re-export)
    LLAMAINDEX_EU_BASE_URL,  # noqa: F401  (re-export)
)
from ..domain.inference import OuterListScanner as _OuterListScanner
from ..domain.inference import llamaindex_base_url as _llamaindex_base_url
from ..domain.inference import llamaindex_pages as _llamaindex_pages
from ..domain.inference import llamaindex_versions as _llamaindex_versions
from ..domain.inference import tolerant_items as _tolerant_items
from ..models import monkeyocrv2 as reference
from ..models.types import CANONICAL_END2END_PROMPT, CANONICAL_TRAIN_PROMPTS
from . import paddle_official
from .model_adapters import ModelAdapter, MonkeyOCRv2ParsingAdapter, get_adapter
from .url_security import is_loopback_url, safe_request

# Fallbacks used only when the active adapter does not implement the task yet (`prompt_for`
# raises `NotImplementedError` or returns `None`): they keep MonkeyOCRv2's historical behaviour
# even when `VllmClient` is built without an explicit adapter (backward compatibility of
# existing callers, e.g. tests that instantiate `VllmClient(url=..., api_key=...)`).
LAYOUT_PROMPT = CANONICAL_TRAIN_PROMPTS["layout"]
TEXT_PROMPT = CANONICAL_TRAIN_PROMPTS["text_rec"]
TABLE_PROMPT = CANONICAL_TRAIN_PROMPTS["table"]
END2END_PROMPT = CANONICAL_END2END_PROMPT

# Values allowed by `compute_profiles.provider` (CHECK in `db.py`): an external provider outside
# the list — the OpenCode gateway of closed models — is recorded as "custom".
_PROFILE_PROVIDERS = frozenset({"local", "ssh", "vast", "runpod", "modal", "custom", "llamaindex"})

# LlamaCloud host that accepted a key the default (US) host rejected, by key digest:
# one probe per key and process, then every page goes straight to the right region.
_LLAMAINDEX_REGION: dict[str, str] = {}


def accumulate_stream_logprobs(
    event: Mapping[str, Any] | None,
    target_list: list[dict[str, Any]],
) -> None:
    """Append OpenAI/vLLM ``choices[0].logprobs.content`` entries onto ``target_list``."""
    if not isinstance(event, Mapping):
        return
    choices = event.get("choices")
    if not isinstance(choices, list) or not choices:
        return
    choice = choices[0]
    if not isinstance(choice, Mapping):
        return
    logprobs = choice.get("logprobs")
    if not isinstance(logprobs, Mapping):
        return
    content = logprobs.get("content")
    if not isinstance(content, list):
        return
    for entry in content:
        if isinstance(entry, dict):
            target_list.append(entry)


def extract_openai_logprobs(payload: Mapping[str, Any] | None) -> dict[str, Any] | None:
    """Extract and summarize ``choices[0].logprobs.content`` from an OpenAI-style response."""
    entries: list[dict[str, Any]] = []
    accumulate_stream_logprobs(payload, entries)
    return protocol.summarize_openai_logprobs(entries)


CONNECT_TIMEOUT_S = 10
# urllib3 sends the request body under the *connect* timeout: over an SSH tunnel 10 s
# without progress cut a 26 MB document request on a real A40 run.
DOCUMENT_UPLOAD_STALL_S = 120


class OutputTruncated(RuntimeError):
    """The generation ran out of tokens before closing the output."""


def _page_data_uri(image: Image.Image, max_pixels: int | None) -> str:
    """A page as the model card sends it: the original file when it can go as it
    is (the vendor's `encode_image` reads the file and labels it by extension),
    otherwise a lossless PNG, as the single-page path does. Never a lossy
    re-encode of a scan."""
    source = getattr(image, "filename", "") or ""
    fits = max_pixels is None or image.width * image.height <= max_pixels
    if fits and source and image.format in ("PNG", "JPEG") and os.path.isfile(source):
        with open(source, "rb") as handle:
            data = handle.read()
        mime = "image/png" if image.format == "PNG" else "image/jpeg"
        return f"data:{mime};base64," + base64.b64encode(data).decode("ascii")
    prepared = _fit_pixels(image, max_pixels=max_pixels)
    if prepared.mode not in ("RGB", "L"):
        prepared = prepared.convert("RGB")
    buf = io.BytesIO()
    prepared.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


class UploadFailed(RuntimeError):
    """A multi-page request broke before the model wrote anything (the connection
    dropped while the pages were being sent): a smaller request may get through."""


class PromptTooLong(RuntimeError):
    """The server refused a request that does not fit its context; it reported
    how many tokens the input takes (SGLang's message, as `infer.py` reads it)."""

    def __init__(self, prompt_tokens: int, message: str) -> None:
        super().__init__(message)
        self.prompt_tokens = prompt_tokens


# Unlimited-OCR 2 `infer.py`, `RE_SGLANG_COUNTS`: the refusal names the input size.
_SGLANG_COUNTS_RE = re.compile(
    r"total of\s+(\d+)\s+tokens:\s*(\d+)\s+tokens from the input messages"
    r"\s*and\s*(\d+)\s+tokens for the completion",
    re.I,
)


# Floor for `generationConfig.maxOutputTokens` on Gemini 4 (thinking + output).
GEMINI_MIN_OUTPUT_TOKENS = 32_768
# Modal: a request over 150 s becomes a 303 chain (browsers follow 20 hops, ~50 min).
MODAL_MAX_REDIRECTS = 20
# Read timeout for Gemini 4 (Google: "at least 15 minutes").
GEMINI_MIN_TIMEOUT_S = 900


def _prompt_for(adapter: ModelAdapter, task: str, label: str | None, fallback: str) -> str:
    """`adapter.prompt_for`, falling back to the historical constant ONLY when the adapter
    itself chooses not to prompt for that task+label (returns `None`: see
    `MonkeyOCRv2ParsingAdapter.prompt_for` for `label` "Column"/"Picture" — a deliberate
    default, not a gap).

    `NotImplementedError` (an adapter that cannot do the task at all, e.g.
    `PaddleOcrVlAdapter` for "layout") does **not** fall back to MonkeyOCRv2's prompt any
    more: before it did, and sent the wrong prompt to a model that does not understand it —
    silent degradation, not an error. `layout()`/`recognize()`/`table_grid()` do not
    intercept it: it climbs to `model_prelabel_pages` (prefill.py) and to the two endpoints
    in blocks.py/evaluate.py, which already catch `RuntimeError` (`NotImplementedError` is a
    subclass) around these calls and show it as a page/request error, not a crash.
    """
    return adapter.prompt_for(task, label) or fallback


def _with_table_hint(adapter: ModelAdapter, prompt: str, hint: str | None) -> str:
    """Append the table schema hint to the prompt, only where the adapter accepts it.

    The hint is free text written by the project (e.g. "Year and Tons are merged on a row
    above"). It is added **after** the official prompt, separated by an empty line, so the model
    first sees the checkpoint's canonical instruction. Adapters with a protocol token or a
    native pipeline declare `accepts_prompt_hint=False` and stay unchanged: there the text would
    be out of distribution or would break the mode (see `ModelCapabilities`).
    """
    text = (hint or "").strip()
    if not text or not getattr(adapter.capabilities, "accepts_prompt_hint", False):
        return prompt
    return f"{prompt}\n\n{text}"


# Semantics identical to `load_image` of `parsing/core_runner.py` (official repo):
#   - `min_pixels` ENLARGES small images, it does not shrink them. The official pipeline passes
#     1003520 to the layout call, as a *minimum*.
#   - the upper cap is the env var `MOCR2_MAX_PIXELS`, which `parse.py` always sets from its
#     `--max-pixels` (default 1003520) and which holds for ALL the calls. Here it is
#     `config.VLLM_MAX_PIXELS` / `TABULARIUM_VLLM_MAX_PIXELS`, with the same default; the "max
#     pixels" field in Settings overrides it.
# With both at 1003520 the page reaches the layout at exactly 1 MP, which is the official
# checkpoint's working point.
# Do not confuse this with `max_pixels 1003520` of the *training* hyperparameters
# (docs/spec/10-official-conventions.md): they are two different things even if the value is the
# same.
LAYOUT_MIN_PIXELS = reference.PARSE_MAX_PIXELS

# Safety net for the layout only, used when the global cap is explicitly disabled
# (`TABULARIUM_VLLM_MAX_PIXELS=0`): an archival Historic Shipping Index scan is 11.3 MP and at
# that size the layout collapses. Measured on page `A` of the sample, everything else being
# equal:
#
#     11.3 MP → 2 overlapping, useless blocks
#      6.0 MP → 16 blocks, fragmented
#      4.0 MP → 137 blocks, exploded to cell level
#      2.0 MP → 5 blocks: Title, number, date, body
#      1.0 MP → 4 blocks, correct but less granular   ← official default
#
# The default stays the repo's (1 MP, see `config.VLLM_MAX_PIXELS`): the extra granularity at 2
# MP was a measured deviation of ours, not the checkpoint's protocol. Whoever wants it back sets
# 2000000 as max pixels.
LAYOUT_MAX_PIXELS = 2_000_000

# Rows per band in table recognition. Measured on LSI_17186_015, a table of 78 geometric rows:
# with bands of 15 rows the model returns 76 of them on 8 stable columns, with bands of 25 it
# returns 59. Shorter bands cost more calls but do not lose rows.
DEFAULT_ROWS_PER_BAND = 15

# Output budget for recognising a table, the same for the whole crop (`recognize`) and for the
# bands (`table_grid`).
TABLE_MAX_TOKENS = 8192

# The checkpoint supports 40,960 tokens, but on an RTX 4060 the available KV cache allows in
# practice an operating limit of 24,576 (configured in `scripts/serve_model.sh`). The previous
# 32,768 could still exceed the effective image + prompt + output context and leave orphan
# requests. 20,480 is an output cap, not the total context: the parser always refuses a
# truncated list. On the longest index page observed 16,384 are not enough.
END2END_MAX_TOKENS = 20_480


def _should_retry_repeat_output(raw: str) -> bool:
    """Detect the token loop typical of layout JSON.

    The most frequent case is a coordinate that becomes ``998, 998, ...``; we also keep a
    generic check on short n-grams so the protection is not tied to that single edge value.
    """
    text = raw or ""
    if re.search(r"(?:\b998\b\s*,\s*){4,}\b998\b", text):
        return True
    tokens = re.findall(r"[A-Za-z0-9_]+|[^\w\s]", text)
    for size in range(1, min(24, len(tokens) // 5) + 1):
        repeats = 1
        cursor = len(tokens) - size
        while cursor >= size and tokens[cursor : cursor + size] == tokens[cursor - size : cursor]:
            repeats += 1
            cursor -= size
        if repeats >= 5:
            return True
    return False


# Sentinel for `_chat(max_pixels=…)`: "not passed" → use the client's cap. `None` cannot serve,
# because it genuinely means "no cap".
_CLIENT_MAX_PIXELS = object()


def _fit_pixels(
    image: Image.Image,
    *,
    min_pixels: int | None = None,
    max_pixels: int | None = None,
) -> Image.Image:
    """Bring the image into the requested pixel range, at constant proportions.

    Faithful port of the resizing part of the official `load_image`. The proportions stay
    unchanged, so the 0–1000 bboxes the model emits still hold on the original image.
    """
    pixels = image.width * image.height
    if min_pixels and pixels < min_pixels:
        scale = (min_pixels / pixels) ** 0.5
    elif max_pixels and pixels > max_pixels:
        scale = (max_pixels / pixels) ** 0.5
    else:
        return image
    size = (max(1, int(image.width * scale)), max(1, int(image.height * scale)))
    return image.resize(size, Image.LANCZOS)


# Sentinel to tell "cap not specified by the caller" (use the config default) from "cap removed
# on purpose" (None).
_MAX_PIXELS_DEFAULT = object()

_ACTIVE_XIAOMI_PAGES_LOCK = threading.Lock()
_ACTIVE_XIAOMI_PAGES = 0


def _qwen3_smart_resize_pil(
    image: Image.Image,
    *,
    factor: int = 32,
    min_pixels: int = 65536,
    max_pixels: int = 4_194_304,
) -> Image.Image:
    """Single-step Qwen3-VL `smart_resize` (`BICUBIC`, multiple of `factor`).

    Pre-applying the exact patch-grid resize before loopback PNG transport shrinks
    15 MP scans by ~3.5x while causing `FastVisionWrapper` on the server to see
    `(h, w) == (rh, rw)` and skip any second interpolation.
    """
    import math

    w, h = image.size
    if w <= 0 or h <= 0 or max(h, w) / max(1, min(h, w)) > 200:
        return image
    h_bar = round(h / factor) * factor
    w_bar = round(w / factor) * factor
    if h_bar * w_bar > max_pixels:
        beta = math.sqrt((h * w) / max_pixels)
        h_bar = max(factor, math.floor(h / beta / factor) * factor)
        w_bar = max(factor, math.floor(w / beta / factor) * factor)
    elif h_bar * w_bar < min_pixels:
        beta = math.sqrt(min_pixels / (h * w))
        h_bar = math.ceil(h * beta / factor) * factor
        w_bar = math.ceil(w * beta / factor) * factor
    if (w_bar, h_bar) == (w, h):
        return image
    return image.resize((w_bar, h_bar), Image.Resampling.BICUBIC)


def _looks_like_borderless_table(image: Image.Image, px_bbox: list[int]) -> bool:
    """True when `px_bbox` contains a multi-column aligned table (`>= 3` columns, `>= 4` rows)."""
    from ..domain.prefill import _TABLE_MIN_COLS, _TABLE_MIN_ROWS
    from . import table_detect

    x1, y1, x2, y2 = px_bbox
    if x2 - x1 < 50 or y2 - y1 < 50:
        return False
    try:
        detection = table_detect.detect_grid(image.crop((x1, y1, x2, y2)))
    except Exception:  # noqa: BLE001
        return False
    if detection.rows < _TABLE_MIN_ROWS or detection.cols < _TABLE_MIN_COLS:
        return False
    internal = detection.column_support[1:-1]
    if not internal:
        return False
    solid = sum(1 for s in internal if s >= 0.5 * detection.rows)
    return solid >= _TABLE_MIN_COLS - 1


def _repair_xiaomi_layout_regions(layout_page: Image.Image, regions: list[dict]) -> list[dict]:
    """Recover borderless multi-column registers mislabelled `content` or split vertically.

    1. `PP-DocLayoutV3` occasionally labels borderless multi-column registers as `content`
       (or a single large `text` block): promote to `table` only when geometric column
       support confirms `>= 3` aligned columns (leaving prose and 2-column TOCs as text).
    2. When `PP-DocLayoutV3` splits one continuous borderless register across two stacked
       `table` boxes with matching horizontal span (`x_iou >= 0.80`), small vertical gap,
       and no intervening non-table block between them, coalesce them so the VLM reads
       the bottom rows together with the table's column header.
    """
    promoted: list[dict] = []
    w_img, h_img = layout_page.size
    for r in regions:
        lbl = r["label"]
        bx = list(r["bbox"])
        bw, bh = bx[2] - bx[0], bx[3] - bx[1]
        if (lbl == "content" and bw >= 400 and bh >= 150) or (
            lbl == "text" and bw >= 500 and bh >= 250
        ):
            px_box = [
                int(bx[0] / 1000 * w_img),
                int(bx[1] / 1000 * h_img),
                int(bx[2] / 1000 * w_img),
                int(bx[3] / 1000 * h_img),
            ]
            if _looks_like_borderless_table(layout_page, px_box):
                lbl = "table"
        promoted.append({"label": lbl, "bbox": bx})

    merged: list[dict] = []
    for r in promoted:
        if r["label"] == "table" and merged:
            prev_t_idx = next(
                (k for k in range(len(merged) - 1, -1, -1) if merged[k]["label"] == "table"),
                None,
            )
            if prev_t_idx is not None:
                pt = merged[prev_t_idx]["bbox"]
                cb = r["bbox"]
                ix1, ix2 = max(pt[0], cb[0]), min(pt[2], cb[2])
                ux1, ux2 = min(pt[0], cb[0]), max(pt[2], cb[2])
                x_iou = max(0, ix2 - ix1) / max(1, ux2 - ux1)
                v_gap = cb[1] - pt[3]
                intervening = any(
                    m["label"] != "table" and m["bbox"][3] > pt[3] + 5 and m["bbox"][1] < cb[1] - 5
                    for m in merged[prev_t_idx + 1 :]
                )
                if x_iou >= 0.80 and (ux2 - ux1) >= 500 and -20 <= v_gap <= 90 and not intervening:
                    cand = [ux1, min(pt[1], cb[1]), ux2, max(pt[3], cb[3])]
                    px_cand = [
                        int(cand[0] / 1000 * w_img),
                        int(cand[1] / 1000 * h_img),
                        int(cand[2] / 1000 * w_img),
                        int(cand[3] / 1000 * h_img),
                    ]
                    if _looks_like_borderless_table(layout_page, px_cand):
                        merged[prev_t_idx]["bbox"] = cand
                        continue
        merged.append(r)
    return _join_side_by_side_tables(merged)


def _covered(inner: list, outer: list) -> float:
    """Share of `inner`'s area that lies inside `outer` (boxes in 0-1000 coordinates)."""
    w = max(0, min(inner[2], outer[2]) - max(inner[0], outer[0]))
    h = max(0, min(inner[3], outer[3]) - max(inner[1], outer[1]))
    return w * h / max(1, (inner[2] - inner[0]) * (inner[3] - inner[1]))


def _join_side_by_side_tables(regions: list[dict]) -> list[dict]:
    """Rejoin a register `PP-DocLayoutV3` cut into side-by-side halves.

    On bound volumes the detector reads one borderless register as a left half (name to
    tonnage, sometimes itself in stacked pieces none half the page wide, so the stacked
    rule never fires) and a right half (From/For/Latest). Two `table` boxes are joined when
    they sit side by side (both at least 20% of the page tall, vertical overlap `>= 60%` of
    the shorter, horizontal gap within `[-80, 40]`) or one lies `>= 80%` inside the other,
    and the union holds no non-table block. A box under a fifth of the page wide touching the
    left or right edge is the facing page caught by the scan: it is never joined, and as
    `text` it does not block the join either. The geometric column check is
    not asked: both boxes are already `table` for the detector, and on a curved page the
    column edges drift so much that it rejects even a correct half. On project 4 no page
    holds two complete registers side by side, so the rule has no counter-example there.
    """

    def side_by_side(a: list, b: list) -> bool:
        left, right = (a, b) if a[0] <= b[0] else (b, a)
        overlap = min(a[3], b[3]) - max(a[1], b[1])
        shorter = min(a[3] - a[1], b[3] - b[1])
        return shorter >= 200 and -80 <= right[0] - left[2] <= 40 and overlap / shorter >= 0.6

    def edge_strip(b: list) -> bool:
        # The facing page: up to ~13% wide on project 4, while a real half is >= 40%.
        return b[2] - b[0] < 200 and (b[0] <= 20 or b[2] >= 980)

    out = [{**r, "bbox": list(r["bbox"])} for r in regions]
    joined = True
    while joined:
        joined = False
        tables = [
            k for k, r in enumerate(out) if r["label"] == "table" and not edge_strip(r["bbox"])
        ]
        for n, i in enumerate(tables):
            for j in tables[n + 1 :]:
                a, b = out[i]["bbox"], out[j]["bbox"]
                if not (side_by_side(a, b) or _covered(a, b) >= 0.8 or _covered(b, a) >= 0.8):
                    continue
                cand = [min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])]
                if any(
                    r["label"] != "table"
                    and not edge_strip(r["bbox"])
                    and _covered(r["bbox"], cand) >= 0.5
                    for r in out
                ):
                    continue
                out[i]["bbox"] = cand
                del out[j]
                joined = True
                break
            if joined:
                break
    return out


class VllmClient:
    def __init__(
        self,
        url: str | None = None,
        model: str | None = None,
        api_key: str | None = None,
        extra_headers: dict[str, str] | None = None,
        timeout: int = 180,
        max_retries: int = 2,
        adapter: ModelAdapter | None = None,
        max_pixels: int | None | object = _MAX_PIXELS_DEFAULT,
        provider: str | None = None,
        native_url: str | None = None,
    ) -> None:
        self.url = (url or config.VLLM_URL).rstrip("/")
        self.model = model or config.VLLM_MODEL
        self.api_key = api_key if api_key is not None else config.VLLM_API_KEY
        self.extra_headers = (
            extra_headers if extra_headers is not None else config.VLLM_EXTRA_HEADERS
        )
        self.timeout = timeout
        self.max_retries = max_retries
        # Provider declared by the persisted configuration: it is the truth even when the URL
        # lies (a Vast SSH tunnel listens on localhost, but the GPU is remote). None = fall back
        # to the shape of the URL alone.
        self.provider = (provider or "").strip() or None
        self.native_url = (native_url or "").rstrip("/") or None
        # Default MonkeyOCRv2: existing callers (tests included) build `VllmClient` without an
        # adapter and expect the historical behaviour.
        self.adapter: ModelAdapter = adapter or MonkeyOCRv2ParsingAdapter()
        # A model id the endpoint has since renamed or retired.
        from .opencode_gateway import current_model

        self.model = current_model(self.model, self.url)
        # Equivalent of `MOCR2_MAX_PIXELS`: it holds for every call to the model. 0 or negative
        # = no cap, like not setting the official env var.
        cap = max_pixels
        explicit_global_cap = False
        if max_pixels is _MAX_PIXELS_DEFAULT:
            # Do not apply MonkeyOCRv2's 1 MP preprocessing limit to unrelated
            # VLMs. Each recipe owns its recommendation; models without a
            # documented cap keep their original pixels for native processing.
            explicit_global_cap = "TABULARIUM_VLLM_MAX_PIXELS" in os.environ
            cap = config.VLLM_MAX_PIXELS if explicit_global_cap else None
        try:
            from . import model_settings

            settings = model_settings.get_settings(self.adapter.adapter_id)
            image_override = settings["overrides"].get("image", {})
            if "max_pixels" in image_override:
                cap = image_override["max_pixels"]
            elif max_pixels is _MAX_PIXELS_DEFAULT and not explicit_global_cap:
                recommended_cap = settings["recommended"]["image"].get("max_pixels")
                if recommended_cap is not None:
                    cap = recommended_cap
            if self.adapter.adapter_id == "qwen3-vl-8b":
                # The cookbook's `qwenvl html` preset sets min_pixels too: the
                # recommended value applies until the user overrides it.
                self.min_pixels = image_override.get(
                    "min_pixels",
                    settings["recommended"]["image"].get("min_pixels"),
                )
            else:
                self.min_pixels = None
        except (ImportError, ValueError, KeyError, TypeError):
            self.min_pixels = None
        self.max_pixels: int | None = cap if (cap or 0) > 0 else None
        self.last_trace: dict = {}
        self.last_text = ""
        self.last_logprobs_summary: dict[str, Any] | None = None
        self._next_page_prefetch: Callable[[], None] | None = None
        # Stable session id for the OpenCode gateway: its routing and prompt caching use it to
        # group the requests of the same conversation (header `x-opencode-session`, mandatory
        # there).
        self._session_id = uuid.uuid4().hex

    def _allow_local(self, url: str) -> bool:
        """Loopback is permitted only when this client was configured for a loopback target."""
        return is_loopback_url(url) and (
            is_loopback_url(self.url)
            or (bool(self.native_url) and is_loopback_url(self.native_url))
        )

    def _headers(self) -> dict[str, str]:
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        if self.extra_headers:
            headers.update(self.extra_headers)
        return headers

    def _llamaindex_headers(self) -> dict[str, str]:
        headers = {"Authorization": f"Bearer {self.api_key}"}
        if self.extra_headers:
            headers.update(self.extra_headers)
        return headers

    def _llamaindex_key_id(self) -> str:
        return hashlib.sha256((self.api_key or "").encode("utf-8")).hexdigest()

    def _llamaindex_base(self) -> str:
        """The configured host, or the region this key was found on earlier."""
        base = _llamaindex_base_url(self.url)
        if base == LLAMAINDEX_BASE_URL:
            return _LLAMAINDEX_REGION.get(self._llamaindex_key_id(), base)
        return base

    def _llamaindex_other_region(
        self,
        base: str,
        response,
        send: Callable[[str], requests.Response],
    ) -> tuple[str, requests.Response]:
        """On a 401/403 from the default host, try the key on the EU host once.

        A host the user typed is left alone. When the EU host accepts the key it is
        remembered, so the next calls skip the US host.
        """
        if response.status_code not in (401, 403) or base != LLAMAINDEX_BASE_URL:
            return base, response
        try:
            retry = send(LLAMAINDEX_EU_BASE_URL)
        except requests.RequestException:
            return base, response
        if retry.status_code in (401, 403):
            return base, response
        _LLAMAINDEX_REGION[self._llamaindex_key_id()] = LLAMAINDEX_EU_BASE_URL
        return LLAMAINDEX_EU_BASE_URL, retry

    def _llamaindex_configuration(self) -> tuple[dict, int]:
        """Fetch this model's workflow and hand it to the protocol mapping."""
        if self.adapter.adapter_id != "llamaindex-ocria-1":
            raise RuntimeError("the LlamaIndex client requires the OCRia-1 adapter")
        try:
            from . import model_settings

            workflow = model_settings.get_settings(self.adapter.adapter_id)["effective"]["workflow"]
        except (ImportError, KeyError, TypeError, ValueError) as exc:
            raise RuntimeError("OCRia-1 settings not available") from exc
        return protocol.llamaindex_configuration(workflow)

    def llamaindex_native_page(
        self,
        image: Image.Image,
        *,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
    ) -> list[dict]:
        """Upload one page, run a native LlamaParse job and poll its result.

        `on_delta` keeps the signature shared by every `*_native_page` runner;
        a LlamaParse job is polled, not streamed, so there is no output to relay.
        """
        if self.adapter.adapter_id != "llamaindex-ocria-1":
            raise RuntimeError("the native LlamaIndex parser requires the OCRia-1 adapter")
        if not self.api_key:
            raise RuntimeError("LlamaIndex API key missing: enter it in Models → OCRia-1")
        base = self._llamaindex_base()
        configuration, total_timeout = self._llamaindex_configuration()
        headers = self._llamaindex_headers()
        started = time.perf_counter()
        buffer = io.BytesIO()
        image.convert("RGB").save(buffer, format="PNG")

        def send_upload(host: str) -> requests.Response:
            return safe_request(
                "POST",
                f"{host}/api/v1/beta/files",
                allow_local=False,
                requests_module=requests,
                headers=headers,
                data={"purpose": "parse"},
                files={"file": ("page.png", buffer.getvalue(), "image/png")},
                timeout=(10, max(30, min(self.timeout, 300))),
            )

        try:
            upload = send_upload(base)
        except requests.RequestException as exc:
            raise RuntimeError(f"LlamaCloud not reachable during the upload: {exc}") from exc
        base, upload = self._llamaindex_other_region(base, upload, send_upload)
        if upload.status_code in (401, 403):
            raise RuntimeError(
                "LlamaIndex API key refused during the upload (HTTP 401/403): check that the key "
                f"belongs to the region of the endpoint {base} (US {LLAMAINDEX_BASE_URL}, EU "
                f"{LLAMAINDEX_EU_BASE_URL})"
            )
        if upload.status_code >= 400:
            raise RuntimeError(
                f"LlamaCloud upload failed (HTTP {upload.status_code}): {upload.text[:300]}"
            )
        try:
            uploaded = upload.json()
        except ValueError as exc:
            raise RuntimeError("LlamaCloud returned a non-JSON upload") from exc
        file_node = uploaded.get("file") if isinstance(uploaded, dict) else None
        file_id = (
            uploaded.get("id") or uploaded.get("file_id") if isinstance(uploaded, dict) else None
        ) or (file_node.get("id") if isinstance(file_node, dict) else None)
        if not file_id:
            raise RuntimeError("LlamaCloud did not return the id of the uploaded file")

        try:
            start = safe_request(
                "POST",
                f"{base}/api/v2/parse",
                allow_local=False,
                requests_module=requests,
                headers=self._headers(),
                json={"file_id": file_id, **configuration},
                timeout=(10, max(30, min(self.timeout, 300))),
            )
        except requests.RequestException as exc:
            raise RuntimeError(f"LlamaCloud not reachable while starting the job: {exc}") from exc
        if start.status_code in (401, 403):
            raise RuntimeError("LlamaIndex API key refused when starting the job (HTTP 401/403)")
        if start.status_code >= 400:
            raise RuntimeError(
                f"starting the LlamaCloud parse failed (HTTP {start.status_code}): {start.text[:500]}"
            )
        try:
            started_job = start.json()
        except ValueError as exc:
            raise RuntimeError("LlamaCloud returned a non-JSON job start") from exc
        job_node = started_job.get("job") if isinstance(started_job, dict) else None
        job_id = (
            started_job.get("id") or started_job.get("job_id")
            if isinstance(started_job, dict)
            else None
        ) or (job_node.get("id") if isinstance(job_node, dict) else None)
        if not job_id:
            raise RuntimeError("LlamaCloud did not return the id of the parsing job")

        deadline = time.monotonic() + total_timeout
        delay = 1.5
        while True:
            if cancel_event is not None and cancel_event.is_set():
                raise RuntimeError("parsing LlamaIndex annullato")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise RuntimeError(f"LlamaIndex job {job_id} over the limit of {total_timeout}s")
            try:
                response = safe_request(
                    "GET",
                    f"{base}/api/v2/parse/{job_id}",
                    allow_local=False,
                    requests_module=requests,
                    headers=headers,
                    params={"expand": "items,metadata,usage,job_metadata"},
                    timeout=(10, max(15, min(self.timeout, 120))),
                )
            except requests.RequestException as exc:
                raise RuntimeError(f"LlamaCloud polling interrupted: {exc}") from exc
            if response.status_code in (401, 403):
                raise RuntimeError("LlamaIndex API key refused during polling (HTTP 401/403)")
            if response.status_code >= 400:
                raise RuntimeError(
                    f"LlamaCloud polling failed (HTTP {response.status_code}): {response.text[:300]}"
                )
            try:
                payload = response.json()
            except ValueError as exc:
                raise RuntimeError("LlamaCloud returned a non-JSON polling response") from exc
            current = (
                payload.get("job")
                if isinstance(payload, dict) and isinstance(payload.get("job"), dict)
                else payload
            )
            status = str(current.get("status") or current.get("state") or "").lower()
            if status in {"completed", "success", "succeeded", "done"}:
                pages = _llamaindex_pages(payload)
                items = self.adapter.parse_native_result(
                    pages, image_width=image.width, image_height=image.height
                )
                elapsed = time.perf_counter() - started
                usage = payload.get("usage") or current.get("usage") or {}
                self.last_trace = {
                    "elapsed_s": round(elapsed, 3),
                    "job_id": str(job_id),
                    "status": status,
                    "pages": len(pages) if isinstance(pages, list) else 0,
                    "items": len(items),
                    "usage": usage,
                    "tier": configuration.get("tier"),
                    "version": configuration.get("version"),
                }
                return items
            if status in {"failed", "failure", "error", "cancelled", "canceled"}:
                reason = (
                    current.get("error_message")
                    or current.get("error")
                    or current.get("failure_reason")
                    or status
                )
                raise RuntimeError(f"LlamaIndex job {job_id} ended with state {status}: {reason}")
            time.sleep(min(delay, max(0.2, deadline - time.monotonic())))
            delay = min(5.0, delay * 1.35)

    def teleocr_native_page(
        self,
        image: Image.Image,
        *,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
    ) -> list[dict]:
        """Run the official TeleOCR page pipeline on its cloud-side gateway."""
        if self.adapter.adapter_id != "teleocr":
            raise RuntimeError("the native TeleOCR runner requires the TeleOCR adapter")
        if not self.native_url:
            raise RuntimeError(
                "official TeleOCR runner not reachable: connect the Vast tunnel of the instance "
                "prepared with the TeleOCR recipe, or its Modal endpoint"
            )
        # TeleOCR is the only pipeline that also takes the layout mode as a header:
        # Detection or Segmentation, a choice the user makes in Settings.
        layout_mode = "Detection"
        try:
            from . import model_settings

            layout_mode = str(
                model_settings.get_settings("teleocr")["effective"]
                .get("workflow", {})
                .get("layout_mode")
                or "Detection"
            )
        except (ImportError, KeyError, ValueError):
            pass
        headers = self._native_vendor_headers(
            "teleocr",
            "teleocr",
            include_max_pixels=True,
            extra_headers={"x-teleocr-layout-mode": layout_mode},
        )
        payload = self._native_parse_page(image, headers=headers, vendor="TeleOCR")
        return self.adapter.parse_native_result(payload.get("blocks"))

    def _native_vendor_headers(
        self,
        adapter_id: str,
        prefix: str,
        *,
        include_max_pixels: bool = False,
        extra_headers: dict[str, str] | None = None,
    ) -> dict[str, str]:
        """Headers the vendor pipelines read: auth, sampling, optional pixel cap.

        The pipelines are sibling processes (GLM-OCR, MinerU) that take the vendor's
        knobs as headers rather than in the body. One helper builds them, so a new
        native model does not copy the same five lines and forget one.
        """
        headers = self._headers()
        headers.pop("Content-Type", None)
        try:
            from . import model_settings

            effective = model_settings.get_settings(adapter_id)["effective"]
            generation = effective.get("generation", {})
            if generation:
                headers[f"x-{prefix}-generation"] = json.dumps(generation, separators=(",", ":"))
            if include_max_pixels:
                max_pixels = effective.get("image", {}).get("max_pixels")
                if max_pixels is not None:
                    headers[f"x-{prefix}-max-pixels"] = str(max_pixels)
        except (ImportError, KeyError, ValueError):
            pass
        if extra_headers:
            headers.update(extra_headers)
        return headers

    def _native_parse_page(
        self, image: Image.Image, *, headers: dict[str, str], vendor: str
    ) -> dict:
        """POST one page to a vendor pipeline and return its JSON body."""
        buffer = io.BytesIO()
        image.convert("RGB").save(buffer, format="PNG")
        try:
            parse_url = f"{self.native_url}/parse"
            response = safe_request(
                "POST",
                parse_url,
                allow_local=self._allow_local(parse_url),
                requests_module=requests,
                data=buffer.getvalue(),
                headers=headers,
                timeout=max(self.timeout, 600),
                reject_redirects=not self.is_modal,
            )
            # Modal answers 303 every 150 s while the page is still being read: the address
            # it gives waits for the same result. Followed only on the endpoint's own origin.
            deadline = time.monotonic() + max(self.timeout, 1800)
            while self.is_modal and response.status_code == 303 and time.monotonic() < deadline:
                result_url = urljoin(parse_url, response.headers.get("Location", ""))
                if urlsplit(result_url)[:2] != urlsplit(parse_url)[:2]:
                    raise RuntimeError(f"unexpected redirect from the {vendor} endpoint")
                response = safe_request(
                    "GET",
                    result_url,
                    requests_module=requests,
                    headers={k: v for k, v in headers.items() if k == "Authorization"},
                    timeout=max(self.timeout, 600),
                    reject_redirects=False,
                )
            if self.is_modal and 300 <= response.status_code < 400:
                raise RuntimeError(f"official {vendor} pipeline: the page took too long")
            response.raise_for_status()
            return response.json()
        except requests.RequestException as exc:
            raise RuntimeError(f"official {vendor} pipeline not available: {exc}") from exc
        except ValueError as exc:
            raise RuntimeError(f"non-JSON response from the official {vendor} pipeline") from exc

    def qwen_native_page(
        self,
        image: Image.Image,
        *,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
    ) -> list[dict]:
        """Run QwenVL's documented full-page ``qwenvl html`` parser."""
        if self.adapter.adapter_id != "qwen3-vl-8b":
            raise RuntimeError("the QwenVL document parser requires the Qwen3-VL adapter")
        raw = self._chat(
            image,
            "qwenvl html",
            task="layout",
            max_tokens=self._output_budget(16384),
            sampling=self._sampling_for("layout"),
            on_delta=on_delta,
            cancel_event=cancel_event,
        )
        items = self.adapter.parse_native_result(raw)
        if not items:
            raise RuntimeError(
                "the QwenVL HTML contains no blocks with a valid data-bbox; the model returned "
                "content without layout coordinates"
            )
        return items

    def glmocr_native_page(
        self,
        image: Image.Image,
        *,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
    ) -> list[dict]:
        """Run the vendor's self-hosted GLM-OCR layout+region OCR pipeline."""
        if self.adapter.adapter_id != "glm-ocr":
            raise RuntimeError("the native GLM-OCR runner requires the GLM-OCR adapter")
        if not self.native_url:
            raise RuntimeError(
                "official GLM-OCR pipeline not reachable: connect the Vast tunnel of the instance "
                "prepared with the GLM-OCR recipe, or its Modal endpoint"
            )
        headers = self._native_vendor_headers("glm-ocr", "glmocr", include_max_pixels=True)
        payload = self._native_parse_page(image, headers=headers, vendor="GLM-OCR")
        return self.adapter.parse_native_result(payload.get("json_result"))

    def mineru_native_page(
        self,
        image: Image.Image,
        *,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
    ) -> list[dict]:
        """Run OpenDataLab's MinerUClient pipeline through the cloud gateway."""
        if self.adapter.adapter_id != "mineru2.5":
            raise RuntimeError("the native MinerU runner requires the MinerU2.5 adapter")
        if not self.native_url:
            raise RuntimeError(
                "official MinerU pipeline not reachable: start the native runner of the selected "
                "destination (Vast.ai, Modal or local MLX)"
            )
        headers = self._native_vendor_headers("mineru2.5", "mineru")
        payload = self._native_parse_page(image, headers=headers, vendor="MinerU")
        return self.adapter.parse_native_result(payload.get("blocks"))

    def indra_native_page(
        self,
        image: Image.Image,
        *,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
    ) -> list[dict]:
        """Run Indra OCR's whole pipeline on its gateway: one page in, blocks out.

        The gateway returns pixel boxes for the image it received; the adapter turns
        them into the 0-1000 blocks the rest of the pipeline reads. Indra takes no
        sampling or prompt, so nothing but the page and the key travels.
        """
        if getattr(self.adapter, "native_runner", None) != "indra":
            raise RuntimeError(
                "the native Indra OCR runner requires an adapter served by the Indra gateway"
            )
        if not self.native_url:
            raise RuntimeError(
                f"{self.adapter.capabilities.display_name} gateway not reachable: start it locally, on Vast.ai, or give the URL of "
                "the server that runs it"
            )
        headers = self._headers()
        headers.pop("Content-Type", None)
        started = time.perf_counter()
        payload = self._native_parse_page(
            image, headers=headers, vendor=self.adapter.capabilities.display_name
        )
        items = self.adapter.parse_native_result(
            payload, image_width=image.width, image_height=image.height
        )
        self.last_trace = {
            "elapsed_s": round(time.perf_counter() - started, 3),
            "items": len(items),
            "lines": len(payload.get("lines") or []) if isinstance(payload, dict) else 0,
            "timings": payload.get("timings") if isinstance(payload, dict) else None,
        }
        return items

    def xiaomi_native_page(
        self,
        image: Image.Image,
        *,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
    ) -> list[dict]:
        """Xiaomi-OCR-0's region mode: PP-DocLayoutV3, then one task prompt per crop.

        Layout runs on a 2048 px view (`PP-DocLayoutV3`), borderless multi-column
        registers mislabelled `content` or split vertically are recovered geometrically,
        and region crops are cut from the full-resolution scan (capped per crop to
        `edge * edge = 4,194,304` px = 4096 tokens, matching training and `gold_eval`).
        """
        if getattr(self.adapter, "native_runner", None) != "xiaomi":
            raise RuntimeError("the native Xiaomi-OCR-0 runner requires the Xiaomi-OCR-0 adapter")
        from concurrent.futures import ThreadPoolExecutor

        from ..models.xiaomi_ocr import XIAOMI_LABELS, XIAOMI_LAYOUT_TASKS
        from . import model_settings, trainer

        global _ACTIVE_XIAOMI_PAGES
        with _ACTIVE_XIAOMI_PAGES_LOCK:
            _ACTIVE_XIAOMI_PAGES += 1
        full_page: Image.Image | None = None
        try:
            settings_id = (
                getattr(getattr(self.adapter, "_base", None), "adapter_id", None)
                or self.adapter.adapter_id
            )
            workflow = model_settings.get_settings(settings_id)["effective"]["workflow"]
            layout_dir = trainer.layout_model_dir(workflow.get("layout_model", "official"))
            full_page = image.convert("RGB")
            edge = self.adapter.page_max_edge
            if full_page.width > edge or full_page.height > edge:
                layout_page = full_page.copy()
                layout_page.thumbnail((edge, edge), Image.Resampling.LANCZOS)
            else:
                layout_page = full_page

            try:
                raw_regions = [
                    region
                    for region in paddle_official.detect_layout(
                        layout_page,
                        threshold=float(workflow["layout_threshold"]),
                        model_dir=layout_dir,
                    )
                    if region["label"] in XIAOMI_LAYOUT_TASKS
                ]
                regions = _repair_xiaomi_layout_regions(layout_page, raw_regions)
            finally:
                if layout_page is not full_page:
                    layout_page.close()

            prefetch_hook = getattr(self, "_next_page_prefetch", None)
            self._next_page_prefetch = None
            if callable(prefetch_hook):
                prefetch_hook()

            table_indices = [
                idx
                for idx, reg in enumerate(regions)
                if XIAOMI_LAYOUT_TASKS[reg["label"]] == "table"
            ]
            stream_region_idx = (
                table_indices[0] if len(table_indices) == 1 else (0 if len(regions) == 1 else -1)
            )
            local_mlx = self._uses_local_mlx()
            max_crop_pixels = edge * edge

            def read(indexed_region: tuple[int, dict]) -> dict:
                reg_idx, region = indexed_region
                task = XIAOMI_LAYOUT_TASKS[region["label"]]
                item = {
                    "bbox": region["bbox"],
                    "label": XIAOMI_LABELS[region["label"]],
                    "content": "",
                }
                if task == "skip":
                    return item
                assert full_page is not None
                x1, y1, x2, y2 = region["bbox"]
                crop = full_page.crop(
                    (
                        int(x1 / 1000 * full_page.width),
                        int(y1 / 1000 * full_page.height),
                        int(x2 / 1000 * full_page.width),
                        int(y2 / 1000 * full_page.height),
                    )
                )
                try:
                    if crop.width * crop.height > max_crop_pixels:
                        next_crop = (
                            _qwen3_smart_resize_pil(crop, max_pixels=max_crop_pixels)
                            if local_mlx
                            else _fit_pixels(crop, max_pixels=max_crop_pixels)
                        )
                        if next_crop is not crop:
                            crop.close()
                            crop = next_crop

                    sampling = self._sampling_for(task)
                    region_delta = (
                        on_delta
                        if (on_delta is not None and reg_idx == stream_region_idx)
                        else None
                    )
                    with _ACTIVE_XIAOMI_PAGES_LOCK:
                        multi_page_active = _ACTIVE_XIAOMI_PAGES > 1

                    def ask(sampling: dict | None) -> str:
                        extra_kw: dict = {}
                        if region_delta is not None:
                            extra_kw["on_delta"] = region_delta
                        if local_mlx and multi_page_active:
                            extra_kw["extra_headers"] = {"X-Xiaomi-Batch-Hint": "1"}
                        return (
                            self._chat(
                                crop,
                                self.adapter.prompt_for(task),
                                max_tokens=self._output_budget(self.adapter.region_max_tokens),
                                max_pixels=None,
                                sampling=sampling,
                                task=task,
                                cancel_event=cancel_event,
                                **extra_kw,
                            )
                            or ""
                        ).strip()

                    item["content"] = ask(sampling)
                    # The vendor's optional retry (`--retry-repetitive`): a region that reads as
                    # a decoding loop is asked again with a presence penalty.
                    if workflow.get("retry_repetitive") and protocol.looks_repetitive(
                        item["content"]
                    ):
                        retry = {
                            **(sampling or {}),
                            "presence_penalty": float(workflow.get("retry_presence_penalty", 1.5)),
                        }
                        item["content"] = ask(retry)
                    return item
                finally:
                    crop.close()

            with _ACTIVE_XIAOMI_PAGES_LOCK:
                concurrent_pages = _ACTIVE_XIAOMI_PAGES

            if local_mlx and concurrent_pages == 1 and len(table_indices) == 1 and len(regions) > 1:
                t_idx = table_indices[0]
                other_indices = [idx for idx in range(len(regions)) if idx != t_idx]
                ordered: list[dict | None] = [None] * len(regions)
                with ThreadPoolExecutor(max_workers=min(8, len(other_indices))) as pool:
                    for idx, res in zip(
                        other_indices, pool.map(read, ((i, regions[i]) for i in other_indices))
                    ):
                        ordered[idx] = res
                ordered[t_idx] = read((t_idx, regions[t_idx]))
                return [r for r in ordered if r is not None]

            if local_mlx and concurrent_pages > 1 and table_indices:
                # Run heavy table regions first across all concurrent pages so every
                # `BatchGenerator` slot is dedicated to coalesced long table decodes
                # without interleaved header prefills; tiny headers follow in ~0.15s.
                table_set = set(table_indices)
                other_indices = [idx for idx in range(len(regions)) if idx not in table_set]
                ordered_batch: list[dict | None] = [None] * len(regions)
                for t_idx in table_indices:
                    ordered_batch[t_idx] = read((t_idx, regions[t_idx]))
                if other_indices:
                    with ThreadPoolExecutor(max_workers=min(4, len(other_indices))) as pool:
                        for idx, res in zip(
                            other_indices, pool.map(read, ((i, regions[i]) for i in other_indices))
                        ):
                            ordered_batch[idx] = res
                return [r for r in ordered_batch if r is not None]

            max_workers = min(8, max(1, len(regions)))
            with ThreadPoolExecutor(max_workers=max_workers) as pool:
                return list(pool.map(read, enumerate(regions)))
        finally:
            if full_page is not None and full_page is not image:
                full_page.close()
            with _ACTIVE_XIAOMI_PAGES_LOCK:
                _ACTIVE_XIAOMI_PAGES = max(0, _ACTIVE_XIAOMI_PAGES - 1)

    def xiaomi_prefetch_page(self, image_loader: Callable[[], Image.Image | None]) -> None:
        """Schedule next-page CPU layout detection to overlap with current-page VLM decode."""
        if getattr(self.adapter, "native_runner", None) != "xiaomi":
            return
        from . import model_settings, trainer

        settings_id = (
            getattr(getattr(self.adapter, "_base", None), "adapter_id", None)
            or self.adapter.adapter_id
        )
        workflow = model_settings.get_settings(settings_id)["effective"]["workflow"]
        threshold = float(workflow["layout_threshold"])
        layout_dir = trainer.layout_model_dir(workflow.get("layout_model", "official"))
        edge = self.adapter.page_max_edge

        def _kickoff() -> None:
            def _bg() -> None:
                try:
                    nxt = image_loader()
                    if nxt is None:
                        return
                    page = nxt.convert("RGB")
                    if page.width > edge or page.height > edge:
                        page.thumbnail((edge, edge), Image.Resampling.LANCZOS)
                    paddle_official.detect_layout(page, threshold=threshold, model_dir=layout_dir)
                except Exception:  # noqa: BLE001 - best-effort prefetch
                    pass

            threading.Thread(target=_bg, name="xiaomi-next-layout", daemon=True).start()

        self._next_page_prefetch = _kickoff

    def paddle_native_page(
        self,
        image: Image.Image,
        *,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
    ) -> list[dict]:
        """PaddleOCR-VL's official pipeline: layout plus recognition in one call.

        The serve backend is a property of the deployment, not of the page: MLX on a
        local Mac, vLLM everywhere else. The vendor returns pixel boxes; they leave this
        method in the 0-1000 convention the rest of the pipeline speaks.
        """
        if self.adapter.adapter_id != "paddleocr-vl":
            raise RuntimeError("the native PaddleOCR-VL runner requires the PaddleOCR-VL adapter")
        backend = "vllm-server"
        if self.provider == "local":
            from . import hardware

            if hardware.pick_serve_runtime(self.adapter.capabilities) == hardware.RUNTIME_MLX:
                backend = "mlx-vlm-server"
        items = paddle_official.parse_page(
            image,
            self.url,
            self.model,
            image.width,
            image.height,
            vl_rec_backend=backend,
            api_key=self.api_key,
        )
        for item in items:
            bbox = item.get("bbox") or []
            if len(bbox) == 4:
                item["bbox"] = [
                    round(float(bbox[0]) / image.width * 1000),
                    round(float(bbox[1]) / image.height * 1000),
                    round(float(bbox[2]) / image.width * 1000),
                    round(float(bbox[3]) / image.height * 1000),
                ]
        return items

    @property
    def is_cloud(self) -> bool:
        """Tell whether the endpoint points to a remote/cloud server or to the local machine.

        The persisted provider wins over the URL: a Vast SSH tunnel or a port-forwarding proxy
        listens on ``localhost``, so the shape of the URL alone would say "local" for a GPU that
        is not.
        """
        if self.provider == "local":
            return False
        if self.provider:
            return True
        url_lower = self.url.lower()
        return not any(
            loc in url_lower for loc in ("127.0.0.1", "localhost", "0.0.0.0", "::1", "local")
        )

    @property
    def is_modal(self) -> bool:
        """Modal puts an HTTP proxy in front of the vLLM web server.

        The proxy can truncate a very long chunked response with ``TransferEncodingError`` even
        when vLLM finished normally; the client avoids it by draining the stream up to
        ``[DONE]``.
        """
        return ".modal.run" in self.url.lower()

    def _chat(
        self,
        image: Image.Image,
        prompt: str,
        max_tokens: int = 4096,
        min_pixels: int | None = None,
        max_pixels: int | None = _CLIENT_MAX_PIXELS,
        total_timeout: float | None = None,
        stop_when_complete_list: bool = False,
        sampling: dict | None = None,
        on_delta: Callable[[str], None] | None = None,
        *,
        task: str = "text",
        cancel_event: threading.Event | None = None,
        extra_headers: dict[str, str] | None = None,
    ) -> str:
        # Some closed models (Gemini 4 Argon) do not speak OpenAI: their endpoint is Google's
        # `generateContent`. The rest of the pipeline does not change — same prompt from the
        # adapter, same text answer.
        if getattr(self.adapter, "chat_protocol", "") == "google-generatecontent":
            return self._generate_content(
                image,
                prompt,
                max_tokens=max_tokens,
                total_timeout=total_timeout,
                sampling=sampling,
                on_delta=on_delta,
                cancel_event=cancel_event,
            )
        buf = io.BytesIO()
        # Effective cap: historical default = the client's cap (MOCR2 style); explicit `None` =
        # no client-side resizing (the real cap is applied by vLLM's preprocessor from the
        # checkpoint's config); an adapter that declares `native_image_resolution` exempts its
        # own image protocol from any client cap (see MinerU2.5).
        if max_pixels is _CLIENT_MAX_PIXELS:
            cap = (
                None if getattr(self.adapter, "native_image_resolution", False) else self.max_pixels
            )
        else:
            cap = max_pixels
        if min_pixels is None and self.adapter.adapter_id == "qwen3-vl-8b":
            min_pixels = self.min_pixels
        prepared = _fit_pixels(image, min_pixels=min_pixels, max_pixels=cap)
        prepared.convert("RGB").save(
            buf,
            format="PNG",
            compress_level=1 if not self.is_cloud else 6,
        )
        data_uri = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
        # Some upstream clients use non-streaming OpenAI responses. We keep their protocol;
        # adapters without a declared preference keep the streaming the UI uses.
        stream_response = bool(getattr(self.adapter, "stream_response", True))
        if (
            on_delta is None
            and cancel_event is None
            and getattr(self.adapter, "native_runner", None) == "xiaomi"
            and self._uses_local_mlx()
        ):
            stream_response = False
        prompt_prefix = str(getattr(self.adapter, "image_prompt_prefix", "") or "")
        content = protocol.openai_content(
            data_uri,
            prompt,
            prompt_prefix=prompt_prefix,
            text_first=getattr(self.adapter, "multimodal_content_order", "image-text")
            == "text-image",
        )
        payload = protocol.openai_request(
            self.model,
            content,
            max_tokens=max_tokens,
            stream=stream_response,
            system_prompt=getattr(self.adapter, "system_prompt", None),
            sampling=sampling,
        )
        request_overrides = getattr(self.adapter, "request_overrides", None)
        if callable(request_overrides):
            payload.update(request_overrides(task) or {})
        effective_max_tokens = payload.get("max_tokens")
        last: Exception | None = None
        for attempt in range(self.max_retries + 1):
            started = time.perf_counter()
            first_token_at: float | None = None
            chunks: list[str] = []
            usage: dict = {}
            finish_reason: str | None = None
            logprob_entries: list[dict[str, Any]] = []
            scanner = _OuterListScanner()
            logical_done = False
            try:
                with self._post_chat(payload, stream_response, extra_headers=extra_headers) as resp:
                    resp.raise_for_status()
                    if not stream_response:
                        event = resp.json()
                        usage = event.get("usage") or {}
                        accumulate_stream_logprobs(event, logprob_entries)
                        choices = event.get("choices") or []
                        if choices:
                            choice = choices[0]
                            finish_reason = choice.get("finish_reason") or finish_reason
                            message = choice.get("message") or {}
                            delta = message.get("content") or ""
                            if delta:
                                chunks.append(delta)
                                if on_delta:
                                    on_delta(delta)
                                if stop_when_complete_list:
                                    scanner.feed(delta)
                    else:
                        for line in resp.iter_lines(decode_unicode=True):
                            if cancel_event is not None and cancel_event.is_set():
                                raise RuntimeError("inference cancelled")
                            elapsed = time.perf_counter() - started
                            if total_timeout is not None and elapsed > total_timeout:
                                raise TimeoutError(
                                    f"generation over the limit of {total_timeout:.0f}s"
                                )
                            if not line or not line.startswith("data: "):
                                continue
                            body = line[6:]
                            if body == "[DONE]":
                                break
                            event = json.loads(body)
                            if event.get("usage"):
                                usage = event["usage"]
                            accumulate_stream_logprobs(event, logprob_entries)
                            choices = event.get("choices") or []
                            if not choices:
                                continue
                            choice = choices[0]
                            finish_reason = choice.get("finish_reason") or finish_reason
                            delta = (choice.get("delta") or {}).get("content") or ""
                            if not delta:
                                continue
                            if first_token_at is None:
                                first_token_at = time.perf_counter()
                            if logical_done:
                                # The parser has already found the complete list, but we must
                                # still drain up to [DONE].
                                continue
                            if on_delta:
                                on_delta(delta)
                            chunks.append(delta)
                            if stop_when_complete_list and scanner.feed(delta):
                                finish_reason = "complete_list"
                                logical_done = True
                ended = time.perf_counter()
                text = "".join(chunks)
                self.last_text = text
                self.last_logprobs_summary = protocol.summarize_openai_logprobs(logprob_entries)
                completion_tokens = usage.get("completion_tokens")
                self.last_trace = {
                    "elapsed_s": round(ended - started, 3),
                    "ttft_s": (
                        round(first_token_at - started, 3) if first_token_at is not None else None
                    ),
                    "prompt_tokens": usage.get("prompt_tokens"),
                    "completion_tokens": completion_tokens,
                    "tokens_per_s": (
                        round(completion_tokens / (ended - first_token_at), 2)
                        if completion_tokens and first_token_at and ended > first_token_at
                        else None
                    ),
                    "finish_reason": finish_reason,
                    "max_tokens": effective_max_tokens,
                    "chars": len(text),
                    "complete_list": scanner.complete if stop_when_complete_list else None,
                }
                if stop_when_complete_list and not scanner.complete:
                    raise OutputTruncated(
                        "output END2END incompleto "
                        f"(finish={finish_reason}, chars={len(text)}, max_tokens={effective_max_tokens})"
                    )
                return text
            except Exception as exc:  # noqa: BLE001
                last = exc
                # Retrying a generation already started multiplies the cost and can leave orphan
                # requests. Retries only serve connection errors that happened before the first
                # token.
                if chunks or isinstance(exc, TimeoutError):
                    break
        # "Not reachable" only when it really is: a truncated output or a 400 come from a server
        # that answered, and calling them network failures sent people looking for the problem
        # in the tunnel.
        if isinstance(last, OutputTruncated):
            raise last
        if isinstance(last, (requests.exceptions.ConnectionError, requests.exceptions.Timeout)):
            raise RuntimeError(f"vLLM non raggiungibile ({self.url}): {last}")
        raise RuntimeError(f"vLLM ({self.url}): {last}")

    def _google_base_url(self) -> str:
        """Base of the Google protocol, tolerant of the shape of the saved URL.

        The user may paste the model's whole endpoint (as in the OpenCode documentation:
        `.../models/gemini-4-argon`) or only the base `.../v1beta`. Both must produce the same
        request: whatever is `/models/<id>` or `:generateContent` is removed and the model is
        taken from `self.model`.
        """
        url = self.url.rstrip("/")
        if url.endswith(":generateContent"):
            url = url[: -len(":generateContent")]
        marker = "/models/"
        if marker in url:
            url = url.split(marker, 1)[0]
        return url

    def _generate_content(
        self,
        image: Image.Image,
        prompt: str,
        *,
        max_tokens: int = 4096,
        total_timeout: float | None = None,
        sampling: dict | None = None,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
    ) -> str:
        """One generation through Google's `generateContent` protocol.

        Non-streaming (one request, one response): the OpenCode/Google client offers no
        streaming path here that the rest of the code uses, and a single response is easier to
        trace. `sampling` covers only the fields `generationConfig` really accepts.
        """
        if cancel_event is not None and cancel_event.is_set():
            raise RuntimeError("inference cancelled")
        prepared = _fit_pixels(image, max_pixels=self.max_pixels).convert("RGB")
        buf = io.BytesIO()
        prepared.save(buf, format="PNG")
        data = base64.b64encode(buf.getvalue()).decode("ascii")

        # Gemini counts thinking and answer against the same cap; Google's guide
        # says keep the default or set at least 32,768, otherwise a page can stop
        # at MAX_TOKENS before any answer text.
        generation: dict = {"maxOutputTokens": max(GEMINI_MIN_OUTPUT_TOKENS, int(max_tokens))}
        for key in ("temperature", "topP", "topK"):
            source = {"temperature": "temperature", "topP": "top_p", "topK": "top_k"}[key]
            if sampling and sampling.get(source) is not None:
                generation[key] = sampling[source]
        payload = {
            "contents": [
                {
                    "role": "user",
                    "parts": [
                        {"inline_data": {"mime_type": "image/png", "data": data}},
                        {"text": prompt},
                    ],
                }
            ],
            "generationConfig": generation,
        }
        headers = self._headers()
        # The header is mandatory on the OpenCode gateway and harmless elsewhere; the generic
        # User-Agent is refused by the Cloudflare edge.
        headers["x-opencode-session"] = self._session_id
        headers.setdefault("User-Agent", "tabularium/1.0")
        # Native Google uses `x-goog-api-key`; the OpenCode gateway also accepts `Authorization:
        # Bearer`, already in `_headers`. Both are sent so as not to depend on the route.
        if self.api_key:
            headers.setdefault("x-goog-api-key", self.api_key)

        endpoint = f"{self._google_base_url()}/models/{self.model}:generateContent"
        started = time.perf_counter()
        try:
            response = safe_request(
                "POST",
                endpoint,
                allow_local=self._allow_local(endpoint),
                requests_module=requests,
                json=payload,
                headers=headers,
                # Google's Gemini 4 guide: thinking makes slow answers normal; raise
                # client timeouts to at least 15 minutes.
                timeout=(10, max(GEMINI_MIN_TIMEOUT_S, total_timeout or self.timeout)),
            )
            response.raise_for_status()
            body = response.json()
        except requests.exceptions.RequestException as exc:
            raise RuntimeError(f"model gateway not reachable ({self.url}): {exc}") from exc
        except ValueError as exc:
            raise RuntimeError(f"non-JSON response from the gateway ({self.url})") from exc
        ended = time.perf_counter()

        text, finish_reason = protocol.google_response(body)
        self.last_text = text
        self.last_trace = {
            "elapsed_s": round(ended - started, 3),
            **protocol.google_usage(body),
            "finish_reason": finish_reason,
            "max_tokens": payload["generationConfig"]["maxOutputTokens"],
            "chars": len(text),
        }
        if on_delta and text:
            on_delta(text)
        return text

    def _parse_items(self, raw: str) -> list[dict]:
        """Delegate parsing to the adapter when it declares its own (e.g. `MinerU2_5Adapter`, a
        special-token format, not MonkeyOCRv2's tolerant JSON); otherwise use `_tolerant_items`
        as always."""
        parse = getattr(self.adapter, "parse_layout", None)
        return parse(raw) if callable(parse) else _tolerant_items(raw)

    def _post_chat(
        self,
        payload: dict,
        stream: bool,
        *,
        extra_headers: dict[str, str] | None = None,
        send_timeout: float = CONNECT_TIMEOUT_S,
    ):
        """POST a chat completion, following Modal's long-request redirect.

        A Modal web endpoint answers a request that runs over 150 s with a 303 to the
        same URL plus a call id; that result URL blocks until the call completes and can
        be followed again (Modal's guide allows up to 20 hops). The redirect is followed
        only on the same host: the credentials never go anywhere else, which is why
        `requests`' own redirect handling stays off. `send_timeout` bounds the connection
        and the upload of the body (see `DOCUMENT_UPLOAD_STALL_S`).
        """
        url = f"{self.url}/chat/completions"
        headers = self._headers()
        if extra_headers:
            headers.update(extra_headers)
        allow_local = self._allow_local(url)
        resp = safe_request(
            "POST",
            url,
            allow_local=allow_local,
            reject_redirects=False,
            requests_module=requests,
            json=payload,
            headers=headers,
            timeout=(send_timeout, self.timeout),
            stream=stream,
        )
        origin = urlsplit(url).netloc
        origin_scheme = urlsplit(url).scheme
        for _ in range(MODAL_MAX_REDIRECTS):
            status = getattr(resp, "status_code", 200)
            if status != 303:
                if isinstance(status, int) and 300 <= status < 400:
                    resp.close()
                    raise RuntimeError(f"unexpected redirect (HTTP {status})")
                break
            location = resp.headers.get("Location", "")
            if not location:
                resp.close()
                raise RuntimeError("redirect without Location header refused")
            target = urljoin(url, location)
            parsed_target = urlsplit(target)
            if parsed_target.scheme != origin_scheme or parsed_target.netloc != origin:
                resp.close()
                raise RuntimeError(f"redirect to another host refused: {parsed_target.netloc}")
            resp.close()
            try:
                resp = safe_request(
                    "GET",
                    target,
                    allow_local=allow_local,
                    reject_redirects=False,
                    requests_module=requests,
                    headers=headers,
                    timeout=(CONNECT_TIMEOUT_S, self.timeout),
                    stream=stream,
                )
            except Exception as exc:
                if isinstance(exc, requests.RequestException):
                    raise
                raise RuntimeError("redirect target refused by endpoint policy") from exc
        else:
            status = getattr(resp, "status_code", 200)
            if isinstance(status, int) and 300 <= status < 400:
                resp.close()
                raise RuntimeError("too many redirects")
        return resp

    def served_context_length(self) -> int:
        """The context the server actually serves (`max_model_len` in `/v1/models`,
        which vLLM and SGLang report), else the adapter's declared one."""
        try:
            models_url = f"{self.url}/models"
            resp = safe_request(
                "GET",
                models_url,
                allow_local=self._allow_local(models_url),
                requests_module=requests,
                headers=self._headers(),
                timeout=10,
            )
            resp.raise_for_status()
            for item in resp.json().get("data") or []:
                value = int(item.get("max_model_len") or 0)
                if value > 0:
                    return value
        except (requests.RequestException, ValueError, TypeError):
            pass
        return int(getattr(self.adapter.capabilities, "max_model_len", 0) or 0)

    def end2end_document(
        self,
        images: Iterable[Image.Image],
        *,
        max_tokens: int,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
    ) -> tuple[str, str | None, dict]:
        """Consecutive pages in one request, the model card's multi-page protocol:
        the images in page order, then `"<PAGE><image>" * n + "Multi page parsing."`.

        Returns the raw text, the finish reason (`length` = the output budget ran
        out) and the server's token usage. A request the server refuses as too long
        raises `PromptTooLong` with the input size it reported; one that breaks
        before any output raises `UploadFailed`.

        Each page is encoded and closed before the next is opened: holding a few
        hundred decoded scans at once took the server to 4.7 GB and the OOM killer.
        """
        content: list[dict] = []
        pages = 0
        for image in images:
            try:
                content.append(
                    {
                        "type": "image_url",
                        "image_url": {"url": _page_data_uri(image, self.max_pixels)},
                    }
                )
            finally:
                close = getattr(image, "close", None)
                if callable(close):
                    close()
            pages += 1
        content.append({"type": "text", "text": "<PAGE><image>" * pages + "Multi page parsing."})
        payload = protocol.openai_request(
            self.model,
            content,
            max_tokens=max_tokens,
            stream=True,
            system_prompt=getattr(self.adapter, "system_prompt", None),
            sampling=self._sampling_for("end2end"),
        )
        overrides = getattr(self.adapter, "document_request_overrides", None)
        payload.update(overrides(pages) if callable(overrides) else {})
        # The real prompt and output sizes size the next request.
        payload["stream_options"] = {"include_usage": True}
        chunks: list[str] = []
        finish_reason: str | None = None
        usage: dict = {}
        logprob_entries: list[dict[str, Any]] = []
        try:
            with self._post_chat(payload, True, send_timeout=DOCUMENT_UPLOAD_STALL_S) as resp:
                if getattr(resp, "status_code", 200) >= 400:
                    body = resp.text[:2000]
                    counts = _SGLANG_COUNTS_RE.search(body)
                    if counts:
                        raise PromptTooLong(int(counts.group(2)), body)
                    resp.raise_for_status()
                for line in resp.iter_lines(decode_unicode=True):
                    if cancel_event is not None and cancel_event.is_set():
                        raise RuntimeError("inference cancelled")
                    if not line or not line.startswith("data: "):
                        continue
                    body = line[6:]
                    if body == "[DONE]":
                        break
                    event = json.loads(body)
                    if event.get("usage"):
                        usage = event["usage"]
                    accumulate_stream_logprobs(event, logprob_entries)
                    choices = event.get("choices") or []
                    if not choices:
                        continue
                    finish_reason = choices[0].get("finish_reason") or finish_reason
                    delta = (choices[0].get("delta") or {}).get("content") or ""
                    if delta:
                        chunks.append(delta)
                        if on_delta:
                            on_delta(delta)
        except (requests.exceptions.ConnectionError, requests.exceptions.Timeout) as exc:
            if not chunks:
                raise UploadFailed(
                    f"request of {pages} pages interrupted ({self.url}): {exc}"
                ) from exc
            # The pages already streamed are kept by the caller; the rest is retried.
            finish_reason = "interrupted"
        self.last_logprobs_summary = protocol.summarize_openai_logprobs(logprob_entries)
        return "".join(chunks), finish_reason, usage

    def _output_budget(self, wanted: int) -> int:
        """`max_tokens` that fits in the context the adapter serves the model with.

        vLLM **refuses** with a 400 a request whose `max_tokens` exceeds the context, it does
        not truncate it: asking for 8192 output tokens from an adapter served with
        `--max-model-len 8192` makes the call fail instead of producing a shorter table.
        Measured on DeepSeek-OCR-2. The margin is for the image and the prompt, which take up
        the same context.
        """
        context = getattr(self.adapter.capabilities, "max_model_len", 0) or 0
        if context <= 0:
            return wanted
        return max(512, min(wanted, context - 2048))

    def _uses_local_mlx(self) -> bool:
        """True when this endpoint is this machine's local MLX server.

        The URL is not enough: a Vast tunnel listens on localhost. The persisted provider is
        looked at first (`is_cloud`), then the runtime *this* machine would choose for the
        adapter.
        """
        if self.is_cloud:
            return False
        try:
            from . import hardware

            return hardware.pick_serve_runtime(self.adapter.capabilities) == hardware.RUNTIME_MLX
        except Exception:  # noqa: BLE001
            return False

    def _sampling_for(self, task: str) -> dict | None:
        """Sampling overrides per task, when the adapter declares them (e.g. the anti-repetition
        penalties MinerU2.5 requires)."""
        sampling_for = getattr(self.adapter, "sampling_for", None)
        sampling = dict(sampling_for(task) or {}) if callable(sampling_for) else {}
        try:
            from . import model_settings

            settings = model_settings.get_settings(self.adapter.adapter_id)
            sampling.update(settings["effective"]["generation"])
            # On the MLX path the official recipe lacks the n-gram logits processor (mlx-vlm
            # does not provide it, and the server does not accept callable processors via JSON):
            # the only guard is the repetition penalty. It holds only for local Apple Silicon
            # serving, never for vLLM, where the model already has its n-gram processor.
            if self._uses_local_mlx():
                mlx = settings["effective"].get("mlx") or {}
                gen_overrides = (settings.get("overrides") or {}).get("generation") or {}
                # The guard wins over the recipe's default (Qwen carries `repetition_penalty` at
                # 1.0): without this the override would stay a no-op because of the
                # `setdefault`. A value the user chose in Settings still takes precedence.
                if (
                    mlx.get("repetition_penalty") is not None
                    and "repetition_penalty" not in gen_overrides
                ):
                    sampling["repetition_penalty"] = float(mlx["repetition_penalty"])
                if mlx.get("repetition_context_size") is not None:
                    sampling["repetition_context_size"] = int(mlx["repetition_context_size"])
                # Qwen3-VL's official presence penalty works only if the window covers a
                # register row: at 20 tokens (mlx-vlm's default) the repetition stays invisible.
                if mlx.get("presence_context_size") is not None:
                    sampling["presence_context_size"] = int(mlx["presence_context_size"])
        except (ImportError, ValueError, KeyError):
            pass
        return sampling or None

    def layout(
        self,
        image: Image.Image,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
        total_timeout: float | None = None,
    ) -> list[dict]:
        # Layout: the official minimum and cap coincide at 1 MP, so the page reaches the VLM
        # exactly as in the repo's `get_layout()`. An explicit override (Settings / env)
        # replaces the cap; if the cap is disabled, `LAYOUT_MAX_PIXELS` stays as a safety net.
        prompt = _prompt_for(self.adapter, "layout", None, LAYOUT_PROMPT)
        official_size = getattr(self.adapter, "official_layout_size", None)
        if official_size:
            # MinerUClient.prepare_for_layout() uses resize() to a fixed size of 1036x1036. It
            # is part of the checkpoint's protocol, not an optimisation of ours: a different
            # aspect ratio and pixel budget change the layout the VLM sees. And the client's 1
            # MP cap does NOT touch this image: 1036x1036 = 1,073,296 pixels > cap, a second
            # pass of _fit_pixels shrank it to ~1001x1001 and the model hallucinated a grid of
            # `page_number` micro-blocks (reproduced live on MinerU2.5, 2026-09-02).
            prepared = image.convert("RGB").resize(official_size, Image.Resampling.BICUBIC)
            raw = self._chat(
                prepared,
                prompt,
                task="layout",
                max_tokens=4096,
                max_pixels=None,
                total_timeout=total_timeout,
                sampling=self._sampling_for("layout"),
                on_delta=on_delta,
                cancel_event=cancel_event,
            )
        else:
            prepared = _fit_pixels(
                image,
                min_pixels=LAYOUT_MIN_PIXELS,
                max_pixels=self.max_pixels or LAYOUT_MAX_PIXELS,
            )
            raw = self._chat(
                prepared,
                prompt,
                task="layout",
                max_tokens=4096,
                total_timeout=total_timeout,
                sampling=self._sampling_for("layout"),
                on_delta=on_delta,
                cancel_event=cancel_event,
            )
        cleaned = []
        for item in self._parse_items(raw):
            bbox = item.get("bbox")
            label = item.get("label") or item.get("category")
            if not isinstance(bbox, (list, tuple)) or len(bbox) != 4:
                continue
            try:
                values = [float(v) for v in bbox]
            except (TypeError, ValueError):
                continue
            cleaned.append({"bbox": values, "label": str(label)})
        return cleaned

    def end2end(
        self,
        image: Image.Image,
        max_tokens: int = END2END_MAX_TOKENS,
        max_pixels: int | None = None,
        total_timeout: float = 300,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
        on_retry: Callable[[], None] | None = None,
        precomputed: str | None = None,
    ) -> list[dict]:
        """Whole page: bboxes, labels and content in a single generation.

        `precomputed` is this page's share of a whole-document response: it is parsed exactly
        like a single-page output, without calling the model.

        It is the official ``ALL_PROMPT['END2END']`` path. The same `MOCR2_MAX_PIXELS` cap as
        every other call holds (1 MP by default, see `config.VLLM_MAX_PIXELS`); an explicit
        `max_pixels` replaces it.
        """
        prepared = _fit_pixels(
            image,
            # END2END follows the official whole-page contract: the same global cap as the rest
            # of the pipeline, no separate rule.
            max_pixels=max_pixels or self.max_pixels,
        )
        prompt = _prompt_for(self.adapter, "end2end", None, END2END_PROMPT)
        end2end_tokens = max_tokens
        # Vendor-native grounded parsers may publish a task-specific output
        # ceiling in addition to the generic endpoint budget.
        if getattr(self.adapter, "end2end_output_format", "list") == "grounded-markdown":
            native_budget = getattr(self.adapter, "end2end_max_tokens", None)
            if native_budget is not None:
                # The vendor budget (DeepSeek-OCR-2: 8192) can equal the served
                # context, and vLLM rejects a request that cannot fit: keep room for
                # the image and the prompt.
                end2end_tokens = min(end2end_tokens, self._output_budget(int(native_budget)))
        sampling = self._sampling_for("end2end")
        raw = (
            precomputed
            if precomputed is not None
            else self._chat(
                prepared,
                prompt,
                task="end2end",
                max_tokens=end2end_tokens,
                total_timeout=total_timeout,
                # JSON adapters can close early after the list; this model instead emits markdown
                # with <|det|> markers.
                stop_when_complete_list=getattr(self.adapter, "end2end_output_format", "list")
                == "list",
                sampling=sampling,
                on_delta=on_delta,
                cancel_event=cancel_event,
            )
        )

        def valid_items(value: str) -> list[dict]:
            parsed = self._parse_items(value)
            return [
                item
                for item in parsed
                if isinstance(item.get("bbox"), (list, tuple))
                and len(item["bbox"]) == 4
                and (item.get("label") or item.get("category"))
            ]

        # The official repo recognises the token loop and retries with slightly less rigid
        # sampling. We apply the same idea to the HTTP client, but only when the first output is
        # pathological: a normal END2END stays a single call. This avoids saving bboxes such as
        # [509, 21, 960, 998, 998, ...].
        first_valid = valid_items(raw)
        # Only MonkeyOCR's upstream runner defines this anti-repeat retry.
        # Other adapters own their own generation protocol and must not get a
        # Tabularium-invented second sampling pass.
        monkey_native_retry = getattr(self.adapter, "adapter_id", None) == "monkeyocrv2-parsing"
        # Grounded-markdown (Unlimited-OCR-2) is a native protocol, not a JSON
        # list. An empty parsed bbox list must not trigger the generic
        # MonkeyOCR retry: the raw response is still the authoritative output
        # to inspect and a second 8 GB generation can exceed the request
        # budget without adding evidence.
        native_grounded = (
            getattr(self.adapter, "end2end_output_format", "list") == "grounded-markdown"
        )
        if not native_grounded and (
            (not first_valid and monkey_native_retry)
            or (first_valid and monkey_native_retry and _should_retry_repeat_output(raw))
        ):
            if on_retry:
                on_retry()
            retry_sampling = dict(sampling or {})
            retry_sampling.update({"temperature": 0.2, "top_p": 0.95})
            retry_raw = self._chat(
                prepared,
                prompt,
                task="end2end",
                max_tokens=end2end_tokens,
                total_timeout=total_timeout,
                stop_when_complete_list=getattr(self.adapter, "end2end_output_format", "list")
                == "list",
                sampling=retry_sampling,
                on_delta=on_delta,
                cancel_event=cancel_event,
            )
            retry_valid = valid_items(retry_raw)
            if len(retry_valid) >= len(first_valid) and retry_valid:
                raw = retry_raw
            elif not first_valid:
                raise RuntimeError(
                    "MonkeyOCRv2 produced an invalid END2END output even after the native retry"
                )
        elif not first_valid and not native_grounded:
            name = getattr(self.adapter.capabilities, "display_name", self.adapter.adapter_id)
            raise RuntimeError(
                f"{name} produced an END2END output that does not follow the model's format"
            )
        cleaned = []
        for item in self._parse_items(raw):
            bbox = item.get("bbox")
            label = item.get("label") or item.get("category")
            if not isinstance(bbox, (list, tuple)) or len(bbox) != 4 or not label:
                continue
            try:
                values = [float(value) for value in bbox]
            except (TypeError, ValueError):
                continue
            if getattr(self.adapter.capabilities, "coordinate_system", "") == "image-pixels":
                values = protocol.pixel_bbox_to_normalized(
                    values,
                    prepared.width,
                    prepared.height,
                    getattr(self.adapter, "end2end_resize_grid", None),
                )
            if values[0] >= values[2] or values[1] >= values[3]:
                continue
            cleaned.append(
                {
                    "bbox": values,
                    "label": str(label),
                    # "text" oltre a "content": v. nota su "category" per label.
                    "content": str(item.get("content") or item.get("text") or "").strip(),
                    **({"continuation": item["continuation"]} if item.get("continuation") else {}),
                }
            )
        return cleaned

    def recognize(
        self,
        image: Image.Image,
        label: str,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
        total_timeout: float | None = None,
        hint: str | None = None,
    ) -> str:
        task = "table" if label == "Table" else "text"
        fallback = TABLE_PROMPT if label == "Table" else TEXT_PROMPT
        prompt = _prompt_for(self.adapter, task, label, fallback)
        if task == "table":
            prompt = _with_table_hint(self.adapter, prompt, hint)
        # A table does not fit in a text block's budget: a full-page Historic Shipping Index
        # register is 70-80 OTSL rows, and at 3072 tokens the output broke off in the middle of
        # a cell (measured on LSI_17186_015: truncated at "Act 29"). At 1 MP the image costs
        # ~1300 of the 24576 tokens of MonkeyOCRv2's context, so the bands' budget
        # (`table_grid`) fits comfortably — but not on every adapter.
        raw = self._chat(
            image,
            prompt,
            task=task,
            max_tokens=self._output_budget(
                TABLE_MAX_TOKENS
                if task == "table"
                else int(getattr(self.adapter, "text_max_tokens", 3072))
            ),
            total_timeout=total_timeout,
            sampling=self._sampling_for(task),
            on_delta=on_delta,
            cancel_event=cancel_event,
        )
        return (raw or "").strip()

    def _table_text_to_grid(self, raw: str) -> dict:
        """A table's text in the active adapter's native format → internal grid (cells + spans).
        OTSL is the reference format; an HTML adapter goes through `otsl.html_to_otsl()` first,
        so the grid always keeps the same schema whatever model emitted it.
        """
        text = (raw or "").strip()
        # PaddleOCR-VL can emit HTML in the full pipeline, but the standalone vLLM server
        # Tabularium uses can return native OTSL for the same task. We detect the actual format
        # first: converting OTSL as HTML empties it completely.
        if self.adapter.capabilities.table_format == "html" and not otsl.looks_like_otsl(text):
            text = otsl.html_to_otsl(text)
        return otsl.otsl_to_grid(text)

    def table_grid(
        self,
        image: Image.Image,
        *,
        row_bounds: list[int] | None = None,
        rows_per_band: int = DEFAULT_ROWS_PER_BAND,
        header_rows: int = 0,
        max_tokens: int = TABLE_MAX_TOKENS,
        on_delta: Callable[[str], None] | None = None,
        cancel_event: threading.Event | None = None,
        hint: str | None = None,
    ) -> dict:
        """Recognise a table and return the grid (cells + spans).

        Recognition must be done **in horizontal bands**, not on the whole table: a full-page
        Historic Shipping Index register is ~8 MP and the model, having to compress it, merges
        adjacent columns (`Flg Reg` and `Blt Gross` end up in one cell). On the same rows given
        in bands of ~25 the model keeps the columns apart and also reads correctly the cells of
        one or two characters, which are the ones line OCR fails on.

        `row_bounds` (row boundaries in pixels, from the geometric detector) avoids cutting a
        row in half between two bands. Without it, cuts are at regular intervals and some
        boundary row may be lost.
        """
        if getattr(self.adapter, "table_recognition_strategy", None) == "full_crop":
            # Path equivalent to MinerUClient.two_step_extract(): one request on the complete
            # crop, which keeps the context across all the columns. Bands are only an
            # experimental fallback for other adapters, and here they could have caused the
            # regression observed on the right-hand columns.
            bands = [(0, image.height)]
            row_bounds = None
        else:
            bands = self._band_boxes(image, row_bounds, rows_per_band)
        # Do not assume the first row is a header: in Historic Shipping Index registers it is
        # often already the first ship (e.g. ``Abidjan``). Repetition is allowed only when the
        # annotation explicitly declares how many initial rows are the header.
        header_h = (
            row_bounds[header_rows] - row_bounds[0]
            if row_bounds and header_rows > 0 and len(row_bounds) > header_rows
            else 0
        )
        header = image.crop((0, 0, image.width, header_h)) if header_h > 4 else None
        prompt = _with_table_hint(
            self.adapter,
            _prompt_for(self.adapter, "table", "Table", TABLE_PROMPT),
            hint,
        )

        def recognize_band(item: tuple[int, tuple[int, int]]) -> list[list[dict]]:
            """Recognise a band and return its rows already sorted.

            The requests are independent: on cloud endpoints they can start in parallel and vLLM
            groups them in the same batch. The result is then collected in the original order of
            the bands, so neither the reading nor the quality of the final merge changes.
            """
            index, (top, bottom) = item
            band = image.crop((0, top, image.width, bottom))
            if header is not None and index > 0:
                stitched = Image.new("RGB", (image.width, header.height + band.height), "white")
                stitched.paste(header.convert("RGB"), (0, 0))
                stitched.paste(band.convert("RGB"), (0, header.height))
                band = stitched
            raw = self._chat(
                band,
                prompt,
                task="table",
                max_tokens=max_tokens,
                sampling=self._sampling_for("table"),
                on_delta=on_delta,
                cancel_event=cancel_event,
            )
            grid = self._table_text_to_grid(raw)
            by_row: dict[int, list[dict]] = {}
            for cell in grid.get("cells", []):
                by_row.setdefault(cell["r"], []).append(cell)
            ordered = [
                by_row[r]
                for r in sorted(by_row)
                if any((c.get("text") or "").strip() for c in by_row[r])
            ]
            if header is not None and index > 0 and ordered:
                ordered = ordered[header_rows:]  # headers read again, not to be duplicated
            return ordered

        indexed_bands = list(enumerate(bands))
        # Four matches the Modal profile (`max-num-seqs=4`). Local stays serial: it often has a
        # single shared GPU and must not pay for four memory peaks only to cut network latency.
        if self.is_cloud and len(indexed_bands) > 1:
            from concurrent.futures import ThreadPoolExecutor

            with ThreadPoolExecutor(max_workers=min(4, len(indexed_bands))) as pool:
                band_rows = list(pool.map(recognize_band, indexed_bands))
        else:
            band_rows = [recognize_band(item) for item in indexed_bands]

        rows: list[list[dict]] = []
        for ordered in band_rows:
            rows.extend(ordered)

        if not rows:
            return {"rows": 0, "cols": 0, "cells": [], "phantom_cols": []}

        # Different bands can return a different number of columns. The reference is the
        # **mode**, not the maximum: one badly parsed band is enough for the maximum to swell
        # the whole grid with empty columns (observed: 17 columns on a table that has 9).
        # Shorter rows are completed with empty cells, longer ones are truncated by pouring the
        # excess into the last cell, so no text is lost.
        widths = Counter(max((c["c"] + c["colspan"]) for c in row) for row in rows)
        cols = widths.most_common(1)[0][0]

        cells: list[dict] = []
        for r, row in enumerate(rows):
            seen: set[int] = set()
            overflow: list[str] = []
            for cell in sorted(row, key=lambda c: c["c"]):
                if cell["c"] >= cols:
                    text = (cell.get("text") or "").strip()
                    if text:
                        overflow.append(text)
                    continue
                colspan = min(cell["colspan"], cols - cell["c"])
                cells.append({**cell, "r": r, "colspan": colspan})
                seen.update(range(cell["c"], cell["c"] + colspan))
            for c in range(cols):
                if c not in seen:
                    cells.append({"r": r, "c": c, "rowspan": 1, "colspan": 1, "text": ""})
            if overflow:
                last = max((c for c in cells if c["r"] == r), key=lambda c: c["c"])
                last["text"] = " ".join(
                    part for part in [last.get("text", "").strip(), *overflow] if part
                )

        # On the grid already stitched together, not on the single bands: the header is only in
        # the first one and the data columns are counted over all of them.
        return table_headers.repair_flat_header(
            {
                "rows": len(rows),
                "cols": cols,
                "cells": sorted(cells, key=lambda c: (c["r"], c["c"])),
                "phantom_cols": [],
            }
        )

    @staticmethod
    def _band_boxes(
        image: Image.Image, row_bounds: list[int] | None, rows_per_band: int
    ) -> list[tuple[int, int]]:
        """Vertical extents of the bands to send to the model.

        The bands must cover the **whole** crop. The geometric detector finds the table's
        horizontal rules, but the first may be below the header (the rule is drawn *under* the
        column names) and the last above the last row: starting from `hlines[0]` and stopping at
        `hlines[-1]` left those strips out, which is exactly how the header disappeared from the
        grid. The crop is already the table the user annotated: nothing inside it must be
        dropped in silence.
        """
        if row_bounds and len(row_bounds) > 2:
            bounds = sorted(set(int(b) for b in row_bounds))
            bounds = [0] + [b for b in bounds if 0 < b < image.height] + [image.height]
            return [
                (bounds[i], bounds[min(i + rows_per_band, len(bounds) - 1)])
                for i in range(0, len(bounds) - 1, rows_per_band)
            ]
        # No known boundary: bands of fixed height, generous but below the threshold beyond
        # which the model starts merging the columns.
        step = max(200, image.height // max(1, round(image.height / 1200)))
        return [(top, min(top + step, image.height)) for top in range(0, image.height, step)]

    def ping(self, timeout: float | None = None) -> bool:
        # The Google protocol has no `/models`: availability is tried with the same minimal
        # generation as `test_connection`, otherwise the prefill's pre-flight would always say
        # "model not available".
        if getattr(self.adapter, "chat_protocol", "") == "google-generatecontent":
            return bool(self._test_google_connection(timeout=timeout or self.timeout)["ok"])
        if getattr(self.adapter.capabilities, "serve_backend", "") == "llamaindex-api":
            return bool(self._test_llamaindex_connection(timeout=timeout or self.timeout)["ok"])
        # The default uses the client's timeout, not a fixed cap: the three real callers
        # (prelabel, blocks, evaluate) use it as a pre-flight before a long operation, with the
        # timeout the user configured precisely for the serial cold start (e.g. Modal: up to
        # ~150s). A fixed 10s cap (previous version) always made `ping()` fail on a cold
        # serverless endpoint, blocking the prefill with "model not available" even when the
        # endpoint worked — reproduced: real cold start observed at 142s. Whoever wants a quick
        # check "on page open" passes a short explicit timeout.
        try:
            t = timeout if timeout is not None else self.timeout
            models_url = f"{self.url}/models"
            req_kwargs: dict = {"timeout": t}
            if self.api_key or self.extra_headers:
                req_kwargs["headers"] = self._headers()
            resp = safe_request(
                "GET",
                models_url,
                allow_local=self._allow_local(models_url),
                requests_module=requests,
                **req_kwargs,
            )
            resp.raise_for_status()
            return True
        except Exception:  # noqa: BLE001
            return False

    def test_connection(self, timeout: float = 10.0) -> dict:
        """Check the connection to the endpoint (local or cloud) and measure latency and models."""
        # The Google protocol does not expose `/models` like OpenAI: the test is a minimal
        # generation, which checks endpoint, key and model together.
        if getattr(self.adapter, "chat_protocol", "") == "google-generatecontent":
            return self._test_google_connection(timeout=timeout)
        if getattr(self.adapter.capabilities, "serve_backend", "") == "llamaindex-api":
            return self._test_llamaindex_connection(timeout=timeout)
        # On Modal `/v1/models` always answers, and it also checks the key.
        if (
            self.native_url
            and not self.is_modal
            and not _recipe_serves_openai(self.adapter.adapter_id)
        ):
            return self._test_native_sidecar(timeout=timeout)
        started = time.perf_counter()
        try:
            models_url = f"{self.url}/models"
            req_kwargs: dict = {"timeout": timeout}
            if self.api_key or self.extra_headers:
                req_kwargs["headers"] = self._headers()
            resp = safe_request(
                "GET",
                models_url,
                allow_local=self._allow_local(models_url),
                requests_module=requests,
                **req_kwargs,
            )
            resp.raise_for_status()
            latency_ms = round((time.perf_counter() - started) * 1000, 1)
            data = resp.json()
            models: list[str] = []
            if isinstance(data, dict):
                raw_list = data.get("data")
                if isinstance(raw_list, list):
                    models = [
                        str(m.get("id")) for m in raw_list if isinstance(m, dict) and "id" in m
                    ]
                elif "id" in data:
                    models = [str(data["id"])]
            if models and self.model not in models:
                return {
                    "ok": False,
                    "url": self.url,
                    "model": self.model,
                    "models_available": models,
                    "latency_ms": latency_ms,
                    "is_cloud": self.is_cloud,
                    "error": (
                        f"model '{self.model}' not exposed by the endpoint; available: "
                        f"{', '.join(models)}"
                    ),
                }
            return {
                "ok": True,
                "url": self.url,
                "model": self.model,
                "models_available": models,
                "latency_ms": latency_ms,
                "is_cloud": self.is_cloud,
                "error": None,
            }
        except Exception as exc:  # noqa: BLE001
            latency_ms = round((time.perf_counter() - started) * 1000, 1)
            return {
                "ok": False,
                "url": self.url,
                "model": self.model,
                "models_available": [],
                "latency_ms": latency_ms,
                "is_cloud": self.is_cloud,
                "error": str(exc),
            }

    def _test_native_sidecar(self, timeout: float = 10.0) -> dict:
        """Readiness of a recipe whose only server is the vendor's sidecar.

        Such recipes start no OpenAI-compatible server, so `/v1/models` never
        answers; the sidecar's `/health` reports `ready` once the official
        pipeline has loaded the model.
        """
        started = time.perf_counter()
        error: str | None = None
        try:
            health_url = f"{self.native_url}/health"
            resp = safe_request(
                "GET",
                health_url,
                allow_local=self._allow_local(health_url),
                requests_module=requests,
                timeout=timeout,
            )
            resp.raise_for_status()
            data = resp.json()
            status = str(data.get("status") or "") if isinstance(data, dict) else ""
            if status != "ready":
                error = f"sidecar not ready: status '{status or 'unknown'}'"
        except Exception as exc:  # noqa: BLE001
            error = str(exc)
        return {
            "ok": error is None,
            "url": self.native_url,
            "model": self.model,
            "models_available": [self.model] if error is None else [],
            "latency_ms": round((time.perf_counter() - started) * 1000, 1),
            "is_cloud": self.is_cloud,
            "error": error,
        }

    def _test_llamaindex_connection(self, timeout: float = 10.0) -> dict:
        """Validate the user's LlamaCloud key with the cheap versions endpoint."""
        started = time.perf_counter()
        base = self._llamaindex_base()

        def result(ok: bool, error: str | None, versions: list[str] | None = None) -> dict:
            return {
                "ok": ok,
                "url": base,
                "model": self.model,
                "models_available": versions or (["ocria-1"] if ok else []),
                "latency_ms": round((time.perf_counter() - started) * 1000, 1),
                "is_cloud": True,
                "error": error,
            }

        if not self.api_key:
            return result(False, "LlamaIndex API key missing")

        def send(host: str) -> requests.Response:
            return safe_request(
                "GET",
                f"{host}/api/v2/parse/versions",
                allow_local=False,
                requests_module=requests,
                headers=self._llamaindex_headers(),
                timeout=max(5.0, timeout),
            )

        try:
            response = send(base)
        except requests.RequestException as exc:
            return result(False, f"LlamaCloud not reachable: {exc}")
        base, response = self._llamaindex_other_region(base, response, send)
        if response.status_code in (401, 403):
            return result(
                False,
                f"LlamaIndex API key refused by {base} (HTTP 401/403): check that the key belongs "
                f"to its region (US {LLAMAINDEX_BASE_URL}, EU {LLAMAINDEX_EU_BASE_URL})",
            )
        if response.status_code >= 400:
            return result(
                False, f"LlamaCloud versions endpoint not available (HTTP {response.status_code})"
            )
        try:
            versions = _llamaindex_versions(response.json())
        except ValueError:
            versions = []
        return result(True, None, versions)

    def _test_google_connection(self, timeout: float = 10.0) -> dict:
        """Test of the Google gateway: a minimal text→text generation.

        The gateway has no cheap ping: `GET /models` is a 404, and a malformed request (empty
        body, `thinkingLevel`, non-existent model) answers **500 with an empty body**,
        indistinguishable from a failure. The only reliable answer is a real generation
        (`maxOutputTokens: 1`), which costs the latency of Argon's "thinking" (2–20 s): that is
        why the timeout has a high floor, and the result is what the UI shows as available.
        """
        started = time.perf_counter()
        payload = {
            "contents": [{"role": "user", "parts": [{"text": "ok"}]}],
            "generationConfig": {"maxOutputTokens": 1},
        }
        headers = self._headers()
        headers["x-opencode-session"] = self._session_id
        headers.setdefault("User-Agent", "tabularium/1.0")
        if self.api_key:
            headers.setdefault("x-goog-api-key", self.api_key)
        endpoint = f"{self._google_base_url()}/models/{self.model}:generateContent"

        def result(ok: bool, error: str | None) -> dict:
            return {
                "ok": ok,
                "url": self.url,
                "model": self.model,
                "models_available": [self.model] if ok else [],
                "latency_ms": round((time.perf_counter() - started) * 1000, 1),
                "is_cloud": self.is_cloud,
                "error": error,
            }

        try:
            response = safe_request(
                "POST",
                endpoint,
                allow_local=self._allow_local(endpoint),
                requests_module=requests,
                json=payload,
                headers=headers,
                timeout=max(timeout, 30.0),
            )
        except requests.exceptions.RequestException as exc:
            return result(False, str(exc))
        if response.status_code in (401, 403):
            return result(False, "key refused by the gateway (HTTP 401)")
        if response.status_code == 200:
            return result(True, None)
        return result(False, f"gateway not available (HTTP {response.status_code})")


def is_configured(rows: dict, profile, environ) -> bool:
    """Whether someone chose a model endpoint, as opposed to the built-in default.

    A fresh database seeds a ``legacy-active`` profile that mirrors the default
    endpoint, so that profile alone is not a choice. The UI uses this to treat an
    unreachable default as "no model yet" instead of as a failure.
    """
    if environ.get("TABULARIUM_VLLM_URL") or environ.get("TABULARIUM_VLLM_MODEL"):
        return True
    if rows.get("inference_url") or rows.get("inference_provider"):
        return True
    return bool(profile) and profile["name"] != "legacy-active"


def get_inference_config() -> dict:
    """Load the runtime inference configuration (from SQLite meta or env)."""
    rows = configstore.overrides()

    enabled_raw = rows.get("inference_enabled")
    enabled = (enabled_raw != "0") if enabled_raw is not None else True

    url = rows.get("inference_url") or config.VLLM_URL
    model = rows.get("inference_model") or config.VLLM_MODEL
    api_key = rows.get("inference_api_key", config.VLLM_API_KEY)
    credential_ref = rows.get("inference_credential_ref")
    if credential_ref:
        from . import vault

        api_key = vault.get(credential_ref)

    extra_headers_raw = rows.get("inference_extra_headers")
    if extra_headers_raw:
        try:
            extra_headers = json.loads(extra_headers_raw)
            if not isinstance(extra_headers, dict):
                extra_headers = {}
        except Exception:
            extra_headers = {}
    else:
        extra_headers = config.VLLM_EXTRA_HEADERS

    timeout_raw = rows.get("inference_timeout")
    timeout = int(timeout_raw) if timeout_raw and timeout_raw.isdigit() else config.VLLM_TIMEOUT

    max_pixels_raw = rows.get("inference_max_pixels")
    if max_pixels_raw and max_pixels_raw.isdigit():
        max_pixels = int(max_pixels_raw)
    elif "TABULARIUM_VLLM_MAX_PIXELS" in os.environ:
        max_pixels = config.VLLM_MAX_PIXELS
    else:
        # No user override: let model_settings resolve that model's own image
        # recipe instead of applying the legacy MonkeyOCRv2 cap globally.
        max_pixels = None

    # Which adapter interprets prompt/format for the served endpoint. If the old client had
    # saved only URL/model, we realign the profile when the name is recognisable: otherwise an
    # Unlimited endpoint can silently receive MonkeyOCRv2's prompt/parser. The adapter saved
    # with the configuration is the declared one; a guess from the served name only fills in
    # when nothing was saved.
    adapter_id = (
        rows.get("inference_adapter_id")
        or _adapter_for_endpoint(model, url)
        or "monkeyocrv2-parsing"
    )
    provider = rows.get("inference_provider") or _provider_for_endpoint(url)
    resource_id = rows.get("inference_resource_id") or None
    provider_credential_ref = rows.get("inference_provider_credential_ref") or None
    source_profile_id: int | None = None

    # From DB v10 on the active profile is the atomic source of truth. Reading stays tolerant
    # for databases just migrated or tests that have not created the legacy profile yet.
    profile = configstore.active_profile()
    if profile:
        source_profile_id = int(profile["id"])
        url = profile["endpoint"]
        model = profile["served_model_name"]
        adapter_id = profile["model_adapter_id"]
        provider = profile["provider"]
        provider_credential_ref = (
            rows.get("inference_provider_credential_ref") or None
            if profile["name"] == "legacy-active"
            else profile["credential_ref"] or None
        )
        try:
            hardware = json.loads(profile["hardware_profile_json"] or "{}")
        except (TypeError, ValueError):
            hardware = {}
        resource_id = (
            rows.get("inference_resource_id") or None
            if profile["name"] == "legacy-active"
            else str(
                hardware.get("resource_id")
                or hardware.get("instance_id")
                or hardware.get("pod_id")
                or ""
            )
            or None
        )
        ref = profile["credential_ref"] or ""
        if ref.startswith("env:"):
            api_key = os.environ.get(ref[4:], "")
        elif ref.startswith("vault:"):
            from . import vault

            api_key = vault.get(ref)
        elif ref == "meta:inference_api_key":
            api_key = rows.get("inference_api_key", "")

    # A closed model through the OpenCode gateway has no key in the vault: the subscription
    # already keeps it on the machine. It holds for every reader (UI readiness, test, client),
    # so it is resolved here once.
    if not api_key:
        try:
            backend = getattr(get_adapter(adapter_id).capabilities, "serve_backend", "")
        except ValueError:
            backend = ""
        if provider == "opencode" or backend == "opencode-gateway":
            from . import opencode_gateway

            api_key = opencode_gateway.read_api_key()

    native_url = _native_url(adapter_id, provider, url)

    if adapter_id == "llamaindex-ocria-1":
        url = _llamaindex_base_url(url)

    return {
        "enabled": enabled,
        "configured": is_configured(rows, profile, os.environ),
        "url": url,
        "model": model,
        "api_key": api_key,
        "extra_headers": extra_headers,
        "timeout": timeout,
        "max_pixels": max_pixels,
        "adapter_id": adapter_id,
        "provider": provider,
        "resource_id": resource_id,
        "provider_credential_ref": provider_credential_ref,
        "source_profile_id": source_profile_id,
        "native_url": native_url,
    }


def _served_by_indra_gateway(adapter_id: str) -> bool:
    """True for the models whose pages go to the Indra gateway's `/parse`."""
    try:
        return getattr(get_adapter(adapter_id), "native_runner", None) == "indra"
    except ValueError:
        return False


def _native_url(adapter_id: str, provider: str | None, url: str) -> str | None:
    """The sidecar URL of the adapters whose official pipeline is not on `/v1`."""
    if adapter_id in {"teleocr", "glm-ocr", "mineru2.5"} and provider == "modal":
        # One public port: the page service answers beside `/v1` (`modal_page_front.py`).
        return url.rstrip("/").removesuffix("/v1").rstrip("/")
    if adapter_id in {"teleocr", "glm-ocr", "mineru2.5"} and provider == "vast":
        try:
            from . import cloud_manager

            tunnel = cloud_manager.get_tunnel_status()
            if tunnel.running and getattr(tunnel, "native_local_port", None):
                return f"http://127.0.0.1:{tunnel.native_local_port}"
        except Exception:  # noqa: BLE001 - legacy/non-Vast profiles have no sidecar
            return None
        return None
    if _served_by_indra_gateway(adapter_id) and provider != "llamaindex":
        # Indra's gateway answers `/v1/models` and `/parse` on the same port wherever
        # it runs (local, Vast tunnel, a server started by hand): the sidecar is the
        # endpoint itself, without its `/v1`.
        base = url.rstrip("/")
        return base[:-3].rstrip("/") if base.endswith("/v1") else base
    if adapter_id == "mineru2.5" and provider == "local":
        # Local Apple Silicon uses MinerUClient's native mlx-engine gateway on
        # the same port as the server's /v1/models readiness endpoint.
        return url[:-3].rstrip("/") if url.rstrip("/").endswith("/v1") else url.rstrip("/")
    return None


def _recipe_serves_openai(adapter_id: str) -> bool:
    """False when the adapter's serving recipe starts no OpenAI-compatible server.

    TeleOCR's recipe runs only the vendor's sidecar (`serve_argv` is empty),
    so its readiness lives on the sidecar's `/health`, not on `/v1/models`.
    Adapters without a recipe are external endpoints and keep the `/v1` probe.
    """
    from . import serve_recipes

    try:
        recipe = serve_recipes.recipe_for(adapter_id)
    except ValueError:
        return True
    return bool(serve_recipes.serve_argv(recipe, model_path=recipe.hf_repo, port=8888))


def _provider_for_endpoint(url: str) -> str:
    value = str(url or "").lower()
    if "opencode.ai" in value:
        return "opencode"
    if "api.cloud.llamaindex.ai" in value or "llamaindex" in value:
        return "llamaindex"
    if ".modal.run" in value:
        return "modal"
    if "runpod" in value:
        return "runpod"
    if any(host in value for host in ("127.0.0.1", "localhost", "0.0.0.0", "::1")):
        return "local"
    return "custom"


def _adapter_for_endpoint(model: str, url: str) -> str | None:
    """Guess only adapters with an explicit identity in the name/URL.

    It does not try to infer from benchmarks or a generic answer: the exposed model stays the
    source of truth and `test_connection` checks that it exists.
    """
    value = f"{model} {url}".lower()
    # First match wins, so a name that contains another (Unlimited-OCR-2 contains
    # "unlimited-ocr") must come before it: the served "Unlimited-OCR-2" was read
    # as Unlimited-OCR 1 and recognised with the wrong protocol and parser.
    aliases = (
        ("unlimited-ocr-2", "unlimited-ocr-2"),
        ("unlimited_ocr_2", "unlimited-ocr-2"),
        ("paddleocr-vl", "paddleocr-vl"),
        ("paddleocr_vl", "paddleocr-vl"),
        ("mineru", "mineru2.5"),
        ("dots.mocr", "dots-ocr"),
        ("dots.ocr", "dots-ocr"),
        ("glm-ocr", "glm-ocr"),
        ("deepseek-ocr", "deepseek-ocr"),
        ("qwen3-vl", "qwen3-vl-8b"),
        ("ocria-1", "llamaindex-ocria-1"),
        ("llamaindex", "llamaindex-ocria-1"),
        ("gemini-4-argon", "gemini-argon"),
        ("gemini-4-carbon", "gemini-argon"),
        ("argon", "gemini-argon"),
        ("monkeyocr", "monkeyocrv2-parsing"),
    )
    for alias, adapter_id in aliases:
        if alias in value:
            return adapter_id
    return None


def save_inference_config(cfg: dict) -> None:
    """Save the inference configuration in SQLite's meta table."""

    items = []
    if "enabled" in cfg:
        items.append(("inference_enabled", "1" if cfg["enabled"] else "0"))
    if "url" in cfg:
        items.append(("inference_url", str(cfg["url"]).strip()))
    if "model" in cfg:
        items.append(("inference_model", str(cfg["model"]).strip()))
    if "api_key" in cfg:
        from . import vault

        value = str(cfg["api_key"]).strip()
        items.append(("inference_credential_ref", vault.put("inference", value) if value else ""))
        # Rimuove l'eventuale valore legacy in chiaro.
        items.append(("inference_api_key", ""))
    if "extra_headers" in cfg:
        val = cfg["extra_headers"]
        items.append(
            (
                "inference_extra_headers",
                json.dumps(val) if isinstance(val, dict) else "{}",
            )
        )
    if "timeout" in cfg and cfg["timeout"] is not None:
        items.append(("inference_timeout", str(int(cfg["timeout"]))))
    if "max_pixels" in cfg:
        items.append(
            (
                "inference_max_pixels",
                str(int(cfg["max_pixels"])) if cfg["max_pixels"] is not None else "",
            )
        )
    if "adapter_id" in cfg:
        adapter_id = str(cfg["adapter_id"]).strip() or "monkeyocrv2-parsing"
        get_adapter(adapter_id)  # explicit ValueError when unknown, not half saved
        items.append(("inference_adapter_id", adapter_id))
        # The global pixel cap is a leftover of the MonkeyOCRv2 recipe (1 MP) and does not hold
        # for the other models: changing adapter resets it, so the new model uses its own recipe
        # (or no cap). A per-model override stays in Settings → Models.
        items.append(("inference_max_pixels", ""))
    elif "model" in cfg or "url" in cfg:
        inferred = _adapter_for_endpoint(str(cfg.get("model") or ""), str(cfg.get("url") or ""))
        if inferred:
            items.append(("inference_adapter_id", inferred))
    identity_changed = any(key in cfg for key in ("url", "model", "adapter_id"))
    if identity_changed:
        provider = str(
            cfg.get("provider") or _provider_for_endpoint(str(cfg.get("url") or ""))
        ).strip()
        # `compute_profiles.provider` has a CHECK with the list of physical providers; an
        # external endpoint such as the OpenCode gateway is "custom" in the profile (it stays
        # remote, so `is_cloud` is true) even if the in-memory `provider` can carry the more
        # specific label.
        if provider not in _PROFILE_PROVIDERS:
            provider = "custom"
        items.append(("inference_provider", provider))
        items.append(("inference_resource_id", str(cfg.get("resource_id") or "").strip()))
        items.append(
            (
                "inference_provider_credential_ref",
                str(cfg.get("provider_credential_ref") or "").strip(),
            )
        )

    profile_update = None
    deactivate_profile = False
    profile = configstore.active_profile()
    if profile and profile["name"] == "legacy-active" and identity_changed:
        profile_update = {
            "id": profile["id"],
            "endpoint": str(cfg.get("url", profile["endpoint"])).strip(),
            "served_model_name": str(cfg.get("model", profile["served_model_name"])).strip(),
            "model_adapter_id": str(
                cfg.get("adapter_id")
                or _adapter_for_endpoint(
                    str(cfg.get("model", profile["served_model_name"])),
                    str(cfg.get("url", profile["endpoint"])),
                )
                or profile["model_adapter_id"]
            ),
            "provider": cfg.get("provider", profile["provider"]),
            "hardware_profile_json": json.dumps(
                {"resource_id": str(cfg.get("resource_id") or "").strip()}
            ),
            # Empty string = "the key was removed"; None = "leave it as it is".
            "credential_ref": (
                "vault:inference"
                if str(cfg.get("api_key") or "").strip()
                else ""
                if "api_key" in cfg
                else None
            ),
        }
    elif profile and identity_changed:
        # A direct selection replaces the saved profile: leaving it active would make
        # `get_inference_config` silently keep using the old URL.
        deactivate_profile = True
    configstore.save(items, profile_update=profile_update, deactivate_profile=deactivate_profile)


def get_vllm_client(
    url: str | None = None,
    model: str | None = None,
    api_key: str | None = None,
    extra_headers: dict[str, str] | None = None,
    timeout: int | None = None,
) -> VllmClient:
    """Create a VllmClient with the persisted runtime configuration or the overrides given."""
    cfg = get_inference_config()
    try:
        adapter = get_adapter(cfg.get("adapter_id") or "monkeyocrv2-parsing")
    except ValueError:
        # Adapter saved but no longer registered (e.g. renamed): better to fall back to
        # MonkeyOCRv2 than to refuse the inference request.
        adapter = MonkeyOCRv2ParsingAdapter()
    try:
        resolved_key = api_key if api_key is not None else cfg.get("api_key")
        # Closed models through the OpenCode gateway have no key in the vault at first use:
        # opencode already keeps it on the machine, so we take it from there instead of asking
        # to paste it twice.
        if not resolved_key and (
            cfg.get("provider") == "opencode"
            or getattr(adapter.capabilities, "serve_backend", "") == "opencode-gateway"
        ):
            from . import opencode_gateway

            resolved_key = opencode_gateway.read_api_key() or None
        kwargs = {
            "url": url or cfg["url"],
            "model": model or cfg["model"],
            "api_key": resolved_key,
            "extra_headers": (
                extra_headers if extra_headers is not None else cfg.get("extra_headers")
            ),
            "timeout": timeout if timeout is not None else cfg.get("timeout", 180),
            "adapter": adapter,
            "provider": cfg.get("provider"),
            "native_url": cfg.get("native_url"),
        }
        if cfg.get("max_pixels") is not None:
            kwargs["max_pixels"] = cfg["max_pixels"]
        return VllmClient(**kwargs)
    except TypeError:
        try:
            return VllmClient(url=url or cfg["url"], model=model or cfg["model"], adapter=adapter)
        except TypeError:
            return VllmClient()


def profile_credential(ref: str | None) -> str:
    """The secret a compute profile's `credential_ref` points to ("" if none)."""
    if not ref:
        return ""
    if ref.startswith("env:"):
        return os.environ.get(ref[4:], "")
    if ref.startswith("vault:"):
        from . import vault

        return vault.get(ref)
    # Secret values never belong in a profile row. A missing/unknown ref is
    # deliberately treated as no credential instead of being echoed.
    return ""


def client_for_profile(profile: dict, *, api_key: str, timeout: int | None = None) -> VllmClient:
    """A client for a saved compute profile, without activating it.

    The global configuration keeps describing the one active model; a consensus run
    reaches several models at once, each through its own profile. The key is the one
    of the user the run belongs to, resolved by `model_keys.key_for` (never the key
    the profile was saved with): the caller passes it, "" for a model without one.
    The LlamaIndex base URL and the native sidecar follow `get_inference_config`.
    """
    adapter_id = str(profile["model_adapter_id"])
    adapter = get_adapter(adapter_id)
    provider = str(profile.get("provider") or "") or None
    url = str(profile["endpoint"])
    if adapter_id == "llamaindex-ocria-1":
        url = _llamaindex_base_url(url)
    return VllmClient(
        url=url,
        model=str(profile["served_model_name"]),
        api_key=api_key,
        timeout=timeout if timeout is not None else config.VLLM_TIMEOUT,
        adapter=adapter,
        provider=provider,
        native_url=_native_url(adapter_id, provider, url),
    )
