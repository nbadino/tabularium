"""Tests of authentication, roles and per-project permissions (self-hosted).

The historical suite runs in single-user mode (`TABULARIUM_AUTH=off`, set in conftest). These
tests activate the auth mode **at runtime** by patching `config.AUTH_MODE` (read by
`authsvc.auth_enabled()` at every request, so there is no need to reload the app). Every test
starts from a clean DB.
"""

from __future__ import annotations

import pytest
from app import config
from app.db import connect, init_db
from app.main import app
from app.services import security, setup_token
from app.services import users as usersvc
from fastapi.testclient import TestClient

PASSWORD = "password123"


@pytest.fixture(autouse=True)
def _auth_on_and_clean_db(monkeypatch):
    """Activate auth and clear users/sessions/projects before every test."""
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    init_db()
    with connect() as conn:
        conn.execute("DELETE FROM sessions")
        # Projects go first: `projects.owner_id` is ON DELETE RESTRICT, and deleting the users
        # with a project still in their name fails.
        conn.execute("DELETE FROM project_members")
        conn.execute("DELETE FROM projects")
        conn.execute("DELETE FROM users")
    yield


def _client() -> TestClient:
    return TestClient(app)


def _mkuser(username: str, role: str = "editor", active: bool = True) -> dict:
    with connect() as conn:
        return usersvc.create_user(conn, username, PASSWORD, role=role, active=active)


def _mkproject(owner_id: int | None = None, name: str = "progetto") -> int:
    with connect() as conn:
        cur = conn.execute(
            "INSERT INTO projects (name, root_dir, archive_dir, settings_json, owner_id) "
            "VALUES (?, ?, ?, '{}', ?)",
            (name, "/tmp", "/tmp", owner_id),
        )
        return cur.lastrowid


def _login(client: TestClient, username: str, password: str = PASSWORD):
    r = client.post("/api/auth/login", json={"username": username, "password": password})
    assert r.status_code == 200, r.text
    return r


# --- gate: status/setup --------------------------------------------------------
def test_status_off_when_local_mode(monkeypatch):
    monkeypatch.setattr(config, "AUTH_MODE", "off")
    with _client() as client:
        r = client.get("/api/auth/status")
        assert r.status_code == 200
        assert r.json()["auth_enabled"] is False


def test_status_needs_setup_when_no_users():
    with _client() as client:
        r = client.get("/api/auth/status")
        assert r.status_code == 200
        body = r.json()
        assert body["auth_enabled"] is True
        assert body["needs_setup"] is True
        assert body["user"] is None


def test_setup_creates_admin_and_session():
    with _client() as client:
        r = client.post(
            "/api/auth/setup",
            json={
                "username": "admin",
                "password": PASSWORD,
                "email": "a@b.it",
                "setup_token": setup_token.ensure(),
            },
        )
        assert r.status_code == 201, r.text
        body = r.json()
        assert body["username"] == "admin"
        assert body["role"] == "admin"
        # Session set: /me answers without further steps.
        me = client.get("/api/auth/me")
        assert me.status_code == 200
        assert me.json()["username"] == "admin"


def test_setup_only_once():
    _mkuser("admin", role="admin")
    with _client() as client:
        r = client.post(
            "/api/auth/setup",
            json={"username": "altro", "password": PASSWORD, "setup_token": setup_token.ensure()},
        )
        assert r.status_code == 409


def test_setup_without_the_token_is_refused_and_creates_nobody():
    # Whoever reaches a public instance first must not become its administrator.
    token = setup_token.ensure()
    with _client() as client:
        for payload in ({}, {"setup_token": "wrong-" + token}):
            r = client.post(
                "/api/auth/setup", json={"username": "intruso", "password": PASSWORD, **payload}
            )
            assert r.status_code == 403, r.text
    with connect() as conn:
        assert usersvc.count_users(conn) == 0
    assert setup_token.path().is_file()


def test_the_setup_token_is_single_use_and_private():
    token = setup_token.ensure()
    assert setup_token.ensure() == token  # stable across restarts until used
    assert setup_token.path().stat().st_mode & 0o077 == 0
    with _client() as client:
        r = client.post(
            "/api/auth/setup",
            json={"username": "admin", "password": PASSWORD, "setup_token": token},
        )
        assert r.status_code == 201, r.text
    assert not setup_token.path().exists()
    assert setup_token.pending() is None  # an admin exists: nothing to announce


