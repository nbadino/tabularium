"""Tests for standoff inline textual tags, per-block comments, PAGE XML export, and dataset filtering."""

from __future__ import annotations

import json
from pathlib import Path
from xml.etree import ElementTree as ET

from app import db
from app.main import app
from app.services import dataset_builder, export_formats
from fastapi.testclient import TestClient
from PIL import Image


def _setup_page(tmp_path: Path, name: str = "tags") -> tuple[int, int]:
    archive = tmp_path / name / "archive"
    archive.mkdir(parents=True)
    Image.new("RGB", (900, 1200), (220, 215, 205)).save(archive / "p01.png")
    with TestClient(app) as client:
        pid = client.post(
            "/api/projects", json={"name": f"Proj-{name}", "archive_dir": str(archive)}
        ).json()["id"]
        client.post(f"/api/projects/{pid}/scan")
        page = client.get(f"/api/projects/{pid}/pages").json()["items"][0]
        return pid, page["id"]


def test_migration_v32_creates_tables_with_cascade(tmp_path: Path):
    _pid, page_id = _setup_page(tmp_path, "mig32")
    with TestClient(app) as client:
        r = client.put(
            f"/api/pages/{page_id}/annotations",
            json={
                "items": [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 20], [400, 100]],
                        "content": "Capt. Gio. Batta. Rossi",
                        "order_idx": 1,
                    }
                ]
            },
        )
        assert r.status_code == 200
        block_id = r.json()["items"][0]["id"]
        rev = r.json()["annotation_revision"]

        tr = client.post(
            f"/api/blocks/{block_id}/tags?expected_revision={rev}",
            json={
                "tag_type": "abbreviation",
                "start_offset": 6,
                "end_offset": 17,
                "attrs": {"expansion": "Giovanni Battista"},
            },
        )
        assert tr.status_code == 201, tr.text
        rev = tr.json()["annotation_revision"]

        cr = client.post(
            f"/api/blocks/{block_id}/comments?expected_revision={rev}",
            json={"body": "Confirm folio 12"},
        )
        assert cr.status_code == 201, cr.text

    with db.connect() as conn:
        assert (
            conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()["value"]
            == db.SCHEMA_VERSION
        )
        tag_fks = conn.execute("PRAGMA foreign_key_list(block_tags)").fetchall()
        comment_fks = conn.execute("PRAGMA foreign_key_list(block_comments)").fetchall()
        assert any(row["table"] == "blocks" and row["on_delete"] == "CASCADE" for row in tag_fks)
        assert any(
            row["table"] == "blocks" and row["on_delete"] == "CASCADE" for row in comment_fks
        )
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM block_tags WHERE block_id=?", (block_id,)
            ).fetchone()[0]
            == 1
        )
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM block_comments WHERE block_id=?", (block_id,)
            ).fetchone()[0]
            == 1
        )

    # Deleting the block cascades to both block_tags and block_comments.
    with TestClient(app) as client:
        assert client.delete(f"/api/blocks/{block_id}").status_code == 200

    with db.connect() as conn:
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM block_tags WHERE block_id=?", (block_id,)
            ).fetchone()[0]
            == 0
        )
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM block_comments WHERE block_id=?", (block_id,)
            ).fetchone()[0]
            == 0
        )


