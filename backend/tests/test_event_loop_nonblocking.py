"""Regression tests ensuring async handlers keep the event loop responsive.

Tabularium runs in a single Uvicorn process sharing one asyncio event loop.
These tests verify that blocking disk/image/SQLite operations in async handlers
are offloaded to worker threads so concurrent `/api/health` probes and event-loop
ticks do not stall.
"""

from __future__ import annotations

import asyncio
import io
import threading
import time

import httpx
from app.api import live as liveapi
from app.api import models as modelsapi
from app.main import app
from app.services import model_registry
from PIL import Image


def _make_png(seed: int, size: tuple[int, int] = (800, 1000)) -> bytes:
    img = Image.new("RGB", size, color=(240 - (seed % 20), 230, 220))
    px = img.load()
    for y in range(0, size[1], 16):
        for x in range(0, size[0], 4):
            px[x, y] = ((x + seed * 17) % 256, (y + seed * 29) % 256, (seed * 47) % 256)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


async def _measure_loop_lag(stop: asyncio.Event, interval: float = 0.005) -> float:
    max_lag_ms = 0.0
    while not stop.is_set():
        t0 = time.perf_counter()
        await asyncio.sleep(interval)
        lag_ms = max(0.0, (time.perf_counter() - t0 - interval) * 1000.0)
        if lag_ms > max_lag_ms:
            max_lag_ms = lag_ms
    return max_lag_ms


async def _probe_health(client: httpx.AsyncClient, stop: asyncio.Event) -> tuple[float, int]:
    max_ms = 0.0
    count = 0
    while not stop.is_set():
        t0 = time.perf_counter()
        resp = await client.get("/api/health")
        assert resp.status_code == 200
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        if elapsed_ms > max_ms:
            max_ms = elapsed_ms
        count += 1
        await asyncio.sleep(0.005)
    return max_ms, count


def test_import_uploaded_folder_does_not_block_event_loop():
    """Concurrent /api/health probes and event-loop ticks stay responsive during PNG uploads."""
    pngs = [(f"scan_{i:02d}.png", _make_png(i)) for i in range(8)]

    async def scenario() -> None:
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                created = await client.post("/api/projects", json={"name": "NonBlockingUpload"})
                assert created.status_code == 201
                project_id = created.json()["id"]

                files = [("files", (name, data, "image/png")) for name, data in pngs]
                stop = asyncio.Event()
                lag_task = asyncio.create_task(_measure_loop_lag(stop))
                health_task = asyncio.create_task(_probe_health(client, stop))

                resp = await client.post(
                    f"/api/projects/{project_id}/import-upload",
                    files=files,
                )
                stop.set()
                max_lag_ms = await lag_task
                max_health_ms, probe_count = await health_task

                assert resp.status_code == 200, resp.text
                assert resp.json()["registered"] == len(pngs)
                assert probe_count >= 1
                assert max_lag_ms < 80.0, (
                    f"event loop stalled for {max_lag_ms:.1f} ms during import-upload"
                )
                assert max_health_ms < 120.0, (
                    f"/api/health stalled for {max_health_ms:.1f} ms during import-upload"
                )

    asyncio.run(scenario())


def test_zip_upload_chunk_does_not_block_event_loop(monkeypatch):
    """Writing a ZIP chunk runs on a worker thread, keeping /api/health responsive."""
    from app.services import zip_import

    orig_append = zip_import.append_chunk
    loop_thread_id = threading.get_ident()
    append_thread_ids: list[int] = []

    def slowed_append(project_id: int, upload_id: str, offset: int, data: bytes) -> dict:
        append_thread_ids.append(threading.get_ident())
        # Simulate slow disk flush (150 ms) that would stall the loop if called synchronously.
        time.sleep(0.15)
        return orig_append(project_id, upload_id, offset, data)

    monkeypatch.setattr(zip_import, "append_chunk", slowed_append)

    async def scenario() -> None:
        nonlocal loop_thread_id
        loop_thread_id = threading.get_ident()
        chunk = b"P" * (1024 * 1024)
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                created = await client.post("/api/projects", json={"name": "NonBlockingZip"})
                assert created.status_code == 201
                project_id = created.json()["id"]

                start = await client.post(
                    f"/api/projects/{project_id}/zip-uploads",
                    json={"filename": "bundle.zip", "size": len(chunk)},
                )
                assert start.status_code == 201
                upload_id = start.json()["upload_id"]

                stop = asyncio.Event()
                lag_task = asyncio.create_task(_measure_loop_lag(stop))
                health_task = asyncio.create_task(_probe_health(client, stop))

                resp = await client.put(
                    f"/api/projects/{project_id}/zip-uploads/{upload_id}",
                    params={"offset": 0},
                    content=chunk,
                )
                stop.set()
                max_lag_ms = await lag_task
                max_health_ms, probe_count = await health_task

                assert resp.status_code == 200, resp.text
                assert resp.json()["received"] == len(chunk)
                assert append_thread_ids and append_thread_ids[0] != loop_thread_id
                assert probe_count >= 3
                assert max_lag_ms < 50.0, (
                    f"event loop stalled for {max_lag_ms:.1f} ms during zip upload_chunk"
                )
                assert max_health_ms < 80.0, (
                    f"/api/health stalled for {max_health_ms:.1f} ms during zip upload_chunk"
                )

    asyncio.run(scenario())