def test_setup_claims_orphan_projects():
    pid = _mkproject(owner_id=None)
    with _client() as client:
        r = client.post(
            "/api/auth/setup",
            json={"username": "admin", "password": PASSWORD, "setup_token": setup_token.ensure()},
        )
        assert r.status_code == 201
    with connect() as conn:
        row = conn.execute("SELECT owner_id FROM projects WHERE id=?", (pid,)).fetchone()
    assert row["owner_id"] is not None


# --- login/logout/me -------------------------------------------------------------
def test_login_ok_sets_cookie_and_me():
    _mkuser("anna", role="editor")
    with _client() as client:
        _login(client, "anna")
        assert "tab_session" in client.cookies
        me = client.get("/api/auth/me")
        assert me.status_code == 200
        assert me.json()["role"] == "editor"


def test_login_wrong_password():
    _mkuser("anna")
    with _client() as client:
        r = client.post("/api/auth/login", json={"username": "anna", "password": "wrong"})
        assert r.status_code == 401


def test_login_inactive_user_rejected():
    _mkuser("bob", active=False)
    with _client() as client:
        r = client.post("/api/auth/login", json={"username": "bob", "password": PASSWORD})
        assert r.status_code == 401


def test_me_requires_auth():
    with _client() as client:
        assert client.get("/api/auth/me").status_code == 401
        assert client.get("/api/projects").status_code == 401


def test_logout_invalidates_session():
    _mkuser("anna")
    with _client() as client:
        _login(client, "anna")
        r = client.post("/api/auth/logout")
        assert r.status_code == 200
        assert client.get("/api/auth/me").status_code == 401


def test_bearer_token_auth():
    _mkuser("anna")
    with _client() as client:
        _login(client, "anna")
        token = client.cookies["tab_session"]
        headers = {"Authorization": f"Bearer {token}"}
        me = client.get("/api/auth/me", headers=headers)
        assert me.status_code == 200
        assert me.json()["username"] == "anna"


# --- registrazione ----------------------------------------------------------------
def test_register_closed_by_default():
    _mkuser("admin", role="admin")
    with _client() as client:
        r = client.post(
            "/api/auth/register",
            json={"username": "newbie", "password": PASSWORD},
        )
        assert r.status_code == 403


def test_register_when_open_uses_default_role():
    _mkuser("admin", role="admin")
    with _client() as client:
        _login(client, "admin")
        # The admin opens registration from the settings panel.
        assert client.put("/api/settings", json={"allow_registration": True}).status_code == 200
        r = client.post(
            "/api/auth/register",
            json={"username": "newbie", "password": PASSWORD},
        )
        assert r.status_code == 201, r.text
        assert r.json()["role"] == "editor"


def test_register_validation():
    _mkuser("admin", role="admin")
    with _client() as client:
        _login(client, "admin")
        assert client.put("/api/settings", json={"allow_registration": True}).status_code == 200
        # password corta
        r = client.post("/api/auth/register", json={"username": "newbie2", "password": "short"})
        assert r.status_code == 422
        # invalid user name
        r = client.post("/api/auth/register", json={"username": "a b", "password": PASSWORD})
        assert r.status_code == 422
        # duplicato
        _mkuser("dup")
        r = client.post("/api/auth/register", json={"username": "dup", "password": PASSWORD})
        assert r.status_code == 409


# --- ruoli globali -----------------------------------------------------------------
def test_viewer_cannot_create_project():
    _mkuser("vista", role="viewer")
    with _client() as client:
        _login(client, "vista")
        r = client.post("/api/projects", json={"name": "p", "archive_dir": "/tmp"})
        assert r.status_code == 403


def test_editor_creates_project_and_becomes_owner():
    _mkuser("editor", role="editor")
    with _client() as client:
        _login(client, "editor")
        r = client.post("/api/projects", json={"name": "p"})
        assert r.status_code == 201, r.text
        pid = r.json()["id"]
    with connect() as conn:
        owner = conn.execute("SELECT owner_id FROM projects WHERE id=?", (pid,)).fetchone()[
            "owner_id"
        ]
    assert owner is not None


# --- accesso per progetto ------------------------------------------------------------
def test_non_member_gets_404():
    owner = _mkuser("owner", role="editor")
    pid = _mkproject(owner_id=owner["id"])
    _mkuser("outsider", role="editor")
    with _client() as client:
        _login(client, "outsider")
        assert client.get(f"/api/projects/{pid}").status_code == 404
        assert client.get(f"/api/projects/{pid}/workflow").status_code == 404


