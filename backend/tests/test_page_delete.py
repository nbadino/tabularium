"""Single and bulk page deletion endpoints (R9, R12)."""

from __future__ import annotations

import pytest
from app import config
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


def _setup_auth_and_users(client, monkeypatch) -> tuple[dict, dict, dict, dict]:
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    with connect() as conn:
        admin = usersvc.create_user(conn, "admin_u", PASSWORD, role="admin")
        editor = usersvc.create_user(conn, "editor_u", PASSWORD, role="editor")
        viewer = usersvc.create_user(conn, "viewer_u", PASSWORD, role="viewer")
        outsider = usersvc.create_user(conn, "outsider_u", PASSWORD, role="editor")
    return admin, editor, viewer, outsider


def _login(client, username: str) -> None:
    r = client.post("/api/auth/login", json={"username": username, "password": PASSWORD})
    assert r.status_code == 200


def test_delete_page_single_and_bulk_permissions_and_external_files(client, tmp_path, monkeypatch):
    _admin, editor, viewer, outsider = _setup_auth_and_users(client, monkeypatch)
    _login(client, "admin_u")

    # 1. Browser-upload project: owned upload file gets removed on page deletion.
    p1_img = tmp_path / "u1.png"
    p2_img = tmp_path / "u2.png"
    Image.new("RGB", (40, 40), "white").save(p1_img)
    Image.new("RGB", (40, 40), "black").save(p2_img)
    pid1 = client.post("/api/projects", json={"name": "UploadProj"}).json()["id"]
    client.post(
        f"/api/projects/{pid1}/import-upload",
        files=[
            ("files", ("u1.png", p1_img.read_bytes(), "image/png")),
            ("files", ("u2.png", p2_img.read_bytes(), "image/png")),
        ],
    )
    pages1 = client.get(f"/api/projects/{pid1}/pages").json()["items"]
    assert len(pages1) == 2

    # Share read-only with viewer, edit with editor.
    client.put(f"/api/projects/{pid1}/members/{viewer['id']}", json={"role": "viewer"})
    client.put(
        f"/api/projects/{pid1}/members/{editor['id']}",
        json={"user_id": editor["id"], "role": "editor"},
    )
    # The path names the user; a body that names another is refused.
    clash = client.put(
        f"/api/projects/{pid1}/members/{editor['id']}", json={"user_id": viewer["id"]}
    )
    assert clash.status_code == 400

    # Viewer gets 403; outsider gets 404.
    _login(client, "viewer_u")
    assert client.delete(f"/api/pages/{pages1[0]['id']}").status_code == 403
    assert (
        client.post(
            f"/api/projects/{pid1}/pages/delete", json={"page_ids": [pages1[0]["id"]]}
        ).status_code
        == 403
    )

    _login(client, "outsider_u")
    assert client.delete(f"/api/pages/{pages1[0]['id']}").status_code == 404

    # Editor can soft-delete a single page; owned upload file stays on disk until permanent purge.
    _login(client, "editor_u")
    # The project list leaves the server path out: read it where it is stored.
    with connect() as conn:
        owned_path = conn.execute(
            "SELECT abs_path FROM pages WHERE id=?", (pages1[0]["id"],)
        ).fetchone()[0]
    r = client.delete(f"/api/pages/{pages1[0]['id']}")
    assert r.status_code == 200
    assert r.json()["deleted"] == 1
    assert r.json()["trashed"] == 1
    assert config.Path(owned_path).exists() if hasattr(config, "Path") else True
    from pathlib import Path

    assert Path(owned_path).exists()
    # Trashed page is hidden from active listing, PATCH, and preview, but its thumbnail still renders in Trash.
    assert [p["id"] for p in client.get(f"/api/projects/{pid1}/pages").json()["items"]] == [
        pages1[1]["id"]
    ]
    assert client.patch(f"/api/pages/{pages1[0]['id']}", json={"page_no": "9"}).status_code == 404
    assert client.get(f"/api/pages/{pages1[0]['id']}/preview").status_code == 404
    assert client.get(f"/api/pages/{pages1[0]['id']}/thumbnail").status_code == 200
    trash1 = client.get(f"/api/projects/{pid1}/trash/pages").json()
    assert trash1["total"] == 1
    assert trash1["retention_days"] == 14
    assert trash1["items"][0]["id"] == pages1[0]["id"]
    assert trash1["items"][0]["days_remaining"] == 14
    # Permanent purge unlinks the orphaned owned upload file.
    r_purge = client.post(
        f"/api/projects/{pid1}/trash/pages/purge", json={"page_ids": [pages1[0]["id"]]}
    )
    assert r_purge.status_code == 200 and r_purge.json()["purged"] == 1
    assert not Path(owned_path).exists()

    # 2. Server-folder project: bulk delete and permanent purge NEVER unlink external archive_dir files.
    _login(client, "admin_u")
    ext_dir = tmp_path / "external_archive"
    ext_dir.mkdir()
    ext_a = ext_dir / "a.png"
    ext_b = ext_dir / "b.png"
    Image.new("RGB", (40, 40), "red").save(ext_a)
    Image.new("RGB", (40, 40), "blue").save(ext_b)
    pid2 = client.post(
        "/api/projects", json={"name": "ServerProj", "archive_dir": str(ext_dir)}
    ).json()["id"]
    assert client.post(f"/api/projects/{pid2}/scan").status_code == 200
    pages2 = client.get(f"/api/projects/{pid2}/pages").json()["items"]
    assert len(pages2) == 2

    r_bulk = client.post(
        f"/api/projects/{pid2}/pages/delete",
        json={"page_ids": [p["id"] for p in pages2]},
    )
    assert r_bulk.status_code == 200
    assert r_bulk.json()["deleted"] == 2
    assert client.get(f"/api/projects/{pid2}/pages").json()["items"] == []
    assert client.get(f"/api/projects/{pid2}/trash/pages").json()["total"] == 2
    # Purge permanently: external source scans must still be intact on disk.
    r_purge2 = client.post(
        f"/api/projects/{pid2}/trash/pages/purge",
        json={"page_ids": [p["id"] for p in pages2]},
    )
    assert r_purge2.status_code == 200 and r_purge2.json()["purged"] == 2
    assert ext_a.is_file()
    assert ext_b.is_file()


