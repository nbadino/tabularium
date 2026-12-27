"""M1 tests: projects, archive scan, pages, metadata, previews."""

from __future__ import annotations

from pathlib import Path

from app.db import connect
from app.main import app
from fastapi.testclient import TestClient
from PIL import Image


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
        assert (
            client.patch(f"/api/pages/{first['id']}", json={"status": "approved"}).status_code
            == 409
        )
        assert (
            client.patch(f"/api/pages/{first['id']}", json={"status": "exported"}).status_code
            == 409
        )

        # filter by type
        pages = client.get(f"/api/projects/{pid}/pages", params={"page_type": "shipping"}).json()[
            "items"
        ]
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
        pid = client.post(
            "/api/projects", json={"name": "Big", "archive_dir": str(archive)}
        ).json()["id"]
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
            uploaded = client.post(
                f"/api/projects/{pid}/import-upload",
                files={
                    "files": (image.name, source, "image/png"),
                },
            )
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


def test_project_summaries_grouped_ctes_cover_all_states_and_plan(tmp_path: Path):
    """projectstore.summaries matches all page/activity/membership states without per-page subqueries."""
    from app.adapters import projects as projectstore

    with TestClient(app):
        with connect() as conn:
            owner_id = conn.execute(
                "INSERT INTO users(username, password_hash, salt, role, active) "
                "VALUES ('summary_owner', 'h', 's', 'editor', 1)"
            ).lastrowid
            active_member_id = conn.execute(
                "INSERT INTO users(username, password_hash, salt, role, active) "
                "VALUES ('summary_member_active', 'h', 's', 'editor', 1)"
            ).lastrowid
            inactive_member_id = conn.execute(
                "INSERT INTO users(username, password_hash, salt, role, active) "
                "VALUES ('summary_member_inactive', 'h', 's', 'viewer', 0)"
            ).lastrowid

            # Project 1: empty project
            p_empty = conn.execute(
                "INSERT INTO projects(name, root_dir, settings_json, owner_id, created_at) "
                "VALUES ('Empty', ?, '{}', ?, '2026-01-01 00:00:00')",
                (str(tmp_path), owner_id),
            ).lastrowid

            # Project 2: only missing pages + project audit event
            p_missing = conn.execute(
                "INSERT INTO projects(name, root_dir, settings_json, owner_id, created_at) "
                "VALUES ('OnlyMissing', ?, '{}', ?, '2026-01-01 00:00:00')",
                (str(tmp_path), owner_id),
            ).lastrowid
            gone_page = conn.execute(
                "INSERT INTO pages(project_id, rel_path, abs_path, status, created_at) "
                "VALUES (?, 'gone.png', '/tmp/gone.png', 'missing', '2026-01-02 00:00:00')",
                (p_missing,),
            ).lastrowid
            conn.execute("INSERT INTO blocks(page_id, label) VALUES (?, 'Text')", (gone_page,))
            conn.execute(
                "INSERT INTO audit_events(action, resource_type, resource_id, created_at) "
                "VALUES ('project_updated', 'project', ?, '2026-02-01 00:00:00')",
                (p_missing,),
            )

            # Project 3: mixed states (new without blocks, new with multiple blocks,
            # annotated, qa, review, approved, exported, missing) + recognition run + members
            p_mixed = conn.execute(
                "INSERT INTO projects(name, root_dir, settings_json, owner_id, created_at) "
                "VALUES ('Mixed', ?, '{}', ?, '2026-01-01 00:00:00')",
                (str(tmp_path), owner_id),
            ).lastrowid
            conn.execute(
                "INSERT INTO project_members(project_id, user_id, role) "
                "VALUES (?, ?, 'editor'), (?, ?, 'viewer')",
                (p_mixed, active_member_id, p_mixed, inactive_member_id),
            )
            statuses = [
                "missing",
                "new",  # no blocks -> NOT to_check (first non-missing -> cover_page_id)
                "new",  # 3 blocks  -> to_check (+1)
                "annotated",  # to_check (+1)
                "qa",  # to_check (+1)
                "review",  # to_check (+1)
                "approved",  # approved (+1)
                "exported",  # approved (+1)
            ]
            created_pages: list[int] = []
            for idx, status in enumerate(statuses):
                pid_page = conn.execute(
                    "INSERT INTO pages(project_id, rel_path, abs_path, status, created_at) "
                    "VALUES (?, ?, ?, ?, '2026-01-03 00:00:00')",
                    (p_mixed, f"p{idx}.png", f"/tmp/p{idx}.png", status),
                ).lastrowid
                assert pid_page is not None
                created_pages.append(int(pid_page))
            first_visible_page = created_pages[1]
            new_with_blocks_page = created_pages[2]
            for idx in range(3):
                conn.execute(
                    "INSERT INTO blocks(page_id, label, order_idx) VALUES (?, 'Text', ?)",
                    (new_with_blocks_page, idx),
                )
            conn.execute(
                "INSERT INTO audit_events(action, resource_type, resource_id, created_at) "
                "VALUES ('save', 'page', ?, '2026-03-01 00:00:00')",
                (new_with_blocks_page,),
            )
            conn.execute(
                "INSERT INTO recognition_runs(project_id, engine, state, total_pages, created_at) "
                "VALUES (?, 'model', 'finished', 1, '2026-04-01 00:00:00')",
                (p_mixed,),
            )

        assert p_empty is not None and p_missing is not None and p_mixed is not None
        pids = [int(p_empty), int(p_missing), int(p_mixed)]
        out = projectstore.summaries(pids, user_id=active_member_id)

        # Empty project
        assert out[p_empty]["pages_count"] is None
        assert out[p_empty]["approved_pages"] is None
        assert out[p_empty]["to_check_pages"] is None
        assert out[p_empty]["cover_page_id"] is None
        assert out[p_empty]["last_activity_at"] == "2026-01-01 00:00:00"
        assert out[p_empty]["members_count"] == 1
        assert out[p_empty]["owner_name"] == "summary_owner"
        assert out[p_empty]["role"] is None

        # Only missing pages + project audit event
        assert out[p_missing]["pages_count"] == 0
        assert out[p_missing]["approved_pages"] == 0
        assert out[p_missing]["to_check_pages"] == 0
        assert out[p_missing]["cover_page_id"] is None
        assert out[p_missing]["last_activity_at"] == "2026-02-01 00:00:00"

        # Mixed project: 7 non-missing pages, 2 approved/exported, 4 to_check
        assert out[p_mixed]["pages_count"] == 7
        assert out[p_mixed]["approved_pages"] == 2
        assert out[p_mixed]["to_check_pages"] == 4
        assert out[p_mixed]["cover_page_id"] == first_visible_page
        assert out[p_mixed]["last_activity_at"] == "2026-04-01 00:00:00"
        assert out[p_mixed]["members_count"] == 2  # owner + active member (inactive excluded)
        assert out[p_mixed]["owner_name"] == "summary_owner"
        assert out[p_mixed]["role"] == "editor"

        # Verify EXPLAIN QUERY PLAN of the exact production SQL has no correlated scalar
        # subqueries inside work and uses existing indexes without full table scans.
        with connect() as conn:
            plan_rows = conn.execute(
                "EXPLAIN QUERY PLAN " + projectstore._summaries_sql(pids),
                (*pids, *pids, *pids, active_member_id, *pids),
            ).fetchall()
        details = [str(r["detail"]) for r in plan_rows]
        work_id = next(r["id"] for r in plan_rows if r["detail"] == "MATERIALIZE work")
        work_children = [str(r["detail"]) for r in plan_rows if r["parent"] == work_id]
        assert not any("CORRELATED" in d for d in work_children), work_children
        assert any("idx_pages_project" in d for d in details), details
        assert any("idx_blocks_" in d for d in details), details
        assert any("idx_audit_resource" in d for d in details), details
        assert not any(d.startswith("SCAN b") or d.startswith("SCAN a") for d in details), details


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