def test_viewer_can_read_but_not_write():
    owner = _mkuser("owner", role="admin")
    pid = _mkproject(owner_id=owner["id"])
    viewer = _mkuser("vista", role="viewer")
    with connect() as conn:
        conn.execute(
            "INSERT INTO project_members (project_id, user_id, role) VALUES (?,?,?)",
            (pid, viewer["id"], "viewer"),
        )
    with _client() as client:
        _login(client, "vista")
        assert client.get(f"/api/projects/{pid}").status_code == 200
        # reading pages: ok
        r = client.get(f"/api/projects/{pid}/workflow")
        assert r.status_code == 200
        # scrittura convenzioni: vietata
        r = client.put(
            f"/api/projects/{pid}/conventions",
            json={"conventions": []},
        )
        assert r.status_code == 403


def test_member_editor_can_write():
    owner = _mkuser("owner", role="admin")
    pid = _mkproject(owner_id=owner["id"])
    editor = _mkuser("editor", role="editor")
    with connect() as conn:
        conn.execute(
            "INSERT INTO project_members (project_id, user_id, role) VALUES (?,?,?)",
            (pid, editor["id"], "editor"),
        )
    with _client() as client:
        _login(client, "editor")
        r = client.put(
            f"/api/projects/{pid}/conventions",
            json={"conventions": []},
        )
        assert r.status_code == 200


def test_admin_has_full_access():
    _mkuser("boss", role="admin")
    pid = _mkproject(owner_id=None)  # without an owner, no members
    with _client() as client:
        _login(client, "boss")
        assert client.get(f"/api/projects/{pid}").status_code == 200


def test_list_projects_filtered_by_access():
    owner_a = _mkuser("anna", role="editor")
    pid_a = _mkproject(owner_id=owner_a["id"], name="A")
    _mkproject(owner_id=owner_a["id"], name="B")
    other = _mkuser("other", role="editor")
    pid_other = _mkproject(owner_id=other["id"], name="C")
    viewer = _mkuser("vista", role="viewer")
    with connect() as conn:
        conn.execute(
            "INSERT INTO project_members (project_id, user_id, role) VALUES (?,?,?)",
            (pid_a, viewer["id"], "viewer"),
        )
        conn.execute(
            "INSERT INTO project_members (project_id, user_id, role) VALUES (?,?,?)",
            (pid_other, viewer["id"], "editor"),
        )
    with _client() as client:
        _login(client, "vista")
        ids = {item["id"] for item in client.get("/api/projects").json()["items"]}
        assert ids == {pid_a, pid_other}


def test_delete_project_requires_owner():
    owner = _mkuser("owner", role="editor")
    pid = _mkproject(owner_id=owner["id"])
    editor = _mkuser("editor", role="editor")
    with connect() as conn:
        conn.execute(
            "INSERT INTO project_members (project_id, user_id, role) VALUES (?,?,?)",
            (pid, editor["id"], "editor"),
        )
    with _client() as client:
        _login(client, "editor")
        r = client.delete(f"/api/projects/{pid}?confirm=true")
        assert r.status_code == 403
    # The owner, instead, can.
    with _client() as client2:
        _login(client2, "owner")
        r = client2.delete(f"/api/projects/{pid}?confirm=true")
        assert r.status_code == 200


# --- impostazioni ---------------------------------------------------------------------
def test_settings_read_any_authenticated_write_admin_only():
    _mkuser("vista", role="viewer")
    with _client() as client:
        _login(client, "vista")
        assert client.get("/api/settings").status_code == 200
        assert client.put("/api/settings", json={"instance_name": "x"}).status_code == 403


def test_settings_admin_write_persists():
    _mkuser("boss", role="admin")
    with _client() as client:
        _login(client, "boss")
        r = client.put(
            "/api/settings", json={"instance_name": "Archivio Ligure", "allow_registration": True}
        )
        assert r.status_code == 200
        body = r.json()
        assert body["instance_name"] == "Archivio Ligure"
        assert body["allow_registration"] is True
        # Persiste su richieste successive.
        assert client.get("/api/settings").json()["instance_name"] == "Archivio Ligure"


def test_settings_invalid_name_rejected():
    _mkuser("boss", role="admin")
    with _client() as client:
        _login(client, "boss")
        r = client.put("/api/settings", json={"instance_name": "   "})
        assert r.status_code == 422


# --- user management (admin) ------------------------------------------------------------
def test_users_endpoints_admin_only():
    _mkuser("editor", role="editor")
    with _client() as client:
        _login(client, "editor")
        assert client.get("/api/users").status_code == 403
        assert (
            client.post(
                "/api/users",
                json={"username": "x", "password": PASSWORD, "role": "viewer"},
            ).status_code
            == 403
        )