def test_page_trash_restore_collision_and_14_day_expiry(client, tmp_path):
    from datetime import datetime, timedelta, timezone
    from pathlib import Path

    from app.services import trash as trashsvc

    ext_dir = tmp_path / "archive"
    ext_dir.mkdir()
    img_a = ext_dir / "a.png"
    img_b = ext_dir / "b.png"
    Image.new("RGB", (40, 40), "white").save(img_a)
    Image.new("RGB", (40, 40), "gray").save(img_b)

    pid = client.post(
        "/api/projects", json={"name": "TrashProj", "archive_dir": str(ext_dir)}
    ).json()["id"]
    assert client.post(f"/api/projects/{pid}/scan").status_code == 200
    pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
    page_a = next(p for p in pages if p["rel_path"] == "a.png")
    page_b = next(p for p in pages if p["rel_path"] == "b.png")

    # Add a block to page_a and soft-delete it.
    with connect() as conn:
        conn.execute(
            "INSERT INTO blocks (page_id, label, content) VALUES (?, 'Text', 'hello')",
            (page_a["id"],),
        )
    assert client.delete(f"/api/pages/{page_a['id']}").status_code == 200
    trashed = client.get(f"/api/projects/{pid}/trash/pages").json()["items"]
    assert len(trashed) == 1 and trashed[0]["blocks"] == 1

    # Restore brings page_a and its block back.
    restored = client.post(
        f"/api/projects/{pid}/trash/pages/restore", json={"page_ids": [page_a["id"]]}
    )
    assert restored.status_code == 200 and restored.json()["restored_ids"] == [page_a["id"]]
    assert len(client.get(f"/api/projects/{pid}/pages").json()["items"]) == 2
    assert client.get(f"/api/projects/{pid}/trash/pages").json()["total"] == 0

    # Soft-delete page_a again, then re-scan archive_dir so a new active row occupies the same path.
    assert client.delete(f"/api/pages/{page_a['id']}").status_code == 200
    rescan = client.post(f"/api/projects/{pid}/scan").json()
    assert rescan["registered"] == 1
    # Restoring the old trashed copy must return 409 conflict (localized in EN/IT/FR).
    for lang, needle in (
        ("en", "cannot restore"),
        ("it", "impossibile ripristinare"),
        ("fr", "impossible de restaurer"),
    ):
        conflict = client.post(
            f"/api/projects/{pid}/trash/pages/restore",
            json={"page_ids": [page_a["id"]]},
            headers={"Accept-Language": lang},
        )
        assert conflict.status_code == 409
        assert conflict.json()["code"] == "trash_restore_conflict"
        assert needle in conflict.json()["detail"].lower()

    # Upload a browser-owned page, soft-delete it and page_b, backdate only the uploaded page > 14 days.
    u_img = tmp_path / "old_upload.png"
    Image.new("RGB", (32, 32), "black").save(u_img)
    client.post(
        f"/api/projects/{pid}/import-upload",
        files=[("files", ("old_upload.png", u_img.read_bytes(), "image/png"))],
    )
    active = client.get(f"/api/projects/{pid}/pages").json()["items"]
    u_page = next(p for p in active if p["rel_path"].endswith("old_upload.png"))
    with connect() as conn:
        u_abs = Path(
            conn.execute("SELECT abs_path FROM pages WHERE id=?", (u_page["id"],)).fetchone()[0]
        )
    assert client.delete(f"/api/pages/{u_page['id']}").status_code == 200
    assert client.delete(f"/api/pages/{page_b['id']}").status_code == 200
    old_ts = (datetime.now(timezone.utc) - timedelta(days=15)).isoformat(timespec="seconds")
    with connect() as conn:
        conn.execute("UPDATE pages SET deleted_at=? WHERE id=?", (old_ts, u_page["id"]))

    summary = trashsvc.purge_expired_trash()
    assert summary["pages"] == 1
    assert not u_abs.exists()
    # Non-expired trashed pages remain in Trash and external archive_dir files are untouched.
    remaining_trash_ids = {
        p["id"] for p in client.get(f"/api/projects/{pid}/trash/pages").json()["items"]
    }
    assert page_b["id"] in remaining_trash_ids
    assert u_page["id"] not in remaining_trash_ids
    assert img_a.is_file() and img_b.is_file()
