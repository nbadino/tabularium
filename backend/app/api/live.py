"""WebSocket for presence and live notifications in the Studio.

One channel per page: `/api/live/pages/{page_id}`. It only serves to *read* the state of the
collaboration (who is connected) and to receive the notice that the page changed; writes stay on
REST (`api/blocks.py`).

Authentication goes through the session cookie (or `Authorization: Bearer`), like the other
APIs. Access to the project is checked before accepting: whoever cannot see the page does not
enter the room.
"""

from __future__ import annotations

import asyncio
import os
import uuid
from urllib.parse import urlparse

from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect

from ..adapters import pages as pagestore
from ..errors import AppError
from ..services import auth as authsvc
from ..services import live

router = APIRouter(tags=["live"])

# Application close codes (4000-4999 is the protocol's free range).
WS_UNAUTHORIZED = 4401
WS_FORBIDDEN = 4403
WS_NOT_FOUND = 4404


def page_info(page_id: int) -> tuple[int, int] | None:
    """(project_id, annotation_revision) of the page, or None when it does not exist."""
    row = pagestore.get(page_id)
    if row is None:
        return None
    return int(row["project_id"]), int(row["annotation_revision"])


def authorize_page(page_id: int, user: dict | None) -> tuple[int, int, bool]:
    """(project_id, revision, can_write) — raises 404/403 when denied.

    Pure extraction of the authorisation, so it can be tested without opening a socket: the
    WebSocket calls it and translates the exception into a close code.
    """
    info = page_info(page_id)
    if info is None:
        raise AppError(404, "page_not_found")
    project_id, revision = info
    level = authsvc.require_project_access(project_id, user, write=False)
    return project_id, revision, level in ("owner", "editor")


_LOOPBACK = {"localhost", "127.0.0.1", "::1"}


def origin_allowed(headers) -> bool:
    """Browsers do not apply same-origin to WebSockets: the server has to."""
    origin = headers.get("origin")
    if origin is None:
        return True
    source = urlparse(origin)
    public = urlparse(os.environ.get("TABULARIUM_PUBLIC_URL", "").strip()).netloc
    if source.netloc and source.netloc in {
        headers.get("host"),
        headers.get("x-forwarded-host"),
        public,
    }:
        return True
    # The Vite development proxy rewrites Host, so two loopback ports are the same machine.
    host = urlparse(f"//{headers.get('host', '')}").hostname
    return source.hostname in _LOOPBACK and host in _LOOPBACK


def _resolve_user(websocket: WebSocket) -> dict | None:
    if not authsvc.auth_enabled():
        return authsvc.local_user()
    # `resolve_user` reads only cookies and headers, both present on the WebSocket.
    user = authsvc.resolve_user(websocket)  # type: ignore[arg-type]
    # Same gate as the HTTP routes: a password still to change opens nothing else.
    if user is not None and user.get("must_change_password"):
        return None
    return user


@router.websocket("/api/live/pages/{page_id}")
async def page_live(websocket: WebSocket, page_id: int) -> None:
    await websocket.accept()
    if not origin_allowed(websocket.headers):
        await websocket.close(code=WS_FORBIDDEN, reason="forbidden")
        return
    user = await asyncio.to_thread(_resolve_user, websocket)
    if user is None:
        await websocket.close(code=WS_UNAUTHORIZED, reason="auth required")
        return
    try:
        project_id, revision, can_write = await asyncio.to_thread(authorize_page, page_id, user)
    except HTTPException as exc:
        code = WS_NOT_FOUND if exc.status_code == 404 else WS_FORBIDDEN
        await websocket.close(code=code, reason="forbidden")
        return

    identity = str(user.get("id") or user.get("username") or "local")
    conn = live.Connection(
        conn_id=uuid.uuid4().hex,
        page_id=page_id,
        user_id=user.get("id"),
        username=user.get("username") or "local",
        can_write=can_write,
        color=live.color_for(identity),
        ws=websocket,
    )
    participants = await live.hub.register(conn)
    await websocket.send_json(
        {
            "type": "hello",
            "page_id": page_id,
            "project_id": project_id,
            "self": conn.public(),
            "can_write": can_write,
            "revision": revision,
            "participants": participants,
        }
    )
    # The others see the new colleague arrive; the newcomer already has the full list in
    # `hello`.
    await live.hub.announce_presence(page_id, exclude=conn.conn_id)

    try:
        while True:
            try:
                msg = await websocket.receive_json()
            except WebSocketDisconnect:
                break
            except (ValueError, RuntimeError):
                # Non-JSON payload or socket already closed: the room is left.
                break
            if not isinstance(msg, dict):
                continue
            kind = msg.get("type")
            if kind == "ping":
                await websocket.send_json({"type": "pong", "t": msg.get("t")})
            elif kind == "editing":
                conn.editing = conn.can_write and bool(msg.get("value"))
                await live.hub.broadcast(
                    page_id,
                    {
                        "type": "peer",
                        "conn_id": conn.conn_id,
                        "user_id": conn.user_id,
                        "username": conn.username,
                        "editing": conn.editing,
                    },
                    exclude=conn.conn_id,
                )
            elif kind == "cursor":
                x, y = msg.get("x"), msg.get("y")
                if isinstance(x, (int, float)) and isinstance(y, (int, float)):
                    conn.cursor = {"x": float(x), "y": float(y)}
                    await live.hub.broadcast(
                        page_id,
                        {
                            "type": "peer",
                            "conn_id": conn.conn_id,
                            "user_id": conn.user_id,
                            "username": conn.username,
                            "cursor": conn.cursor,
                        },
                        exclude=conn.conn_id,
                    )
    finally:
        remaining = await live.hub.unregister(page_id, conn.conn_id)
        if remaining is not None:
            await live.hub.broadcast(page_id, live.hub.presence_message(page_id))