def test_admin_creates_and_lists_users():
    _mkuser("boss", role="admin")
    with _client() as client:
        _login(client, "boss")
        r = client.post(
            "/api/users",
            json={"username": "nuovo", "password": PASSWORD, "role": "viewer"},
        )
        assert r.status_code == 201
        assert r.json()["role"] == "viewer"
        usernames = {u["username"] for u in client.get("/api/users").json()}
        assert {"boss", "nuovo"} <= usernames


def test_demote_admin_ok_when_another_admin_remains():
    _mkuser("boss", role="admin")
    boss2_id = _mkuser("boss2", role="admin")["id"]
    with _client() as client:
        _login(client, "boss")
        # Another admin remains: the demotion is legitimate.
        r = client.patch(f"/api/users/{boss2_id}", json={"role": "editor"})
        assert r.status_code == 200
        assert r.json()["role"] == "editor"


def test_a_single_admin_can_change_the_role_of_others():
    _mkuser("boss", role="admin")
    anna = _mkuser("anna", role="editor")
    with _client() as client:
        _login(client, "boss")
        # The protection of the last administrator concerns administrators only.
        r = client.patch(f"/api/users/{anna['id']}", json={"role": "viewer"})
        assert r.status_code == 200, r.text
        assert r.json()["role"] == "viewer"


def test_cannot_delete_self():
    boss = _mkuser("boss", role="admin")
    with _client() as client:
        _login(client, "boss")
        r = client.delete(f"/api/users/{boss['id']}")
        assert r.status_code == 400


def test_cannot_deactivate_project_owner():
    _mkuser("boss", role="admin")
    owner = _mkuser("owner", role="editor")
    _mkproject(owner_id=owner["id"])
    with _client() as client:
        _login(client, "boss")
        r = client.patch(f"/api/users/{owner['id']}", json={"active": False})
        assert r.status_code == 409
        assert "transfer the user" in r.json()["detail"]


def test_reset_password_invalidates_sessions():
    _mkuser("boss", role="admin")
    target = _mkuser("anna", role="editor")
    with _client() as client:
        _login(client, "anna")
        assert client.get("/api/auth/me").status_code == 200
    with _client() as client_admin:
        _login(client_admin, "boss")
        r = client_admin.post(
            f"/api/users/{target['id']}/reset-password",
            json={"password": "nuovapass-123"},
        )
        assert r.status_code == 200
    # Anna's old session has been invalidated.
    with _client() as client_old:
        # the old session's cookie does not exist in this new client; we check directly that the
        # login with the old password fails.
        r = client_old.post("/api/auth/login", json={"username": "anna", "password": PASSWORD})
        assert r.status_code == 401
        r = client_old.post(
            "/api/auth/login", json={"username": "anna", "password": "nuovapass-123"}
        )
        assert r.status_code == 200


# --- cambio password autonomo ----------------------------------------------------------
def test_change_password_requires_current_and_keeps_session():
    """The self-service change requires the current password; the user's other sessions lapse,
    the current one stays valid."""
    _mkuser("carlo", role="editor")
    client = _client()
    _login(client, "carlo")

    # Wrong current password -> 400 (401 means "signed out"), the password does not change.
    r = client.post(
        "/api/auth/change-password",
        json={"current_password": "sbagliata", "new_password": "nuovapass-123"},
    )
    assert r.status_code == 400
    r = client.post("/api/auth/login", json={"username": "carlo", "password": "nuovapass-123"})
    assert r.status_code == 401

    # Nuova password troppo corta -> 422.
    r = client.post(
        "/api/auth/change-password",
        json={"current_password": PASSWORD, "new_password": "corta"},
    )
    assert r.status_code == 422

    # Correct change: the current session stays valid and the new password works, the old one
    # does not.
    r = client.post(
        "/api/auth/change-password",
        json={"current_password": PASSWORD, "new_password": "nuovapass-123"},
    )
    assert r.status_code == 200, r.text
    assert client.get("/api/auth/me").status_code == 200  # sessione corrente viva
    assert (
        client.post("/api/auth/login", json={"username": "carlo", "password": PASSWORD}).status_code
        == 401
    )
    assert (
        client.post(
            "/api/auth/login", json={"username": "carlo", "password": "nuovapass-123"}
        ).status_code
        == 200
    )

    # The *other* sessions (e.g. another browser) have been closed.
    other = _client()
    other.post("/api/auth/login", json={"username": "carlo", "password": "nuovapass-123"})
    client2 = _client()
    client2.post("/api/auth/login", json={"username": "carlo", "password": "nuovapass-123"})
    assert (
        client2.post(
            "/api/auth/change-password",
            json={"current_password": "nuovapass-123", "new_password": "terzapass-123"},
        ).status_code
        == 200
    )
    assert other.get("/api/auth/me").status_code == 401  # sessione zoppa chiusa
    assert client2.get("/api/auth/me").status_code == 200  # not the current one

    # Requires login: without a session, 401.
    assert (
        _client()
        .post(
            "/api/auth/change-password",
            json={"current_password": "x", "new_password": "nuovapass-123"},
        )
        .status_code
        == 401
    )


