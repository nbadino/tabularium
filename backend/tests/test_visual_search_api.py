"""API, auth isolation (R12), schema v43, CPU indexing, sidecar RRF, and path containment tests."""

from __future__ import annotations

from pathlib import Path

import pytest
import requests
from app import config, db
from app.adapters import visual_search as visualstore
from app.db import connect
from app.main import app
from app.services.users import create_user
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw


@pytest.fixture
def visual_env(tmp_path, monkeypatch):
    root = tmp_path / "root"
    data_dir = root / "projects"
    monkeypatch.setattr(config, "ROOT_DIR", root)
    monkeypatch.setattr(config, "DATA_DIR", data_dir)
    monkeypatch.setattr(config, "DB_PATH", root / "tabularium.db")
    monkeypatch.delenv("TABULARIUM_VISUAL_SEARCH_URL", raising=False)
    monkeypatch.delenv("TABULARIUM_VISUAL_SEARCH_MODEL", raising=False)
    db.init_db()
    with connect() as conn:
        pid = int(
            conn.execute("INSERT INTO projects(name, root_dir) VALUES ('Visual', '/v')").lastrowid
            or 0
        )
        other_pid = int(
            conn.execute("INSERT INTO projects(name, root_dir) VALUES ('Other', '/o')").lastrowid
            or 0
        )
    (data_dir / str(pid)).mkdir(parents=True, exist_ok=True)
    return {"project_id": pid, "other_project_id": other_pid, "root": root, "data_dir": data_dir}


