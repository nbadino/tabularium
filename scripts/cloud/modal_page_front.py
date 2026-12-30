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

import httpx
from fastapi import HTTPException, Request
from fastapi.responses import StreamingResponse

app = importlib.import_module(os.environ["TABULARIUM_PAGE_GATEWAY"]).app
VLLM_URL = os.environ.get("TABULARIUM_PAGE_VLLM_URL", "").rstrip("/")


async def forward(path: str, request: Request) -> StreamingResponse:
    """Pass the call to vLLM, which checks the key itself, and stream its answer back."""
    client = httpx.AsyncClient(timeout=None)
    headers = {
        name: request.headers[name]
        for name in ("authorization", "content-type", "accept")
        if name in request.headers
    }
    try:
        upstream = await client.send(
            client.build_request(
                request.method,
                f"{VLLM_URL}/v1/{path}",
                content=await request.body(),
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
    given = request.headers.get("authorization", "").removeprefix("Bearer ")
    if expected and not hmac.compare_digest(given.encode(), expected.encode()):
        raise HTTPException(status_code=401, detail="Invalid API key")
    return {"object": "list", "data": [{"id": os.environ["TABULARIUM_PAGE_MODEL"]}]}


if VLLM_URL:
    app.add_api_route("/v1/{path:path}", forward, methods=["GET", "POST"], response_model=None)
else:
    app.add_api_route("/v1/models", list_models, methods=["GET"])
