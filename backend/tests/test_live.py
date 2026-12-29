"""Test of the live channel: presence hub, broadcast and thread-safe publishing.

The suite uses ``conftest``'s ASGI client, which does not expose ``websocket_connect``; the hub
and the authorisation are therefore verified directly, with fake sockets for the transport.
"""

from __future__ import annotations

import asyncio
import threading

import pytest
from app import config
from app.api import live as liveapi
from app.db import connect, init_db
from app.services import live


class FakeWS:
    def __init__(self, fail: bool = False) -> None:
        self.sent: list[dict] = []
        self.fail = fail

    async def send_json(self, message: dict) -> None:
        if self.fail:
            raise RuntimeError("socket chiuso")
        self.sent.append(message)


@pytest.fixture(autouse=True)
def _clean_db():
    """Clean DB before every test: it avoids username/project collisions."""
    init_db()
    with connect() as conn:
        conn.execute("DELETE FROM project_members")
        conn.execute("DELETE FROM projects")  # cascade su pages → blocks → tables
        conn.execute("DELETE FROM sessions")
        conn.execute("DELETE FROM users")
    yield


def _conn(conn_id: str, ws: FakeWS, user_id: int | None = 1, page_id: int = 1) -> live.Connection:
    return live.Connection(
        conn_id=conn_id,
        page_id=page_id,
        user_id=user_id,
        username=conn_id,
        can_write=True,
        color="#000000",
        ws=ws,
    )


# --- colore stabile ------------------------------------------------------------
def test_color_for_is_stable_and_identity_dependent():
    assert live.color_for("42") == live.color_for("42")
    assert live.color_for(None) == live.color_for("")
    assert live.color_for("alice") != live.color_for("bob")


# --- hub ------------------------------------------------------------------------
def test_hub_register_broadcast_unregister():
    async def scenario() -> None:
        hub = live.LiveHub()
        a_ws, b_ws = FakeWS(), FakeWS()
        await hub.register(_conn("a", a_ws))
        parts = await hub.register(_conn("b", b_ws))
        assert {p["conn_id"] for p in parts} == {"a", "b"}

        await hub.broadcast(1, {"type": "x"})
        assert len(a_ws.sent) == 1 and len(b_ws.sent) == 1

        # `exclude` does not touch the excluded socket
        await hub.broadcast(1, {"type": "y"}, exclude="a")
        assert len(a_ws.sent) == 1 and len(b_ws.sent) == 2

        remaining = await hub.unregister(1, "a")
        assert [p["conn_id"] for p in remaining] == ["b"]
        assert await hub.unregister(1, "b") is None
        assert hub.active_rooms() == 0

    asyncio.run(scenario())


def test_hub_drops_dead_sockets():
    async def scenario() -> None:
        hub = live.LiveHub()
        good, dead = FakeWS(), FakeWS(fail=True)
        await hub.register(_conn("good", good))
        await hub.register(_conn("dead", dead))
        await hub.broadcast(1, {"type": "x"})
        assert [p["conn_id"] for p in hub.participants(1)] == ["good"]

    asyncio.run(scenario())


def test_hub_broadcast_concurrent_and_prunes_slow_peer():
    class SlowWS:
        def __init__(self, delay: float) -> None:
            self.delay = delay
            self.sent: list[dict] = []

        async def send_json(self, message: dict) -> None:
            await asyncio.sleep(self.delay)
            self.sent.append(message)

    class RecordingWS:
        def __init__(self) -> None:
            self.sent: list[dict] = []
            self.delivered_at: float | None = None

        async def send_json(self, message: dict) -> None:
            self.delivered_at = asyncio.get_running_loop().time()
            self.sent.append(message)

    async def scenario() -> None:
        hub = live.LiveHub(send_timeout=0.05)
        slow = SlowWS(delay=5.0)
        fast = RecordingWS()
        # Register slow peer first: a sequential broadcast would stall `fast` behind `slow`.
        await hub.register(_conn("slow", slow))
        await hub.register(_conn("fast", fast))

        started = asyncio.get_running_loop().time()
        await hub.broadcast(1, {"type": "cursor", "x": 10, "y": 20})
        elapsed = asyncio.get_running_loop().time() - started

        assert fast.sent == [{"type": "cursor", "x": 10, "y": 20}]
        assert fast.delivered_at is not None
        # Healthy peer receives immediately without waiting for the slow peer's timeout.
        assert (fast.delivered_at - started) < 0.04
        # Overall broadcast is bounded by the per-peer timeout, never by the 5 s hang.
        assert elapsed < 0.5
        # Timed-out peer is pruned; healthy peer remains in the room.
        assert [p["conn_id"] for p in hub.participants(1)] == ["fast"]
        assert slow.sent == []

    asyncio.run(scenario())


def test_publish_is_threadsafe():
    async def scenario() -> None:
        hub = live.LiveHub()
        hub.bind_loop(asyncio.get_running_loop())
        conn = _conn("a", FakeWS())
        await hub.register(conn)

        worker = threading.Thread(target=lambda: hub.publish(1, {"type": "n"}))
        worker.start()
        worker.join()
        await asyncio.sleep(0.05)
        assert conn.ws.sent == [{"type": "n"}]

    asyncio.run(scenario())


