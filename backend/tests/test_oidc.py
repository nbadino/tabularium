"""OIDC login: the flow, the refusals, and the admin configuration.

The provider is faked at the HTTP boundary (`httpx.post`/`httpx.get`), so the test
exercises everything Tabularium owns: state, PKCE, claim mapping, provisioning, the
session and the redirects.
"""

from __future__ import annotations

import json
from urllib.parse import parse_qs, urlparse

import pytest
from app import config
from app.db import connect, init_db
from app.main import app
from app.services import oidc
from app.services import settings as settingssvc
from fastapi.testclient import TestClient

ISSUER = "https://idp.example.org"


class _Response:
    def __init__(self, payload: dict, status: int = 200) -> None:
        self._payload = payload
        self.status_code = status

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            import httpx

            raise httpx.HTTPStatusError("errore", request=None, response=None)  # type: ignore[arg-type]

    def json(self) -> dict:
        return self._payload


@pytest.fixture(autouse=True)
def _auth_on_and_clean(monkeypatch) -> None:
    # The client secret goes through the vault; CI has no `.env` to provide the key.
    monkeypatch.setenv("TABULARIUM_VAULT_KEY", "test-vault-key")
    init_db()
    with connect() as conn:
        conn.execute("DELETE FROM sessions")
        conn.execute("DELETE FROM project_members")
        conn.execute("DELETE FROM projects")
        conn.execute("DELETE FROM users")
        conn.execute("DELETE FROM meta WHERE key LIKE 'oidc_state:%' OR key='app_settings'")
        conn.execute("DELETE FROM secrets WHERE name='oidc'")
    yield
    # SSO left on would change how later suites' users may edit their profile.
    with connect() as conn:
        conn.execute("DELETE FROM meta WHERE key='app_settings'")


def _configure(**overrides) -> dict:
    payload = {
        "oidc_enabled": True,
        "oidc_issuer": ISSUER,
        "oidc_client_id": "client-id",
        "oidc_client_secret": "client-secret",
        "oidc_allowed_domains": [],
        "oidc_button_label": "Accedi con l'ateneo",
    }
    payload.update(overrides)
    return settingssvc.save_app_settings(payload)


def _discovery(setup: oidc.OidcSetup) -> dict:
    return {
        "authorization_endpoint": f"{ISSUER}/authorize",
        "token_endpoint": f"{ISSUER}/token",
        "userinfo_endpoint": f"{ISSUER}/userinfo",
    }


def _fake_provider(monkeypatch, claims: dict) -> None:
    monkeypatch.setattr(oidc, "_discovery", _discovery)
    monkeypatch.setattr(
        oidc.httpx, "post", lambda url, data, timeout: _Response({"access_token": "token-123"})
    )
    monkeypatch.setattr(oidc.httpx, "get", lambda url, headers, timeout: _Response(claims))


def _start(client: TestClient) -> str:
    response = client.get("/api/auth/oidc/start", follow_redirects=False)
    assert response.status_code == 303
    location = response.headers["location"]
    query = parse_qs(urlparse(location).query)
    return location, query["state"][0]


def test_the_admin_configures_oidc_and_the_secret_never_comes_back(monkeypatch) -> None:
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    saved = _configure()
    assert saved["oidc_enabled"] is True
    assert saved["oidc_client_secret_set"] is True
    assert "oidc_client_secret" not in saved
    with connect() as conn:
        stored = json.loads(
            conn.execute("SELECT value FROM meta WHERE key='app_settings'").fetchone()[0]
        )
    assert "client-secret" not in json.dumps(stored)

    cleared = settingssvc.save_app_settings({"oidc_client_secret_clear": True})
    assert cleared["oidc_client_secret_set"] is False


def test_enabling_without_an_issuer_is_refused() -> None:
    with pytest.raises(ValueError, match="issuer"):
        settingssvc.save_app_settings(
            {"oidc_enabled": True, "oidc_issuer": "", "oidc_client_id": "x"}
        )


def test_only_https_issuers_are_accepted() -> None:
    with pytest.raises(ValueError, match="https"):
        settingssvc.save_app_settings({"oidc_issuer": "ftp://idp.example.org"})


