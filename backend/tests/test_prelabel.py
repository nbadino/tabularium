"""M7 tests: pseudo-labeling with a fake OCR engine (rapidocr not required)."""

from __future__ import annotations

from pathlib import Path

from app.main import app
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw


class FakeEngine:
    name = "rapidocr"
    available = True

    def detect(self, image):
        return [
            {"bbox": [10.0, 20.0, 100.0, 60.0], "text": "HISTORIC SHIPPING INDEX", "score": 0.91},
            {"bbox": [10.0, 120.0, 400.0, 160.0], "text": "Maritime intelligence.", "score": 0.85},
            {"bbox": [200.0, 120.0, 500.0, 160.0], "text": "low quality", "score": 0.40},
            {
                "bbox": [10.0, 130.0, 60.0, 135.0],
                "text": "tiny",
                "score": 0.80,
            },  # h=5 px < min_size
        ]


def _get_page(client, tmp_path: Path) -> tuple[int, int]:
    archive = tmp_path / "archive"
    archive.mkdir(parents=True)
    Image.new("RGB", (900, 1300), (215, 215, 215)).save(archive / "p.png")
    pid = client.post("/api/projects", json={"name": "P", "archive_dir": str(archive)}).json()["id"]
    client.post(f"/api/projects/{pid}/scan")
    page = client.get(f"/api/projects/{pid}/pages").json()["items"][0]
    return pid, page["id"]


def test_prelabel_requires_engine(tmp_path: Path, monkeypatch):
    """Without an installed OCR engine -> 400 with a clear message."""
    from app.api import prelabel as prelabelmod

    monkeypatch.setattr(prelabelmod.ocrmod, "available_engine", lambda: None)
    with TestClient(app) as client:
        pid, page_id = _get_page(client, tmp_path)
        r = client.post(
            f"/api/projects/{pid}/prelabel",
            json={"page_ids": [page_id], "mode": "replace", "confirm": True},
        )
        assert r.status_code == 400
        assert "OCR" in r.json()["detail"]


def test_prelabel_inserts_filtered_blocks(tmp_path: Path, monkeypatch):
    from app.services import ocr as ocrmod

    monkeypatch.setattr(ocrmod, "OcrEngine", FakeEngine)

    with TestClient(app) as client:
        pid, page_id = _get_page(client, tmp_path)
        r = client.post(
            f"/api/projects/{pid}/prelabel",
            json={
                "page_ids": [page_id],
                "mode": "replace",
                "confirm": True,
                "confidence": 0.5,
                "min_size": 10,
            },
        )
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["engine"] == "rapidocr"
        assert body["results"][0]["detected"] == 4
        assert body["results"][0]["inserted"] == 2  # filtrate: score 0.4 e altezza <10px

        blocks = client.get(f"/api/pages/{page_id}/annotations").json()["items"]
        assert len(blocks) == 2
        texts = {b["content"] for b in blocks}
        assert "HISTORIC SHIPPING INDEX" in texts
        assert "Maritime intelligence." in texts
        assert all(
            str(b.get("prefill_source") or b.get("provenance") or "").startswith("rapidocr")
            for b in blocks
        )
        assert all(b["label"] == "Text" for b in blocks)
        assert sorted(b["order_idx"] for b in blocks) == [1, 2]
        assert blocks[0]["points"][0] == [10.0, 20.0]

        r = client.post(
            f"/api/projects/{pid}/prelabel",
            json={"page_ids": [page_id], "mode": "merge", "confidence": 0.5},
        )
        assert r.status_code == 200
        after = client.get(f"/api/pages/{page_id}/annotations").json()
        assert len(after["items"]) == 4
        # A prefill is a write: it advances the revision (approval, concurrent edits).
        assert r.json()["results"][0]["annotation_revision"] == after["annotation_revision"] >= 2

        client.post(
            f"/api/projects/{pid}/prelabel",
            json={"page_ids": [page_id], "mode": "replace", "confirm": True, "confidence": 0.5},
        )
        assert len(client.get(f"/api/pages/{page_id}/annotations").json()["items"]) == 2


