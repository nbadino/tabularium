"""Tests for project-shared virtual keyboard endpoints and validation."""

from __future__ import annotations

from app import config
from app.db import connect, init_db
from app.main import app
from app.services import users as usersvc
from fastapi.testclient import TestClient

PASSWORD = "password123"


def _mkproject(owner_id: int | None = None, name: str = "keyboard-project") -> int:
    init_db()
    with connect() as conn:
        cur = conn.execute(
            "INSERT INTO projects (name, root_dir, archive_dir, settings_json, owner_id) "
            "VALUES (?, ?, ?, '{}', ?)",
            (name, "/tmp", "/tmp", owner_id),
        )
        return int(cur.lastrowid)


def _mkuser(username: str, role: str = "editor") -> dict:
    with connect() as conn:
        return usersvc.create_user(conn, username, PASSWORD, role=role, active=True)


def _login(client: TestClient, username: str) -> None:
    r = client.post("/api/auth/login", json={"username": username, "password": PASSWORD})
    assert r.status_code == 200, r.text


def test_virtual_keyboard_default_and_roundtrip():
    pid = _mkproject(name="kb-roundtrip")
    with TestClient(app) as client:
        r = client.get(f"/api/projects/{pid}/virtual-keyboard")
        assert r.status_code == 200
        body = r.json()
        assert body["is_default"] is True
        assert body["version"] == 1
        assert len(body["groups"]) == 1
        assert body["groups"][0]["id"] == "project_set"
        assert len(body["groups"][0]["keys"]) == 20
        assert body["groups"][0]["keys"][0]["value"] == "ſ"
        assert body["groups"][0]["keys"][0]["shortcut"] == "Alt+S"

        custom = {
            "version": 1,
            "groups": [
                {
                    "id": "g-genova",
                    "name": "Genova 1848",
                    "keys": [
                        {"id": "k1", "value": "ſ", "description": "Long s", "shortcut": "alt+s"},
                        {"id": "k2", "value": "F.lli ", "label": "F.lli", "description": "Macro"},
                    ],
                }
            ],
        }
        put = client.put(f"/api/projects/{pid}/virtual-keyboard", json=custom)
        assert put.status_code == 200, put.text
        saved = put.json()
        assert saved["is_default"] is False
        assert saved["updated_at"] is not None
        assert saved["groups"][0]["keys"][0]["shortcut"] == "Alt+S"
        assert saved["groups"][0]["keys"][1]["value"] == "F.lli "

        # Re-read from database
        r2 = client.get(f"/api/projects/{pid}/virtual-keyboard")
        assert r2.status_code == 200
        assert r2.json()["groups"] == saved["groups"]
        assert r2.json()["is_default"] is False


def test_virtual_keyboard_preserves_other_project_settings():
    pid = _mkproject(name="kb-coexist")
    with TestClient(app) as client:
        assert (
            client.put(
                f"/api/projects/{pid}/conventions",
                json={"conventions": [{"id": "soft_hyphen", "label": "Keep", "checked": True}]},
            ).status_code
            == 200
        )
        assert (
            client.put(
                f"/api/projects/{pid}/virtual-keyboard",
                json={
                    "version": 1,
                    "groups": [
                        {"id": "g1", "name": "Custom", "keys": [{"id": "k1", "value": "£"}]}
                    ],
                },
            ).status_code
            == 200
        )

        conv = client.get(f"/api/projects/{pid}/conventions").json()["conventions"]
        assert len(conv) == 1 and conv[0]["id"] == "soft_hyphen"
        kb = client.get(f"/api/projects/{pid}/virtual-keyboard").json()
        assert kb["groups"][0]["keys"][0]["value"] == "£"


def test_virtual_keyboard_rejects_over_200_keys_and_invalid_shortcuts():
    pid = _mkproject(name="kb-validation")
    with TestClient(app) as client:
        too_many = {
            "version": 1,
            "groups": [
                {
                    "id": "g1",
                    "name": "Part 1",
                    "keys": [{"id": f"a{i}", "value": "a"} for i in range(120)],
                },
                {
                    "id": "g2",
                    "name": "Part 2",
                    "keys": [{"id": f"b{i}", "value": "b"} for i in range(81)],
                },
            ],
        }
        r = client.put(f"/api/projects/{pid}/virtual-keyboard", json=too_many)
        assert r.status_code == 422

        # Exactly 200 keys is allowed
        exact_200 = {
            "version": 1,
            "groups": [
                {
                    "id": "g1",
                    "name": "Exact 200",
                    "keys": [{"id": f"k{i}", "value": "a"} for i in range(200)],
                }
            ],
        }
        r_ok = client.put(f"/api/projects/{pid}/virtual-keyboard", json=exact_200)
        assert r_ok.status_code == 200

        # Non-Alt shortcut is rejected (must not collide with J/K/?/Ctrl+Enter)
        for bad_shortcut in ["J", "K", "?", "Ctrl+Enter", "Alt+ArrowUp", "Alt+Shift+S"]:
            bad = {
                "version": 1,
                "groups": [
                    {
                        "id": "g1",
                        "name": "Bad",
                        "keys": [{"id": "k1", "value": "ſ", "shortcut": bad_shortcut}],
                    }
                ],
            }
            r_bad = client.put(f"/api/projects/{pid}/virtual-keyboard", json=bad)
            assert r_bad.status_code == 422, f"Expected 422 for shortcut {bad_shortcut!r}"