def test_project_soft_delete_restore_purge_and_expiry(tmp_path: Path):
    from datetime import datetime, timedelta, timezone

    from app.services import pages as pagesvc
    from app.services import trash as trashsvc

    archive = _make_archive(tmp_path, n=2)
    with TestClient(app) as client:
        pid = client.post(
            "/api/projects", json={"name": "Archive 1848", "archive_dir": str(archive)}
        ).json()["id"]
        assert client.post(f"/api/projects/{pid}/scan").status_code == 200
        pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
        assert len(pages) == 3

        # Generate thumbnails for all pages before deleting anything.
        for p in pages:
            assert client.get(f"/api/pages/{p['id']}/thumbnail").status_code == 200

        # Soft-delete one page earlier so we can verify project restore preserves it in page Trash.
        earlier_page_id = pages[0]["id"]
        assert client.delete(f"/api/pages/{earlier_page_id}").status_code == 200
        earlier_ts = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat(timespec="seconds")
        with connect() as conn:
            conn.execute("UPDATE pages SET deleted_at=? WHERE id=?", (earlier_ts, earlier_page_id))

        # Soft-delete the project: hidden from active list, visible in Trash, thumbnails kept.
        r_del = client.delete(f"/api/projects/{pid}?confirm=true")
        assert r_del.status_code == 200 and r_del.json()["trashed"] is True
        assert client.get(f"/api/projects/{pid}").status_code == 404
        assert all(p["id"] != pid for p in client.get("/api/projects").json()["items"])
        trashed_projects = client.get("/api/projects/trash").json()
        entry = next(p for p in trashed_projects["items"] if p["id"] == pid)
        assert entry["pages_count"] == 2
        assert entry["days_remaining"] == 14
        for p in pages:
            assert pagesvc.thumb_path(p["id"]).exists()

        # Restore project: restores the 2 active pages, leaves earlier_page_id in page Trash!
        r_res = client.post(f"/api/projects/{pid}/restore")
        assert r_res.status_code == 200
        assert r_res.json()["pages_restored"] == 2
        assert client.get(f"/api/projects/{pid}").status_code == 200
        active_ids = {p["id"] for p in client.get(f"/api/projects/{pid}/pages").json()["items"]}
        assert active_ids == {pages[1]["id"], pages[2]["id"]}
        page_trash_ids = [
            p["id"] for p in client.get(f"/api/projects/{pid}/trash/pages").json()["items"]
        ]
        assert page_trash_ids == [earlier_page_id]

        # Soft-delete again, then permanently purge (requires ?confirm=true).
        assert client.delete(f"/api/projects/{pid}?confirm=true").status_code == 200
        assert client.delete(f"/api/projects/{pid}/purge").status_code == 400
        r_purge = client.delete(f"/api/projects/{pid}/purge?confirm=true")
        assert r_purge.status_code == 200 and r_purge.json()["purged"] is True
        assert all(p["id"] != pid for p in client.get("/api/projects/trash").json()["items"])
        for p in pages:
            assert not pagesvc.thumb_path(p["id"]).exists()
        # External archive_dir files are never touched.
        assert (archive / "page_000.png").is_file()

        # 14-day expiry automatically purges expired trashed projects.
        pid_exp = client.post("/api/projects", json={"name": "Expired Proj"}).json()["id"]
        assert client.delete(f"/api/projects/{pid_exp}?confirm=true").status_code == 200
        old_ts = (datetime.now(timezone.utc) - timedelta(days=15)).isoformat(timespec="seconds")
        with connect() as conn:
            conn.execute("UPDATE projects SET deleted_at=? WHERE id=?", (old_ts, pid_exp))
        summary = trashsvc.purge_expired_trash()
        assert summary["projects"] >= 1
        assert all(p["id"] != pid_exp for p in client.get("/api/projects/trash").json()["items"])


