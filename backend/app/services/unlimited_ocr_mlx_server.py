"""OpenAI-compatible server for Unlimited-OCR on Apple Silicon (MLX).

Why it exists, instead of launching `mlx_vlm.server`: that server, at version 0.7.1, **does not
inject the image** for the `unlimited_ocr` architecture. The continuous batching backend builds
the prompt from the text tokens alone (measured: `prompt_tokens=6-7` against the 1518 of the
Python API), so the model either returns nothing or hallucinates from a prompt without a page.
The Python API `mlx_vlm.generate` works instead (image expanded to 273 tokens + text, correct
grounded-markdown output), and this server exposes it with the same interface Tabularium already
speaks (chat/completions, SSE).

This file does **not** run in the dashboard process: `serve_manager` launches it with the
interpreter of the MLX venv (`<root>/mlx-runtime`), exactly as it did with `python -m
mlx_vlm.server`. The `mlx_vlm`/FastAPI imports are local to `main()` because the process that
serves the UI must not depend on MLX.

Usage (direct, for debugging):
    <root>/mlx-runtime/bin/python unlimited_ocr_mlx_server.py \
        --model mlx-community/Unlimited-OCR-bf16 --port 8080
"""
from __future__ import annotations

import argparse
import base64
import io
import json
import os
import queue
import threading
import time
import uuid
from typing import Any


def _decode_image(url: str) -> Any:
    """From an image URL to something `mlx_vlm.generate` accepts.

    Data URI (inline base64) → PIL Image (mlx-vlm's preprocessor does not accept `BytesIO`: it
    calls `.copy()`); an http(s) URL or a local path stay strings and `load_image` loads them.
    """
    if url.startswith("data:"):
        from PIL import Image

        _header, _sep, payload = url.partition(",")
        return Image.open(io.BytesIO(base64.b64decode(payload))).convert("RGB")
    return url


def _extract(messages: list[dict]) -> tuple[str, list[Any]]:
    """Text + images from a list of OpenAI messages.

    The order of the blocks does not matter: Tabularium can send text-image or image-text.
    Multiple images stay in the order in which they appear.
    """
    texts: list[str] = []
    images: list[Any] = []
    for message in messages:
        content = message.get("content")
        if isinstance(content, str):
            texts.append(content)
            continue
        if not isinstance(content, list):
            continue
        for part in content:
            kind = part.get("type")
            if kind == "text" and part.get("text"):
                texts.append(str(part["text"]))
            elif kind == "image_url":
                value = part.get("image_url")
                url = value.get("url") if isinstance(value, dict) else value
                if url:
                    images.append(_decode_image(url))
            elif kind == "input_image" and part.get("image_url"):
                images.append(_decode_image(part["image_url"]))
    return "\n".join(texts).strip(), images


def _normalize_text(text: str) -> str:
    """Remove the `<image>` placeholders Tabularium sends for vLLM.

    mlx-vlm's `apply_chat_template` inserts the image token by itself based on `num_images`:
    leaving it in the text too would add a second placeholder and misalign the visual features.
    """
    return text.replace("<image>", " ").strip()


