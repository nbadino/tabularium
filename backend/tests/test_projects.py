"""M1 tests: projects, archive scan, pages, metadata, previews."""
from __future__ import annotations

import shutil
from pathlib import Path

from fastapi.testclient import TestClient
from PIL import Image

from app.db import connect
from app.main import app


def _make_archive(tmp_path: Path, n: int = 3) -> Path:
    """Create a temporary archive folder with synthetic PNG images."""
    archive = tmp_path / "archive"
    (archive / "sub").mkdir(parents=True)
    for i in range(n):
        img = Image.new("RGB", (400 + i * 100, 600 + i * 50), (220, 220, 220))
        img.save(archive / f"page_{i:03}.png")
    # unsupported file, it must be ignored
    (archive / "notes.txt").write_text("ignored")
    img = Image.new("RGB", (300, 400), (50, 50, 50))
    img.save(archive / "sub" / "extra.png")
    return archive


def test_project_crud_and_scan(tmp_path: Path):
    archive = _make_archive(tmp_path)

    with TestClient(app) as client:
        # creating a project with a non-existent archive -> 400
        r = client.post(
            "/api/projects",
            json={"name": "Bad", "archive_dir": str(tmp_path / "nope")},
        )
        assert r.status_code == 400

        # creazione progetto
        r = client.post(
            "/api/projects",
            json={"name": "Tabularium 1904", "archive_dir": str(archive)},
        )
        assert r.status_code == 201, r.text
        project = r.json()
        pid = project["id"]
        assert project["pages_count"] == 0

        # list
        projects = client.get("/api/projects").json()["items"]
        assert any(p["id"] == pid for p in projects)

        # scan: 4 images in the archive (3 + 1 in the subfolder)
        report = client.post(f"/api/projects/{pid}/scan").json()
        assert report["found_files"] == 4, report
        assert report["registered"] == 4, report
        assert report["unsupported"] == 0

        # pages
        pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
        assert len(pages) == 4
        first = pages[0]
        assert first["width"] > 0 and first["height"] > 0
        assert first["status"] == "new"

        # update metadati
        r = client.patch(
            f"/api/pages/{first['id']}",
            json={
                "issue_date": "1904-03-08",
                "issue_no": "22135",
                "page_no": "1",
                "page_type": "shipping",
                "status": "annotated",
            },
        )
        assert r.status_code == 200, r.text
        updated = r.json()
        assert updated["issue_date"] == "1904-03-08"
        assert updated["page_type"] == "shipping"

        # The states that certify quality cannot be changed with a generic PATCH: they must go
        # through readiness/review/approve.
        assert client.patch(
            f"/api/pages/{first['id']}", json={"status": "approved"}
        ).status_code == 409
        assert client.patch(
            f"/api/pages/{first['id']}", json={"status": "exported"}
        ).status_code == 409

        # filter by type
        pages = client.get(
            f"/api/projects/{pid}/pages", params={"page_type": "shipping"}
        ).json()["items"]
        assert len(pages) == 1

        # thumbnail e preview serviti
        r = client.get(f"/api/pages/{first['id']}/thumbnail")
        assert r.status_code == 200
        assert r.headers["content-type"] == "image/jpeg"
        # A missing thumbnail is regenerated on the first request, not on the second.
        from app.services import pages as pagesvc
        pagesvc.thumb_path(first["id"]).unlink()
        assert client.get(f"/api/pages/{first['id']}/thumbnail").status_code == 200
        r = client.get(f"/api/pages/{first['id']}/preview")
        assert r.status_code == 200

        # non-existent page -> 404
        assert client.get("/api/pages/999999/thumbnail").status_code == 404

        # second scan: no duplicates
        report = client.post(f"/api/projects/{pid}/scan").json()
        assert report["registered"] == 0
        assert report["duplicates"] == 4

        # delete richiede conferma esplicita
        assert client.delete(f"/api/projects/{pid}").status_code == 400
        assert client.delete(f"/api/projects/{pid}?confirm=true").status_code == 200
        assert client.get(f"/api/projects/{pid}").status_code == 404