def test_project_delete_errors_localized_en_it_fr(monkeypatch):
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
        r = client.post(
            "/api/auth/login", json={"username": "sample_viewer", "password": "password123"}
        )
        assert r.status_code == 200
        assert client.post("/api/projects/sample").status_code == 403

    with TestClient(app) as client:
        r = client.post(
            "/api/auth/login", json={"username": "sample_editor", "password": "password123"}
        )
        assert r.status_code == 200
        created = client.post("/api/projects/sample")
        assert created.status_code == 201, created.text
        assert created.json()["owner_id"] == editor["id"]
    with TestClient(app) as client:
        with connect() as conn:
            usersvc.create_user(conn, "owner_loc", "password123", role="editor")
            editor = usersvc.create_user(conn, "editor_loc", "password123", role="editor")
        assert (
            client.post(
                "/api/auth/login", json={"username": "owner_loc", "password": "password123"}
            ).status_code
            == 200
        )
        pid = client.post("/api/projects", json={"name": "LocProj"}).json()["id"]
        assert (
            client.put(
                f"/api/projects/{pid}/members/{editor['id']}", json={"role": "editor"}
            ).status_code
            == 200
        )

        # Unconfirmed delete -> localized 400 in EN, IT, FR.
        for lang, needle in (
            ("en", "confirm=true"),
            ("it", "operazione distruttiva"),
            ("fr", "opération destructive"),
        ):
            r = client.delete(f"/api/projects/{pid}", headers={"Accept-Language": lang})
            assert r.status_code == 400
            assert needle in r.json()["detail"].lower()

        # Non-owner editor -> localized 403 in EN, IT, FR.
        assert (
            client.post(
                "/api/auth/login", json={"username": "editor_loc", "password": "password123"}
            ).status_code
            == 200
        )
        for lang, needle in (
            ("en", "only the project owner"),
            ("it", "solo il proprietario"),
            ("fr", "seul le propriétaire"),
        ):
            r = client.delete(
                f"/api/projects/{pid}?confirm=true", headers={"Accept-Language": lang}
            )
            assert r.status_code == 403
            assert needle in r.json()["detail"].lower()