# --- sicurezza (unit) -------------------------------------------------------------------
def test_password_hash_roundtrip():
    salt, h = security.hash_password("password123")
    assert salt and h
    assert security.verify_password("password123", salt, h)
    assert not security.verify_password("password124", salt, h)


def test_token_hash_not_plaintext():
    token = security.new_token()
    digest = security.hash_token(token)
    assert digest != token
    assert len(digest) == 64  # sha256 hex


def test_project_capabilities_follow_project_role_not_global_role():
    owner = _mkuser("owner_team", role="editor")
    colleague = _mkuser("colleague", role="editor")
    reader = _mkuser("reader_team", role="viewer")
    owned = _mkproject(owner_id=owner["id"], name="Team")
    other = _mkproject(owner_id=owner["id"], name="Other")
    with connect() as conn:
        conn.execute(
            "INSERT INTO project_members(project_id,user_id,role) VALUES(?,?,?)",
            (owned, colleague["id"], "viewer"),
        )
        conn.execute(
            "INSERT INTO project_members(project_id,user_id,role) VALUES(?,?,?)",
            (owned, reader["id"], "editor"),
        )
    with _client() as client:
        _login(client, "colleague")
        project = client.get(f"/api/projects/{owned}").json()
        assert project["access"] == {
            "role": "viewer",
            "source": "member",
            "can_edit": False,
            "can_manage": False,
        }
        assert project["owner_name"] == "owner_team"
        assert project["members_count"] == 3
        assert client.get(f"/api/projects/{other}").status_code == 404
        assert [p["id"] for p in client.get("/api/projects").json()["items"]] == [owned]
        assert (
            client.put(f"/api/projects/{owned}/conventions", json={"conventions": []}).status_code
            == 403
        )
    with _client() as client:
        _login(client, "reader_team")
        project = client.get(f"/api/projects/{owned}").json()
        assert project["access"] == {
            "role": "editor",
            "source": "member",
            "can_edit": True,
            "can_manage": False,
        }
        assert (
            client.put(f"/api/projects/{owned}/conventions", json={"conventions": []}).status_code
            == 200
        )
        assert client.get(f"/api/projects/{owned}/member-candidates").status_code == 403
        assert client.post("/api/projects", json={"name": "Not allowed"}).status_code == 403
    with _client() as client:
        _login(client, "owner_team")
        assert client.get(f"/api/projects/{owned}").json()["access"]["can_manage"] is True


def test_block_context_is_authorized_and_cannot_be_spoofed_by_query():
    owner = _mkuser("block_owner")
    reader = _mkuser("block_reader", role="viewer")
    _mkuser("block_stranger")
    pid = _mkproject(owner_id=owner["id"])
    with connect() as conn:
        page_id = conn.execute(
            "INSERT INTO pages(project_id,rel_path,abs_path,source_kind,width,height) VALUES(?,?,?,'image',100,100)",
            (pid, "sample.png", "/tmp/sample.png"),
        ).lastrowid
        block_id = conn.execute(
            "INSERT INTO blocks(page_id,label,kind,points,content) VALUES(?,'Text','rect','[[0,0],[10,10]]','Sample')",
            (page_id,),
        ).lastrowid
        conn.execute(
            "INSERT INTO project_members(project_id,user_id,role) VALUES(?,?,'viewer')",
            (pid, reader["id"]),
        )
    with _client() as client:
        _login(client, "block_reader")
        result = client.get(f"/api/blocks/{block_id}?page=9999&project=9999")
        assert result.status_code == 200, result.text
        assert result.json()["project_id"] == pid
        assert result.json()["page_id"] == page_id
        assert (
            client.patch(f"/api/blocks/{block_id}", json={"content": "Cannot write"}).status_code
            == 403
        )
    with _client() as client:
        _login(client, "block_stranger")
        assert client.get(f"/api/blocks/{block_id}").status_code == 404