def test_page_list_is_not_silently_truncated(tmp_path):
    """The default truncated at 200: a larger corpus lost pages everywhere."""
    from PIL import Image
    archive = tmp_path / "big"
    archive.mkdir()
    for index in range(205):
        Image.new("RGB", (8, 8), (255, index, 0)).save(archive / f"p{index:03d}.png")
    with TestClient(app) as client:
        pid = client.post("/api/projects", json={"name": "Big", "archive_dir": str(archive)}).json()["id"]
        client.post(f"/api/projects/{pid}/scan")
        listed = client.get(f"/api/projects/{pid}/pages").json()
        assert listed["total"] == 205
        assert len(listed["items"]) == 205
        capped = client.get(f"/api/projects/{pid}/pages", params={"limit": 10}).json()
        assert len(capped["items"]) == 10 and capped["total"] == 205


def test_folder_browser_lists_subfolders_and_supported_files(tmp_path):
    """Choosing the archive folder: subfolders and supported files, nothing hidden."""
    from PIL import Image
    (tmp_path / "scans").mkdir()
    (tmp_path / ".hidden").mkdir()
    Image.new("L", (8, 8), 255).save(tmp_path / "a.png")
    (tmp_path / "notes.txt").write_text("x", encoding="utf-8")
    with TestClient(app) as client:
        out = client.get("/api/system/fs/browse", params={"path": str(tmp_path)}).json()
    assert [d["name"] for d in out["dirs"]] == ["scans"]
    assert out["files"] == 1
    assert out["parent"] == str(tmp_path.resolve().parent)


def test_create_project_then_upload_without_server_folder(tmp_path: Path):
    """The browser path does not require a path on the server and does not scan anything else."""
    image = tmp_path / "uploaded.png"
    Image.new("RGB", (400, 600), "white").save(image)
    with TestClient(app) as client:
        created = client.post("/api/projects", json={"name": "Browser upload"})
        assert created.status_code == 201, created.text
        project = created.json()
        assert project["archive_dir"] is None
        assert project["pages_count"] == 0
        pid = project["id"]
        with image.open("rb") as source:
            uploaded = client.post(f"/api/projects/{pid}/import-upload", files={
                "files": (image.name, source, "image/png"),
            })
        assert uploaded.status_code == 200, uploaded.text
        assert uploaded.json()["registered"] == 1
        pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
        assert len(pages) == 1
        # A server scan must not treat the uploads as missing files.
        assert client.post(f"/api/projects/{pid}/scan").status_code == 400
        assert client.get(f"/api/pages/{pages[0]['id']}/preview").status_code == 200


def test_project_list_says_what_is_left_to_do(tmp_path: Path):
    """The home shows progress, a cover and the last activity without a call per project."""
    archive = _make_archive(tmp_path)
    with TestClient(app) as client:
        pid = client.post(
            "/api/projects", json={"name": "Home summary", "archive_dir": str(archive)}
        ).json()["id"]

        def listed() -> dict:
            items = client.get("/api/projects").json()["items"]
            return next(p for p in items if p["id"] == pid)

        empty = listed()
        assert (empty["approved_pages"], empty["to_check_pages"]) == (0, 0)
        assert empty["cover_page_id"] is None
        assert empty["last_activity_at"] == empty["created_at"]

        client.post(f"/api/projects/{pid}/scan")
        pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
        approved, drafted, submitted, gone = (p["id"] for p in pages)
        with connect() as conn:
            conn.execute("UPDATE pages SET status='approved' WHERE id=?", (approved,))
            # Read by a model, never opened by a person: still 'new', but there is work on it.
            conn.execute("INSERT INTO blocks(page_id,label) VALUES(?,'Text')", (drafted,))
            conn.execute("UPDATE pages SET status='qa' WHERE id=?", (submitted,))
            conn.execute("UPDATE pages SET status='missing' WHERE id=?", (gone,))
            conn.execute(
                "INSERT INTO audit_events(action,resource_type,resource_id,created_at) "
                "VALUES('page_annotations_saved','page',?,'2999-01-01 00:00:00')",
                (drafted,),
            )
        project = listed()
        assert project["pages_count"] == 3
        assert project["approved_pages"] == 1
        assert project["to_check_pages"] == 2
        assert project["cover_page_id"] == min(approved, drafted, submitted)
        assert project["last_activity_at"] == "2999-01-01 00:00:00"
        # A single project answers with the same summary as the list.
        assert client.get(f"/api/projects/{pid}").json()["to_check_pages"] == 2