def test_the_status_advertises_the_button_only_when_ready(monkeypatch) -> None:
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    client = TestClient(app)
    assert client.get("/api/auth/status").json()["oidc_enabled"] is False
    _configure()
    body = client.get("/api/auth/status").json()
    assert body["oidc_enabled"] is True
    assert body["oidc_button_label"] == "Accedi con l'ateneo"


def test_the_login_creates_the_account_and_the_session(monkeypatch) -> None:
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    _configure()
    _fake_provider(
        monkeypatch, {"sub": "42", "email": "Ada@Uni.it", "email_verified": True, "name": "Ada"}
    )
    client = TestClient(app)

    location, state = _start(client)
    assert location.startswith(f"{ISSUER}/authorize?")
    query = parse_qs(urlparse(location).query)
    assert query["code_challenge_method"] == ["S256"]
    assert query["client_id"] == ["client-id"]
    assert "code_challenge" in query

    response = client.get(f"/api/auth/oidc/callback?code=abc&state={state}", follow_redirects=False)
    assert response.status_code == 303
    assert response.headers["location"] == "/"
    assert config.SESSION_COOKIE in response.cookies

    me = client.get("/api/auth/me")
    assert me.status_code == 200
    assert me.json()["email"] == "ada@uni.it"

    # A second login reuses the account instead of creating another one.
    _, state = _start(client)
    client.get(f"/api/auth/oidc/callback?code=def&state={state}", follow_redirects=False)
    with connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 1


def test_an_unknown_state_is_refused(monkeypatch) -> None:
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    _configure()
    _fake_provider(monkeypatch, {"sub": "1", "email": "a@uni.it"})
    client = TestClient(app)
    response = client.get("/api/auth/oidc/callback?code=abc&state=forged", follow_redirects=False)
    assert response.status_code == 303
    assert "auth_error=oidc_state" in response.headers["location"]
    assert config.SESSION_COOKIE not in response.cookies


def test_a_state_cannot_be_used_twice(monkeypatch) -> None:
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    _configure()
    _fake_provider(monkeypatch, {"sub": "1", "email": "a@uni.it", "email_verified": True})
    client = TestClient(app)
    _, state = _start(client)
    first = client.get(f"/api/auth/oidc/callback?code=abc&state={state}", follow_redirects=False)
    assert first.headers["location"] == "/"
    second = client.get(f"/api/auth/oidc/callback?code=abc&state={state}", follow_redirects=False)
    assert "auth_error=oidc_state" in second.headers["location"]


def test_a_domain_outside_the_allowlist_is_refused(monkeypatch) -> None:
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    _configure(oidc_allowed_domains=["uni.it"])
    _fake_provider(monkeypatch, {"sub": "1", "email": "someone@gmail.com", "email_verified": True})
    client = TestClient(app)
    _, state = _start(client)
    response = client.get(f"/api/auth/oidc/callback?code=abc&state={state}", follow_redirects=False)
    assert "auth_error=oidc_domain" in response.headers["location"]
    with connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 0


def test_an_unverified_email_is_refused(monkeypatch) -> None:
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    _configure()
    _fake_provider(monkeypatch, {"sub": "1", "email": "a@uni.it", "email_verified": False})
    client = TestClient(app)
    _, state = _start(client)
    response = client.get(f"/api/auth/oidc/callback?code=abc&state={state}", follow_redirects=False)
    assert "auth_error=oidc_email" in response.headers["location"]


def test_the_default_role_of_the_instance_is_applied(monkeypatch) -> None:
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    _configure(default_new_user_role="viewer")
    _fake_provider(monkeypatch, {"sub": "1", "email": "a@uni.it", "email_verified": True})
    client = TestClient(app)
    _, state = _start(client)
    client.get(f"/api/auth/oidc/callback?code=abc&state={state}", follow_redirects=False)
    assert client.get("/api/auth/me").json()["role"] == "viewer"


def test_a_missing_email_verified_claim_is_refused(monkeypatch) -> None:
    # Linking is by email: without an asserted verification anyone could claim the
    # admin's address at a permissive provider and inherit the account.
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    _configure()
    _fake_provider(monkeypatch, {"sub": "1", "email": "a@uni.it"})
    client = TestClient(app)
    _, state = _start(client)
    response = client.get(f"/api/auth/oidc/callback?code=abc&state={state}", follow_redirects=False)
    assert "auth_error=oidc_email" in response.headers["location"]


