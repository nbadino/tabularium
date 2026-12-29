"""Project-scoped color page tags, bulk assignment, and multi-tag AND filtering."""

from __future__ import annotations

import pytest
from app import config, db
from app.db import connect, init_db
from app.main import app
from app.services import users as usersvc
from fastapi.testclient import TestClient
from PIL import Image

PASSWORD = "password123"


@pytest.fixture()
def client():
    init_db()
    with TestClient(app) as c:
        yield c


def _project(client, tmp_path, n: int = 4) -> tuple[int, list[int]]:
    for i in range(n):
        Image.new("RGB", (40, 60), (255, 255, 255 - i)).save(tmp_path / f"p{i}.png")
    files = [
        ("files", (f"p{i}.png", (tmp_path / f"p{i}.png").read_bytes(), "image/png"))
        for i in range(n)
    ]
    pid = client.post("/api/projects", json={"name": f"Archive {tmp_path.name}"}).json()["id"]
    r = client.post(f"/api/projects/{pid}/import-upload", files=files)
    assert r.status_code == 200, r.text
    pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
    return pid, [p["id"] for p in pages]


def test_migration_from_v38_creates_page_tag_tables_without_altering_pages(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "tabularium.db")
    monkeypatch.setattr(config, "DATA_DIR", tmp_path / "data")
    config.ensure_dirs()
    if config.DB_PATH.exists():
        config.DB_PATH.unlink()
    init_db()
    with connect() as conn:
        conn.execute("DROP TABLE page_tag_assignments")
        conn.execute("DROP TABLE page_tags")
        conn.execute("UPDATE meta SET value='38' WHERE key='schema_version'")
        cur = conn.execute("INSERT INTO projects (name, root_dir) VALUES ('legacy', '/tmp')")
        conn.execute(
            "INSERT INTO pages (project_id, rel_path, abs_path) VALUES (?, 'a.png', '/tmp/a.png')",
            (cur.lastrowid,),
        )
    init_db()
    with connect() as conn:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert "page_tags" in tables
        assert "page_tag_assignments" in tables
        assert "block_tags" in tables
        row = conn.execute("SELECT rel_path, status FROM pages WHERE rel_path='a.png'").fetchone()
        assert row["rel_path"] == "a.png"
        assert row["status"] == "new"
        assert (
            conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()[0]
            == db.SCHEMA_VERSION
        )


def test_tag_crud_uniqueness_and_delete_preserves_pages(client, tmp_path):
    pid, page_ids = _project(client, tmp_path, 2)

    # Create
    r = client.post(
        f"/api/projects/{pid}/tags",
        json={"name": "  Handwritten ", "color": "slate"},
    )
    assert r.status_code == 201, r.text
    tag = r.json()
    assert tag["name"] == "Handwritten"
    assert tag["color"] == "slate"
    assert tag["pages"] == 0

    # Case-insensitive uniqueness per project
    dup = client.post(
        f"/api/projects/{pid}/tags",
        json={"name": "handwritten", "color": "ochre"},
    )
    assert dup.status_code == 409
    assert dup.json()["code"] == "page_tag_name_taken"

    # Blank name or unknown color rejected
    assert client.post(f"/api/projects/{pid}/tags", json={"name": "   "}).status_code == 422
    assert (
        client.post(
            f"/api/projects/{pid}/tags", json={"name": "Valid", "color": "neon"}
        ).status_code
        == 422
    )

    # Assign tag to page 0
    assign = client.post(
        f"/api/projects/{pid}/pages/tags",
        json={"page_ids": [page_ids[0]], "add_tag_ids": [tag["id"]]},
    )
    assert assign.status_code == 200
    assert assign.json() == {"pages": 1, "added": 1, "removed": 0}

    # Rename & recolor
    upd = client.patch(
        f"/api/projects/{pid}/tags/{tag['id']}",
        json={"name": "Two-column", "color": "ochre"},
    )
    assert upd.status_code == 200
    assert upd.json()["name"] == "Two-column"
    assert upd.json()["color"] == "ochre"
    assert upd.json()["pages"] == 1

    # Empty patch rejected
    assert client.patch(f"/api/projects/{pid}/tags/{tag['id']}", json={}).status_code == 400

    # Delete removes assignments cleanly without deleting pages
    deleted = client.delete(f"/api/projects/{pid}/tags/{tag['id']}")
    assert deleted.status_code == 200
    assert deleted.json() == {"deleted": True, "id": tag["id"]}
    assert client.get(f"/api/projects/{pid}/tags").json()["items"] == []

    pages_after = client.get(f"/api/projects/{pid}/pages").json()["items"]
    assert len(pages_after) == 2
    assert all(p["tag_ids"] == [] for p in pages_after)