def test_prelabel_replace_modes_protect_human_work(tmp_path: Path, monkeypatch):
    """replace_drafts deletes only the prefill drafts; replace_all everything.

    The destructive prefill without distinction also deleted manual blocks and curated table
    grids (ON DELETE CASCADE). The three modes must be distinguishable and the response must
    declare what it removed.
    """
    from app.services import ocr as ocrmod

    monkeypatch.setattr(ocrmod, "OcrEngine", FakeEngine)

    with TestClient(app) as client:
        pid, page_id = _get_page(client, tmp_path)

        # Two manual blocks: one Table with a curated grid, one text.
        put = client.put(
            f"/api/pages/{page_id}/annotations",
            json={
                "items": [
                    {
                        "label": "Table",
                        "kind": "rect",
                        "points": [[50, 300], [850, 1100]],
                        "content": "",
                        "order_idx": 1,
                        "confirmed": True,
                    },
                    {
                        "label": "Title",
                        "kind": "rect",
                        "points": [[10, 20], [500, 60]],
                        "content": "HISTORIC SHIPPING INDEX",
                        "order_idx": 2,
                        "confirmed": True,
                    },
                ]
            },
        )
        assert put.status_code == 200, put.text
        table_block = next(b for b in put.json()["items"] if b["label"] == "Table")
        grid = {
            "rows": 2,
            "cols": 2,
            "cells": [
                {"r": 0, "c": 0, "rowspan": 1, "colspan": 1, "text": "Abidjan"},
                {"r": 0, "c": 1, "rowspan": 1, "colspan": 1, "text": "Li"},
                {"r": 1, "c": 0, "rowspan": 1, "colspan": 1, "text": "Accra"},
                {"r": 1, "c": 1, "rowspan": 1, "colspan": 1, "text": "Br"},
            ],
        }
        assert client.put(f"/api/blocks/{table_block['id']}/table", json=grid).status_code == 200

        # merge: it adds drafts, it does not touch the human work.
        r = client.post(
            f"/api/projects/{pid}/prelabel",
            json={"page_ids": [page_id], "mode": "merge", "confidence": 0.5},
        )
        assert r.status_code == 200, r.text
        assert r.json()["results"][0]["replaced_blocks"] == 0
        blocks = client.get(f"/api/pages/{page_id}/annotations").json()["items"]
        assert len(blocks) == 4

        # replace_drafts: away with the previous drafts (which the prefill inserts again as
        # new), the human blocks and the grid stay.
        r = client.post(
            f"/api/projects/{pid}/prelabel",
            json={"page_ids": [page_id], "mode": "replace_drafts", "confidence": 0.5},
        )
        assert r.status_code == 200, r.text
        res = r.json()["results"][0]
        assert res["replaced_blocks"] == 2
        assert res["replaced_grids"] == 0
        blocks = client.get(f"/api/pages/{page_id}/annotations").json()["items"]
        assert len(blocks) == 4
        manual = [b for b in blocks if b["prefill_source"] is None]
        assert [b["label"] for b in manual] == ["Table", "Title"]
        assert client.get(f"/api/blocks/{table_block['id']}/table").json()["grid"]["rows"] == 2

        # A prefill draft the user confirmed is no longer a draft: replace_drafts does not touch
        # it.
        drafts = [b for b in blocks if b["prefill_source"]]
        assert len(drafts) == 2
        for d in drafts:
            assert (
                client.patch(f"/api/blocks/{d['id']}", json={"confirmed": True}).status_code == 200
            )
        r = client.post(
            f"/api/projects/{pid}/prelabel",
            json={"page_ids": [page_id], "mode": "replace_drafts", "confidence": 0.5},
        )
        assert r.status_code == 200
        assert r.json()["results"][0]["replaced_blocks"] == 0
        # Read again, the page gives the same two blocks: no second copy over the confirmed ones.
        assert len(client.get(f"/api/pages/{page_id}/annotations").json()["items"]) == 4

        # replace_all: destructive, but declared in the response.
        r = client.post(
            f"/api/projects/{pid}/prelabel",
            json={"page_ids": [page_id], "mode": "replace_all", "confirm": True, "confidence": 0.5},
        )
        assert r.status_code == 200, r.text
        res = r.json()["results"][0]
        assert res["replaced_blocks"] == 4
        assert res["replaced_grids"] == 1
        blocks = client.get(f"/api/pages/{page_id}/annotations").json()["items"]
        assert len(blocks) == 2
        assert all(b["prefill_source"] for b in blocks)


