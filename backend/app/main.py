"""Tabularium — entry point FastAPI.

Avvio:  uvicorn app.main:app --port 8787
"""

from __future__ import annotations

import asyncio
import logging
import os
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import config
from .api import register_routers
from .db import init_db
from .errors import AppError
from .services.i18n import localize_detail, parse_lang


def _assert_single_process() -> None:
    """One process is a design constraint (program.md D8), not a tuning default.

    Downloads, training jobs and the live channel keep state in process memory. A
    second worker duplicates the jobs and splits the sessions, so it has to fail here
    instead of producing two half-working applications.
    """
    raw = os.environ.get("WEB_CONCURRENCY", "").strip()
    if raw.isdigit() and int(raw) > 1:
        raise RuntimeError(
            f"WEB_CONCURRENCY={raw}: Tabularium must run as a single process "
            "(downloads, jobs and live presence are in-process state)"
        )


@asynccontextmanager
async def lifespan(_app: FastAPI):
    _assert_single_process()
    if not config.auth_enabled():
        # R12: auth off is for tests and single-user loopback use. Say it loudly,
        # because every request then runs as the local administrator.
        logging.getLogger("tabularium").warning(
            "TABULARIUM_AUTH=off: every request runs as administrator. "
            "Never expose this instance beyond localhost."
        )
    init_db()
    # The live channel is notified by synchronous endpoints (which run in a worker thread) from
    # a different loop: without this reference the `publish` calls would have nowhere to land.
    from .services import live as livesvc

    livesvc.hub.bind_loop(asyncio.get_running_loop())
    from .services import backup as backupsvc
    from .services import benchmark as benchsvc
    from .services import cloud_manager, consensus, recognition, serve_manager, trainer

    db_check = backupsvc.integrity()
    if not db_check["ok"]:
        detail = "; ".join(db_check.get("messages") or ["integrity check failed"])
        raise RuntimeError(f"the database failed its integrity check at startup: {detail}")
    # Does not block the start: whoever lost the key must be able to enter and type the
    # credentials again. But they must know it before looking for them in the UI.
    from .services import vault

    # When installed there is no setup script: the key is born at first start, but never over
    # credentials already saved with another key.
    if not vault.unreadable_names():
        config.ensure_vault_key()
    if problem := vault.key_problem():
        logging.getLogger("uvicorn.error").warning(problem)
    from .services import setup_token

    setup_token.announce()
    trainer.reconcile_jobs()
    serve_manager.reconcile_jobs()
    recognition.reconcile_runs()
    consensus.reconcile_runs()
    benchsvc.reconcile_benchmarks()
    cloud_manager.reconcile_tunnel()
    cloud_manager.reconcile_cloud_resources()
    from .services import auto_training

    auto_training.reconcile_jobs()
    from .services import trash as trashsvc

    trashsvc.purge_expired_trash()
    trashsvc.start_cleanup_thread()
    if config.CONTENT_HASH_BACKFILL:
        from .services import content_identity

        content_identity.start_backfill_thread()
    yield


app = FastAPI(title=config.APP_NAME, version=config.VERSION, lifespan=lifespan)


@app.exception_handler(AppError)
async def app_error_handler(request: Request, exc: AppError) -> JSONResponse:
    """Emit structured {code, params, detail} error payloads localised via Accept-Language."""
    lang = parse_lang(request.headers.get("accept-language"))
    detail = exc.render_detail(lang)
    return JSONResponse(
        status_code=exc.status_code,
        content={"code": exc.code, "params": exc.params, "detail": detail},
        headers=exc.headers,
    )


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(
    request: Request, exc: RequestValidationError
) -> JSONResponse:
    """Preserve FastAPI's validation error list in `detail` while emitting structured code."""
    return JSONResponse(
        status_code=422,
        content={
            "code": "validation_error",
            "params": {},
            "detail": jsonable_encoder(exc.errors()),
        },
    )


@app.exception_handler(StarletteHTTPException)
async def http_exception_handler(request: Request, exc: StarletteHTTPException) -> JSONResponse:
    """Fallback handler for Starlette/FastAPI HTTPException outside AppError."""
    lang = parse_lang(request.headers.get("accept-language"))
    detail = exc.detail
    if isinstance(detail, str) and not request.url.path.startswith("/api"):
        return JSONResponse(
            status_code=exc.status_code, content={"detail": detail}, headers=exc.headers
        )
    if isinstance(detail, str):
        detail = localize_detail(detail, lang)
    code = "not_found_generic" if exc.status_code == 404 else f"http_{exc.status_code}"
    return JSONResponse(
        status_code=exc.status_code,
        content={"code": code, "params": {}, "detail": detail},
        headers=exc.headers,
    )


# No CORS: the SPA is same-origin in production and the Vite dev server proxies /api
# (frontend/vite.config.ts), so no cross-origin page ever needs credentialed access.


@app.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "same-origin")
    response.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
    response.headers.setdefault(
        "Content-Security-Policy",
        "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; "
        "script-src 'self'; connect-src 'self'",
    )
    return response


register_routers(app)

# --- Built frontend (single process, M8) ---------------------------------------
# When `frontend/dist` exists the backend serves it directly: the user starts a single process.
# The API routes (registered earlier) keep priority; a catch-all serves index.html for SPA deep
# links.
_dist = config.FRONTEND_DIST
if _dist.exists():
    from fastapi.responses import FileResponse

    if (_dist / "assets").exists():
        from fastapi.staticfiles import StaticFiles as _SF

        class _HashedAssets(_SF):
            """Assets with a hashed name: very long cache and `immutable`. The name changes at
            every build, so an old entry can never serve new code."""

            def file_response(self, *args, **kwargs):  # type: ignore[override]
                resp = super().file_response(*args, **kwargs)
                resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
                return resp

        app.mount("/assets", _HashedAssets(directory=_dist / "assets"), name="assets")

    _index = _dist / "index.html"
    _dist_root = _dist.resolve()

    @app.get("/{full_path:path}", include_in_schema=False)
    async def spa(full_path: str):
        if full_path.startswith("api/"):
            raise AppError(404, "not_found_generic")
        # The HTML must NEVER be taken from the browser cache: it points to assets with a hashed
        # name and an old entry was the cause of the "old JavaScript at every build" —
        # `no-store` makes that impossible: once this entry is in the cache, no more hard
        # refreshes.
        no_store = {"Cache-Control": "no-store"}
        # resolve() before the containment check: `is_relative_to` compares text, so
        # an unresolved `dist/../../.env` would pass and leak any readable file.
        candidate = (_dist / full_path).resolve()
        if full_path and candidate.is_relative_to(_dist_root) and candidate.is_file():
            return FileResponse(candidate, headers=no_store)
        if _index.exists():
            return FileResponse(_index, media_type="text/html", headers=no_store)
        raise AppError(404, "not_found_generic")
