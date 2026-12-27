"""A project's page list: light, uncapped, revalidatable."""

from __future__ import annotations

from pathlib import Path

from app.adapters import pages as pagestore
from app.main import app
from fastapi.testclient import TestClient
from PIL import Image


def _project(tmp_path: Path, n: int) -> tuple[int, TestClient]:
    archive = tmp_path / "archive"
    archive.mkdir(parents=True)
    for i in range(n):
        # Distinct pixels: identical files would be one page (content dedup).
        Image.new("RGB", (60, 80), (255, i % 256, i // 256)).save(archive / f"p{i:03d}.png")
    client = TestClient(app)
    pid = client.post("/api/projects", json={"name": "L", "archive_dir": str(archive)}).json()["id"]
    client.post(f"/api/projects/{pid}/scan")
    return pid, client


def test_list_leaves_out_server_paths_and_keeps_the_counts(tmp_path: Path):
    pid, client = _project(tmp_path / "slim", 3)
    with client:
        body = client.get(f"/api/projects/{pid}/pages").json()
    assert body["total"] == 3
    assert [p["rel_path"] for p in body["items"]] == ["p000.png", "p001.png", "p002.png"]
    item = body["items"][0]
    assert "abs_path" not in item and "thumb_path" not in item and "meta_json" not in item
    for field in (
        "id",
        "project_id",
        "width",
        "height",
        "status",
        "blocks",
        "drafts",
        "work",
        "collection_id",
    ):
        assert field in item


def test_list_has_no_hidden_cap(tmp_path: Path, monkeypatch):
    """A project larger than any fixed cap is listed in full."""
    pid, client = _project(tmp_path / "cap", 4)
    seen = {}
    real = pagestore.list_for_project

    def spy(*a, **kw):
        seen.update(kw)
        return real(*a, **kw)

    monkeypatch.setattr(pagestore, "list_for_project", spy)
    with client:
        assert len(client.get(f"/api/projects/{pid}/pages").json()["items"]) == 4
        assert seen["limit"] is None
        assert len(client.get(f"/api/projects/{pid}/pages?limit=2").json()["items"]) == 2


def test_after_id_returns_only_newer_pages(tmp_path: Path):
    pid, client = _project(tmp_path / "after", 4)
    with client:
        items = client.get(f"/api/projects/{pid}/pages").json()["items"]
        ids = sorted(p["id"] for p in items)
        out = client.get(f"/api/projects/{pid}/pages?after_id={ids[1]}").json()
    assert sorted(p["id"] for p in out["items"]) == ids[2:]
    assert out["total"] == 4


def test_unchanged_list_revalidates_with_304(tmp_path: Path):
    pid, client = _project(tmp_path / "etag", 2)
    with client:
        first = client.get(f"/api/projects/{pid}/pages")
        tag = first.headers["etag"]
        assert (
            client.get(f"/api/projects/{pid}/pages", headers={"If-None-Match": tag}).status_code
            == 304
        )
        # As a compressing proxy or a CDN sends it back.
        compressed = tag[:-1] + '-zstd"'
        assert (
            client.get(
                f"/api/projects/{pid}/pages", headers={"If-None-Match": f"W/{compressed}"}
            ).status_code
            == 304
        )
        # A page changes: no 304.
        page = first.json()["items"][0]["id"]
        client.patch(f"/api/pages/{page}", json={"page_no": "7"})
        again = client.get(f"/api/projects/{pid}/pages", headers={"If-None-Match": tag})
    assert again.status_code == 200
    assert again.json()["items"][0]["page_no"] == "7"


def test_list_for_project_block_and_draft_counts_across_filters():
    from app import db

    db.init_db()
    with db.connect() as conn:
        p1 = conn.execute("INSERT INTO projects(name, root_dir) VALUES ('P1', '/tmp/p1')").lastrowid
        p2 = conn.execute("INSERT INTO projects(name, root_dir) VALUES ('P2', '/tmp/p2')").lastrowid
        col1 = conn.execute(
            "INSERT INTO collections(project_id, name) VALUES (?, 'Batch A')", (p1,)
        ).lastrowid

        # Project 1 pages covering collection, page_type, status, pdf_page ordering, missing, deleted.
        pg_a = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, pdf_page, page_type, status, collection_id) "
            "VALUES (?, 'a.pdf', '/tmp/p1/a.pdf', 2, 'table', 'annotated', ?)",
            (p1, col1),
        ).lastrowid
        pg_a1 = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, pdf_page, page_type, status, collection_id) "
            "VALUES (?, 'a.pdf', '/tmp/p1/a.pdf', 1, 'table', 'new', ?)",
            (p1, col1),
        ).lastrowid
        pg_b = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, page_type, status, collection_id) "
            "VALUES (?, 'b.png', '/tmp/p1/b.png', 'cover', 'new', NULL)",
            (p1,),
        ).lastrowid
        pg_missing = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, page_type, status) "
            "VALUES (?, 'c.png', '/tmp/p1/c.png', 'table', 'missing')",
            (p1,),
        ).lastrowid
        pg_deleted = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, status, deleted_at) "
            "VALUES (?, 'd.png', '/tmp/p1/d.png', 'new', '2026-01-01T00:00:00Z')",
            (p1,),
        ).lastrowid

        # Blocks on pg_a: 1 confirmed prefill, 1 manual unconfirmed, 2 unconfirmed prefill drafts => 4 blocks, 2 drafts.
        conn.executemany(
            "INSERT INTO blocks(page_id, label, points, content, prefill_source, confirmed) VALUES (?,?,?,?,?,?)",
            [
                (pg_a, "Text", "[]", "c1", "model", 1),
                (pg_a, "Text", "[]", "c2", None, 0),
                (pg_a, "Text", "[]", "c3", "model", 0),
                (pg_a, "Table", "[]", "c4", "model", 0),
                # pg_a1 has 1 draft block; pg_b has 0 blocks; pg_missing has 1 draft; pg_deleted has 1 block.
                (pg_a1, "Text", "[]", "d1", "model", 0),
                (pg_missing, "Text", "[]", "m1", "model", 0),
                (pg_deleted, "Text", "[]", "x1", "model", 0),
            ],
        )

        # Unrelated project 2 with blocks must not affect project 1 counts.
        p2_page = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path) VALUES (?, 'z.png', '/tmp/p2/z.png')",
            (p2,),
        ).lastrowid
        conn.executemany(
            "INSERT INTO blocks(page_id, label, points, content, prefill_source, confirmed) VALUES (?,?,?,?,?,?)",
            [(p2_page, "Text", "[]", f"o{i}", "model", 0) for i in range(25)],
        )
        conn.commit()

    # Default listing: excludes missing & soft-deleted, ordered by (rel_path, pdf_page).
    rows, total = pagestore.list_for_project(p1)
    assert total == 3
    assert [(r["id"], r["blocks"], r["drafts"]) for r in rows] == [
        (pg_a1, 1, 1),
        (pg_a, 4, 2),
        (pg_b, 0, 0),
    ]

    # Collection filters (specific id and "none").
    rows, total = pagestore.list_for_project(p1, collection=col1)
    assert total == 2
    assert [(r["id"], r["blocks"], r["drafts"]) for r in rows] == [(pg_a1, 1, 1), (pg_a, 4, 2)]

    rows, total = pagestore.list_for_project(p1, collection="none")
    assert total == 1
    assert [(r["id"], r["blocks"], r["drafts"]) for r in rows] == [(pg_b, 0, 0)]

    # page_type and explicit status (including missing).
    rows, total = pagestore.list_for_project(p1, page_type="table")
    assert total == 2
    assert [r["id"] for r in rows] == [pg_a1, pg_a]

    rows, total = pagestore.list_for_project(p1, status="missing")
    assert total == 1
    assert [(r["id"], r["blocks"], r["drafts"]) for r in rows] == [(pg_missing, 1, 1)]

    # limit and after_id preserve total before slicing.
    rows, total = pagestore.list_for_project(p1, limit=2)
    assert total == 3
    assert [r["id"] for r in rows] == [pg_a1, pg_a]

    rows, total = pagestore.list_for_project(p1, after_id=pg_a)
    assert total == 3
    assert [(r["id"], r["blocks"], r["drafts"]) for r in rows] == [(pg_a1, 1, 1), (pg_b, 0, 0)]

    rows, total = pagestore.list_for_project(p1, after_id=pg_a, limit=1)
    assert total == 3
    assert [(r["id"], r["blocks"], r["drafts"]) for r in rows] == [(pg_a1, 1, 1)]

    # Empty after_id slice still returns full total.
    rows, total = pagestore.list_for_project(p1, after_id=p2_page)
    assert total == 3
    assert rows == []