def test_ocr_prelabel_promotes_register_to_table(tmp_path: Path, monkeypatch):
    """On a space-aligned register the OCR prefill produces a table.

    The synthetic page has a masthead on top and a register of 15 rows by 5 columns. The fake
    OCR sees only rows (the columns merged, as in reality): the promotion must rebuild the
    structure from the crop, not from the rows.
    """
    from app.services import ocr as ocrmod

    class FakeRowEngine:
        name = "rapidocr"
        available = True

        def detect(self, image):
            lines = [
                {
                    "bbox": [60.0, 20.0, 500.0, 60.0],
                    "text": "HISTORIC SHIPPING INDEX",
                    "score": 0.9,
                },
                {"bbox": [60.0, 120.0, 400.0, 160.0], "text": "May 20, 1940.", "score": 0.9},
            ]
            for r in range(15):
                y = 400.0 + r * 40.0
                lines.append({"bbox": [60.0, y + 4, 870.0, y + 30], "text": "row", "score": 0.9})
            return lines

        def recognize_line(self, image):
            return ("x", 0.9)

    # The page must really contain the table: the promotion goes through the crop's geometry,
    # not through the OCR's bboxes.
    archive = tmp_path / "archive"
    archive.mkdir(parents=True)
    img = Image.new("L", (950, 1300), 255)
    draw = ImageDraw.Draw(img)
    col_x = (60, 300, 420, 560, 800)
    for r in range(15):
        y = 400 + r * 40
        for x in col_x:
            draw.rectangle([x, y + 6, x + 70, y + 26], fill=0)
    draw.rectangle([60, 30, 300, 55], fill=0)  # testata
    draw.rectangle([60, 80, 260, 105], fill=0)  # data
    img.convert("RGB").save(archive / "LSI_test_001.png")

    monkeypatch.setattr(ocrmod, "OcrEngine", FakeRowEngine)

    with TestClient(app) as client:
        pid = client.post("/api/projects", json={"name": "T", "archive_dir": str(archive)}).json()[
            "id"
        ]
        client.post(f"/api/projects/{pid}/scan")
        page = client.get(f"/api/projects/{pid}/pages").json()["items"][0]

        r = client.post(
            f"/api/projects/{pid}/prelabel",
            json={"page_ids": [page["id"]], "mode": "replace", "confirm": True, "confidence": 0.5},
        )
        assert r.status_code == 200, r.text
        body = r.json()["results"][0]
        assert body["tables"] == 1
        assert body["grids"] == 1

        blocks = client.get(f"/api/pages/{page['id']}/annotations").json()["items"]
        labels = sorted(b["label"] for b in blocks)
        assert labels == ["Table", "Text", "Text"]
        table = next(b for b in blocks if b["label"] == "Table")
        assert table["prefill_source"] == "rapidocr:table"
        # The reading order puts the masthead above the register.
        assert max(b["order_idx"] for b in blocks if b["label"] == "Text") < table["order_idx"]

        grid = client.get(f"/api/blocks/{table['id']}/table").json()["grid"]
        assert grid["rows"] == 15
        assert grid["cols"] == 5
        filled = [c for c in grid["cells"] if c["text"].strip()]
        assert filled, "cells with ink must have the proposed text"
        assert all(c["source"] == "ocr" and c["verified"] is False for c in filled)
        empty = [c for c in grid["cells"] if not c["text"].strip()]
        assert all(c["verified"] for c in empty)

        # With the promotion disabled it goes back to the line behaviour.
        r = client.post(
            f"/api/projects/{pid}/prelabel",
            json={
                "page_ids": [page["id"]],
                "mode": "replace",
                "confirm": True,
                "confidence": 0.5,
                "table_promote": False,
            },
        )
        assert r.status_code == 200
        assert r.json()["results"][0]["tables"] == 0
        blocks = client.get(f"/api/pages/{page['id']}/annotations").json()["items"]
        assert all(b["label"] == "Text" for b in blocks)


