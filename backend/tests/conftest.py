"""Global fixtures: a temporary DB isolated for every test run.

It must be imported before the app's modules: it sets TABULARIUM_ROOT to a temporary directory
so config.py and db.py point to a clean DB.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import sqlite3
import sys
import tempfile
from contextlib import contextmanager
from http.cookies import SimpleCookie
from pathlib import Path

import pytest

# Temp root shared by the whole test session.
_TMP_ROOT = Path(tempfile.mkdtemp(prefix="tabularium-tests-"))
os.environ["TABULARIUM_ROOT"] = str(_TMP_ROOT)
# The tests of the historical suite are single-user: the auth mode must be disabled BEFORE
# importing the app's modules (config.AUTH_MODE is read at import).
os.environ["TABULARIUM_AUTH"] = "off"
# No background hashing thread racing the fixtures (test_upload_dedup calls backfill).
os.environ["TABULARIUM_CONTENT_HASH_BACKFILL"] = "0"


def pytest_unconfigure():
    """Remove this process's root (every xdist worker has its own)."""
    shutil.rmtree(_TMP_ROOT, ignore_errors=True)


@pytest.fixture(autouse=True)
def _no_background_runtime_install():
    """`list_models` installs the Paddle runtime (over 1 GB) in a background thread.

    Its own patch, not the shared `monkeypatch`: requested here, that fixture would be undone
    after the test files' own fixtures and put back what they had just restored.
    """
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr("app.services.model_registry.ensure_runtime_async", lambda _adapter_id: None)
        yield


@pytest.fixture(autouse=True)
def _no_leftover_project_folders():
    """Remove the folders of projects the shared database does not know.

    Some tests recreate the database, so project ids start again from 1 and a new project
    would find on disk the runs, uploads and datasets of an earlier test.
    """
    projects = _TMP_ROOT / "projects"
    if projects.is_dir():
        known: set[str] = set()
        database = _TMP_ROOT / "tabularium.db"
        if database.exists():
            conn = sqlite3.connect(database)
            try:
                known = {str(row[0]) for row in conn.execute("SELECT id FROM projects")}
            except sqlite3.OperationalError:  # a test left the database without its schema
                known = set()
            finally:
                conn.close()
        for folder in projects.iterdir():
            if folder.name not in known:
                shutil.rmtree(folder, ignore_errors=True)
    yield


if sys.version_info >= (3, 12):
    # Starlette 1.6 + AnyIO 4 can hang in the portal used by ``starlette.testclient.TestClient``
    # even before the first request, on Python 3.12/3.13 too. We use the direct ASGI client
    # itself to keep the suite synchronous without introducing a workaround in the runtime. We
    # keep the synchronous contract of the tests, but run the app in a dedicated asyncio loop
    # through ASGITransport. This is a compatibility measure of the suite, not a patch of the
    # production runtime.
    import anyio.to_thread
    import httpx2 as _httpx
    from fastapi import testclient as _fastapi_testclient

    async def _run_direct(func, *args, **kwargs):
        # These are AnyIO run_sync controls, not arguments for the wrapped
        # callable (notably ``open`` has a strict positional signature).
        for key in ("limiter", "abandon_on_cancel", "cancellable"):
            kwargs.pop(key, None)
        return func(*args, **kwargs)

    class _Py314TestClient:
        __test__ = False

        def __init__(self, app, *args, **kwargs):
            self.app = app
            self.base_url = kwargs.pop("base_url", "http://testserver")
            self.follow_redirects = kwargs.pop("follow_redirects", True)
            self.headers = kwargs.pop("headers", None)
            self.client = kwargs.pop("client", ("testclient", 50000))
            self.cookies = {}
            initial_cookies = kwargs.pop("cookies", None)
            if initial_cookies:
                self.cookies.update(dict(initial_cookies))

        async def _request(self, method, url, **kwargs):
            # Starlette delegates sync endpoints to this function. The normal
            # worker-thread path is the part that deadlocks under Python 3.14.
            anyio.to_thread.run_sync = _run_direct
            headers = dict(self.headers or {})
            if self.cookies:
                headers["cookie"] = "; ".join(
                    f"{key}={value}" for key, value in self.cookies.items()
                )
            async with self.app.router.lifespan_context(self.app):
                async with _httpx.AsyncClient(
                    transport=_httpx.ASGITransport(app=self.app, client=self.client),
                    base_url=self.base_url,
                    follow_redirects=self.follow_redirects,
                    headers=headers,
                ) as client:
                    response = await client.request(method, url, **kwargs)
                    for raw_cookie in response.headers.get_list("set-cookie"):
                        parsed = SimpleCookie()
                        parsed.load(raw_cookie)
                        self.cookies.update({key: morsel.value for key, morsel in parsed.items()})
                    return response

        def request(self, method, url, **kwargs):
            return asyncio.run(self._request(method, url, **kwargs))

        def get(self, url, **kwargs):
            return self.request("GET", url, **kwargs)

        def post(self, url, **kwargs):
            return self.request("POST", url, **kwargs)

        def put(self, url, **kwargs):
            return self.request("PUT", url, **kwargs)

        def patch(self, url, **kwargs):
            return self.request("PATCH", url, **kwargs)

        def delete(self, url, **kwargs):
            return self.request("DELETE", url, **kwargs)

        def options(self, url, **kwargs):
            return self.request("OPTIONS", url, **kwargs)

        @contextmanager
        def stream(self, method, url, **kwargs):
            # ASGITransport buffers the response in this compatibility client;
            # the returned Response still exposes ``iter_lines`` and keeps the
            # synchronous TestClient contract used by the SSE tests.
            yield self.request(method, url, **kwargs)

        def __enter__(self):
            return self

        def close(self):
            return None

        def __exit__(self, exc_type, exc, tb):
            self.close()

    _fastapi_testclient.TestClient = _Py314TestClient