def test_bulk_assign_multi_tag_and_filter_and_etag(client, tmp_path):
    pid, ids = _project(client, tmp_path, 4)

    t1 = client.post(
        f"/api/projects/{pid}/tags", json={"name": "Handwritten", "color": "slate"}
    ).json()["id"]
    t2 = client.post(f"/api/projects/{pid}/tags", json={"name": "Faded", "color": "stone"}).json()[
        "id"
    ]
    t3 = client.post(
        f"/api/projects/{pid}/tags", json={"name": "To review", "color": "amber"}
    ).json()["id"]

    # Bulk assign t1 to pages 0, 1, 2; t2 to pages 0, 1; t3 to page 0
    r = client.post(
        f"/api/projects/{pid}/pages/tags",
        json={"page_ids": ids[:3], "add_tag_ids": [t1]},
    )
    assert r.status_code == 200 and r.json()["added"] == 3
    r = client.post(
        f"/api/projects/{pid}/pages/tags",
        json={"page_ids": ids[:2], "add_tag_ids": [t2]},
    )
    assert r.status_code == 200 and r.json()["added"] == 2
    r = client.post(
        f"/api/projects/{pid}/pages/tags",
        json={"page_ids": [ids[0]], "add_tag_ids": [t3]},
    )
    assert r.status_code == 200 and r.json()["added"] == 1

    # Full listing returns tag_ids for every page and valid ETag
    resp1 = client.get(f"/api/projects/{pid}/pages")
    assert resp1.status_code == 200
    etag1 = resp1.headers["etag"]
    by_id = {p["id"]: p["tag_ids"] for p in resp1.json()["items"]}
    assert set(by_id[ids[0]]) == {t1, t2, t3}
    assert set(by_id[ids[1]]) == {t1, t2}
    assert set(by_id[ids[2]]) == {t1}
    assert by_id[ids[3]] == []

    # ETag revalidation returns 304 when unchanged
    resp304 = client.get(f"/api/projects/{pid}/pages", headers={"If-None-Match": etag1})
    assert resp304.status_code == 304

    # Single tag filter
    f1 = client.get(f"/api/projects/{pid}/pages", params={"tag": str(t1)}).json()
    assert f1["total"] == 3
    assert {p["id"] for p in f1["items"]} == {ids[0], ids[1], ids[2]}

    # Repeated ?tag=t1&tag=t2 AND filter
    f12 = client.get(
        f"/api/projects/{pid}/pages", params=[("tag", str(t1)), ("tag", str(t2))]
    ).json()
    assert f12["total"] == 2
    assert {p["id"] for p in f12["items"]} == {ids[0], ids[1]}

    # Comma-separated ?tag=t1,t2,t3 AND filter
    f123 = client.get(f"/api/projects/{pid}/pages", params={"tag": f"{t1},{t2},{t3}"}).json()
    assert f123["total"] == 1
    assert [p["id"] for p in f123["items"]] == [ids[0]]

    # Invalid tag filter returns 400
    bad = client.get(f"/api/projects/{pid}/pages", params={"tag": "abc"})
    assert bad.status_code == 400
    assert bad.json()["code"] == "page_tag_filter_invalid"

    # Bulk remove t2 from page 1 and add t3 to page 1 in one call
    r = client.post(
        f"/api/projects/{pid}/pages/tags",
        json={"page_ids": [ids[1]], "add_tag_ids": [t3], "remove_tag_ids": [t2]},
    )
    assert r.status_code == 200
    assert r.json() == {"pages": 1, "added": 1, "removed": 1}

    # ETag invalidates after tag change
    resp2 = client.get(f"/api/projects/{pid}/pages", headers={"If-None-Match": etag1})
    assert resp2.status_code == 200
    assert resp2.headers["etag"] != etag1
    by_id2 = {p["id"]: p["tag_ids"] for p in resp2.json()["items"]}
    assert set(by_id2[ids[1]]) == {t1, t3}

    # Tag list reflects updated counts
    tags = {t["id"]: t["pages"] for t in client.get(f"/api/projects/{pid}/tags").json()["items"]}
    assert tags == {t1: 3, t2: 1, t3: 2}


