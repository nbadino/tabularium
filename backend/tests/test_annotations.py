"""M2 tests: annotation blocks (CRUD, bulk, order) and label taxonomy."""

from __future__ import annotations

from pathlib import Path

from app.main import app
from fastapi.testclient import TestClient
from PIL import Image


def _setup_page(tmp_path: Path) -> tuple[int, int]:
    """Create a project with 1 page, return (project_id, page_id)."""
    archive = tmp_path / "archive"
    archive.mkdir(parents=True)
    Image.new("RGB", (1200, 1600), (200, 200, 200)).save(archive / "p01.png")
    with TestClient(app) as client:
        pid = client.post("/api/projects", json={"name": "A", "archive_dir": str(archive)}).json()[
            "id"
        ]
        client.post(f"/api/projects/{pid}/scan")
        page = client.get(f"/api/projects/{pid}/pages").json()["items"][0]
        return pid, page["id"]


def test_labels_schema(tmp_path: Path):
    with TestClient(app) as client:
        pid, _ = _setup_page(tmp_path / "labels")
        body = client.get(f"/api/projects/{pid}/labels").json()
        names = [label["name"] for label in body["labels"]]
        # The issue's number and date are distinct classes: the corpus has several masthead
        # formats, and separating them avoids one regex per format.
        assert "Issue-number" in names
        assert "Issue-date" in names
        # Public parsing classes: the base model already knows them.
        assert "Title" in names
        assert "Page-header" in names
        assert "Table" in names
        table = next(label for label in body["labels"] if label["name"] == "Table")
        assert table["prompt_kind"] == "table"
        assert "OTSL" in table["prompt"]