def test_the_callback_needs_the_browser_that_started_the_flow(monkeypatch) -> None:
    # Login CSRF: a link carrying someone else's state must not log the victim in.
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    _configure()
    _fake_provider(monkeypatch, {"sub": "1", "email": "a@uni.it", "email_verified": True})
    _, state = _start(TestClient(app))
    victim = TestClient(app)
    response = victim.get(f"/api/auth/oidc/callback?code=abc&state={state}", follow_redirects=False)
    assert "auth_error=oidc_state" in response.headers["location"]


def test_two_people_can_sign_in_at_the_same_time(monkeypatch) -> None:
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    _configure()
    _fake_provider(monkeypatch, {"sub": "1", "email": "a@uni.it", "email_verified": True})
    first, second = TestClient(app), TestClient(app)
    _, state_one = _start(first)
    _, state_two = _start(second)
    response = first.get(
        f"/api/auth/oidc/callback?code=abc&state={state_one}", follow_redirects=False
    )
    assert response.headers["location"] == "/"


@pytest.mark.parametrize(
    "raw, expected",
    [
        ("Nicolò Rossi", "nicolo.rossi"),
        ("Li", "li-sso"),
        ("李明", "user"),
        ("ana_maría-o'neil", "ana_maria-o.neil"),
    ],
)
def test_sso_usernames_are_valid_local_usernames(raw, expected):
    """A first SSO login must be able to create its account: an accented or short
    name used to fail the local 3-40 ASCII rule and the login never succeeded."""
    from app.services import users as usersvc

    name = oidc._username_from(raw)
    assert name == expected
    assert usersvc.normalize_username(name) == name


def _sso_login_for(monkeypatch, email: str) -> str:
    _configure()
    _fake_provider(monkeypatch, {"sub": "7", "email": email, "email_verified": True})
    client = TestClient(app)
    _, state = _start(client)
    return client.get(
        f"/api/auth/oidc/callback?code=abc&state={state}", follow_redirects=False
    ).headers["location"]


def test_sso_does_not_sign_in_to_an_account_whose_email_its_owner_typed(monkeypatch) -> None:
    """A local user who typed someone else's address (at registration, or in the profile
    before SSO was on) must not receive that person's SSO sign-in."""
    from app.services import users as usersvc

    monkeypatch.setattr(config, "AUTH_MODE", "on")
    with connect() as conn:
        usersvc.create_user(
            conn, "mallory", "a-long-password-1", email="ada@uni.it", email_confirmed=False
        )
    assert "auth_error=oidc_unconfirmed" in _sso_login_for(monkeypatch, "ada@uni.it")

    # Once an administrator saves the address, it is a confirmed link.
    with connect() as conn:
        uid = conn.execute("SELECT id FROM users WHERE username='mallory'").fetchone()[0]
        usersvc.update_user(conn, uid, email="ada@uni.it", email_confirmed=True)
    assert _sso_login_for(monkeypatch, "ada@uni.it") == "/"


def test_self_service_email_paths_are_unconfirmed(monkeypatch) -> None:
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    settingssvc.save_app_settings({"allow_registration": True})
    client = TestClient(app)
    res = client.post(
        "/api/auth/register",
        json={"username": "eve", "password": "a-long-password-1", "email": "eve@uni.it"},
    )
    assert res.status_code == 201, res.text
    with connect() as conn:
        assert (
            conn.execute("SELECT email_confirmed FROM users WHERE username='eve'").fetchone()[0]
            == 0
        )


def _login_local(client: TestClient, username: str, password: str = "a-long-password-1") -> None:
    res = client.post("/api/auth/login", json={"username": username, "password": password})
    assert res.status_code == 200, res.text


def _full_discovery(issuer: str = ISSUER, **overrides) -> dict:
    doc = {
        "issuer": issuer,
        "authorization_endpoint": f"{issuer}/authorize",
        "token_endpoint": f"{issuer}/token",
        "userinfo_endpoint": f"{issuer}/userinfo",
        "code_challenge_methods_supported": ["S256"],
        "scopes_supported": ["openid", "profile", "email", "groups"],
    }
    doc.update(overrides)
    return doc