def test_stream_model_download_offloads_poll_to_worker_thread(monkeypatch):
    """SSE polling in stream_model_download executes install_state and download_log_tail off the loop."""
    loop_thread_id: int | None = None
    state_threads: list[int] = []
    tail_threads: list[int] = []

    def fake_install_state(adapter_id: str) -> dict:
        state_threads.append(threading.get_ident())
        return {
            "adapter_id": adapter_id,
            "installed": True,
            "downloading": False,
            "state": "installed",
        }

    def fake_log_tail(adapter_id: str) -> str:
        tail_threads.append(threading.get_ident())
        return "done"

    real_sleep = asyncio.sleep

    async def fast_sleep(_delay: float) -> None:
        await real_sleep(0)

    monkeypatch.setattr(model_registry, "install_state", fake_install_state)
    monkeypatch.setattr(model_registry, "download_log_tail", fake_log_tail)
    monkeypatch.setattr(modelsapi.asyncio, "sleep", fast_sleep)

    async def scenario() -> None:
        nonlocal loop_thread_id
        loop_thread_id = threading.get_ident()
        resp = modelsapi.stream_model_download("dummy-adapter", _user={"id": 1})
        chunks = [chunk async for chunk in resp.body_iterator]
        assert any('"state": "done"' in c for c in chunks)

    asyncio.run(scenario())
    assert state_threads and all(tid != loop_thread_id for tid in state_threads)
    assert tail_threads and all(tid != loop_thread_id for tid in tail_threads)


def test_page_live_offloads_auth_to_worker_thread(monkeypatch):
    """WebSocket connect offloads _resolve_user and authorize_page off the event loop."""
    loop_thread_id: int | None = None
    resolve_threads: list[int] = []
    auth_threads: list[int] = []

    class StubWebSocket:
        def __init__(self) -> None:
            self.headers: dict[str, str] = {}
            self.accepted = False
            self.closed: tuple[int, str] | None = None
            self.sent: list[dict] = []

        async def accept(self) -> None:
            self.accepted = True

        async def close(self, code: int = 1000, reason: str = "") -> None:
            self.closed = (code, reason)

        async def send_json(self, payload: dict) -> None:
            self.sent.append(payload)

        async def receive_json(self) -> dict:
            raise liveapi.WebSocketDisconnect()

    def fake_resolve_user(_ws):
        resolve_threads.append(threading.get_ident())
        return {"id": 1, "username": "alice"}

    def fake_authorize_page(page_id: int, user: dict | None):
        auth_threads.append(threading.get_ident())
        return (10, 3, True)

    monkeypatch.setattr(liveapi, "_resolve_user", fake_resolve_user)
    monkeypatch.setattr(liveapi, "authorize_page", fake_authorize_page)

    async def scenario() -> None:
        nonlocal loop_thread_id
        loop_thread_id = threading.get_ident()
        ws = StubWebSocket()
        await liveapi.page_live(ws, page_id=42)
        assert ws.accepted
        assert ws.closed is None
        assert ws.sent and ws.sent[0]["type"] == "hello"
        assert ws.sent[0]["page_id"] == 42

    asyncio.run(scenario())
    assert (
        resolve_threads == [tid for tid in resolve_threads if tid != loop_thread_id]
        and resolve_threads
    )
    assert auth_threads == [tid for tid in auth_threads if tid != loop_thread_id] and auth_threads