def test_publish_without_loop_is_noop():
    # No loop bound: the call must not raise.
    live.LiveHub().publish(1, {"type": "n"})


# --- notify_annotations_changed -----------------------------------------------
def test_notify_annotations_changed_publishes_expected_payload(monkeypatch):
    published: list[tuple[int, dict]] = []
    monkeypatch.setattr(live.hub, "publish", lambda pid, msg: published.append((pid, msg)))

    live.notify_annotations_changed(
        7,
        3,
        "sync",
        {"id": 42, "username": "alice", "role": "editor"},
    )

    assert published == [
        (
            7,
            {
                "type": "annotations_changed",
                "page_id": 7,
                "revision": 3,
                "action": "sync",
                "author": {"id": 42, "username": "alice"},
            },
        )
    ]


def test_notify_annotations_changed_skips_when_page_id_or_revision_is_none(monkeypatch):
    published: list[tuple[int, dict]] = []
    monkeypatch.setattr(live.hub, "publish", lambda pid, msg: published.append((pid, msg)))

    live.notify_annotations_changed(None, 1, "sync", {"id": 1, "username": "alice"})
    live.notify_annotations_changed(1, None, "sync", {"id": 1, "username": "alice"})
    live.notify_annotations_changed(None, None, "sync", None)

    assert published == []


def test_notify_annotations_changed_handles_none_actor_and_zero_revision(monkeypatch):
    published: list[tuple[int, dict]] = []
    monkeypatch.setattr(live.hub, "publish", lambda pid, msg: published.append((pid, msg)))

    live.notify_annotations_changed(5, 0, "workflow")
    live.notify_annotations_changed(5, 2, "consensus", None)

    assert published == [
        (
            5,
            {
                "type": "annotations_changed",
                "page_id": 5,
                "revision": 0,
                "action": "workflow",
                "author": {"id": None, "username": None},
            },
        ),
        (
            5,
            {
                "type": "annotations_changed",
                "page_id": 5,
                "revision": 2,
                "action": "consensus",
                "author": {"id": None, "username": None},
            },
        ),
    ]


def test_notify_annotations_changed_suppresses_publish_errors(monkeypatch):
    def _boom(page_id: int, message: dict) -> None:
        raise RuntimeError("hub exploded")

    monkeypatch.setattr(live.hub, "publish", _boom)

    # Must not raise even if hub.publish fails.
    live.notify_annotations_changed(1, 2, "approval", {"id": 9, "username": "bob"})


# --- authorisation of the page -------------------------------------------------
def _seed_page(owner_id: int | None, project_name: str = "p") -> tuple[int, int]:
    with connect() as conn:
        project = conn.execute(
            "INSERT INTO projects (name, root_dir, archive_dir, settings_json, owner_id) "
            "VALUES (?, '/tmp', '/tmp', '{}', ?)",
            (project_name, owner_id),
        ).lastrowid
        page = conn.execute(
            "INSERT INTO pages (project_id, rel_path, abs_path, width, height) "
            "VALUES (?, 'a.jpg', '/tmp/a.jpg', 100, 100)",
            (project,),
        ).lastrowid
    return int(project), int(page)


def test_authorize_page_local_mode_allows():
    init_db()
    _, page = _seed_page(None)
    project_id, revision, can_write = liveapi.authorize_page(page, {"is_local": True})
    assert can_write is True
    assert revision == 0
    assert project_id > 0


def test_authorize_page_missing_page_is_404():
    init_db()
    with pytest.raises(Exception) as exc:
        liveapi.authorize_page(999999, {"is_local": True})
    assert getattr(exc.value, "status_code", None) == 404


def test_authorize_page_hides_foreign_project(monkeypatch):
    init_db()
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    with connect() as conn:
        owner = conn.execute(
            "INSERT INTO users (username, password_hash, salt, role) VALUES ('owner', 'h', 's', 'editor')"
        ).lastrowid
        other = conn.execute(
            "INSERT INTO users (username, password_hash, salt, role) VALUES ('other', 'h', 's', 'editor')"
        ).lastrowid
    _, page = _seed_page(int(owner))

    # The owner enters and can write.
    project_id, _, can_write = liveapi.authorize_page(
        page, {"id": int(owner), "username": "owner", "role": "editor"}
    )
    assert can_write is True

    # A stranger sees 404: the project's existence stays hidden.
    with pytest.raises(Exception) as exc:
        liveapi.authorize_page(page, {"id": int(other), "username": "other", "role": "editor"})
    assert getattr(exc.value, "status_code", None) == 404


def test_authorize_page_viewer_cannot_write(monkeypatch):
    init_db()
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    with connect() as conn:
        owner = conn.execute(
            "INSERT INTO users (username, password_hash, salt, role) VALUES ('owner2', 'h', 's', 'editor')"
        ).lastrowid
        viewer = conn.execute(
            "INSERT INTO users (username, password_hash, salt, role) VALUES ('viewer2', 'h', 's', 'viewer')"
        ).lastrowid
    project, page = _seed_page(int(owner))
    with connect() as conn:
        conn.execute(
            "INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'viewer')",
            (project, int(viewer)),
        )
    _, _, can_write = liveapi.authorize_page(
        page, {"id": int(viewer), "username": "viewer2", "role": "viewer"}
    )
    assert can_write is False