def test_tag_crud_validation_and_optimistic_locking(tmp_path: Path):
    _pid, page_id = _setup_page(tmp_path, "tagcrud")
    with TestClient(app) as client:
        r = client.put(
            f"/api/pages/{page_id}/annotations",
            json={
                "items": [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 20], [400, 100]],
                        "content": "Capt. Gio. Batta. Rossi",
                        "order_idx": 1,
                    },
                    {
                        "label": "Table",
                        "kind": "rect",
                        "points": [[10, 120], [400, 300]],
                        "content": "some table",
                        "order_idx": 2,
                    },
                ]
            },
        )
        items = r.json()["items"]
        text_id = items[0]["id"]
        table_id = items[1]["id"]
        rev = r.json()["annotation_revision"]

        # Table blocks cannot receive inline tags.
        bad_table = client.post(
            f"/api/blocks/{table_id}/tags?expected_revision={rev}",
            json={"tag_type": "unclear", "start_offset": 0, "end_offset": 4},
        )
        assert bad_table.status_code == 400

        # Out-of-bounds offsets are rejected.
        bad_bounds = client.post(
            f"/api/blocks/{text_id}/tags?expected_revision={rev}",
            json={"tag_type": "unclear", "start_offset": 0, "end_offset": 999},
        )
        assert bad_bounds.status_code == 422

        # Stale expected_revision returns 409.
        stale = client.post(
            f"/api/blocks/{text_id}/tags?expected_revision={rev + 5}",
            json={"tag_type": "unclear", "start_offset": 0, "end_offset": 5},
        )
        assert stale.status_code == 409

        # Create, update, list, delete.
        created = client.post(
            f"/api/blocks/{text_id}/tags?expected_revision={rev}",
            json={
                "tag_type": "abbreviation",
                "start_offset": 6,
                "end_offset": 17,
                "attrs": {"expansion": "Giovanni Battista"},
            },
        )
        assert created.status_code == 201
        tag = created.json()
        assert tag["author"] == "local"
        assert tag["attrs"] == {"expansion": "Giovanni Battista"}
        rev = tag["annotation_revision"]

        # Plain-text content is untouched.
        block_got = client.get(f"/api/blocks/{text_id}").json()
        assert block_got["content"] == "Capt. Gio. Batta. Rossi"
        assert len(block_got["tags"]) == 1

        patched = client.patch(
            f"/api/blocks/{text_id}/tags/{tag['id']}?expected_revision={rev}",
            json={"attrs": {"expansion": "G. Battista"}},
        )
        assert patched.status_code == 200
        assert patched.json()["attrs"] == {"expansion": "G. Battista"}
        rev = patched.json()["annotation_revision"]

        listed = client.get(f"/api/blocks/{text_id}/tags").json()
        assert len(listed["items"]) == 1

        deleted = client.delete(f"/api/blocks/{text_id}/tags/{tag['id']}?expected_revision={rev}")
        assert deleted.status_code == 200
        assert client.get(f"/api/blocks/{text_id}/tags").json()["items"] == []


def test_comment_crud_local_mode_and_resolve(tmp_path: Path):
    _pid, page_id = _setup_page(tmp_path, "comments")
    with TestClient(app) as client:
        r = client.put(
            f"/api/pages/{page_id}/annotations",
            json={
                "items": [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 20], [400, 100]],
                        "content": "Faded numeral 1842",
                        "order_idx": 1,
                    }
                ]
            },
        )
        block_id = r.json()["items"][0]["id"]
        rev = r.json()["annotation_revision"]

        created = client.post(
            f"/api/blocks/{block_id}/comments?expected_revision={rev}",
            json={"body": "Is this 1842 or 1847?"},
        )
        assert created.status_code == 201
        comment = created.json()
        assert comment["author"] == "local"
        assert comment["resolved"] is False
        assert comment["resolved_at"] is None
        rev = comment["annotation_revision"]

        resolved = client.patch(
            f"/api/blocks/{block_id}/comments/{comment['id']}?expected_revision={rev}",
            json={"resolved": True},
        )
        assert resolved.status_code == 200
        assert resolved.json()["resolved"] is True
        assert resolved.json()["resolved_at"] is not None
        rev = resolved.json()["annotation_revision"]

        reopened = client.patch(
            f"/api/blocks/{block_id}/comments/{comment['id']}?expected_revision={rev}",
            json={"resolved": False},
        )
        assert reopened.status_code == 200
        assert reopened.json()["resolved"] is False
        assert reopened.json()["resolved_at"] is None
        rev = reopened.json()["annotation_revision"]

        deleted = client.delete(
            f"/api/blocks/{block_id}/comments/{comment['id']}?expected_revision={rev}"
        )
        assert deleted.status_code == 200
        assert client.get(f"/api/blocks/{block_id}/comments").json()["items"] == []