def test_model_end2end_persists_table_without_second_call(tmp_path: Path, monkeypatch):
    from app.api import prelabel as prelabelmod
    from app.services import prefill as prefillsvc

    class FakeModel:
        model = "fake-monkey"

        def ping(self):
            return True

        def end2end(self, image):
            return [
                {
                    "bbox": [10, 20, 900, 980],
                    "label": "Table",
                    "content": "<fcel>Abidjan<fcel>Li<nl><fcel>Accra<fcel>Br",
                }
            ]

        def table_grid(self, *args, **kwargs):
            raise AssertionError("valid OTSL END2END: the fallback must not start")

    monkeypatch.setattr(prelabelmod.inference, "VllmClient", FakeModel)
    monkeypatch.setattr(prefillsvc, "_looks_like_table", lambda *_args: True)

    with TestClient(app) as client:
        pid, page_id = _get_page(client, tmp_path / "end2end")
        response = client.post(
            f"/api/projects/{pid}/prelabel",
            json={
                "page_ids": [page_id],
                "mode": "replace",
                "confirm": True,
                "engine": "model",
                "model_mode": "end2end",
            },
        )
        assert response.status_code == 200, response.text
        result = response.json()["results"][0]
        assert result["model_mode"] == "end2end"
        assert result["table_sources"] == ["end2end"]
        block = client.get(f"/api/pages/{page_id}/annotations").json()["items"][0]
        assert block["label"] == "Table"
        assert block["prefill_source"].endswith(":end2end")
        grid = client.get(f"/api/blocks/{block['id']}/table").json()["grid"]
        assert grid["rows"] == 2 and grid["cols"] == 2
        assert all(c["source"] == "model" and not c["verified"] for c in grid["cells"])


def test_model_end2end_argon_keeps_header_elements_and_table(tmp_path: Path, monkeypatch):
    """Gemini 4 Argon through END2END: masthead, number, date and table in a single generation.
    It is what the model without a layout protocol must give for the information at the top
    to be labelled too, not only the register."""
    from app.api import prelabel as prelabelmod
    from app.services import prefill as prefillsvc
    from app.services.model_adapters import GeminiArgonAdapter

    class FakeModel:
        model = "gemini-4-argon"
        adapter = GeminiArgonAdapter()

        def ping(self):
            return True

        def end2end(self, image, **kwargs):
            return [
                {"bbox": [65, 48, 86, 61], "label": "Page-header", "content": "44"},
                {
                    "bbox": [332, 47, 626, 61],
                    "label": "Title",
                    "content": "HISTORIC SHIPPING INDEX",
                },
                {"bbox": [773, 47, 902, 62], "label": "Issue-date", "content": "Nov. 2, 1925"},
                {
                    "bbox": [36, 75, 932, 978],
                    "label": "Table",
                    "content": "<fcel>Corbank<fcel>Br<nl><fcel>Corbeach<ecel><nl>",
                },
            ]

    monkeypatch.setattr(prelabelmod.inference, "VllmClient", FakeModel)
    monkeypatch.setattr(prefillsvc, "_looks_like_table", lambda *_args: True)

    with TestClient(app) as client:
        pid, page_id = _get_page(client, tmp_path / "argon-end2end")
        response = client.post(
            f"/api/projects/{pid}/prelabel",
            json={"page_ids": [page_id], "mode": "replace", "confirm": True, "engine": "model"},
        )
        assert response.status_code == 200, response.text
        result = response.json()["results"][0]
        assert result["model_mode"] == "end2end"
        blocks = client.get(f"/api/pages/{page_id}/annotations").json()["items"]
        labels = [b["label"] for b in blocks]
        assert "Title" in labels and "Issue-date" in labels and "Page-header" in labels
        table = next(b for b in blocks if b["label"] == "Table")
        grid = client.get(f"/api/blocks/{table['id']}/table").json()["grid"]
        assert grid["rows"] == 2 and grid["cols"] == 2


