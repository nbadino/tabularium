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
import zipfile
from types import SimpleNamespace

import httpx
from app.api import live as liveapi
from app.api import models as modelsapi
from app.api import projects as projectsapi
from app.api import xml_imports as xmlapi
from app.db import connect
from app.main import app
from app.services import model_registry, xml_import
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


def test_import_uploaded_folder_does_not_block_event_loop(monkeypatch):
    """Every disk and SQLite step of an image upload runs on a worker thread.

    The threads are checked rather than the elapsed time, which depends on how busy the machine is.
    """
    pngs = [(f"scan_{i:02d}.png", _make_png(i)) for i in range(2)]
    loop_thread_id: int | None = None
    threads: dict[str, set[int]] = {}

    def traced(step: str, func):
        def run(*args, **kwargs):
            threads.setdefault(step, set()).add(threading.get_ident())
            return func(*args, **kwargs)

        return run

    def traced_destination(*args):
        path = upload_destination(*args)

        def open_file(mode: str):
            out = path.open(mode)
            return SimpleNamespace(
                write=traced("write", out.write), close=traced("close", out.close)
            )

        return SimpleNamespace(open=traced("open", open_file))

    upload_destination = projectsapi._upload_destination
    monkeypatch.setattr(
        projectsapi, "_upload_destination", traced("destination", traced_destination)
    )
    for step in ("_prepare_upload_session", "_finalize_upload_session"):
        monkeypatch.setattr(projectsapi, step, traced(step, getattr(projectsapi, step)))

    async def scenario() -> None:
        nonlocal loop_thread_id
        loop_thread_id = threading.get_ident()
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                created = await client.post("/api/projects", json={"name": "NonBlockingUpload"})
                assert created.status_code == 201
                resp = await client.post(
                    f"/api/projects/{created.json()['id']}/import-upload",
                    files=[("files", (name, data, "image/png")) for name, data in pngs],
                )
                assert resp.status_code == 200, resp.text
                assert resp.json()["registered"] == len(pngs)

    asyncio.run(scenario())
    assert set(threads) == {
        "_prepare_upload_session",
        "destination",
        "open",
        "write",
        "close",
        "_finalize_upload_session",
    }
    on_loop = sorted(step for step, ids in threads.items() if loop_thread_id in ids)
    assert not on_loop, f"run on the event loop: {on_loop}"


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


def _make_page_xml_zip(num_pages: int, *, regions_per_page: int = 8) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for i in range(num_pages):
            filename = f"folio_{i:04d}.png"
            regions = "\n".join(
                f'    <TextRegion id="r{j}" type="paragraph">'
                f'<Coords points="10,{10 + j * 25} 380,{10 + j * 25} 380,{30 + j * 25} 10,{30 + j * 25}"/>'
                f'<TextLine id="l{j}"><TextEquiv><Unicode>Line {j} on {filename}</Unicode></TextEquiv></TextLine>'
                f"</TextRegion>"
                for j in range(regions_per_page)
            )
            xml_bytes = (
                '<?xml version="1.0" encoding="UTF-8"?>\n'
                '<PcGts xmlns="http://schema.primaresearch.org/PAGE/gts/pagecontent/2019-07-15">\n'
                f'  <Page imageFilename="{filename}" imageWidth="400" imageHeight="600">\n'
                f"{regions}\n"
                "  </Page>\n"
                "</PcGts>\n"
            ).encode("utf-8")
            zf.writestr(f"folio_{i:04d}.xml", xml_bytes)
    return buf.getvalue()