def _make_scan_file(path: Path, kind: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    img = Image.new("RGB", (240, 320), color=(255, 255, 255))
    draw = ImageDraw.Draw(img)
    if kind == "table":
        for y in range(40, 281, 30):
            draw.line((20, y, 220, y), fill=(20, 20, 20), width=2)
        for x in range(20, 221, 50):
            draw.line((x, 40, x, 280), fill=(20, 20, 20), width=2)
    elif kind == "text":
        for y in (50, 90, 130):
            for x in range(30, 150, 18):
                draw.rectangle((x, y, x + 8, y + 6), fill=(30, 30, 30))
    img.save(path, format="PNG")
    img.close()


def _insert_page(
    pid: int,
    rel_path: str,
    img_path: Path,
    *,
    status: str = "new",
    content: str | None = None,
) -> int:
    with connect() as conn:
        page_id = int(
            conn.execute(
                "INSERT INTO pages(project_id, rel_path, abs_path, width, height, status, content_sha256) "
                "VALUES (?, ?, ?, 240, 320, ?, 'sha')",
                (pid, rel_path, str(img_path), status),
            ).lastrowid
            or 0
        )
        if content is not None:
            conn.execute(
                "INSERT INTO blocks(page_id, label, points, content, confirmed) "
                "VALUES (?, 'Text', '[[0,0],[100,100]]', ?, 1)",
                (page_id, content),
            )
    return page_id


def test_schema_v43_has_visual_index_pages(visual_env) -> None:
    with connect() as conn:
        ver = conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()["value"]
        assert ver == db.SCHEMA_VERSION == "43"
        tables = {
            row["name"] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert "visual_index_pages" in tables
        indexes = {
            row["name"] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='index'")
        }
        assert "idx_visual_index_project" in indexes


def test_path_containment_rejects_traversal(visual_env) -> None:
    pid = visual_env["project_id"]
    with pytest.raises(ValueError):
        visualstore.resolve_vector_path(pid, "../../etc/passwd")
    with pytest.raises(ValueError):
        visualstore.resolve_vector_path(pid, "/tmp/escape.npz")
    with pytest.raises(ValueError):
        visualstore.load_patch_vectors(pid, "../outside.npz", "int8")


def test_cpu_indexing_unread_pages_and_similarity_query(visual_env) -> None:
    pid = visual_env["project_id"]
    scans = visual_env["data_dir"] / str(pid) / "scans"

    p_table_query = _insert_page(pid, "t1.png", scans / "t1.png")
    _make_scan_file(scans / "t1.png", "table")

    p_table_unread = _insert_page(pid, "t2.png", scans / "t2.png")
    _make_scan_file(scans / "t2.png", "table")

    p_text_read = _insert_page(
        pid, "txt.png", scans / "txt.png", status="annotated", content="Shipping manifest"
    )
    _make_scan_file(scans / "txt.png", "text")

    client = TestClient(app)

    # Initial status: 3 pages, 2 unread, 0 indexed, sidecar off
    st = client.get(f"/api/projects/{pid}/visual-search/status")
    assert st.status_code == 200
    assert st.json() == {
        "total_pages": 3,
        "unread_pages": 2,
        "indexed_pages": 0,
        "sidecar_configured": False,
        "sidecar_model": None,
        "providers": [],
    }

    # Query before indexing -> explicit 409 visual_not_indexed
    unindexed = client.post(
        f"/api/projects/{pid}/visual-search/query",
        json={"source_page_id": p_table_query},
    )
    assert unindexed.status_code == 409
    assert unindexed.json()["code"] == "visual_not_indexed"

    # Text query without sidecar -> explicit 409 visual_sidecar_unconfigured (R5)
    no_sidecar = client.post(
        f"/api/projects/{pid}/visual-search/query",
        json={"query_text": "shipping ledger"},
    )
    assert no_sidecar.status_code == 409
    assert no_sidecar.json()["code"] == "visual_sidecar_unconfigured"

    # Index all pages on CPU
    idx = client.post(f"/api/projects/{pid}/visual-search/index", json={})
    assert idx.status_code == 200
    assert idx.json() == {
        "provider": "local_layout",
        "indexed": 3,
        "skipped": 0,
        "failed": 0,
        "errors": [],
    }

    # Repeat index skips all 3 unless force=True
    idx2 = client.post(f"/api/projects/{pid}/visual-search/index", json={})
    assert idx2.status_code == 200
    assert idx2.json()["skipped"] == 3
    assert idx2.json()["indexed"] == 0

    # Similarity query from p_table_query ranks p_table_unread first and excludes source_page_id
    sim = client.post(
        f"/api/projects/{pid}/visual-search/query",
        json={"source_page_id": p_table_query, "include_unread": True},
    )
    assert sim.status_code == 200
    body = sim.json()
    assert body["provider"] == "local_layout"
    assert body["query_kind"] == "similar_page"
    assert body["sidecar_configured"] is False
    ids = [item["page_id"] for item in body["items"]]
    assert p_table_query not in ids
    assert ids[0] == p_table_unread
    assert body["items"][0]["is_unread"] is True
    assert len(body["items"][0]["boxes"]) > 0
    for box in body["items"][0]["boxes"]:
        x1, y1, x2, y2 = box["bbox"]
        assert 0.0 <= x1 < x2 <= 1000.0
        assert 0.0 <= y1 < y2 <= 1000.0

    # Excluding unread drops p_table_unread
    sim_read_only = client.post(
        f"/api/projects/{pid}/visual-search/query",
        json={"source_page_id": p_table_query, "include_unread": False},
    )
    assert sim_read_only.status_code == 200
    assert [item["page_id"] for item in sim_read_only.json()["items"]] == [p_text_read]


def test_sidecar_text_to_image_and_rrf_fusion(visual_env, monkeypatch) -> None:
    pid = visual_env["project_id"]
    scans = visual_env["data_dir"] / str(pid) / "scans"

    p_unread_match = _insert_page(pid, "unread_cargo.png", scans / "unread_cargo.png")
    _make_scan_file(scans / "unread_cargo.png", "table")

    p_lexical_and_visual = _insert_page(
        pid,
        "read_cargo.png",
        scans / "read_cargo.png",
        status="annotated",
        content="Cargo manifest steamer Genoa",
    )
    _make_scan_file(scans / "read_cargo.png", "text")

    monkeypatch.setenv("TABULARIUM_VISUAL_SEARCH_URL", "http://127.0.0.1:9911")
    monkeypatch.setenv("TABULARIUM_VISUAL_SEARCH_MODEL", "colqwen2.5-v0.2")

    class _FakeResp:
        def __init__(self, status_code: int, payload: dict) -> None:
            self.status_code = status_code
            self._payload = payload

        def json(self) -> dict:
            return self._payload

        def close(self) -> None:
            pass

    def _fake_post(url: str, **kwargs):
        if url.endswith("/embed-image"):
            page_id = kwargs["json"]["page_id"]
            if page_id == p_unread_match:
                vecs = [
                    [1.0, 0.0, 0.0, 0.0],
                    [0.9, 0.1, 0.0, 0.0],
                    [0.0, 1.0, 0.0, 0.0],
                    [0.0, 0.0, 1.0, 0.0],
                ]
            else:
                vecs = [
                    [0.7, 0.7, 0.0, 0.0],
                    [0.2, 0.8, 0.0, 0.0],
                    [0.0, 0.0, 1.0, 0.0],
                    [0.0, 0.0, 0.0, 1.0],
                ]
            return _FakeResp(
                200,
                {
                    "embeddings": vecs,
                    "grid_rows": 2,
                    "grid_cols": 2,
                    "model": "colqwen2.5-v0.2",
                },
            )
        if url.endswith("/embed-query"):
            return _FakeResp(
                200,
                {
                    "embeddings": [[1.0, 0.0, 0.0, 0.0]],
                    "model": "colqwen2.5-v0.2",
                },
            )
        raise AssertionError(f"unexpected URL {url}")

    monkeypatch.setattr(requests, "post", _fake_post)

    client = TestClient(app)
    st = client.get(f"/api/projects/{pid}/visual-search/status")
    assert st.status_code == 200
    assert st.json()["sidecar_configured"] is True
    assert st.json()["sidecar_model"] == "colqwen2.5-v0.2"

    idx = client.post(f"/api/projects/{pid}/visual-search/index", json={})
    assert idx.status_code == 200
    assert idx.json()["provider"] == "sidecar"
    assert idx.json()["indexed"] == 2

    # Pure visual query: p_unread_match ranks 1st
    vis_only = client.post(
        f"/api/projects/{pid}/visual-search/query",
        json={"query_text": "steamer", "fuse_lexical": False},
    )
    assert vis_only.status_code == 200
    assert [i["page_id"] for i in vis_only.json()["items"]] == [
        p_unread_match,
        p_lexical_and_visual,
    ]
    assert vis_only.json()["items"][0]["is_unread"] is True

    # RRF fused with lexical FTS5 ("steamer"): p_lexical_and_visual is rank 2 visual + rank 1 lexical -> wins RRF!
    fused = client.post(
        f"/api/projects/{pid}/visual-search/query",
        json={"query_text": "steamer", "fuse_lexical": True},
    )
    assert fused.status_code == 200
    fused_items = fused.json()["items"]
    assert fused_items[0]["page_id"] == p_lexical_and_visual
    assert fused_items[0]["lexical_rank"] == 1
    assert fused_items[1]["page_id"] == p_unread_match
    assert fused_items[1]["lexical_rank"] is None


def test_r12_auth_isolation_non_member_viewer_and_editor(visual_env, monkeypatch) -> None:
    monkeypatch.setattr(config, "AUTH_MODE", "on")
    pid = visual_env["project_id"]

    with connect() as conn:
        owner = create_user(conn, "owner", "SecretPass123!", role="editor")
        editor = create_user(conn, "editor1", "SecretPass123!", role="editor")
        viewer = create_user(conn, "viewer1", "SecretPass123!", role="viewer")
        outsider = create_user(conn, "outsider", "SecretPass123!", role="editor")
        conn.execute("UPDATE projects SET owner_id=? WHERE id=?", (owner["id"], pid))
        conn.execute(
            "INSERT INTO project_members(project_id, user_id, role) VALUES (?, ?, 'editor')",
            (pid, editor["id"]),
        )
        conn.execute(
            "INSERT INTO project_members(project_id, user_id, role) VALUES (?, ?, 'viewer')",
            (pid, viewer["id"]),
        )

    def _login(username: str) -> TestClient:
        c = TestClient(app)
        res = c.post("/api/auth/login", json={"username": username, "password": "SecretPass123!"})
        assert res.status_code == 200
        return c

    outsider_client = _login("outsider")
    viewer_client = _login("viewer1")
    editor_client = _login("editor1")
    _ = outsider["id"]

    # Non-member receives 404 on every endpoint (R12)
    assert outsider_client.get(f"/api/projects/{pid}/visual-search/status").status_code == 404
    assert (
        outsider_client.post(f"/api/projects/{pid}/visual-search/index", json={}).status_code == 404
    )
    assert (
        outsider_client.post(
            f"/api/projects/{pid}/visual-search/query",
            json={"source_page_id": 1},
        ).status_code
        == 404
    )

    # Viewer receives 200 on status, 403 on index, and 200 on query
    assert viewer_client.get(f"/api/projects/{pid}/visual-search/status").status_code == 200
    assert (
        viewer_client.post(f"/api/projects/{pid}/visual-search/index", json={}).status_code == 403
    )

    # Editor indexes a page -> 200
    scans = visual_env["data_dir"] / str(pid) / "scans"
    p1 = _insert_page(pid, "v1.png", scans / "v1.png")
    _make_scan_file(scans / "v1.png", "table")
    assert (
        editor_client.post(f"/api/projects/{pid}/visual-search/index", json={}).status_code == 200
    )

    # Viewer can query indexed page -> 200
    assert (
        viewer_client.post(
            f"/api/projects/{pid}/visual-search/query",
            json={"source_page_id": p1},
        ).status_code
        == 200
    )


def test_sidecar_malformed_and_non_finite_responses_return_502(visual_env, monkeypatch) -> None:
    pid = visual_env["project_id"]
    scans = visual_env["data_dir"] / str(pid) / "scans"
    _insert_page(pid, "bad.png", scans / "bad.png")
    _make_scan_file(scans / "bad.png", "table")

    monkeypatch.setenv("TABULARIUM_VISUAL_SEARCH_URL", "http://127.0.0.1:9912")
    monkeypatch.setenv("TABULARIUM_VISUAL_SEARCH_MODEL", "colqwen2.5-v0.2")

    closed = {"count": 0}
    mode = {"value": "ragged"}

    class _FakeResp:
        def __init__(self, payload: dict) -> None:
            self.status_code = 200
            self._payload = payload

        def json(self) -> dict:
            return self._payload

        def close(self) -> None:
            closed["count"] += 1

    def _fake_post(url: str, **kwargs):
        if mode["value"] == "ragged":
            return _FakeResp({"embeddings": [[1.0, 0.0], [0.5]]})
        return _FakeResp({"embeddings": [[float("nan"), 0.0], [0.0, 1.0]]})

    monkeypatch.setattr(requests, "post", _fake_post)

    client = TestClient(app)
    for case in ("ragged", "nan"):
        mode["value"] = case
        idx = client.post(f"/api/projects/{pid}/visual-search/index", json={})
        assert idx.status_code == 502, idx.text
        assert idx.json()["code"] == "visual_sidecar_unreachable"

        qry = client.post(
            f"/api/projects/{pid}/visual-search/query",
            json={"query_text": "manifest"},
        )
        assert qry.status_code == 502, qry.text
        assert qry.json()["code"] == "visual_sidecar_unreachable"

    assert closed["count"] == 4
