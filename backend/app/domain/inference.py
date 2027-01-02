"""Protocol payloads and responses, as data.

Phase P4 of `docs/architecture/program.md`. A vendor protocol has two halves: the shape
of the request and the meaning of the answer (pure, and worth testing without a socket),
and the transport (timeouts, retries, auth headers). The first half lives here so that a
new protocol is a pair of functions and a test, not another branch inside a
fifteen-hundred-line client.
"""

from __future__ import annotations

import ast
import math
import re
from collections.abc import Mapping, Sequence
from typing import Any

from ..models.types import normalize_llamaindex_languages

# The Google `generationConfig` field for each sampling knob we expose. Names differ
# between the OpenAI surface and Google's: keeping the mapping here is what stops the
# two vocabularies from leaking into each other.
GOOGLE_SAMPLING = {"temperature": "temperature", "top_p": "topP", "top_k": "topK"}

# Default LlamaCloud host: the client reads it from here, so a spec or a test never
# has to repeat the string.
LLAMAINDEX_BASE_URL = "https://api.cloud.llamaindex.ai"
# LlamaCloud keys belong to one region: an EU key gets 401 on the default (US) host.
LLAMAINDEX_EU_BASE_URL = "https://api.cloud.eu.llamaindex.ai"


def google_request(
    prompt: str,
    image_data: str,
    *,
    max_tokens: int = 4096,
    sampling: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Body of one `generateContent` call: one image, one prompt, one generation."""
    generation: dict[str, Any] = {"maxOutputTokens": max(1, int(max_tokens))}
    for source, target in GOOGLE_SAMPLING.items():
        value = (sampling or {}).get(source)
        if value is not None:
            generation[target] = value
    return {
        "contents": [
            {
                "role": "user",
                "parts": [
                    {"inline_data": {"mime_type": "image/png", "data": image_data}},
                    {"text": prompt},
                ],
            }
        ],
        "generationConfig": generation,
    }


def google_response(body: dict[str, Any]) -> tuple[str, str | None]:
    """The text of the first candidate and its finish reason.

    An empty `candidates` list is not an error: the provider answered, and the caller
    decides what an empty generation means (the layout path retries; the table path
    falls back to the crop).
    """
    candidates = body.get("candidates") or []
    if not candidates:
        return "", None
    candidate = candidates[0]
    finish_reason = candidate.get("finishReason")
    text = "".join(
        str(part.get("text") or "") for part in (candidate.get("content") or {}).get("parts") or []
    )
    return text, finish_reason


def google_usage(body: dict[str, Any]) -> dict[str, Any]:
    usage = body.get("usageMetadata") or {}
    return {
        "prompt_tokens": usage.get("promptTokenCount"),
        "completion_tokens": usage.get("candidatesTokenCount"),
    }


class OuterListScanner:
    """Detect the closing of the outer list, ignoring brackets inside the text."""

    def __init__(self) -> None:
        self.started = False
        self.depth = 0
        self.quote: str | None = None
        self.escaped = False
        self.complete = False

    def feed(self, chunk: str) -> bool:
        for char in chunk:
            if self.quote is not None:
                if self.escaped:
                    self.escaped = False
                elif char == "\\":
                    self.escaped = True
                elif char == self.quote:
                    self.quote = None
                continue
            if char in {"'", '"'}:
                self.quote = char
                continue
            if not self.started:
                if char == "[":
                    self.started = True
                    self.depth = 1
                continue
            if char in "[{(":
                self.depth += 1
            elif char in "]})":
                self.depth -= 1
                if self.depth == 0:
                    self.complete = char == "]"
                    return self.complete
        return False


def tolerant_items(text: str) -> list[dict]:
    """Tolerant parse of the layout output (list of dicts with bbox/label)."""
    if text:
        try:
            val = ast.literal_eval(text.strip())
            if isinstance(val, list):
                return [d for d in val if isinstance(d, dict)]
        except (SyntaxError, ValueError, TypeError):
            pass
        items: list[dict] = []
        for block in re.findall(r"\{[^{}]*\}", text):
            try:
                d = ast.literal_eval(block)
                # "category" besides "label": some adapters (e.g. dots.ocr, not yet verified
                # against a real server) use that key for the same field.
                if isinstance(d, dict) and "bbox" in d and ("label" in d or "category" in d):
                    items.append(d)
            except (SyntaxError, ValueError, TypeError):
                continue
        return items
    return []


def llamaindex_base_url(value: str | None) -> str:
    """Accept a base URL or any LlamaCloud parse endpoint pasted by the user."""
    url = (value or LLAMAINDEX_BASE_URL).strip().rstrip("/")
    for suffix in (
        "/api/v2/parse",
        "/api/v2",
        "/api/v1/beta/files",
        "/api/v1/files",
        "/api/v1",
        "/v1",
    ):
        if url.endswith(suffix):
            url = url[: -len(suffix)].rstrip("/")
            break
    return url or LLAMAINDEX_BASE_URL


def llamaindex_pages(payload: dict) -> object:
    items = payload.get("items")
    if isinstance(items, dict) and isinstance(items.get("pages"), list):
        return items["pages"]
    job = payload.get("job")
    if isinstance(job, dict):
        job_items = job.get("items")
        if isinstance(job_items, dict) and isinstance(job_items.get("pages"), list):
            return job_items["pages"]
    if isinstance(payload.get("pages"), list):
        return payload["pages"]
    return []


def llamaindex_versions(payload: object) -> list[str]:
    found: list[str] = []

    def collect(value: object) -> None:
        if isinstance(value, str):
            text = value.strip()
            if text and text not in found:
                found.append(text)
        elif isinstance(value, list):
            for child in value:
                collect(child)
        elif isinstance(value, dict):
            for key in ("version", "name", "id"):
                if isinstance(value.get(key), str):
                    collect(value[key])
                    return
            for child in value.values():
                if isinstance(child, (dict, list)):
                    collect(child)

    if isinstance(payload, dict):
        candidates = payload.get("versions", payload.get("data", payload))
        collect(candidates)
    return found


def llamaindex_configuration(workflow: dict[str, Any]) -> tuple[dict[str, Any], int]:
    """Translate validated settings into LlamaParse's parse request.

    Pure by construction: the caller fetches the workflow and checks that the adapter is
    the one this request belongs to. What is here is the mapping — including the two
    choices that protect the product: tables stay HTML (Markdown tables lose merged
    cells) and the timeouts are the job's, not the HTTP client's.
    """
    processing: dict = {
        "aggressive_table_extraction": bool(workflow.get("aggressive_table_extraction", True)),
        "disable_heuristics": bool(workflow.get("disable_heuristics", False)),
        "ocr_parameters": {
            "languages": normalize_llamaindex_languages(workflow.get("languages")) or ["en"],
        },
        "ignore": {
            "ignore_diagonal_text": bool(workflow.get("ignore_diagonal_text", False)),
            "ignore_hidden_text": bool(workflow.get("ignore_hidden_text", False)),
            "ignore_text_in_image": bool(workflow.get("ignore_text_in_image", False)),
        },
    }
    if workflow.get("confidence_score_effort") == "high":
        processing["confidence_score_effort"] = "high"
    if workflow.get("specialized_chart_parsing") not in (None, "off"):
        processing["specialized_chart_parsing"] = workflow["specialized_chart_parsing"]
    if workflow.get("tier") in ("agentic", "agentic_plus") and workflow.get("cost_optimizer"):
        processing["cost_optimizer"] = {"enable": True}

    markdown: dict = {
        "annotate_links": bool(workflow.get("markdown_annotate_links", True)),
        "annotate_revisions": bool(workflow.get("markdown_annotate_revisions", False)),
        "annotate_line_numbers": bool(workflow.get("markdown_annotate_line_numbers", False)),
        # Tabularium consumes table HTML to preserve merged cells. Asking
        # LlamaCloud for Markdown tables destroys that structure.
        "tables": {
            "output_tables_as_markdown": False,
            "compact_markdown_tables": bool(workflow.get("markdown_compact_tables", True)),
        },
    }
    payload: dict = {
        "tier": workflow.get("tier", "agentic"),
        "version": workflow.get("version", "latest"),
        "client_name": "tabularium",
        "disable_cache": bool(workflow.get("disable_cache", False)),
        "processing_options": processing,
        "output_options": {
            "watermark_handling": workflow.get("watermark_handling", "move_to_end"),
            "extract_printed_page_number": bool(workflow.get("extract_printed_page_number", False)),
            "markdown": markdown,
        },
        "processing_control": {
            "timeouts": {
                "base_in_seconds": int(workflow.get("job_timeout_in_seconds", 300)),
                "extra_time_per_page_in_seconds": int(
                    workflow.get("job_timeout_extra_time_per_page_in_seconds", 30)
                ),
            },
        },
    }
    # The vendor wants a ratio > 0. Zero ("any failed page fails the job") is what it
    # already does for a one-page job, which is all Tabularium sends: leave the key out.
    failure_ratio = float(workflow.get("allowed_page_failure_ratio", 0.0))
    if failure_ratio > 0:
        payload["processing_control"]["job_failure_conditions"] = {
            "allowed_page_failure_ratio": failure_ratio,
        }
    if workflow.get("camera_photo_correction"):
        payload["input_options"] = {"image": {"camera_photo_correction": True}}
    if workflow.get("crop_enabled"):
        crop = workflow.get("crop_box") or {}
        payload["crop_box"] = {
            edge: float(crop.get(edge, 0.0)) for edge in ("top", "bottom", "left", "right")
        }
    custom_prompt = str(workflow.get("custom_prompt") or "").strip()
    if custom_prompt:
        payload["agentic_options"] = {"custom_prompt": custom_prompt}
    total_timeout = (
        int(workflow.get("job_timeout_in_seconds", 300))
        + int(workflow.get("job_timeout_extra_time_per_page_in_seconds", 30))
        + 60
    )
    return payload, total_timeout


def openai_content(
    data_uri: str,
    prompt: str,
    *,
    prompt_prefix: str = "",
    text_first: bool = False,
) -> list[dict[str, Any]]:
    """One user message with one image and one prompt, in the vendor's order.

    Most models read the image first; the ones that declare `text-image` expect the
    instruction before the pixels, and swapping it silently changes the answer.
    """
    content: list[dict[str, Any]] = [
        {"type": "image_url", "image_url": {"url": data_uri}},
        {"type": "text", "text": f"{prompt_prefix}{prompt}"},
    ]
    if text_first:
        content.reverse()
    return content


def openai_request(
    model: str,
    content: list[dict[str, Any]],
    *,
    max_tokens: int,
    stream: bool,
    system_prompt: str | None = None,
    sampling: dict[str, Any] | None = None,
    logprobs: bool = False,
    top_logprobs: int | None = None,
) -> dict[str, Any]:
    """Body of an OpenAI-compatible chat completion.

    The `no_repeat_ngram_size` knob is the one that does not travel in the sampling
    block: the logits processors (MinerU2.5, TeleOCR) read it from `vllm_xargs`. `sampling` is copied,
    never mutated: the caller may reuse or log it.
    """
    payload: dict[str, Any] = {
        "model": model,
        "max_tokens": max_tokens,
        "stream": stream,
        "messages": [
            *([{"role": "system", "content": system_prompt}] if system_prompt else []),
            {"role": "user", "content": content},
        ],
    }
    if stream:
        payload["stream_options"] = {"include_usage": True}
    if logprobs:
        payload["logprobs"] = True
        if top_logprobs is not None:
            payload["top_logprobs"] = max(1, min(20, int(top_logprobs)))
    values = dict(sampling or {})
    no_repeat = values.pop("no_repeat_ngram_size", None)
    if no_repeat is not None:
        # vLLM's OpenAI server hands custom logits processors only `vllm_xargs`
        # (ChatCompletionRequest -> SamplingParams.extra_args); a top-level
        # `extra_args` is an unknown field and is ignored.
        values["vllm_xargs"] = {
            **(values.get("vllm_xargs") or {}),
            "no_repeat_ngram_size": no_repeat,
        }
    payload.update(values)
    return payload


_LOW_CONF_LOGPROB = -0.693147  # ln(0.5)
_PROB_EPS = 1e-12
_LOG2 = math.log(2.0)


def _finite_float(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    fval = float(value)
    return fval if math.isfinite(fval) else None


def summarize_openai_logprobs(
    content_entries: Sequence[Mapping[str, Any]] | None,
) -> dict[str, Any] | None:
    """Summarize OpenAI/vLLM ``choices[0].logprobs.content`` token logprobs.

    Returns ``None`` explicitly when no valid numeric logprob entries exist so callers
    never fabricate confidence scores for backends that omit logprobs.
    """
    if not content_entries:
        return None

    logprobs: list[float] = []
    entropies: list[float] = []
    margins: list[float] = []
    low_conf_tokens = 0

    for entry in content_entries:
        if not isinstance(entry, Mapping):
            continue
        lp = _finite_float(entry.get("logprob"))
        if lp is None:
            continue
        logprobs.append(lp)
        if lp < _LOW_CONF_LOGPROB:
            low_conf_tokens += 1

        candidates_raw = entry.get("top_logprobs")
        cand_lps: list[float] = []
        if isinstance(candidates_raw, Sequence) and not isinstance(candidates_raw, (str, bytes)):
            for cand in candidates_raw:
                if not isinstance(cand, Mapping):
                    continue
                clp = _finite_float(cand.get("logprob"))
                if clp is not None:
                    cand_lps.append(clp)

        if len(cand_lps) >= 2:
            ordered = sorted(cand_lps, reverse=True)
            margins.append(ordered[0] - ordered[1])
            max_lp = ordered[0]
            weights = [math.exp(max(-700.0, min(0.0, val - max_lp))) for val in ordered]
            total = sum(weights)
            if total > 0.0:
                probs = [w / total for w in weights]
                raw_h = -sum(p * math.log(p) for p in probs if p > 0.0)
                entropies.append(max(0.0, min(1.0, raw_h / math.log(len(probs)))))
                continue

        # Fallback: normalized binary entropy from token probability clamped safely to (0, 1).
        prob = math.exp(max(-700.0, min(0.0, lp)))
        prob = max(_PROB_EPS, min(1.0 - _PROB_EPS, prob))
        bin_h = -(prob * math.log(prob) + (1.0 - prob) * math.log(1.0 - prob)) / _LOG2
        entropies.append(max(0.0, min(1.0, bin_h)))

    if not logprobs:
        return None

    return {
        "token_count": len(logprobs),
        "mean_logprob": sum(logprobs) / len(logprobs),
        "min_logprob": min(logprobs),
        "mean_entropy": sum(entropies) / len(entropies),
        "min_margin": min(margins) if margins else None,
        "low_conf_tokens": low_conf_tokens,
    }


# --- Server-side image grid (Qwen2-VL family) ----------------------------------------


def smart_resize(
    height: int,
    width: int,
    factor: int = 28,
    min_pixels: int = 3136,
    max_pixels: int = 11_289_600,
) -> tuple[int, int]:
    """The size a Qwen2-VL-style server resizes an image to, as the vendors compute it.

    Same rounding as dots.mocr's `utils/image_utils.py::smart_resize`: both sides become
    multiples of `factor`, the pixel count is kept within the bounds, the aspect ratio as
    close as the grid allows. A model that answers in pixels answers in *this* space.
    """
    h_bar = max(factor, round(height / factor) * factor)
    w_bar = max(factor, round(width / factor) * factor)
    if h_bar * w_bar > max_pixels:
        beta = math.sqrt((height * width) / max_pixels)
        h_bar = max(factor, math.floor(height / beta / factor) * factor)
        w_bar = max(factor, math.floor(width / beta / factor) * factor)
    elif h_bar * w_bar < min_pixels:
        beta = math.sqrt(min_pixels / (height * width))
        h_bar = math.ceil(height * beta / factor) * factor
        w_bar = math.ceil(width * beta / factor) * factor
        if h_bar * w_bar > max_pixels:
            beta = math.sqrt((h_bar * w_bar) / max_pixels)
            h_bar = max(factor, math.floor(h_bar / beta / factor) * factor)
            w_bar = max(factor, math.floor(w_bar / beta / factor) * factor)
    return h_bar, w_bar


def pixel_bbox_to_normalized(
    bbox: list[float],
    width: int,
    height: int,
    grid: tuple[int, int, int] | None = None,
) -> list[float]:
    """A pixel box from the model to the 0-1000 convention of the rest of the pipeline.

    `grid` is the server's resize (factor, min_pixels, max_pixels): the model's pixels
    belong to the resized image, not to the one Tabularium sent (dots.mocr's
    `post_process_cells`). Without it the sent size is the reference.
    """
    if grid:
        height, width = smart_resize(height, width, *grid)
    return [
        bbox[0] / width * 1000,
        bbox[1] / height * 1000,
        bbox[2] / width * 1000,
        bbox[3] / height * 1000,
    ]


# --- Repetition (Xiaomi-OCR-0's optional retry) ------------------------------------


def looks_repetitive(
    text: str,
    *,
    finish_reason: str | None = None,
    same_character_run: int = 128,
    min_repeats: int = 8,
    min_repeated_chars: int = 512,
    min_ratio: float = 0.5,
) -> bool:
    """Whether a region's output is a decoding loop rather than a transcription.

    The criteria and thresholds are those of Xiaomi-OCR-0's `postprocess/repetition_guard`
    (`analyze_repetition` defaults): the generation hit its length limit, one character
    repeated for a long run, or one line making up most of the text. This is Tabularium's
    own implementation of those documented rules, not a copy of the vendor's code.
    """
    if finish_reason == "length":
        return True
    compact = re.sub(r"\s+", "", text or "")
    if not compact:
        return False
    run = best = 0
    previous = ""
    for char in compact:
        run = run + 1 if char == previous else 1
        previous = char
        best = max(best, run)
    if best >= same_character_run and (
        best >= min_repeated_chars or best / len(compact) >= min_ratio
    ):
        return True
    lines = [line.strip() for line in (text or "").splitlines() if line.strip()]
    if lines:
        top = max(set(lines), key=lines.count)
        count = lines.count(top)
        repeated = len(re.sub(r"\s+", "", top)) * count
        if (
            count >= min_repeats
            and repeated >= min_repeated_chars
            and repeated / len(compact) >= max(min_ratio, 0.8)
        ):
            return True
        # A loop at the end: the last line repeated back to back.
        tail = 0
        for line in reversed(lines):
            if line != lines[-1]:
                break
            tail += 1
        tail_chars = len(re.sub(r"\s+", "", lines[-1])) * tail
        if (
            tail >= min_repeats
            and tail_chars >= min_repeated_chars
            and tail_chars / len(compact) >= min_ratio
        ):
            return True
    return False