def test_standoff_rebasing_and_autosave_preservation(tmp_path: Path):
    _pid, page_id = _setup_page(tmp_path, "rebase")
    with TestClient(app) as client:
        r = client.put(
            f"/api/pages/{page_id}/annotations",
            json={
                "items": [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 20], [400, 100]],
                        "content": "Capt. Gio. Batta. Rossi",
                        "order_idx": 1,
                    },
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 120], [400, 200]],
                        "content": "Untouched block",
                        "order_idx": 2,
                    },
                ]
            },
        )
        b1, b2 = r.json()["items"]
        rev = r.json()["annotation_revision"]

        # Tag "Gio. Batta." at [6, 17) and "Rossi" at [18, 23) on b1, plus comment on b2.
        t1 = client.post(
            f"/api/blocks/{b1['id']}/tags?expected_revision={rev}",
            json={
                "tag_type": "abbreviation",
                "start_offset": 6,
                "end_offset": 17,
                "attrs": {"expansion": "Giovanni Battista"},
            },
        ).json()
        rev = t1["annotation_revision"]
        t2 = client.post(
            f"/api/blocks/{b1['id']}/tags?expected_revision={rev}",
            json={"tag_type": "unclear", "start_offset": 18, "end_offset": 23},
        ).json()
        rev = t2["annotation_revision"]
        c2 = client.post(
            f"/api/blocks/{b2['id']}/comments?expected_revision={rev}",
            json={"body": "Keep me across autosaves"},
        ).json()
        rev = c2["annotation_revision"]

        # Insert "Sig. " (5 chars) before "Capt." via full-page autosave.
        res = client.put(
            f"/api/pages/{page_id}/annotations",
            json={
                "expected_revision": rev,
                "items": [
                    {
                        "id": b1["id"],
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 20], [400, 100]],
                        "content": "Sig. Capt. Gio. Batta. Rossi",
                        "order_idx": 1,
                    },
                    {
                        "id": b2["id"],
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 120], [400, 200]],
                        "content": "Untouched block",
                        "order_idx": 2,
                    },
                ],
            },
        )
        assert res.status_code == 200, res.text
        rev = res.json()["annotation_revision"]
        b1_after, b2_after = res.json()["items"]
        assert [(t["start_offset"], t["end_offset"]) for t in b1_after["tags"]] == [
            (11, 22),
            (23, 28),
        ]
        assert b1_after["content"][11:22] == "Gio. Batta."
        assert b1_after["content"][23:28] == "Rossi"
        assert len(b2_after["comments"]) == 1
        assert b2_after["comments"][0]["body"] == "Keep me across autosaves"

        # Now delete "Rossi" completely via PATCH: t2 must be pruned cleanly while t1 stays intact.
        patched = client.patch(
            f"/api/blocks/{b1['id']}?expected_revision={rev}",
            json={"content": "Sig. Capt. Gio. Batta. "},
        )
        assert patched.status_code == 200
        tags_after_delete = patched.json()["tags"]
        assert len(tags_after_delete) == 1
        assert tags_after_delete[0]["id"] == t1["id"]
        assert (tags_after_delete[0]["start_offset"], tags_after_delete[0]["end_offset"]) == (
            11,
            22,
        )