def test_connection_ok_and_bypasses_discovery_cache(monkeypatch) -> None:
    oidc._DISCOVERY[ISSUER] = (9e12, {"authorization_endpoint": "https://stale.example/auth"})
    calls: list[str] = []

    def _fake_get(url: str, timeout: float = 10.0, follow_redirects: bool = False) -> _Response:
        calls.append(url)
        assert timeout == 10.0
        assert follow_redirects is False
        return _Response(_full_discovery())

    monkeypatch.setattr(oidc.httpx, "get", _fake_get)
    setup = oidc.setup_from_settings(
        {
            "oidc_enabled": True,
            "oidc_issuer": f"{ISSUER}/",
            "oidc_client_id": "cid",
            "oidc_scopes": "openid profile email",
        }
    )
    res = oidc.test_connection(setup)
    assert calls == [f"{ISSUER}/.well-known/openid-configuration"]
    assert res["ok"] is True
    assert res["issuer"] == ISSUER
    assert res["authorization_endpoint"] == f"{ISSUER}/authorize"
    assert res["token_endpoint"] == f"{ISSUER}/token"
    assert res["userinfo_endpoint"] == f"{ISSUER}/userinfo"
    assert res["pkce_s256_supported"] is True
    assert res["scopes_supported"] == ["openid", "profile", "email", "groups"]
    assert res["warnings"] == []
    assert res["error_code"] is None
    assert "client_secret" not in res
    oidc._DISCOVERY.pop(ISSUER, None)


def test_connection_flags_missing_userinfo_and_warnings(monkeypatch) -> None:
    monkeypatch.setattr(
        oidc.httpx,
        "get",
        lambda url, timeout=10.0, follow_redirects=False: _Response(
            _full_discovery(
                issuer="https://other.example.org/",
                userinfo_endpoint=None,
                code_challenge_methods_supported=["plain"],
                scopes_supported=["openid", "profile"],
            )
        ),
    )
    setup = oidc.OidcSetup(
        enabled=True,
        issuer=ISSUER,
        client_id="cid",
        client_secret="super-secret-value",
        scopes="openid profile email",
        allowed_domains=(),
        button_label="SSO",
        default_role="editor",
    )
    res = oidc.test_connection(setup)
    assert res["ok"] is False
    assert res["error_code"] == "oidc_discovery"
    assert "userinfo_endpoint" in str(res["detail"])
    assert res["pkce_s256_supported"] is False
    assert any("S256" in w for w in res["warnings"])
    assert any("email" in w for w in res["warnings"])
    assert any("does not match" in w for w in res["warnings"])
    assert "super-secret-value" not in json.dumps(res)


def test_connection_handles_unreachable_issuer_and_invalid_scheme(monkeypatch) -> None:
    import httpx

    def _boom(url: str, timeout: float = 10.0, follow_redirects: bool = False) -> _Response:
        raise httpx.ConnectError("connection refused")

    monkeypatch.setattr(oidc.httpx, "get", _boom)
    unreachable = oidc.test_connection(
        oidc.OidcSetup(
            enabled=True,
            issuer=ISSUER,
            client_id="cid",
            client_secret="top-secret",
            scopes="openid",
            allowed_domains=(),
            button_label="SSO",
            default_role="editor",
        )
    )
    assert unreachable["ok"] is False
    assert unreachable["error_code"] == "oidc_discovery"
    assert "top-secret" not in json.dumps(unreachable)

    bad_scheme = oidc.test_connection(
        oidc.OidcSetup(
            enabled=False,
            issuer="file:///etc/passwd",
            client_id="cid",
            client_secret="top-secret",
            scopes="openid",
            allowed_domains=(),
            button_label="SSO",
            default_role="editor",
        )
    )
    assert bad_scheme["ok"] is False
    assert bad_scheme["error_code"] == "oidc_discovery"

    empty = oidc.test_connection(
        oidc.OidcSetup(
            enabled=False,
            issuer="",
            client_id="",
            client_secret="",
            scopes="openid",
            allowed_domains=(),
            button_label="SSO",
            default_role="editor",
        )
    )
    assert empty["ok"] is False
    assert empty["error_code"] == "oidc_discovery"