def test_block_crud_and_bulk(tmp_path: Path):
    _pid, page_id = _setup_page(tmp_path / "annot")

    with TestClient(app) as client:
        # bulk: 2 blocks (2-point rect, 4-point polygon)
        items = [
            {
                "label": "Title",
                "kind": "rect",
                "points": [[10, 20], [500, 120]],
                "content": "",
                "order_idx": 1,
            },
            {
                "label": "Text",
                "kind": "polygon",
                "points": [[10, 130], [600, 130], [600, 800], [10, 800]],
                "content": "",
                "order_idx": 2,
            },
        ]
        r = client.put(f"/api/pages/{page_id}/annotations", json={"items": items})
        assert r.status_code == 200, r.text
        saved = r.json()["items"]
        assert len(saved) == 2
        assert saved[0]["points"] == items[0]["points"]

        # lettura ordinata
        got = client.get(f"/api/pages/{page_id}/annotations").json()["items"]
        assert [b["order_idx"] for b in got] == [1, 2]

        # patch of a block: label + points
        bid = saved[0]["id"]
        r = client.patch(
            f"/api/blocks/{bid}",
            json={"label": "Headline", "points": [[5, 5], [600, 100]]},
        )
        assert r.status_code == 200, r.text
        updated = r.json()
        assert updated["label"] == "Headline"
        assert updated["points"] == [[5.0, 5.0], [600.0, 100.0]]

        # reorder: scambia order_idx
        client.patch(f"/api/blocks/{saved[1]['id']}", json={"order_idx": 0})
        got = client.get(f"/api/pages/{page_id}/annotations").json()["items"]
        assert got[0]["label"] == "Text"

        # delete
        assert client.delete(f"/api/blocks/{bid}").status_code == 200
        got = client.get(f"/api/pages/{page_id}/annotations").json()["items"]
        assert len(got) == 1

        # 404 su blocco inesistente
        assert client.delete("/api/blocks/999999").status_code == 404

    # --- tabella + crop + convenzioni ---------------------------------------
    with TestClient(app) as client:
        client.put(f"/api/pages/{page_id}/annotations", json={"items": items})
        blk = client.get(f"/api/pages/{page_id}/annotations").json()["items"][0]

        # table grid with 2D merges
        grid = {
            "rows": 2,
            "cols": 3,
            "phantom_cols": [],
            "cells": [
                {"r": 0, "c": 0, "rowspan": 1, "colspan": 3, "text": "Vessel"},
                {"r": 1, "c": 0, "rowspan": 1, "colspan": 1, "text": "Belle of the Seas"},
                {"r": 1, "c": 1, "rowspan": 1, "colspan": 2, "text": "From Calcutta"},
            ],
        }
        r = client.put(f"/api/blocks/{blk['id']}/table", json=grid)
        assert r.status_code == 200, r.text
        saved = r.json()
        assert saved["otsl"].startswith("<fcel>Vessel<lcel>")
        assert saved["grid"]["rows"] == 2

        # GET reads the same grid back
        got = client.get(f"/api/blocks/{blk['id']}/table").json()["grid"]
        assert got["cells"][0]["colspan"] == 3

        # A later autosave of the canvas preserves the block's ID and so does not delete the
        # table linked through ON DELETE CASCADE.
        current = client.get(f"/api/pages/{page_id}/annotations").json()["items"]
        bulk = {
            "items": [
                {
                    "id": item["id"],
                    "label": item["label"],
                    "kind": item["kind"],
                    "points": item["points"],
                    "content": item["content"],
                    "order_idx": item["order_idx"],
                    "confirmed": item["confirmed"],
                }
                for item in current
            ]
        }
        autosaved = client.put(f"/api/pages/{page_id}/annotations", json=bulk)
        assert autosaved.status_code == 200, autosaved.text
        assert autosaved.json()["items"][0]["id"] == blk["id"]
        assert client.get(f"/api/blocks/{blk['id']}/table").json()["grid"] is not None

        # griglia invalida (fuori bounds) -> 400
        bad = {"rows": 1, "cols": 1, "cells": [{"r": 2, "c": 0}]}
        assert client.put(f"/api/blocks/{blk['id']}/table", json=bad).status_code == 400

        # crop of the block
        r = client.get(f"/api/blocks/{blk['id']}/crop")
        assert r.status_code == 200
        assert r.headers["content-type"] == "image/jpeg"
        assert len(r.content) > 50

        cleared = client.delete(f"/api/pages/{page_id}/annotations")
        assert cleared.status_code == 200
        assert cleared.json()["deleted"] == 2
        assert client.get(f"/api/pages/{page_id}/annotations").json()["items"] == []

        # convenzioni: default 5, poi custom
        conv = client.get(f"/api/projects/{_pid}/conventions").json()["conventions"]
        assert len(conv) == 5 and all("id" in c for c in conv)
        custom = [
            {"id": "soft_hyphen", "label": "x", "checked": False},
        ]
        r = client.put(f"/api/projects/{_pid}/conventions", json={"conventions": custom})
        assert r.status_code == 200
        conv = client.get(f"/api/projects/{_pid}/conventions").json()["conventions"]
        assert len(conv) == 1 and conv[0]["checked"] is False


def test_autosave_preserves_prefill_drafts(tmp_path: Path):
    """The canvas's autosave must not delete the prefill drafts.

    Unverified drafts do not appear on the canvas, so they are never in the save's payload:
    deducing their deletion from their absence destroyed the prefill's work — table grid
    included — at the annotator's first gesture on the image.
    """
    from app.db import connect

    pid, page_id = _setup_page(tmp_path / "drafts")
    with TestClient(app) as client:
        with connect() as conn:
            cur = conn.execute(
                "INSERT INTO blocks (page_id,label,kind,points,content,order_idx,"
                "prefill_source,confirmed) VALUES (?,?,?,?,?,?,?,0)",
                (page_id, "Table", "rect", "[[10,10],[500,900]]", "", 1, "model:paddle"),
            )
            draft_id = int(cur.lastrowid)
            conn.execute(
                "INSERT INTO tables (block_id, grid_json) VALUES (?,?)",
                (draft_id, '{"rows":3,"cols":2,"cells":[]}'),
            )
        revision = client.get(f"/api/pages/{page_id}/annotations").json()["annotation_revision"]
        res = client.put(
            f"/api/pages/{page_id}/annotations",
            json={
                "expected_revision": revision,
                "items": [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[0, 0], [100, 100]],
                        "content": "",
                        "order_idx": 1,
                        "confirmed": True,
                    }
                ],
            },
        )
        assert res.status_code == 200, res.text
        ids = [b["id"] for b in client.get(f"/api/pages/{page_id}/annotations").json()["items"]]
        assert draft_id in ids
        assert client.get(f"/api/blocks/{draft_id}/table").json()["grid"] is not None