def test_list_for_project_uses_covering_index_without_blocks_scan():
    from app import db

    db.init_db()
    with db.connect() as conn:
        project_ids = []
        first_project_pages = []
        for proj in range(5):
            pid = conn.execute(
                "INSERT INTO projects(name, root_dir) VALUES (?, ?)",
                (f"EQP-{proj}", f"/tmp/eqp-{proj}"),
            ).lastrowid
            project_ids.append(pid)
            for idx in range(10):
                page_id = conn.execute(
                    "INSERT INTO pages(project_id, rel_path, abs_path) VALUES (?, ?, ?)",
                    (pid, f"p{idx:03d}.png", f"/tmp/eqp-{proj}/p{idx:03d}.png"),
                ).lastrowid
                if proj == 0:
                    first_project_pages.append(page_id)
                conn.executemany(
                    "INSERT INTO blocks(page_id, label, points, content, prefill_source, confirmed) "
                    "VALUES (?, 'Text', '[]', '', ?, ?)",
                    [(page_id, "model" if k % 2 == 0 else None, k % 3 == 0) for k in range(10)],
                )
        conn.commit()

        target_pid = project_ids[0]
        mid_page_id = first_project_pages[4]
        where = "project_id=? AND deleted_at IS NULL AND status != 'missing'"
        for newer, params in (
            ("", (target_pid, -1)),
            (" AND pages.id > ?", (target_pid, mid_page_id, -1)),
        ):
            sql = pagestore._list_for_project_sql(where, newer)
            plan_details = [
                row["detail"]
                for row in conn.execute(f"EXPLAIN QUERY PLAN {sql}", params).fetchall()
            ]
            assert any(
                "SEARCH blocks USING COVERING INDEX idx_blocks_page_drafts" in detail
                for detail in plan_details
            ), f"expected covering index search on blocks, got: {plan_details}"
            assert not any("SCAN blocks" in detail for detail in plan_details), (
                f"unexpected full scan of blocks: {plan_details}"
            )