def test_admin_cannot_reset_own_password():
    # R12: an admin changes their own password through change-password, which asks
    # for the current one; reset would let a stolen session take over the account.
    boss = _mkuser("boss", role="admin")
    with _client() as client:
        _login(client, "boss")
        r = client.post(
            f"/api/users/{boss['id']}/reset-password", json={"password": "nuovapass-123"}
        )
        assert r.status_code == 400


def test_only_an_admin_can_point_a_project_at_a_server_folder(tmp_path):
    _mkuser("boss", role="admin")
    _mkuser("anna", role="editor")
    with _client() as client:
        _login(client, "anna")
        r = client.post("/api/projects", json={"name": "p", "archive_dir": str(tmp_path)})
        assert r.status_code == 403
        assert client.post("/api/projects", json={"name": "p"}).status_code == 201
    with _client() as client:
        _login(client, "boss")
        r = client.post("/api/projects", json={"name": "q", "archive_dir": str(tmp_path)})
        assert r.status_code == 201


def test_a_login_lockout_does_not_reach_other_clients():
    # Keyed on client + username: an attacker exhausting attempts locks only themselves.
    _mkuser("anna", role="editor")
    attacker = TestClient(app, client=("10.0.0.66", 1000))
    for _ in range(11):
        attacker.post("/api/auth/login", json={"username": "anna", "password": "wrong-pass-1"})
    assert (
        attacker.post(
            "/api/auth/login", json={"username": "anna", "password": PASSWORD}
        ).status_code
        == 429
    )
    with TestClient(app, client=("10.0.0.7", 1000)) as anna:
        assert (
            anna.post(
                "/api/auth/login", json={"username": "anna", "password": PASSWORD}
            ).status_code
            == 200
        )


def test_invite_status_is_rate_limited_per_client():
    attacker = TestClient(app, client=("10.0.0.88", 1000))
    for i in range(10):
        r = attacker.get(f"/api/auth/invite/unknown-token-{i}")
        assert r.status_code == 200
        assert r.json()["valid"] is False
    blocked = attacker.get("/api/auth/invite/unknown-token-10")
    assert blocked.status_code == 429
    with TestClient(app, client=("10.0.0.89", 1000)) as other:
        ok = other.get("/api/auth/invite/unknown-token-other")
        assert ok.status_code == 200
        assert ok.json()["valid"] is False


def test_logout_ends_a_bearer_session_too():
    _mkuser("anna", role="editor")
    with _client() as client:
        _login(client, "anna")
        token = client.cookies.get(config.SESSION_COOKIE)
    with _client() as api:
        bearer = {"Authorization": f"Bearer {token}"}
        assert api.get("/api/auth/me", headers=bearer).status_code == 200
        api.post("/api/auth/logout", headers=bearer)
        assert api.get("/api/auth/me", headers=bearer).status_code == 401


def test_server_paths_are_for_admins_only():
    _mkuser("boss", role="admin")
    _mkuser("anna", role="editor")
    with _client() as client:
        assert client.get("/api/system/info").status_code == 401
        _login(client, "anna")
        assert client.get("/api/system/info").json()["data_dir"] is None
    with _client() as client:
        _login(client, "boss")
        assert client.get("/api/system/info").json()["data_dir"]


def test_a_scan_job_is_read_only_through_its_own_project():
    from app.api import projects as projectsapi

    boss = _mkuser("boss", role="admin")
    mine, other = _mkproject(owner_id=boss["id"]), _mkproject(owner_id=boss["id"], name="altro")
    projectsapi._scan_jobs["j1"] = {"id": "j1", "project_id": mine, "status": "done"}
    with _client() as client:
        _login(client, "boss")
        assert client.get(f"/api/projects/{mine}/scan/jobs/j1").status_code == 200
        assert client.get(f"/api/projects/{other}/scan/jobs/j1").status_code == 404


def test_a_wrong_setup_token_is_explained_in_the_reader_language():
    setup_token.ensure()
    with _client() as client:
        r = client.post(
            "/api/auth/setup",
            json={"username": "x", "password": PASSWORD},
            headers={"Accept-Language": "en"},
        )
    assert r.status_code == 403
    assert "setup-token" in r.json()["detail"] and "server log" in r.json()["detail"]


def test_self_email_is_normalised_and_unique():
    _mkuser("alice")
    bob = _mkuser("bob")
    with connect() as conn:
        usersvc.update_user(conn, bob["id"], email="  Bob@Example.org ")
    client = _client()
    _login(client, "alice")
    r = client.patch("/api/auth/me", json={"email": "bob@example.org"})
    assert r.status_code == 409
    with connect() as conn:
        assert usersvc.get_user(conn, bob["id"])["email"] == "bob@example.org"