def test_create_sample_project_seeds_annotated_table_and_neutral_conventions():
    """POST /api/projects/sample seeds one annotated Aden trade table page and neutral defaults."""
    from app.domain import otsl

    with TestClient(app) as client:
        r = client.post("/api/projects/sample")
        assert r.status_code == 201, r.text
        project = r.json()
        pid = project["id"]
        assert project["pages_count"] == 1
        assert project["cover_page_id"] is not None

        pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
        assert len(pages) == 1
        page = pages[0]
        assert page["id"] == project["cover_page_id"]
        assert page["status"] == "annotated"
        assert page["width"] > 0 and page["height"] > 0

        # Thumbnail and preview are served cleanly.
        thumb = client.get(f"/api/pages/{page['id']}/thumbnail")
        assert thumb.status_code == 200
        assert thumb.headers["content-type"] == "image/jpeg"
        assert client.get(f"/api/pages/{page['id']}/preview").status_code == 200

        # Heading + Table blocks are populated and confirmed.
        blocks = client.get(f"/api/pages/{page['id']}/annotations").json()["items"]
        assert [b["label"] for b in blocks] == ["Title", "Table"]
        assert blocks[0]["confirmed"] is True
        assert blocks[1]["confirmed"] is True

        # Table grid matches the Aden trade table and round-trips through OTSL.
        table = client.get(f"/api/blocks/{blocks[1]['id']}/table").json()
        grid = table["grid"]
        assert grid["rows"] == 8
        assert grid["cols"] == 7
        texts = {cell["text"] for cell in grid["cells"]}
        assert "1908-09" in texts
        assert "1912-13" in texts
        assert "2,805,262" in texts
        assert "8,731,950" in texts
        roundtripped = otsl.otsl_to_grid(otsl.grid_to_otsl(grid))
        assert roundtripped["rows"] == 8 and roundtripped["cols"] == 7

        # Default conventions are neutral (no maritime / Lloyd's Register rules).
        conv = client.get(f"/api/projects/{pid}/conventions").json()["conventions"]
        assert len(conv) == 5
        joined = " ".join(item["label"].lower() for item in conv)
        for forbidden in ("barq.", "psgr. stmr.", "ship", "vessel"):
            assert forbidden not in joined


def test_sample_project_copies_are_isolated():
    """Deleting one sample project never breaks another sample project's files."""
    with TestClient(app) as client:
        first = client.post("/api/projects/sample")
        second = client.post("/api/projects/sample")
        assert first.status_code == 201 and second.status_code == 201
        p1, p2 = first.json(), second.json()
        assert p1["id"] != p2["id"]

        assert client.delete(f"/api/projects/{p1['id']}?confirm=true").status_code == 200
        assert client.get(f"/api/pages/{p2['cover_page_id']}/thumbnail").status_code == 200
        assert client.get(f"/api/pages/{p2['cover_page_id']}/preview").status_code == 200


def test_sample_project_missing_asset_returns_500_and_cleans_up(monkeypatch, tmp_path: Path):
    """If the bundled sample scan is missing, return 500 and remove the partial project row."""
    from app.services import sample_project as sample_mod

    monkeypatch.setattr(sample_mod, "SAMPLE_IMAGE_PATH", tmp_path / "missing-aden-trade.jpg")
    with TestClient(app) as client:
        before = client.get("/api/projects").json()["items"]
        r = client.post("/api/projects/sample")
        assert r.status_code == 500
        assert r.json()["code"] == "sample_asset_missing"
        after = client.get("/api/projects").json()["items"]
        assert len(after) == len(before)


def test_sample_project_requires_editor_role(monkeypatch):
    """POST /api/projects/sample enforces the editor role when auth is enabled."""
    from app import config
    from app.db import init_db
    from app.services import users as usersvc

    monkeypatch.setattr(config, "AUTH_MODE", "on")
    init_db()
    with connect() as conn:
        conn.execute("DELETE FROM sessions")
        conn.execute("DELETE FROM project_members")
        conn.execute("DELETE FROM projects")
        conn.execute("DELETE FROM users")
        usersvc.create_user(conn, "sample_viewer", "password123", role="viewer")
        editor = usersvc.create_user(conn, "sample_editor", "password123", role="editor")

    with TestClient(app) as client:
        r = client.post("/api/auth/login", json={"username": "sample_viewer", "password": "password123"})
        assert r.status_code == 200
        assert client.post("/api/projects/sample").status_code == 403

    with TestClient(app) as client:
        r = client.post("/api/auth/login", json={"username": "sample_editor", "password": "password123"})
        assert r.status_code == 200
        created = client.post("/api/projects/sample")
        assert created.status_code == 201, created.text
        assert created.json()["owner_id"] == editor["id"]