def main() -> None:
    parser = argparse.ArgumentParser(description="Unlimited-OCR MLX OpenAI server")
    parser.add_argument("--model", required=True, help="repo/checkpoint MLX da servire")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--max-tokens", type=int, default=8192)
    # On an 8 GB Mac the weights (3.7 GB in 8-bit) leave little margin, and MLX's buffer cache
    # holds on to memory already released: measured, the system's free memory drops to 2% and
    # the GPU times out. A cap on the cache (0 = no cache) gives it back to the system at once.
    parser.add_argument("--cache-limit-gb", type=float, default=None)
    args = parser.parse_args()

    import uvicorn
    from fastapi import FastAPI
    from fastapi.responses import JSONResponse, StreamingResponse

    from mlx_vlm import load
    from mlx_vlm.generate import stream_generate
    from mlx_vlm.prompt_utils import apply_chat_template
    from mlx_vlm.utils import load_config

    model_id = args.model
    import mlx.core as mx

    if args.cache_limit_gb is not None:
        mx.set_cache_limit(int(args.cache_limit_gb * 1024 ** 3))
    model, processor = load(model_id)
    config = load_config(model_id)

    app = FastAPI(title="Tabularium Unlimited-OCR MLX")

    def generate(prompt: str, images: list, kwargs: dict):
        """`stream_generate`, but a GPU fault closes the process.

        After a Metal timeout every later command is refused (`SubmissionsIgnored`) as long as
        the process lives: staying up means making all the following pages fail. By exiting,
        Tabularium sees the dead server, restarts it and retries the page.
        """
        try:
            yield from stream_generate(model, processor, prompt, images, **kwargs)
        except RuntimeError as exc:
            if "[METAL]" in str(exc):
                print(f"gpu_fault: {exc}; exiting so the server can be restarted", flush=True)
                threading.Timer(0.5, lambda: os._exit(75)).start()
            raise

    def release_memory() -> None:
        """After every page: report the peak and give the cache back to the system."""
        print(f"peak_gpu_gb={mx.get_peak_memory() / 1024 ** 3:.2f}", flush=True)
        mx.clear_cache()
        mx.reset_peak_memory()

    def build_prompt(text: str, num_images: int) -> str:
        return apply_chat_template(processor, config, _normalize_text(text), num_images=num_images)

    def gen_kwargs(body: dict) -> dict:
        kwargs: dict[str, Any] = {
            "max_tokens": int(body.get("max_tokens") or args.max_tokens),
            "temperature": float(body.get("temperature") if body.get("temperature") is not None else 0.0),
            # `skip_special_tokens=False`: the `<|det|>` markers are part of the output
            # Tabularium must be able to read.
            "skip_special_tokens": False,
        }
        for key in ("top_p", "top_k", "repetition_penalty", "presence_penalty",
                    "frequency_penalty", "repetition_context_size"):
            if body.get(key) is not None:
                kwargs[key] = body[key]
        return kwargs

    @app.get("/v1/models")
    def list_models() -> dict:
        return {"object": "list", "data": [{"id": model_id, "object": "model", "created": 0}]}

    @app.get("/health")
    def health() -> dict:
        return {"status": "ok", "model": model_id}

    def completion_id() -> str:
        return "chatcmpl-" + uuid.uuid4().hex

    @app.post("/v1/chat/completions")
    def chat_completions(body: dict):
        text, images = _extract(body.get("messages") or [])
        if not images:
            return JSONResponse(
                status_code=400,
                content={"error": {"message": "nessuna immagine nella richiesta", "type": "invalid_request_error"}},
            )
        prompt = build_prompt(text, len(images))
        kwargs = gen_kwargs(body)
        created = int(time.time())
        cid = completion_id()
        include_usage = bool((body.get("stream_options") or {}).get("include_usage"))

        if not body.get("stream"):
            text_out = ""
            prompt_tokens = completion_tokens = 0
            finish = "stop"
            for result in _exclusive(lambda: generate(prompt, images, kwargs), release_memory):
                text_out += result.text
                prompt_tokens = result.prompt_tokens
                completion_tokens = result.generation_tokens
                finish = getattr(result, "finish_reason", None) or finish
            return {
                "id": cid,
                "object": "chat.completion",
                "created": created,
                "model": model_id,
                "choices": [{
                    "index": 0,
                    "message": {"role": "assistant", "content": text_out},
                    "finish_reason": finish,
                }],
                "usage": {
                    "prompt_tokens": prompt_tokens,
                    "completion_tokens": completion_tokens,
                    "total_tokens": prompt_tokens + completion_tokens,
                },
            }

        def chunk(delta: dict, finish: str | None = None) -> dict:
            return {
                "id": cid,
                "object": "chat.completion.chunk",
                "created": created,
                "model": model_id,
                "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
            }

        def event_stream():
            yield _sse(chunk({"role": "assistant", "content": ""}))
            prompt_tokens = completion_tokens = 0
            finish: str | None = None
            for result in _exclusive(lambda: generate(prompt, images, kwargs), release_memory):
                prompt_tokens = result.prompt_tokens
                completion_tokens = result.generation_tokens
                finish = getattr(result, "finish_reason", None) or finish
                if result.text:
                    yield _sse(chunk({"content": result.text}))
            yield _sse(chunk({}, finish or "stop"))
            if include_usage:
                yield _sse({
                    "id": cid, "object": "chat.completion.chunk", "created": created,
                    "model": model_id, "choices": [],
                    "usage": {
                        "prompt_tokens": prompt_tokens,
                        "completion_tokens": completion_tokens,
                        "total_tokens": prompt_tokens + completion_tokens,
                    },
                })
            yield "data: [DONE]\n\n"

        return StreamingResponse(event_stream(), media_type="text/event-stream")

    uvicorn.run(app, host=args.host, port=args.port, log_level="info")


_GPU_LOCK = threading.Lock()


_DONE = object()


class _Failed:
    def __init__(self, exc: BaseException) -> None:
        self.exc = exc


def _exclusive(generation, after):
    """Run one generation on the shared model, then `after`, with nobody else on it.

    A batch run and a prefill can reach the server together: two `stream_generate`
    on one MLX model, or `clear_cache` in the middle of a generation, is undefined.
    The generation runs in its own thread, so the lock covers the generation and not
    the client's reading pace; a reader that closes stops it at the next token.
    """
    out: queue.Queue = queue.Queue()
    stop = threading.Event()

    def run() -> None:
        try:
            with _GPU_LOCK:
                try:
                    for item in generation():
                        out.put(item)
                        if stop.is_set():
                            break
                finally:
                    after()
        except BaseException as exc:  # noqa: BLE001 - handed to the reader
            out.put(_Failed(exc))
        finally:
            out.put(_DONE)

    threading.Thread(target=run, name="mlx-generation", daemon=True).start()
    try:
        while (item := out.get()) is not _DONE:
            if isinstance(item, _Failed):
                raise item.exc
            yield item
    finally:
        stop.set()


def _sse(payload: dict) -> str:
    return "data: " + json.dumps(payload, ensure_ascii=False) + "\n\n"


if __name__ == "__main__":
    main()