def test_model_end2end_truncated_page_falls_back_to_two_stage(tmp_path: Path, monkeypatch):
    """A dense page beyond the END2END budget: two-stage recovers it instead of leaving it
    without blocks, and the summary says which path was used."""
    from app.api import prelabel as prelabelmod
    from app.services import prefill as prefillsvc
    from app.services.inference import OutputTruncated
    from app.services.model_adapters import MonkeyOCRv2ParsingAdapter

    class FakeModel:
        model = "fake-monkey"
        adapter = MonkeyOCRv2ParsingAdapter()

        def ping(self):
            return True

        def end2end(self, image):
            raise OutputTruncated("output END2END incompleto (finish=length)")

        def layout(self, image):
            return [{"bbox": [10, 20, 900, 200], "label": "Text"}]

        def recognize(self, image, label):
            return "Maritime intelligence."

    monkeypatch.setattr(prelabelmod.inference, "VllmClient", FakeModel)
    monkeypatch.setattr(prefillsvc, "_looks_like_table", lambda *_args: False)

    with TestClient(app) as client:
        pid, page_id = _get_page(client, tmp_path / "truncated")
        response = client.post(
            f"/api/projects/{pid}/prelabel",
            json={
                "page_ids": [page_id],
                "mode": "replace",
                "confirm": True,
                "engine": "model",
                "model_mode": "end2end",
            },
        )
        assert response.status_code == 200, response.text
        result = response.json()["results"][0]
        assert result["model_mode"] == "two_stage"
        block = client.get(f"/api/pages/{page_id}/annotations").json()["items"][0]
        assert block["content"] == "Maritime intelligence."
        assert block["prefill_source"].endswith(":two_stage")


def test_prelabel_stream_emits_block_events(tmp_path: Path, monkeypatch):
    """The SSE stream emits start → page → block… → page_done → end, and the emitted blocks
    already exist in the DB: what the UI shows progressively is what really exists."""
    import json as jsonlib

    from app.services import ocr as ocrmod

    monkeypatch.setattr(ocrmod, "OcrEngine", FakeEngine)

    with TestClient(app) as client:
        pid, page_id = _get_page(client, tmp_path)
        with client.stream(
            "POST",
            f"/api/projects/{pid}/prelabel/stream",
            json={
                "page_ids": [page_id],
                "mode": "replace",
                "confirm": True,
                "confidence": 0.5,
                "min_size": 10,
            },
        ) as response:
            assert response.status_code == 200
            assert response.headers["content-type"].startswith("text/event-stream")
            events = []
            for line in response.iter_lines():
                if line.startswith("data: "):
                    events.append(jsonlib.loads(line[len("data: ") :]))

        types = [ev["type"] for ev in events]
        assert types[0] == "start"
        assert types[1] == "page"
        assert types[-1] == "end"
        assert types[-2] == "page_done"
        blocks = [ev for ev in events if ev["type"] == "block"]
        # The two rows above the threshold (the third is below the confidence, the fourth below
        # min_size) arrive as separate events.
        assert [ev["block"]["label"] for ev in blocks] == ["Text", "Text"]
        assert blocks[0]["block"]["content"] == "HISTORIC SHIPPING INDEX"
        assert blocks[0]["block"]["order_idx"] == 1

        # What was emitted already exists in the DB (with the same id).
        for ev in blocks:
            r = client.get(f"/api/blocks/{ev['block']['id']}/crop")
            assert r.status_code == 200


