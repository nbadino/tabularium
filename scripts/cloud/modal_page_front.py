"""Public port of a Modal container whose model reads pages through a vendor service.

On Vast.ai the vendor gateway (`*_native_gateway.py`) and vLLM have a port each, reached through
the tunnel. Modal publishes one port: this module adds `/v1` to the unmodified gateway, so that
`/parse`, `/health` and the OpenAI API answer at one address.

  TABULARIUM_PAGE_GATEWAY   module of the gateway, e.g. `mineru_native_gateway`
  TABULARIUM_PAGE_VLLM_URL  vLLM inside the container; empty when the gateway runs the model
  TABULARIUM_PAGE_MODEL     model name to list when there is no vLLM to ask
"""

from __future__ import annotations

import hmac
import importlib
import os
from urllib.parse import unquote

import httpx
from fastapi import HTTPException, Request
from fastapi.responses import StreamingResponse

app = importlib.import_module(os.environ["TABULARIUM_PAGE_GATEWAY"]).app
VLLM_URL = os.environ.get("TABULARIUM_PAGE_VLLM_URL", "").rstrip("/")
MAX_BODY_BYTES = int(os.environ.get("TABULARIUM_PAGE_MAX_BODY_BYTES", str(64 * 1024 * 1024)))
UPSTREAM_TIMEOUT_S = float(os.environ.get("TABULARIUM_PAGE_UPSTREAM_TIMEOUT_S", "600"))


def _validate_v1_path(path: str) -> str:
    decoded = unquote(path)
    for candidate in (path, decoded):
        if "\\" in candidate or any(part in {".", ".."} for part in candidate.split("/")):
            raise HTTPException(status_code=400, detail="Invalid path")
    target = f"{VLLM_URL}/v1/{path}"
    if not httpx.URL(target).path.startswith("/v1/"):
        raise HTTPException(status_code=400, detail="Invalid path")
    return target


async def _read_bounded_body(request: Request) -> bytes:
    content_length = request.headers.get("content-length")
    if content_length is not None:
        try:
            declared = int(content_length)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Invalid Content-Length") from exc
        if declared < 0:
            raise HTTPException(status_code=400, detail="Invalid Content-Length")
        if declared > MAX_BODY_BYTES:
            raise HTTPException(status_code=413, detail="Request body too large")
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > MAX_BODY_BYTES:
            raise HTTPException(status_code=413, detail="Request body too large")
        chunks.append(chunk)
    return b"".join(chunks)


async def forward(path: str, request: Request) -> StreamingResponse:
    """Pass the call to vLLM, which checks the key itself, and stream its answer back."""
    target_url = _validate_v1_path(path)
    body_bytes = await _read_bounded_body(request)
    timeout = httpx.Timeout(connect=10.0, read=UPSTREAM_TIMEOUT_S, write=60.0, pool=10.0)
    client = httpx.AsyncClient(timeout=timeout)
    headers = {
        name: request.headers[name]
        for name in ("authorization", "content-type", "accept")
        if name in request.headers
    }
    try:
        upstream = await client.send(
            client.build_request(
                request.method,
                target_url,
                content=body_bytes,
                headers={**headers, "accept-encoding": "identity"},
            ),
            stream=True,
        )
    except httpx.HTTPError as exc:
        await client.aclose()
        raise HTTPException(status_code=502, detail="the model server does not answer") from exc

    async def body():
        try:
            async for chunk in upstream.aiter_raw():
                yield chunk
        finally:
            await upstream.aclose()
            await client.aclose()

    return StreamingResponse(
        body(),
        status_code=upstream.status_code,
        media_type=upstream.headers.get("content-type"),
    )


async def list_models(request: Request) -> dict:
    expected = os.environ.get("TABULARIUM_SERVER_API_KEY", "")
    auth = request.headers.get("authorization", "")
    if expected:
        if not auth.startswith("Bearer "):
            raise HTTPException(status_code=401, detail="Invalid API key")
        given = auth.removeprefix("Bearer ")
        if not hmac.compare_digest(given.encode(), expected.encode()):
            raise HTTPException(status_code=401, detail="Invalid API key")
    return {"object": "list", "data": [{"id": os.environ["TABULARIUM_PAGE_MODEL"]}]}


if VLLM_URL:
    app.add_api_route("/v1/{path:path}", forward, methods=["GET", "POST"], response_model=None)
else:
    app.add_api_route("/v1/models", list_models, methods=["GET"])