def test_connection_rejects_redirect(monkeypatch) -> None:
    monkeypatch.setattr(
        oidc.httpx,
        "get",
        lambda url, timeout=10.0, follow_redirects=False: _Response({}, status=302),
    )
    res = oidc.test_connection(
        oidc.OidcSetup(
            enabled=True,
            issuer=ISSUER,
            client_id="cid",
            client_secret="",
            scopes="openid",
            allowed_domains=(),
            button_label="SSO",
            default_role="editor",
        )
    )
    assert res["ok"] is False
    assert res["error_code"] == "oidc_discovery"
    assert "redirect" in str(res["detail"])


def test_oidc_test_endpoint_requires_admin_supports_draft_and_hides_secret(monkeypatch) -> None:
    from app.services import users as usersvc

    monkeypatch.setattr(config, "AUTH_MODE", "on")
    _configure(oidc_issuer=ISSUER, oidc_client_secret="super-vault-secret")
    with connect() as conn:
        usersvc.create_user(conn, "admin", "a-long-password-1", role="admin", email_confirmed=True)
        usersvc.create_user(
            conn, "editor", "a-long-password-1", role="editor", email_confirmed=True
        )

    seen_urls: list[str] = []
    draft_issuer = "https://draft-idp.example.org"

    def _fake_get(url: str, timeout: float = 10.0, follow_redirects: bool = False) -> _Response:
        seen_urls.append(url)
        return _Response(_full_discovery(issuer=draft_issuer))

    monkeypatch.setattr(oidc.httpx, "get", _fake_get)

    editor_client = TestClient(app)
    _login_local(editor_client, "editor")
    assert editor_client.post("/api/settings/oidc/test", json={}).status_code == 403

    admin_client = TestClient(app)
    _login_local(admin_client, "admin")
    resp = admin_client.post(
        "/api/settings/oidc/test",
        json={"issuer": f"{draft_issuer}/", "client_id": "draft-cid", "scopes": "openid email"},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert seen_urls == [f"{draft_issuer}/.well-known/openid-configuration"]
    assert body["ok"] is True
    assert body["issuer"] == draft_issuer
    assert "super-vault-secret" not in resp.text
    # Saved issuer must remain unchanged after a draft probe.
    assert settingssvc.get_app_settings()["oidc_issuer"] == ISSUER


def test_group_role_settings_reject_invalid_roles(monkeypatch) -> None:
    from app.services import users as usersvc

    monkeypatch.setattr(config, "AUTH_MODE", "on")
    with connect() as conn:
        usersvc.create_user(conn, "admin", "a-long-password-1", role="admin", email_confirmed=True)
    client = TestClient(app)
    _login_local(client, "admin")

    bad = client.put("/api/settings", json={"oidc_group_role_map": {"staff": "superadmin"}})
    assert bad.status_code == 422

    with pytest.raises(ValueError, match="role"):
        settingssvc.save_app_settings({"oidc_group_role_map": {"staff": "owner"}})

    ok = client.put(
        "/api/settings",
        json={
            "oidc_groups_claim": "roles",
            "oidc_group_role_map": {"Team-Admins": "admin", "Researchers": "editor"},
            "oidc_sync_roles_on_login": True,
        },
    )
    assert ok.status_code == 200, ok.text
    data = ok.json()
    assert data["oidc_groups_claim"] == "roles"
    assert data["oidc_group_role_map"] == {"Team-Admins": "admin", "Researchers": "editor"}
    assert data["oidc_sync_roles_on_login"] is True


def test_extract_groups_and_resolve_role_precedence_and_fallback() -> None:
    assert oidc.extract_groups({"groups": ["  Admins ", "", 123, None, "Viewers"]}, "groups") == [
        "Admins",
        "Viewers",
    ]
    assert oidc.extract_groups({"roles": "editors, Print Admins ,viewers"}, "roles") == [
        "editors",
        "Print Admins",
        "viewers",
    ]
    assert oidc.extract_groups({"groups": {"nested": True}}, "groups") == []

    setup = oidc.OidcSetup(
        enabled=True,
        issuer=ISSUER,
        client_id="cid",
        client_secret="",
        scopes="openid",
        allowed_domains=(),
        button_label="SSO",
        default_role="viewer",
        groups_claim="eduPersonAffiliation",
        group_role_map={"faculty": "editor", "sysadmins": "admin", "students": "viewer"},
    )
    # Highest-privilege role wins case-insensitively.
    assert (
        oidc.resolve_role(setup, {"eduPersonAffiliation": ["Students", "FACULTY", "SysAdmins"]})
        == "admin"
    )
    assert oidc.resolve_role(setup, {"eduPersonAffiliation": "students, faculty"}) == "editor"
    # Unknown group falls back to default_role.
    assert oidc.resolve_role(setup, {"eduPersonAffiliation": ["guests"]}) == "viewer"
    assert oidc.resolve_role(setup, {}) == "viewer"


def test_oidc_callback_maps_group_role_and_sync_preserves_last_active_admin(
    monkeypatch, caplog
) -> None:
    import logging

    from app.services import users as usersvc

    monkeypatch.setattr(config, "AUTH_MODE", "on")
    _configure(
        default_new_user_role="viewer",
        oidc_groups_claim="roles",
        oidc_group_role_map={"admins": "admin", "editors": "editor"},
        oidc_sync_roles_on_login=True,
    )
    _fake_provider(
        monkeypatch,
        {"sub": "1", "email": "boss@uni.it", "email_verified": True, "roles": "admins, editors"},
    )
    boss = TestClient(app)
    _, state = _start(boss)
    assert (
        boss.get(f"/api/auth/oidc/callback?code=abc&state={state}", follow_redirects=False).headers[
            "location"
        ]
        == "/"
    )
    assert boss.get("/api/auth/me").json()["role"] == "admin"

    # Next login with only 'editors' would demote the sole active admin: refused + warning logged.
    _fake_provider(
        monkeypatch,
        {"sub": "1", "email": "boss@uni.it", "email_verified": True, "roles": ["editors"]},
    )
    with caplog.at_level(logging.WARNING, logger="app.services.users"):
        _, state = _start(boss)
        boss.get(f"/api/auth/oidc/callback?code=abc&state={state}", follow_redirects=False)
    assert boss.get("/api/auth/me").json()["role"] == "admin"
    assert any("last active admin" in rec.message for rec in caplog.records)

    # An inactive second admin does not unlock demotion of the last active admin.
    with connect() as conn:
        usersvc.create_user(conn, "dormant_admin", "a-long-password-1", role="admin", active=False)
    _, state = _start(boss)
    boss.get(f"/api/auth/oidc/callback?code=abc&state={state}", follow_redirects=False)
    assert boss.get("/api/auth/me").json()["role"] == "admin"

    # Once a second active admin exists, sync may demote the first admin to editor.
    with connect() as conn:
        usersvc.create_user(conn, "backup_admin", "a-long-password-1", role="admin", active=True)
    _, state = _start(boss)
    boss.get(f"/api/auth/oidc/callback?code=abc&state={state}", follow_redirects=False)
    assert boss.get("/api/auth/me").json()["role"] == "editor"


def test_http_issuer_bypass_with_localhost_in_path_is_rejected() -> None:
    with pytest.raises(ValueError, match="https"):
        settingssvc.save_app_settings({"oidc_issuer": "http://evil.example.org/localhost"})


@pytest.mark.parametrize(
    "bad_issuer",
    [
        "https://",
        "http://",
        "https://user:pass@idp.example.org",
        "https://user@idp.example.org",
        "https://idp.example.org?foo=bar",
        "https://idp.example.org?",
        "https://idp.example.org#fragment",
        "https://idp.example.org#",
        "https://idp.example.org:99999",
    ],
)
def test_malformed_query_fragment_and_credentialed_issuers_rejected(
    monkeypatch, bad_issuer: str
) -> None:
    from app.services import users as usersvc

    monkeypatch.setattr(config, "AUTH_MODE", "on")
    with connect() as conn:
        usersvc.create_user(conn, "admin", "a-long-password-1", role="admin", email_confirmed=True)

    with pytest.raises(ValueError, match="https"):
        settingssvc.save_app_settings({"oidc_issuer": bad_issuer})

    client = TestClient(app)
    _login_local(client, "admin")
    resp = client.put("/api/settings", json={"oidc_issuer": bad_issuer})
    assert resp.status_code == 422

    called = False

    def _unexpected_get(url: str, timeout: float = 10.0, follow_redirects: bool = False):
        nonlocal called
        called = True
        return _Response(_full_discovery())

    monkeypatch.setattr(oidc.httpx, "get", _unexpected_get)
    result = oidc.test_connection(
        oidc.OidcSetup(
            enabled=False,
            issuer=bad_issuer,
            client_id="cid",
            client_secret="",
            scopes="openid",
            allowed_domains=(),
            button_label="SSO",
            default_role="editor",
        )
    )
    assert result["ok"] is False
    assert result["error_code"] == "oidc_discovery"
    assert called is False


@pytest.mark.parametrize(
    "blocked_issuer",
    [
        "http://169.254.169.254",
        "https://169.254.169.254",
        "http://169.254.169.254/latest/meta-data",
        "http://[fe80::1]",
        "http://[::ffff:169.254.169.254]",
        "http://metadata.google.internal",
        "http://metadata.google.internal.",
        "http://2852039166",
        "http://[fd00:ec2::254]",
    ],
)
def test_connection_blocks_link_local_and_metadata_issuers(
    monkeypatch, blocked_issuer: str
) -> None:
    called = False

    def _unexpected_get(url: str, timeout: float = 10.0, follow_redirects: bool = False):
        nonlocal called
        called = True
        return _Response(_full_discovery())

    monkeypatch.setattr(oidc.httpx, "get", _unexpected_get)
    result = oidc.test_connection(
        oidc.OidcSetup(
            enabled=False,
            issuer=blocked_issuer,
            client_id="cid",
            client_secret="",
            scopes="openid",
            allowed_domains=(),
            button_label="SSO",
            default_role="editor",
        )
    )
    assert result["ok"] is False
    assert result["error_code"] == "oidc_discovery"
    assert "link-local" in str(result["detail"])
    assert called is False


def test_connection_allows_private_lan_idp_and_blocks_dns_resolved_link_local(monkeypatch) -> None:
    import socket

    private_issuer = "https://10.20.30.40"
    monkeypatch.setattr(
        oidc.httpx,
        "get",
        lambda url, timeout=10.0, follow_redirects=False: _Response(
            _full_discovery(issuer=private_issuer)
        ),
    )
    ok_res = oidc.test_connection(
        oidc.OidcSetup(
            enabled=False,
            issuer=private_issuer,
            client_id="cid",
            client_secret="",
            scopes="openid",
            allowed_domains=(),
            button_label="SSO",
            default_role="editor",
        )
    )
    assert ok_res["ok"] is True

    monkeypatch.setattr(
        socket,
        "getaddrinfo",
        lambda host, port, type=0: [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("169.254.169.254", port))
        ],
    )
    called = False

    def _unexpected_get(url: str, timeout: float = 10.0, follow_redirects: bool = False):
        nonlocal called
        called = True
        return _Response(_full_discovery())

    monkeypatch.setattr(oidc.httpx, "get", _unexpected_get)
    dns_blocked = oidc.test_connection(
        oidc.OidcSetup(
            enabled=False,
            issuer="https://alias.example.org",
            client_id="cid",
            client_secret="",
            scopes="openid",
            allowed_domains=(),
            button_label="SSO",
            default_role="editor",
        )
    )
    assert dns_blocked["ok"] is False
    assert dns_blocked["error_code"] == "oidc_discovery"
    assert called is False