def test_virtual_keyboard_rbac(monkeypatch):
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    init_db()
    with connect() as conn:
        conn.execute("DELETE FROM sessions")
        conn.execute("DELETE FROM project_members")
        conn.execute("DELETE FROM projects")
        conn.execute("DELETE FROM users")

    owner = _mkuser("kb_owner", role="editor")
    viewer = _mkuser("kb_viewer", role="viewer")
    editor = _mkuser("kb_editor", role="viewer")
    _mkuser("kb_stranger", role="editor")
    pid = _mkproject(owner_id=owner["id"], name="kb-rbac")
    with connect() as conn:
        conn.execute(
            "INSERT INTO project_members(project_id, user_id, role) VALUES(?, ?, 'viewer')",
            (pid, viewer["id"]),
        )
        conn.execute(
            "INSERT INTO project_members(project_id, user_id, role) VALUES(?, ?, 'editor')",
            (pid, editor["id"]),
        )

    payload = {
        "version": 1,
        "groups": [{"id": "g1", "name": "Shared", "keys": [{"id": "k1", "value": "₤"}]}],
    }

    # Viewer can GET, cannot PUT (403)
    with TestClient(app) as client:
        _login(client, "kb_viewer")
        assert client.get(f"/api/projects/{pid}/virtual-keyboard").status_code == 200
        assert client.put(f"/api/projects/{pid}/virtual-keyboard", json=payload).status_code == 403

    # Editor can PUT (200)
    with TestClient(app) as client:
        _login(client, "kb_editor")
        assert client.put(f"/api/projects/{pid}/virtual-keyboard", json=payload).status_code == 200

    # Stranger gets 404 on both GET and PUT
    with TestClient(app) as client:
        _login(client, "kb_stranger")
        assert client.get(f"/api/projects/{pid}/virtual-keyboard").status_code == 404
        assert client.put(f"/api/projects/{pid}/virtual-keyboard", json=payload).status_code == 404


def test_virtual_keyboard_group_dir_roundtrip_legacy_and_validation():
    pid = _mkproject(name="kb-group-dir")
    with TestClient(app) as client:
        # Existing saved payload without `dir` loads cleanly with `dir=None`
        legacy_payload = {
            "version": 1,
            "groups": [
                {
                    "id": "g-legacy",
                    "name": "Legacy Latin",
                    "keys": [{"id": "k1", "value": "ſ"}],
                }
            ],
        }
        put_legacy = client.put(f"/api/projects/{pid}/virtual-keyboard", json=legacy_payload)
        assert put_legacy.status_code == 200, put_legacy.text
        assert put_legacy.json()["groups"][0]["dir"] is None

        # Persisting explicit rtl and ltr directions round-trips and normalizes case
        rtl_payload = {
            "version": 1,
            "groups": [
                {
                    "id": "g-arabic",
                    "name": "Arabic Paleography",
                    "dir": "RTL",
                    "keys": [{"id": "k-ar", "value": "ا"}],
                },
                {
                    "id": "g-latin",
                    "name": "Latin",
                    "dir": "ltr",
                    "keys": [{"id": "k-la", "value": "æ"}],
                },
            ],
        }
        put_rtl = client.put(f"/api/projects/{pid}/virtual-keyboard", json=rtl_payload)
        assert put_rtl.status_code == 200, put_rtl.text
        saved = put_rtl.json()
        assert saved["groups"][0]["dir"] == "rtl"
        assert saved["groups"][1]["dir"] == "ltr"

        fetched = client.get(f"/api/projects/{pid}/virtual-keyboard")
        assert fetched.status_code == 200
        assert fetched.json()["groups"][0]["dir"] == "rtl"
        assert fetched.json()["groups"][1]["dir"] == "ltr"

        # Invalid direction is rejected with 422
        invalid_dir = {
            "version": 1,
            "groups": [
                {
                    "id": "g-bad",
                    "name": "Bad Dir",
                    "dir": "ttb",
                    "keys": [{"id": "k1", "value": "ا"}],
                }
            ],
        }
        r_bad = client.put(f"/api/projects/{pid}/virtual-keyboard", json=invalid_dir)
        assert r_bad.status_code == 422