def test_draft_is_deleted_when_the_client_asks_by_name(tmp_path: Path):
    """Protecting the drafts must not make it impossible to delete one.

    Tables are on the canvas: when the annotator deletes one, the save declares it in
    `deleted_ids` instead of leaving it to be deduced from its absence. An id that comes back
    among the `items` — undone before the save — wins over the deletion.
    """
    from app.db import connect

    pid, page_id = _setup_page(tmp_path / "explicit")
    with TestClient(app) as client:
        with connect() as conn:
            ids = [
                int(
                    conn.execute(
                        "INSERT INTO blocks (page_id,label,kind,points,content,order_idx,"
                        "prefill_source,confirmed) VALUES (?,?,?,?,?,?,?,0)",
                        (page_id, label, "rect", "[[10,10],[500,900]]", "", i, "model:paddle"),
                    ).lastrowid
                )
                for i, label in enumerate(("Table", "Text"), start=1)
            ]
        table_id, text_id = ids
        revision = client.get(f"/api/pages/{page_id}/annotations").json()["annotation_revision"]
        res = client.put(
            f"/api/pages/{page_id}/annotations",
            json={
                "expected_revision": revision,
                "deleted_ids": [table_id, text_id],
                "items": [
                    {
                        "id": text_id,
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 10], [500, 900]],
                        "content": "",
                        "order_idx": 1,
                        "confirmed": False,
                    }
                ],
            },
        )
        assert res.status_code == 200, res.text
        remaining = [b["id"] for b in res.json()["items"]]
        # The table was declared deleted and disappears…
        assert table_id not in remaining
        # …the text was declared deleted but came back among the items: it stays.
        assert text_id in remaining


def test_saving_reports_which_id_each_item_received(tmp_path: Path):
    """`items` is the whole page, `assigned_ids` is the payload.

    Pairing by position the blocks sent with those returned was correct only as long as the page
    contained exactly what the canvas carries. With a prefill draft in between — which the
    canvas does not send but the server lists — the client took another block's id, and the next
    edit landed on the wrong row.
    """
    from app.db import connect

    pid, page_id = _setup_page(tmp_path / "assigned")
    with TestClient(app) as client:
        with connect() as conn:
            # Draft with order_idx 1: in the server's list it comes BEFORE.
            draft_id = int(
                conn.execute(
                    "INSERT INTO blocks (page_id,label,kind,points,content,order_idx,"
                    "prefill_source,confirmed) VALUES (?,?,?,?,?,?,?,0)",
                    (page_id, "Text", "rect", "[[0,0],[10,10]]", "bozza", 1, "model:paddle"),
                ).lastrowid
            )
        revision = client.get(f"/api/pages/{page_id}/annotations").json()["annotation_revision"]
        res = client.put(
            f"/api/pages/{page_id}/annotations",
            json={
                "expected_revision": revision,
                "items": [
                    {
                        "label": "Table",
                        "kind": "rect",
                        "points": [[20, 20], [400, 400]],
                        "content": "",
                        "order_idx": 2,
                        "confirmed": True,
                    }
                ],
            },
        ).json()

        assigned = res["assigned_ids"]
        assert len(assigned) == 1
        assert assigned[0] != draft_id
        # By position the client would have taken the draft: it is the first element.
        assert res["items"][0]["id"] == draft_id
        table = next(b for b in res["items"] if b["id"] == assigned[0])
        assert table["label"] == "Table"