def test_save_app_settings_keeps_vault_secret_when_validation_fails() -> None:
    _configure(oidc_client_secret="initial-secret")
    with pytest.raises(ValueError, match="domain"):
        settingssvc.save_app_settings(
            {
                "oidc_client_secret": "should-not-persist",
                "oidc_allowed_domains": ["not a domain"],
            }
        )
    assert settingssvc.get_app_settings()["oidc_client_secret_set"] is True
    assert oidc.setup_from_settings(settingssvc.get_app_settings()).client_secret == (
        "initial-secret"
    )

    with pytest.raises(ValueError, match="https"):
        settingssvc.save_app_settings(
            {
                "oidc_client_secret_clear": True,
                "oidc_issuer": "http://remote.example.org",
            }
        )
    assert settingssvc.get_app_settings()["oidc_client_secret_set"] is True
    assert oidc.setup_from_settings(settingssvc.get_app_settings()).client_secret == (
        "initial-secret"
    )

    with pytest.raises(ValueError, match="client ID"):
        settingssvc.save_app_settings(
            {
                "oidc_client_secret_clear": True,
                "oidc_enabled": True,
                "oidc_issuer": ISSUER,
                "oidc_client_id": "",
            }
        )
    assert oidc.setup_from_settings(settingssvc.get_app_settings()).client_secret == (
        "initial-secret"
    )