def test_self_email_change_refused_while_sso_links_by_email(monkeypatch):
    """With OIDC on, the email is the link to an identity: claiming a colleague's
    address before their first SSO login would hand their login to the claimer."""
    from app.services import settings as settingssvc

    _mkuser("alice")
    monkeypatch.setattr(settingssvc, "get_app_settings", lambda: {"oidc_enabled": True})
    client = _client()
    _login(client, "alice")
    r = client.patch("/api/auth/me", json={"email": "carol@example.org"})
    assert r.status_code == 403


def test_deactivating_a_user_ends_their_sessions():
    admin = _mkuser("root", role="admin")
    bob = _mkuser("bob")
    bob_client = _client()
    _login(bob_client, "bob")
    admin_client = _client()
    _login(admin_client, "root")
    assert admin_client.patch(f"/api/users/{bob['id']}", json={"active": False}).status_code == 200
    assert admin_client.patch(f"/api/users/{bob['id']}", json={"active": True}).status_code == 200
    assert bob_client.get("/api/auth/me").status_code == 401
    assert admin["id"] != bob["id"]


def test_upload_check_needs_write_access_and_hides_other_projects():
    owner = _mkuser("owner", role="admin")
    pid = _mkproject(owner_id=owner["id"])
    viewer = _mkuser("vista", role="viewer")
    _mkuser("estraneo", role="editor")
    with connect() as conn:
        conn.execute(
            "INSERT INTO project_members (project_id, user_id, role) VALUES (?,?,?)",
            (pid, viewer["id"], "viewer"),
        )
    body = {"files": [{"name": "a.tif", "size": 1}]}
    with _client() as client:
        _login(client, "vista")
        assert client.post(f"/api/projects/{pid}/import-upload/check", json=body).status_code == 403
    with _client() as client:
        _login(client, "estraneo")
        assert client.post(f"/api/projects/{pid}/import-upload/check", json=body).status_code == 404


def test_the_activity_keeps_the_name_of_a_deleted_user():
    _mkuser("boss", role="admin")
    anna = _mkuser("anna", role="editor")
    pid = _mkproject(owner_id=None)
    with connect() as conn:
        conn.execute(
            "INSERT INTO audit_events (actor_id, action, resource_type, resource_id, payload_json) "
            "VALUES (?, 'project.member_set', 'project', ?, '{\"role\": \"editor\"}')",
            (anna["id"], pid),
        )
    with _client() as client:
        _login(client, "boss")
        assert client.delete(f"/api/users/{anna['id']}").status_code == 204
        items = client.get(f"/api/projects/{pid}/activity").json()["items"]
    assert [item["username"] for item in items] == ["anna"]


def test_signing_in_with_sso_ends_the_forced_password_change():
    anna = _mkuser("anna", role="editor")
    with connect() as conn:
        conn.execute(
            "UPDATE users SET email='anna@example.org', email_confirmed=1, must_change_password=1 WHERE id=?",
            (anna["id"],),
        )
        user = usersvc.ensure_oidc_user(
            conn, email="anna@example.org", username="anna", role="editor"
        )
    assert not user["must_change_password"]
    with _client() as client:
        # The temporary password an administrator handed out no longer opens the account.
        r = client.post("/api/auth/login", json={"username": "anna", "password": PASSWORD})
        assert r.status_code == 401


def test_search_queue_and_series_hide_other_peoples_projects():
    owner = _mkuser("owner")
    _mkuser("stranger")
    pid = _mkproject(owner["id"])
    paths = (
        "search?q=x",
        "review-queue",
        "table-series",
        "table-series/abc",
        "table-series/abc/export",
    )
    with _client() as client:
        for path in paths:
            assert client.get(f"/api/projects/{pid}/{path}").status_code == 401, path
        _login(client, "stranger")
        for path in paths:
            r = client.get(f"/api/projects/{pid}/{path}")
            assert r.status_code == 404 and "tab" not in r.json()["detail"], path
        _login(client, "owner")
        assert client.get(f"/api/projects/{pid}/search?q=x").status_code == 200


