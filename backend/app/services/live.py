"""The Studio's live channel: presence and change notifications.

The WebSocket is **push only**. Writes stay on REST: validation, audit and optimistic revision
live there, and this module does not know the database. It serves two things:

- saying who is connected to the page (presence, "who is writing");
- telling the *others* that the page changed, so their canvas realigns without them having to
  reload or overwrite.

It runs in memory, so it holds for the backend's **single process** — which is the supported
scenario (one dashboard process). With several workers an external broker would be needed: the
boundary is here, in `publish`.
"""

from __future__ import annotations

import asyncio
import hashlib
from dataclasses import dataclass, field
from typing import Any

# Distinct colours, readable on the Studio's light ground. A user's colour is stable (derived
# from the identity), so the same person always has the same tint between one session and the
# next.
_PALETTE = (
    "#2563eb",
    "#059669",
    "#d97706",
    "#7c3aed",
    "#db2777",
    "#0891b2",
    "#65a30d",
    "#dc2626",
    "#4f46e5",
    "#0d9488",
)


def color_for(seed: str | None) -> str:
    """Stable colour for an identity (id or username)."""
    if not seed:
        return _PALETTE[0]
    digest = hashlib.sha1(seed.encode("utf-8")).hexdigest()
    return _PALETTE[int(digest[:8], 16) % len(_PALETTE)]


@dataclass
class Connection:
    """A WebSocket connection open on a page."""

    conn_id: str
    page_id: int
    user_id: int | None
    username: str
    can_write: bool
    color: str
    ws: Any
    editing: bool = False
    cursor: dict | None = field(default=None)

    def public(self) -> dict:
        """Shared representation: never the socket."""
        return {
            "conn_id": self.conn_id,
            "user_id": self.user_id,
            "username": self.username,
            "color": self.color,
            "editing": self.editing,
            "can_write": self.can_write,
        }


DEFAULT_SEND_TIMEOUT_S = 2.0


class LiveHub:
    """Rooms per page. All mutations run on the loop; `publish` is the only door meant to be
    called from a worker thread."""

    def __init__(self, send_timeout: float = DEFAULT_SEND_TIMEOUT_S) -> None:
        self._rooms: dict[int, dict[str, Connection]] = {}
        self._loop: asyncio.AbstractEventLoop | None = None
        self._send_timeout = send_timeout

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def _room(self, page_id: int) -> dict[str, Connection]:
        return self._rooms.setdefault(page_id, {})

    def participants(self, page_id: int) -> list[dict]:
        return [conn.public() for conn in self._room(page_id).values()]

    def active_rooms(self) -> int:
        return len(self._rooms)

    def presence_message(self, page_id: int) -> dict:
        return {
            "type": "presence",
            "page_id": page_id,
            "participants": self.participants(page_id),
        }

    async def register(self, conn: Connection) -> list[dict]:
        if self._loop is None:
            try:
                self._loop = asyncio.get_running_loop()
            except RuntimeError:
                pass
        self._room(conn.page_id)[conn.conn_id] = conn
        return self.participants(conn.page_id)

    async def unregister(self, page_id: int, conn_id: str) -> list[dict] | None:
        room = self._rooms.get(page_id)
        if room is None:
            return None
        room.pop(conn_id, None)
        if not room:
            self._rooms.pop(page_id, None)
            return None
        return self.participants(page_id)

    async def broadcast(self, page_id: int, message: dict, exclude: str | None = None) -> None:
        room = self._rooms.get(page_id)
        if not room:
            return
        targets = [(conn_id, conn) for conn_id, conn in list(room.items()) if conn_id != exclude]
        if not targets:
            return

        async def _send(conn_id: str, conn: Connection) -> str | None:
            try:
                await asyncio.wait_for(conn.ws.send_json(message), timeout=self._send_timeout)
            except Exception:  # noqa: BLE001 — a dead or stalled socket does not stop the room
                return conn_id
            return None

        results = await asyncio.gather(*(_send(conn_id, conn) for conn_id, conn in targets))
        dead = [conn_id for conn_id in results if conn_id is not None]
        if dead:
            current_room = self._rooms.get(page_id)
            if current_room is not None:
                for conn_id in dead:
                    current_room.pop(conn_id, None)
                if not current_room:
                    self._rooms.pop(page_id, None)

    async def announce_presence(self, page_id: int, exclude: str | None = None) -> None:
        await self.broadcast(page_id, self.presence_message(page_id), exclude=exclude)

    def publish(self, page_id: int, message: dict) -> None:
        """Deliver a message from any thread (synchronous endpoint).

        Never raises: a lost event is preferable to a 500 on the write that produced it.
        """
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        try:
            loop.call_soon_threadsafe(self._dispatch, page_id, message)
        except RuntimeError:
            pass

    def _dispatch(self, page_id: int, message: dict) -> None:
        try:
            asyncio.ensure_future(self.broadcast(page_id, message))
        except RuntimeError:
            pass


hub = LiveHub()


def notify_annotations_changed(
    page_id: int | None,
    revision: int | None,
    action: str,
    actor: dict | None = None,
) -> None:
    """Tell the page's other clients that the annotations changed.

    Never raises: a lost live event must not fail the write that produced it. The client ignores
    the echo of its own change by comparing the revision, so there is no need to filter out the
    author here.
    """
    if page_id is None or revision is None:
        return
    try:
        pid = int(page_id)
        rev = int(revision)
        user = actor or {}
        hub.publish(
            pid,
            {
                "type": "annotations_changed",
                "page_id": pid,
                "revision": rev,
                "action": action,
                "author": {"id": user.get("id"), "username": user.get("username")},
            },
        )
    except Exception:  # noqa: BLE001
        pass