def test_discovery_rejects_mismatched_or_missing_issuer_and_metadata_endpoints(monkeypatch) -> None:
    oidc._DISCOVERY.pop(ISSUER, None)
    setup = oidc.OidcSetup(
        enabled=True,
        issuer=ISSUER,
        client_id="cid",
        client_secret="",
        scopes="openid",
        allowed_domains=(),
        button_label="SSO",
        default_role="editor",
    )
    for bad_doc in (
        _full_discovery(issuer=""),
        _full_discovery(issuer="https://other.example.org"),
        _full_discovery(token_endpoint="http://169.254.169.254/latest/meta-data"),
        _full_discovery(userinfo_endpoint="http://metadata.google.internal/computeMetadata/v1"),
    ):
        oidc._DISCOVERY.pop(ISSUER, None)
        monkeypatch.setattr(
            oidc.httpx,
            "get",
            lambda url, timeout=10.0, follow_redirects=False, doc=bad_doc: _Response(doc),
        )
        with pytest.raises(oidc.OidcError) as exc_info:
            oidc._discovery(setup)
        assert exc_info.value.code == "oidc_discovery"


def test_exchange_code_blocks_metadata_dns_and_redirects(monkeypatch) -> None:
    import socket

    setup = oidc.OidcSetup(
        enabled=True,
        issuer=ISSUER,
        client_id="cid",
        client_secret="secret",
        scopes="openid email",
        allowed_domains=(),
        button_label="SSO",
        default_role="editor",
    )
    # 1. Literal metadata token_endpoint blocked before HTTP call.
    monkeypatch.setattr(oidc, "consume_state", lambda _s: ("verifier", "https://app.example/cb"))
    monkeypatch.setattr(
        oidc,
        "_discovery",
        lambda _s: _full_discovery(token_endpoint="http://169.254.169.254/token"),
    )
    monkeypatch.setattr(oidc.httpx, "post", lambda *a, **kw: pytest.fail("token POST must not run"))
    with pytest.raises(oidc.OidcError, match="link-local"):
        oidc.exchange_code(setup, "code", "state-1")

    # 2. DNS-resolved metadata userinfo_endpoint blocked before HTTP call.
    monkeypatch.setattr(oidc, "_discovery", lambda _s: _full_discovery())
    monkeypatch.setattr(
        oidc.httpx,
        "post",
        lambda url, data, timeout: _Response({"access_token": "tok"}),
    )
    monkeypatch.setattr(
        socket,
        "getaddrinfo",
        lambda host, port, type=0: [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("169.254.169.254", port))
        ],
    )
    monkeypatch.setattr(
        oidc.httpx, "get", lambda *a, **kw: pytest.fail("userinfo GET must not run")
    )
    with pytest.raises(oidc.OidcError, match="link-local"):
        oidc.exchange_code(setup, "code", "state-2")

    # 3. Redirect from token_endpoint rejected.
    monkeypatch.setattr(
        socket,
        "getaddrinfo",
        lambda host, port, type=0: [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))
        ],
    )
    monkeypatch.setattr(
        oidc.httpx,
        "post",
        lambda url, data, timeout: _Response({}, status=302),
    )
    with pytest.raises(oidc.OidcError, match="redirect"):
        oidc.exchange_code(setup, "code", "state-3")