def test_page_xml_and_canonical_json_exports_include_tags_and_comments(tmp_path: Path):
    pid, page_id = _setup_page(tmp_path, "export")
    with TestClient(app) as client:
        r = client.put(
            f"/api/pages/{page_id}/annotations",
            json={
                "items": [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 20], [400, 100]],
                        "content": "Capt. Gio. Batta. Rossi",
                        "order_idx": 1,
                    }
                ]
            },
        )
        block_id = r.json()["items"][0]["id"]
        rev = r.json()["annotation_revision"]
        rev = client.post(
            f"/api/blocks/{block_id}/tags?expected_revision={rev}",
            json={
                "tag_type": "abbreviation",
                "start_offset": 6,
                "end_offset": 17,
                "attrs": {"expansion": "Giovanni Battista"},
            },
        ).json()["annotation_revision"]
        rev = client.post(
            f"/api/blocks/{block_id}/tags?expected_revision={rev}",
            json={"tag_type": "strikethrough", "start_offset": 18, "end_offset": 23},
        ).json()["annotation_revision"]
        client.post(
            f"/api/blocks/{block_id}/comments?expected_revision={rev}",
            json={"body": "Verified against register"},
        )

    written = export_formats.export_formats(pid, ("internal", "page"))["formats"]

    # Check canonical annotations.json
    internal = json.loads(Path(written["internal"]).read_text(encoding="utf-8"))
    region = internal["pages"][0]["regions"][0]
    assert len(region["tags"]) == 2
    assert region["tags"][0]["tag_type"] == "abbreviation"
    assert region["tags"][0]["attrs"] == {"expansion": "Giovanni Battista"}
    assert len(region["comments"]) == 1
    assert region["comments"][0]["body"] == "Verified against register"

    # Check PAGE XML custom attribute
    pc = ET.parse(Path(written["page"]) / f"page_{page_id}.xml").getroot()
    ns = {"p": "http://schema.primaresearch.org/PAGE/gts/pagecontent/2019-07-15"}
    xml_region = pc.find("p:Page/p:TextRegion", ns)
    assert xml_region is not None
    custom = xml_region.get("custom") or ""
    assert "structure {type:Text;}" in custom
    assert "abbrev {offset:6; length:11; expansion:Giovanni Battista;}" in custom
    assert "textStyle {offset:18; length:5; strikethrough:true;}" in custom
    assert xml_region.find("p:TextEquiv/p:Unicode", ns).text == "Capt. Gio. Batta. Rossi"


def test_dataset_builder_excludes_unclear_and_gap_text_rec_blocks(tmp_path: Path):
    pid, page_id = _setup_page(tmp_path, "dataset")
    with TestClient(app) as client:
        r = client.put(
            f"/api/pages/{page_id}/annotations",
            json={
                "items": [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 20], [400, 100]],
                        "content": "Legible line",
                        "order_idx": 1,
                    },
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 120], [400, 200]],
                        "content": "Faded line",
                        "order_idx": 2,
                    },
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 220], [400, 300]],
                        "content": "Torn gap line",
                        "order_idx": 3,
                    },
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 320], [400, 400]],
                        "content": "Capt. Gio.",
                        "order_idx": 4,
                    },
                ]
            },
        )
        b_ok, b_unclear, b_gap, b_abbrev = r.json()["items"]
        rev = r.json()["annotation_revision"]
        rev = client.post(
            f"/api/blocks/{b_unclear['id']}/tags?expected_revision={rev}",
            json={"tag_type": "unclear", "start_offset": 0, "end_offset": 5},
        ).json()["annotation_revision"]
        rev = client.post(
            f"/api/blocks/{b_gap['id']}/tags?expected_revision={rev}",
            json={"tag_type": "gap", "start_offset": 5, "end_offset": 8},
        ).json()["annotation_revision"]
        client.post(
            f"/api/blocks/{b_abbrev['id']}/tags?expected_revision={rev}",
            json={"tag_type": "abbreviation", "start_offset": 6, "end_offset": 10},
        )

    # Without exclusion: all 4 text blocks are included.
    report_all = dataset_builder.build_datasets(pid, exclude_unclear_gap=False, lang="en")
    assert sum(report_all["counts"]["text_rec"].values()) == 4
    assert report_all["text_exclusions"] == []

    # With exclusion: unclear and gap blocks are skipped, legible & abbreviation blocks stay.
    report_clean = dataset_builder.build_datasets(pid, exclude_unclear_gap=True, lang="en")
    assert sum(report_clean["counts"]["text_rec"].values()) == 2
    assert report_clean["exclude_unclear_gap"] is True
    assert len(report_clean["text_exclusions"]) == 2
    assert {e["block_id"] for e in report_clean["text_exclusions"]} == {
        b_unclear["id"],
        b_gap["id"],
    }
    assert any(
        "2 text blocks tagged unclear or gap excluded" in w for w in report_clean["warnings"]
    )