def test_prelabel_stream_summary_matches_batch(tmp_path: Path, monkeypatch):
    """The stream and the batch response are two consumers of the same orchestration: the final
    summary must coincide."""
    import json as jsonlib

    from app.services import ocr as ocrmod

    monkeypatch.setattr(ocrmod, "OcrEngine", FakeEngine)

    with TestClient(app) as client:
        pid, page_id = _get_page(client, tmp_path)
        # `merge`: no run deletes the other's blocks, so the two summaries can be compared on
        # equal terms.
        body = {"page_ids": [page_id], "mode": "merge", "confidence": 0.5, "min_size": 10}
        batch = client.post(f"/api/projects/{pid}/prelabel", json=body).json()["results"][0]

        with client.stream("POST", f"/api/projects/{pid}/prelabel/stream", json=body) as response:
            events = [
                jsonlib.loads(line[len("data: ") :])
                for line in response.iter_lines()
                if line.startswith("data: ")
            ]
        streamed = next(ev["summary"] for ev in events if ev["type"] == "page_done")
        # The second run is a later write: only its revision differs.
        assert streamed.pop("annotation_revision") == batch.pop("annotation_revision") + 1
        assert streamed == batch


def test_model_prefill_bridges_native_labels_and_reports_unmapped(tmp_path: Path, monkeypatch):
    """The bridge translates the native label into the project's class and **declares** the
    tokens outside the taxonomy instead of coercing them in silence."""
    from app.api import prelabel as prelabelmod
    from app.services import prefill as prefillsvc

    class FakeModel:
        model = "fake"

        def ping(self):
            return True

        def end2end(self, image):
            return [
                {"bbox": [10, 20, 900, 200], "label": "ship_name", "content": "Aagtekerk"},
                {"bbox": [10, 220, 900, 400], "label": "bogus_xyz", "content": "??"},
            ]

    monkeypatch.setattr(prelabelmod.inference, "VllmClient", FakeModel)
    monkeypatch.setattr(prefillsvc, "_looks_like_table", lambda *_args: False)

    with TestClient(app) as client:
        pid, page_id = _get_page(client, tmp_path / "bridge")
        # A custom class with a native synonym: it is the project's bridge.
        put = client.put(
            f"/api/projects/{pid}/labels",
            json={
                "labels": [
                    {
                        "name": "Vessel-name",
                        "color": "#3a5f7d",
                        "short": "VSL",
                        "prompt_kind": "text",
                        "prompt": "text",
                        "aliases": ["ship_name"],
                    }
                ]
            },
        )
        assert put.status_code == 200, put.text

        r = client.post(
            f"/api/projects/{pid}/prelabel",
            json={
                "page_ids": [page_id],
                "mode": "replace",
                "confirm": True,
                "engine": "model",
                "model_mode": "end2end",
            },
        )
        assert r.status_code == 200, r.text
        result = r.json()["results"][0]
        # The unknown token is declared, not hidden.
        assert result["unmapped_labels"] == {"bogus_xyz": 1}

        by_content = {
            b["content"]: b["label"]
            for b in client.get(f"/api/pages/{page_id}/annotations").json()["items"]
        }
        assert by_content["Aagtekerk"] == "Vessel-name"  # alias → canonica
        assert by_content["??"] == "Text"  # not mapped → declared fallback