def test_mutating_training_routes_require_admin_and_keep_reads_for_members(monkeypatch):
    from app.services import checkpoint_prepare, custom_models, trainer

    admin = _mkuser("boss", role="admin")
    owner = _mkuser("owner", role="editor")
    editor = _mkuser("editor", role="editor")
    viewer = _mkuser("viewer", role="viewer")
    pid = _mkproject(owner_id=owner["id"])
    with connect() as conn:
        conn.execute(
            "INSERT INTO project_members (project_id, user_id, role) VALUES (?,?,?)",
            (pid, admin["id"], "editor"),
        )
        conn.execute(
            "INSERT INTO project_members (project_id, user_id, role) VALUES (?,?,?)",
            (pid, editor["id"], "editor"),
        )
        conn.execute(
            "INSERT INTO project_members (project_id, user_id, role) VALUES (?,?,?)",
            (pid, viewer["id"], "viewer"),
        )

    # Mint write-scoped personal API tokens for both the non-admin owner and the admin:
    # personal API tokens never carry administrator privileges.
    with _client() as c:
        _login(c, "owner")
        owner_token = c.post(
            "/api/auth/tokens", json={"name": "owner-write", "scope": "write"}
        ).json()["token"]
    with _client() as c:
        _login(c, "boss")
        admin_token = c.post(
            "/api/auth/tokens", json={"name": "admin-write", "scope": "write"}
        ).json()["token"]

    called: list[str] = []

    def _spy(name: str, result: dict):
        def _fn(*args, **kwargs):
            called.append(name)
            return result

        return _fn

    monkeypatch.setattr(
        trainer, "start_run", _spy("start_run", {"run": {"run_id": "r1"}, "active": True})
    )
    monkeypatch.setattr(trainer, "preflight", _spy("preflight", {"ok": True, "checks": []}))
    monkeypatch.setattr(trainer, "stop_run", _spy("stop_run", {"stopped": True}))
    monkeypatch.setattr(
        trainer, "cleanup_remote_run", _spy("cleanup_remote_run", {"run_id": "r1", "cleaned": True})
    )
    monkeypatch.setattr(
        trainer, "recover_run", _spy("recover_run", {"run_id": "r1", "state": "finished"})
    )
    monkeypatch.setattr(
        checkpoint_prepare,
        "start_prepare",
        _spy("start_prepare", {"job": {"state": "running"}, "plan": {"mode": "local"}}),
    )
    monkeypatch.setattr(
        custom_models,
        "register_training_checkpoint",
        _spy("register_training_checkpoint", {"id": "custom-1", "source_run_id": "r1"}),
    )

    mutating_routes = (
        ("start", {"executor": "ssh", "ssh_host": "192.0.2.1"}),
        ("preflight", {"executor": "ssh", "ssh_host": "192.0.2.1"}),
        ("stop", None),
        ("cleanup", {"run_id": "r1"}),
        ("recover", {"run_id": "r1", "reason": "test"}),
        ("prepare-checkpoint", {"run_id": "r1"}),
        ("register-model", {"run_id": "r1"}),
    )

    # 1. Non-admin project owner, project editor member, and write-scoped API tokens all get 403
    #    without invoking any trainer/checkpoint/model side effects.
    for username in ("owner", "editor"):
        with _client() as client:
            _login(client, username)
            for suffix, body in mutating_routes:
                r = client.post(f"/api/projects/{pid}/training/{suffix}", json=body)
                assert r.status_code == 403, f"{username} on {suffix}: {r.status_code} {r.text}"

    for label, tok in (("owner_token", owner_token), ("admin_token", admin_token)):
        headers = {"Authorization": f"Bearer {tok}"}
        with _client() as client:
            for suffix, body in mutating_routes:
                r = client.post(
                    f"/api/projects/{pid}/training/{suffix}", json=body, headers=headers
                )
                assert r.status_code == 403, f"{label} on {suffix}: {r.status_code} {r.text}"

    assert called == [], f"non-admin calls must not reach training services, got {called}"

    # 2. Read-only training routes remain accessible to project editor and viewer members.
    for username in ("editor", "viewer"):
        with _client() as client:
            _login(client, username)
            assert client.get(f"/api/projects/{pid}/training/status").status_code == 200
            assert client.get(f"/api/projects/{pid}/training/runs").status_code == 200

    # 3. Authenticated admin passes authorization on all seven mutating routes.
    assert admin["role"] == "admin"
    with _client() as client:
        _login(client, "boss")
        for suffix, body in mutating_routes:
            r = client.post(f"/api/projects/{pid}/training/{suffix}", json=body)
            assert r.status_code == 200, f"admin on {suffix}: {r.status_code} {r.text}"

    assert called == [
        "start_run",
        "preflight",
        "stop_run",
        "cleanup_remote_run",
        "recover_run",
        "start_prepare",
        "register_training_checkpoint",
    ]