def test_xml_import_preview_and_commit_do_not_block_event_loop(monkeypatch):
    """Multi-page XML preview and commit offload blocking work so /api/health never stalls."""
    num_pages = 12
    archive = _make_page_xml_zip(num_pages)

    orig_project_or_404 = xmlapi._project_or_404
    orig_preview = xml_import.preview_import
    orig_commit = xml_import.commit_import

    loop_thread_id: int | None = None
    project_check_threads: list[int] = []
    preview_threads: list[int] = []
    commit_threads: list[int] = []

    def traced_project_or_404(project_id: int) -> None:
        project_check_threads.append(threading.get_ident())
        return orig_project_or_404(project_id)

    def slowed_preview(project_id: int, uploads, *, lang: str = "en") -> dict:
        preview_threads.append(threading.get_ident())
        # Simulate heavy XML archive analysis (500 ms) that would stall the loop if run inline.
        time.sleep(0.5)
        return orig_preview(project_id, uploads, lang=lang)

    def slowed_commit(project_id: int, uploads, *, mode="replace_drafts", lang: str = "en") -> dict:
        commit_threads.append(threading.get_ident())
        # Simulate heavy XML parsing + SQLite writes (500 ms) that would stall the loop if run inline.
        time.sleep(0.5)
        return orig_commit(project_id, uploads, mode=mode, lang=lang)

    async def scenario() -> None:
        nonlocal loop_thread_id
        loop_thread_id = threading.get_ident()
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                created = await client.post("/api/projects", json={"name": "NonBlockingXmlImport"})
                assert created.status_code == 201
                project_id = created.json()["id"]

                with connect() as conn:
                    conn.executemany(
                        "INSERT INTO pages (project_id, rel_path, abs_path, width, height, status) "
                        "VALUES (?, ?, ?, 400, 600, 'new')",
                        [
                            (project_id, f"folio_{i:04d}.png", f"/tmp/fake/folio_{i:04d}.png")
                            for i in range(num_pages)
                        ],
                    )

                # Warm up FastAPI's one-time lazy route-dependant compilation so it does
                # not skew the event-loop lag measurement on the first request to this route.
                warmup_health = await client.get("/api/health")
                assert warmup_health.status_code == 200
                warmup_preview = await client.post(
                    f"/api/projects/{project_id}/import-annotations/preview",
                    files=[("files", ("warmup.zip", _make_page_xml_zip(1), "application/zip"))],
                )
                assert warmup_preview.status_code == 200, warmup_preview.text

                monkeypatch.setattr(xmlapi, "_project_or_404", traced_project_or_404)
                monkeypatch.setattr(xml_import, "preview_import", slowed_preview)
                monkeypatch.setattr(xml_import, "commit_import", slowed_commit)

                # 1. Preview endpoint must keep event loop and /api/health responsive.
                stop_preview = asyncio.Event()
                lag_task = asyncio.create_task(_measure_loop_lag(stop_preview))
                health_task = asyncio.create_task(_probe_health(client, stop_preview))

                prev_resp = await client.post(
                    f"/api/projects/{project_id}/import-annotations/preview",
                    files=[("files", ("batch.zip", archive, "application/zip"))],
                )
                stop_preview.set()
                preview_lag_ms = await lag_task
                preview_health_ms, preview_probes = await health_task

                assert prev_resp.status_code == 200, prev_resp.text
                assert prev_resp.json()["matched_count"] == num_pages
                assert preview_probes >= 3
                assert preview_lag_ms < 250.0, (
                    f"event loop stalled for {preview_lag_ms:.1f} ms during XML import preview"
                )
                assert preview_health_ms < 250.0, (
                    f"/api/health stalled for {preview_health_ms:.1f} ms during XML import preview"
                )

                # 2. Commit endpoint must keep event loop and /api/health responsive.
                stop_commit = asyncio.Event()
                lag_task = asyncio.create_task(_measure_loop_lag(stop_commit))
                health_task = asyncio.create_task(_probe_health(client, stop_commit))

                commit_resp = await client.post(
                    f"/api/projects/{project_id}/import-annotations",
                    files=[("files", ("batch.zip", archive, "application/zip"))],
                    data={"mode": "replace"},
                )
                stop_commit.set()
                commit_lag_ms = await lag_task
                commit_health_ms, commit_probes = await health_task

                assert commit_resp.status_code == 200, commit_resp.text
                assert commit_resp.json()["pages_updated"] == num_pages
                assert commit_probes >= 3
                assert commit_lag_ms < 250.0, (
                    f"event loop stalled for {commit_lag_ms:.1f} ms during XML import commit"
                )
                assert commit_health_ms < 250.0, (
                    f"/api/health stalled for {commit_health_ms:.1f} ms during XML import commit"
                )

    asyncio.run(scenario())
    assert len(project_check_threads) == 2
    assert all(tid != loop_thread_id for tid in project_check_threads)
    assert preview_threads and all(tid != loop_thread_id for tid in preview_threads)
    assert commit_threads and all(tid != loop_thread_id for tid in commit_threads)