def test_cross_project_isolation(client, tmp_path):
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    a, ids_a = _project(client, tmp_path / "a", 1)
    b, ids_b = _project(client, tmp_path / "b", 1)

    tag_a = client.post(
        f"/api/projects/{a}/tags", json={"name": "Shared", "color": "slate"}
    ).json()["id"]
    # Same tag name allowed in another project
    tag_b = client.post(
        f"/api/projects/{b}/tags", json={"name": "Shared", "color": "ochre"}
    ).json()["id"]

    # Foreign tag in bulk assign -> 404
    assert (
        client.post(
            f"/api/projects/{a}/pages/tags",
            json={"page_ids": ids_a, "add_tag_ids": [tag_b]},
        ).status_code
        == 404
    )
    # Foreign page in bulk assign -> 404
    assert (
        client.post(
            f"/api/projects/{a}/pages/tags",
            json={"page_ids": ids_b, "add_tag_ids": [tag_a]},
        ).status_code
        == 404
    )
    # Foreign tag in PATCH/DELETE -> 404
    assert (
        client.patch(f"/api/projects/{a}/tags/{tag_b}", json={"color": "sage"}).status_code == 404
    )
    assert client.delete(f"/api/projects/{a}/tags/{tag_b}").status_code == 404


def test_permissions_viewer_can_read_and_filter_but_cannot_mutate(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "auth.db")
    monkeypatch.setattr(config, "DATA_DIR", tmp_path / "data")
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    config.ensure_dirs()
    init_db()

    with TestClient(app) as c:
        with connect() as conn:
            usersvc.create_user(conn, "owner_tag", PASSWORD, role="admin")
            viewer = usersvc.create_user(conn, "viewer_tag", PASSWORD, role="viewer")

        login_owner = c.post(
            "/api/auth/login", json={"username": "owner_tag", "password": PASSWORD}
        )
        assert login_owner.status_code == 200, login_owner.text
        pid, ids = _project(c, tmp_path, 2)
        # Share project with viewer
        res = c.put(
            f"/api/projects/{pid}/members/{viewer['id']}",
            json={"role": "viewer"},
        )
        assert res.status_code == 200, res.text

        tag = c.post(f"/api/projects/{pid}/tags", json={"name": "Script", "color": "teal"}).json()
        assert (
            c.post(
                f"/api/projects/{pid}/pages/tags",
                json={"page_ids": [ids[0]], "add_tag_ids": [tag["id"]]},
            ).status_code
            == 200
        )

        # Switch to viewer
        login_viewer = c.post(
            "/api/auth/login", json={"username": "viewer_tag", "password": PASSWORD}
        )
        assert login_viewer.status_code == 200, login_viewer.text
        assert c.get(f"/api/projects/{pid}/tags").status_code == 200
        filtered = c.get(f"/api/projects/{pid}/pages", params={"tag": str(tag["id"])})
        assert filtered.status_code == 200
        assert [p["id"] for p in filtered.json()["items"]] == [ids[0]]

        # Viewer cannot mutate tags or assignments
        assert (
            c.post(f"/api/projects/{pid}/tags", json={"name": "Nope", "color": "slate"}).status_code
            == 403
        )
        assert (
            c.patch(f"/api/projects/{pid}/tags/{tag['id']}", json={"name": "Nope"}).status_code
            == 403
        )
        assert c.delete(f"/api/projects/{pid}/tags/{tag['id']}").status_code == 403
        assert (
            c.post(
                f"/api/projects/{pid}/pages/tags",
                json={"page_ids": [ids[1]], "add_tag_ids": [tag["id"]]},
            ).status_code
            == 403
        )
