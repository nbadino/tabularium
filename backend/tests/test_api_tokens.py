"""Personal API tokens: what a script may do in a user's name, and what it never may."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest
from app import config
from app.adapters import users as userstore
from app.db import connect
from app.services import security
from test_auth import _auth_on_and_clean_db, _client, _login, _mkproject, _mkuser  # noqa: F401


def _token(username: str, **body) -> dict:
    client = _client()
    _login(client, username)
    r = client.post("/api/auth/tokens", json={"name": "script", **body})
    assert r.status_code == 201, r.text
    return r.json()


def _bearer(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


def test_a_read_token_reads_what_its_owner_can_read_and_writes_nothing():
    alice, bob = _mkuser("alice"), _mkuser("bob")
    mine, other = _mkproject(alice["id"], "mine"), _mkproject(bob["id"], "other")
    token = _token("alice")["token"]
    client = _client()
    assert client.get(f"/api/projects/{mine}", headers=_bearer(token)).status_code == 200
    assert client.get(f"/api/projects/{other}", headers=_bearer(token)).status_code == 404
    refused = client.post("/api/projects", json={"name": "x"}, headers=_bearer(token))
    assert refused.status_code == 403
    assert "read-only" in refused.json()["detail"]
    assert (
        client.delete(f"/api/projects/{mine}?confirm=true", headers=_bearer(token)).status_code
        == 403
    )


def test_a_write_token_writes():
    alice = _mkuser("alice")
    pid = _mkproject(alice["id"])
    token = _token("alice", scope="write")["token"]
    r = _client().post(
        f"/api/projects/{pid}/collections", json={"name": "1912"}, headers=_bearer(token)
    )
    assert r.status_code in (200, 201), r.text


def test_an_administrators_token_has_no_administrator_powers():
    admin, bob = _mkuser("root", role="admin"), _mkuser("bob")
    foreign = _mkproject(bob["id"])
    token = _token("root", scope="write")["token"]
    client = _client()
    assert client.get("/api/users", headers=_bearer(token)).status_code == 403
    assert client.post("/api/system/backup", headers=_bearer(token)).status_code == 403
    assert client.get(f"/api/projects/{foreign}", headers=_bearer(token)).status_code == 404
    own = _mkproject(admin["id"])
    assert client.get(f"/api/projects/{own}", headers=_bearer(token)).status_code == 200


def test_a_token_cannot_touch_the_account_or_create_tokens():
    _mkuser("alice")
    token = _token("alice", scope="write")["token"]
    client = _client()
    assert client.get("/api/auth/me", headers=_bearer(token)).status_code == 200
    for method, path, body in (
        ("POST", "/api/auth/tokens", {"name": "child"}),
        ("GET", "/api/auth/tokens", None),
        ("PATCH", "/api/auth/me", {"email": "x@example.org"}),
        (
            "POST",
            "/api/auth/change-password",
            {"current_password": "password123", "new_password": "password456"},
        ),
    ):
        assert client.request(method, path, json=body, headers=_bearer(token)).status_code == 403, (
            path
        )


def test_the_token_is_shown_once_and_stored_as_a_hash():
    _mkuser("alice")
    made = _token("alice")
    client = _client()
    _login(client, "alice")
    listed = client.get("/api/auth/tokens").json()["items"]
    assert [t["name"] for t in listed] == ["script"]
    assert "token" not in listed[0]
    with connect() as conn:
        row = conn.execute("SELECT * FROM api_tokens").fetchone()
    assert row["token_hash"] == security.hash_token(made["token"])
    assert made["token"] not in str(dict(row))


def test_an_expired_revoked_or_disabled_token_is_refused():
    alice = _mkuser("alice")
    made = _token("alice", expires_days=30)
    client = _client()
    ok = lambda t: client.get("/api/projects", headers=_bearer(t)).status_code  # noqa: E731
    assert ok(made["token"]) == 200
    past = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
    with connect() as conn:
        conn.execute("UPDATE api_tokens SET expires_at=?", (past,))
    assert ok(made["token"]) == 401

    second = _token("alice", expires_days=None)
    assert second["expires_at"] is None and ok(second["token"]) == 200
    with connect() as conn:
        conn.execute("UPDATE users SET active=0 WHERE id=?", (alice["id"],))
    assert ok(second["token"]) == 401
    with connect() as conn:
        conn.execute("UPDATE users SET active=1 WHERE id=?", (alice["id"],))
    owner = _client()
    _login(owner, "alice")
    assert owner.delete(f"/api/auth/tokens/{second['id']}").status_code == 200
    assert ok(second["token"]) == 401


def test_nobody_revokes_someone_elses_token():
    _mkuser("alice"), _mkuser("bob")
    made = _token("alice")
    bob = _client()
    _login(bob, "bob")
    assert bob.delete(f"/api/auth/tokens/{made['id']}").status_code == 404
    assert _client().get("/api/projects", headers=_bearer(made["token"])).status_code == 200


def test_a_password_reset_and_a_restore_revoke_the_tokens():
    alice = _mkuser("alice")
    client = _client()
    made = _token("alice")["token"]
    userstore.delete_sessions(alice["id"])
    assert client.get("/api/projects", headers=_bearer(made)).status_code == 401
    made = _token("alice")["token"]
    userstore.revoke_all_access()
    assert client.get("/api/projects", headers=_bearer(made)).status_code == 401


def test_a_token_is_not_accepted_as_a_session_cookie():
    _mkuser("alice")
    made = _token("alice")["token"]
    r = _client().get("/api/projects", headers={"Cookie": f"{config.SESSION_COOKIE}={made}"})
    assert r.status_code == 401


def test_local_mode_has_no_tokens(monkeypatch):
    monkeypatch.setattr(config, "AUTH_MODE", "off")
    r = _client().post("/api/auth/tokens", json={"name": "x"})
    assert r.status_code == 400


@pytest.mark.parametrize(
    "body", [{"name": ""}, {"name": "x", "scope": "admin"}, {"name": "x", "expires_days": 0}]
)
def test_invalid_requests(body):
    _mkuser("alice")
    client = _client()
    _login(client, "alice")
    assert client.post("/api/auth/tokens", json=body).status_code == 422