def test_dedupe_drops_nested_same_label_blocks():
    """The bands contained in a larger table are the same table.

    Reproduced from page LSI_17186_015: the official PaddleOCR-VL result carried the left column
    once whole (with text) and three times in bands. IoU does not recognise them as duplicates,
    containment does.
    """
    from app.services.prefill import _dedupe_model_items

    items = [
        {"bbox": [100, 684, 1229, 3818], "label": "Table", "content": "<table>…</table>"},
        {"bbox": [106, 688, 1229, 1269], "label": "Table", "content": ""},
        {"bbox": [103, 1292, 1226, 2091], "label": "Table", "content": ""},
        {"bbox": [100, 2126, 1217, 3814], "label": "Table", "content": ""},
        {"bbox": [1232, 680, 2695, 2083], "label": "Text", "content": "London Mar 8"},
    ]
    out = _dedupe_model_items(items)
    assert [i["bbox"] for i in out] == [[100, 684, 1229, 3818], [1232, 680, 2695, 2083]]


def test_dedupe_keeps_nested_blocks_of_a_different_class():
    """A thing inside another is not a duplicate when the classes differ."""
    from app.services.prefill import _dedupe_model_items

    items = [
        {"bbox": [0, 0, 1000, 1000], "label": "Table", "content": ""},
        {"bbox": [100, 100, 200, 200], "label": "Picture", "content": ""},
    ]
    assert len(_dedupe_model_items(items)) == 2


def test_destructive_prefill_needs_an_explicit_confirmation(tmp_path, monkeypatch):
    # R9: the default must not wipe human work, and replace_all needs confirm=true.
    from app.api import prelabel as prelabelmod

    assert prelabelmod.PrelabelRequest(page_ids=[1]).mode == "merge"
    with TestClient(app) as client:
        pid = client.post("/api/projects", json={"name": "C"}).json()["id"]
        for mode in ("replace", "replace_all"):
            r = client.post(f"/api/projects/{pid}/prelabel", json={"page_ids": [1], "mode": mode})
            assert r.status_code == 409, r.text


def test_ocr_prelabel_merges_adjacent_lines_into_paragraphs(tmp_path: Path, monkeypatch):
    from app.services import ocr as ocrmod

    class FakeParagraphEngine:
        name = "rapidocr"
        available = True

        def detect(self, image):
            return [
                {"bbox": [40.0, 20.0, 340.0, 40.0], "text": "First paragraph line 1", "score": 0.9},
                {"bbox": [40.0, 48.0, 320.0, 68.0], "text": "First paragraph line 2", "score": 0.8},
                # Distinct column at the same vertical position must stay separate.
                {"bbox": [420.0, 20.0, 720.0, 40.0], "text": "Second column line 1", "score": 0.9},
                {"bbox": [420.0, 48.0, 700.0, 68.0], "text": "Second column line 2", "score": 0.9},
            ]

    monkeypatch.setattr(ocrmod, "OcrEngine", FakeParagraphEngine)
    with TestClient(app) as client:
        pid, page_id = _get_page(client, tmp_path / "merge-lines")
        r = client.post(
            f"/api/projects/{pid}/prelabel",
            json={
                "page_ids": [page_id],
                "mode": "replace",
                "confirm": True,
                "confidence": 0.5,
                "table_promote": False,
            },
        )
        assert r.status_code == 200, r.text
        assert r.json()["results"][0]["detected"] == 4
        assert r.json()["results"][0]["inserted"] == 2
        blocks = client.get(f"/api/pages/{page_id}/annotations").json()["items"]
        blocks.sort(key=lambda b: b["order_idx"])
        assert [b["content"] for b in blocks] == [
            "First paragraph line 1\nFirst paragraph line 2",
            "Second column line 1\nSecond column line 2",
        ]
        assert blocks[0]["points"] == [[40.0, 20.0], [340.0, 68.0]]
        assert blocks[1]["points"] == [[420.0, 20.0], [720.0, 68.0]]
