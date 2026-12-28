from __future__ import annotations

import csv
import io
import json
import logging
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

from app.main import app
from app.services.export_formats import ALTO_NS, METS_NS, PAGE_NS, XLINK_NS, _bbox
from fastapi.testclient import TestClient
from PIL import Image


def test_coco_bbox_uses_source_pixels():
    assert _bbox([[10, 20], [110, 20], [110, 80], [10, 80]]) == [10.0, 20.0, 100.0, 60.0]


def test_page_and_alto_keep_the_text_and_the_page_geometry(monkeypatch, tmp_path):
    from app.services import export_formats as ef

    data = {
        7: {
            "page": {
                "id": 7,
                "width": 900,
                "height": 1300,
                "abs_path": "/a/p.png",
                "rel_path": "p.png",
            },
            "blocks": [
                {"id": 1, "label": "Text", "points": "[[10,20],[110,80]]", "content": "Abidjan"}
            ],
            "tables": {},
        }
    }
    monkeypatch.setattr(ef, "collect_pages_with_blocks", lambda _pid: data)
    monkeypatch.setattr(ef, "_project_dir", lambda _pid: tmp_path)
    written = ef.export_formats(1, ("page", "alto"))["formats"]

    alto = ET.parse(written["alto"]).getroot()
    ns = {"a": ALTO_NS}
    page = alto.find("a:Layout/a:Page", ns)
    assert (page.get("WIDTH"), page.get("HEIGHT")) == ("900", "1300")
    assert page.find("a:PrintSpace/a:TextBlock/a:TextLine/a:String", ns).get("CONTENT") == "Abidjan"

    pc = ET.parse(Path(written["page"]) / "page_7.xml").getroot()
    ns = {"p": PAGE_NS}
    page = pc.find("p:Page", ns)
    assert (page.get("imageWidth"), page.get("imageHeight")) == ("900", "1300")
    region = page.find("p:TextRegion", ns)
    assert region.find("p:Coords", ns) is not None
    assert region.find("p:TextEquiv/p:Unicode", ns).text == "Abidjan"


def test_page_xml_emits_reading_order_table_cells_and_text_lines():
    from app.services.export_formats import build_page_xml

    page = {
        "id": 12,
        "width": 1000,
        "height": 1400,
        "rel_path": "scan_12.png",
        "abs_path": "/tmp/scan_12.png",
    }
    blocks = [
        {
            "id": 20,
            "label": "Text",
            "order_idx": 2,
            "points": "[[100,100],[500,220]]",
            "content": "Line one\nLine two\nLine three",
        },
        {
            "id": 10,
            "label": "Title",
            "order_idx": 1,
            "points": "[[100,20],[500,80]]",
            "content": "Annuario 1892",
        },
        {
            "id": 30,
            "label": "Table",
            "order_idx": 3,
            "points": "[[100,300],[900,700]]",
            "content": "",
        },
    ]
    tables = {
        30: {
            "rows": 2,
            "cols": 2,
            "hlines": [0.0, 0.4, 1.0],
            "vlines": [0.0, 0.5, 1.0],
            "cells": [
                {"r": 0, "c": 0, "rowspan": 1, "colspan": 2, "text": "Header"},
                {"r": 1, "c": 0, "rowspan": 1, "colspan": 1, "text": "Genova"},
                {"r": 1, "c": 1, "rowspan": 1, "colspan": 1, "text": "1892"},
            ],
        }
    }

    root = ET.fromstring(build_page_xml(page, blocks, tables))
    ns = {"p": PAGE_NS}
    page_el = root.find("p:Page", ns)
    assert page_el is not None

    refs = page_el.findall("p:ReadingOrder/p:OrderedGroup/p:RegionRefIndexed", ns)
    assert [(r.get("index"), r.get("regionRef")) for r in refs] == [
        ("0", "b10"),
        ("1", "b20"),
        ("2", "b30"),
    ]

    text_region = page_el.find("p:TextRegion[@id='b20']", ns)
    assert text_region is not None
    lines = text_region.findall("p:TextLine", ns)
    assert len(lines) == 3
    assert [line.find("p:TextEquiv/p:Unicode", ns).text for line in lines] == [
        "Line one",
        "Line two",
        "Line three",
    ]
    for line in lines:
        assert line.find("p:Coords", ns) is not None
        assert line.find("p:Baseline", ns) is not None
    assert len({line.find("p:Coords", ns).get("points") for line in lines}) == 3

    table_region = page_el.find("p:TableRegion[@id='b30']", ns)
    assert table_region is not None
    cells = table_region.findall("p:TableCellRegion", ns)
    assert len(cells) == 3
    assert [(c.get("row"), c.get("col"), c.get("rowSpan"), c.get("colSpan")) for c in cells] == [
        ("0", "0", "1", "2"),
        ("1", "0", "1", "1"),
        ("1", "1", "1", "1"),
    ]
    assert cells[0].find("p:TextEquiv/p:Unicode", ns).text == "Header"
    assert cells[0].find("p:Coords", ns).get("points") == "100,300 900,300 900,460 100,460"


def test_alto_xml_emits_ordered_blocks_table_composed_block_and_proportional_lines():
    from app.services.export_formats import build_alto_xml

    page = {"id": 5, "width": 800, "height": 1200, "rel_path": "p5.png", "abs_path": "/tmp/p5.png"}
    blocks = [
        {
            "id": 2,
            "label": "Text",
            "order_idx": 2,
            "points": "[[50,200],[450,500]]",
            "content": "First\nSecond\nThird",
        },
        {
            "id": 1,
            "label": "Title",
            "order_idx": 1,
            "points": "[[50,40],[450,100]]",
            "content": "Heading",
        },
        {
            "id": 3,
            "label": "Table",
            "order_idx": 3,
            "points": "[[50,600],[650,900]]",
            "content": "",
        },
    ]
    tables = {
        3: {
            "rows": 2,
            "cols": 2,
            "hlines": [0.0, 0.5, 1.0],
            "vlines": [0.0, 0.5, 1.0],
            "cells": [
                {"r": 0, "c": 0, "rowspan": 1, "colspan": 1, "text": "Port"},
                {"r": 0, "c": 1, "rowspan": 1, "colspan": 1, "text": "Ships"},
                {"r": 1, "c": 0, "rowspan": 1, "colspan": 1, "text": "Naples"},
                {"r": 1, "c": 1, "rowspan": 1, "colspan": 1, "text": "42"},
            ],
        }
    }

    root = ET.fromstring(build_alto_xml(page, blocks, tables, physical_img_nr=1))
    ns = {"a": ALTO_NS}
    space = root.find("a:Layout/a:Page/a:PrintSpace", ns)
    assert space is not None
    children = list(space)
    assert [el.get("ID") for el in children] == ["b1", "b2", "b3"]

    text_block = children[1]
    lines = text_block.findall("a:TextLine", ns)
    assert len(lines) == 3
    assert [(line.get("VPOS"), line.get("HEIGHT")) for line in lines] == [
        ("200", "100"),
        ("300", "100"),
        ("400", "100"),
    ]
    assert [line.find("a:String", ns).get("CONTENT") for line in lines] == [
        "First",
        "Second",
        "Third",
    ]

    composed = children[2]
    assert composed.tag == f"{{{ALTO_NS}}}ComposedBlock"
    assert composed.get("TYPE") == "table"
    cell_blocks = composed.findall("a:TextBlock", ns)
    assert len(cell_blocks) == 4
    assert [cb.find("a:TextLine/a:String", ns).get("CONTENT") for cb in cell_blocks] == [
        "Port",
        "Ships",
        "Naples",
        "42",
    ]


def _seed_project(client: TestClient, tmp_path: Path):
    """Create a project with 2 annotated pages (1 approved in collection A, 1 draft unassigned) and 0 runs."""
    archive = tmp_path / "archive"
    archive.mkdir()
    for idx, name in enumerate(("p1.png", "p2.png")):
        Image.new("RGB", (400, 600), (245 - idx * 20, 240, 230)).save(archive / name)

    project = client.post(
        "/api/projects", json={"name": "Annuario 1892", "archive_dir": str(archive)}
    ).json()
    pid = project["id"]
    client.post(f"/api/projects/{pid}/scan")
    pages = sorted(
        client.get(f"/api/projects/{pid}/pages").json()["items"], key=lambda p: p["rel_path"]
    )
    p1, p2 = pages[0], pages[1]

    col_a = client.post(f"/api/projects/{pid}/collections", json={"name": "Demografia"}).json()
    assign_res = client.post(
        f"/api/projects/{pid}/pages/collection",
        json={"page_ids": [p1["id"]], "collection_id": col_a["id"]},
    )
    assert assign_res.status_code == 200, assign_res.text

    r1 = client.put(
        f"/api/pages/{p1['id']}/annotations",
        json={
            "items": [
                {
                    "label": "Text",
                    "kind": "rect",
                    "points": [[20, 30], [360, 150]],
                    "content": "Prima riga\nSeconda riga",
                    "order_idx": 1,
                    "confirmed": True,
                },
                {
                    "label": "Table",
                    "kind": "rect",
                    "points": [[20, 200], [360, 500]],
                    "content": "",
                    "order_idx": 2,
                    "confirmed": True,
                },
            ]
        },
    )
    assert r1.status_code == 200, r1.text
    p1_blocks = client.get(f"/api/pages/{p1['id']}/annotations").json()["items"]
    bt = next(b for b in p1_blocks if b["label"] == "Table")
    t_res = client.put(
        f"/api/blocks/{bt['id']}/table",
        json={
            "rows": 2,
            "cols": 2,
            "phantom_cols": [],
            "hlines": [0.0, 0.5, 1.0],
            "vlines": [0.0, 0.5, 1.0],
            "cells": [
                {"r": 0, "c": 0, "rowspan": 1, "colspan": 1, "text": "Città"},
                {"r": 0, "c": 1, "rowspan": 1, "colspan": 1, "text": "Valore"},
                {"r": 1, "c": 0, "rowspan": 1, "colspan": 1, "text": "Torino"},
                {"r": 1, "c": 1, "rowspan": 1, "colspan": 1, "text": "100"},
            ],
        },
    )
    assert t_res.status_code == 200, t_res.text
    approve_res = client.post(f"/api/pages/{p1['id']}/approve")
    assert approve_res.status_code == 200, approve_res.text

    r2 = client.put(
        f"/api/pages/{p2['id']}/annotations",
        json={
            "items": [
                {
                    "label": "Text",
                    "kind": "rect",
                    "points": [[10, 10], [200, 80]],
                    "content": "Bozza pagina due",
                    "order_idx": 1,
                },
            ]
        },
    )
    assert r2.status_code == 200, r2.text
    return pid, p1["id"], p2["id"], col_a["id"]


def test_project_export_endpoint_all_formats_and_filters(tmp_path):
    with TestClient(app) as client:
        pid, p1_id, p2_id, col_a_id = _seed_project(client, tmp_path)

        # PAGE XML ZIP with METS and images
        res = client.get(
            f"/api/projects/{pid}/export",
            params={"format": "page_zip", "include_mets": "true", "include_images": "true"},
        )
        assert res.status_code == 200, res.text
        assert res.headers["content-type"].startswith("application/zip")
        with zipfile.ZipFile(io.BytesIO(res.content)) as zf:
            names = set(zf.namelist())
            assert f"page_{p1_id}.xml" in names
            assert f"page_{p2_id}.xml" in names
            assert f"images/page_{p1_id}.png" in names
            assert f"images/page_{p2_id}.png" in names
            assert "METS.xml" in names
            mets = ET.fromstring(zf.read("METS.xml"))
            mns = {"m": METS_NS}
            flocats = mets.findall(".//m:FLocat", mns)
            hrefs = [el.get(f"{{{XLINK_NS}}}href") for el in flocats]
            assert f"page_{p1_id}.xml" in hrefs
            assert f"images/page_{p1_id}.png" in hrefs

            page_root = ET.fromstring(zf.read(f"page_{p1_id}.xml"))
            pns = {"p": PAGE_NS}
            assert (
                page_root.find("p:Page/p:ReadingOrder/p:OrderedGroup/p:RegionRefIndexed", pns)
                is not None
            )
            assert page_root.find("p:Page/p:TableRegion/p:TableCellRegion", pns) is not None

        # ALTO XML ZIP with approved_only=true and include_mets=false
        res = client.get(
            f"/api/projects/{pid}/export",
            params={"format": "alto_zip", "approved_only": "true", "include_mets": "false"},
        )
        assert res.status_code == 200, res.text
        with zipfile.ZipFile(io.BytesIO(res.content)) as zf:
            names = set(zf.namelist())
            assert names == {f"page_{p1_id}.xml"}
            alto_root = ET.fromstring(zf.read(f"page_{p1_id}.xml"))
            ans = {"a": ALTO_NS}
            assert alto_root.find("a:Layout/a:Page/a:PrintSpace/a:ComposedBlock", ans) is not None

        # Collection filter (unassigned = "none") includes only p2
        res = client.get(
            f"/api/projects/{pid}/export",
            params={"format": "json", "collection": "none"},
        )
        assert res.status_code == 200, res.text
        assert [p["page_id"] for p in res.json()["pages"]] == [p2_id]

        # Collection filter + approved_only with 0 matching pages returns 400
        res = client.get(
            f"/api/projects/{pid}/export",
            params={"format": "page_zip", "collection": "none", "approved_only": "true"},
        )
        assert res.status_code == 400

        # Standard formats on a manually annotated project with zero recognition runs
        for fmt, expected_ct in (
            ("pdf", "application/pdf"),
            ("markdown", "text/markdown"),
            ("text", "text/plain"),
            ("csv", "text/csv"),
            ("json", "application/json"),
        ):
            r = client.get(
                f"/api/projects/{pid}/export", params={"format": fmt, "collection": str(col_a_id)}
            )
            assert r.status_code == 200, (fmt, r.text)
            assert r.headers["content-type"].startswith(expected_ct)
            assert len(r.content) > 0

        # Legacy dataset export endpoint remains functional
        legacy = client.post(f"/api/projects/{pid}/datasets/export/page")
        assert legacy.status_code == 200, legacy.text
        assert "page" in legacy.json()["formats"]


def test_recognition_run_export_supports_page_and_alto_zip(tmp_path):
    from app.adapters import runs as runstore

    with TestClient(app) as client:
        pid, p1_id, _p2_id, _col_a_id = _seed_project(client, tmp_path)
        run_id = runstore.create(
            pid,
            [p1_id],
            engine="ocr",
            mode="replace_drafts",
            model_mode="native",
            stop_policy="none",
            owner_id=None,
            model_name="ocr",
            adapter_id="ocr",
            provider="local",
            endpoint=None,
        )
        item = runstore.items_for_run(run_id)[0]
        raw_payload = {
            "summary": {"detected": 1, "inserted": 1},
            "blocks": [
                {
                    "id": 999,
                    "label": "Text",
                    "points": [[10, 10], [200, 90]],
                    "content": "Raw line 1\nRaw line 2",
                    "order_idx": 1,
                }
            ],
        }
        runstore.mark_item(
            item["id"], "finished", result_json=json.dumps(raw_payload), ended_at="t"
        )

        for fmt in ("page_zip", "alto_zip"):
            for scope in ("reviewed", "raw"):
                res = client.get(
                    f"/api/projects/{pid}/recognition-runs/{run_id}/export",
                    params={"format": fmt, "scope": scope},
                )
                assert res.status_code == 200, (fmt, scope, res.text)
                assert res.headers["content-type"].startswith("application/zip")
                with zipfile.ZipFile(io.BytesIO(res.content)) as zf:
                    names = set(zf.namelist())
                    assert f"page_{p1_id}.xml" in names
                    assert "METS.xml" in names


def test_project_export_csv_headers_and_missing_image_pdf_fallback(tmp_path, monkeypatch, caplog):
    from app.services import pages as pagesvc
    from app.services import project_export

    with TestClient(app) as client:
        pid, p1_id, _p2_id, col_a_id = _seed_project(client, tmp_path)

        csv_payload, csv_name = project_export.export_project(
            pid, fmt="csv", collection=str(col_a_id)
        )
        assert csv_name.endswith(".csv")
        rows = list(csv.reader(io.StringIO(csv_payload)))
        assert rows[0] == [
            "project_id",
            "page_id",
            "rel_path",
            "page_status",
            "block_id",
            "label",
            "kind",
            "content",
            "order",
            "confirmed",
            "source",
            "points",
        ]
        assert rows[1][0] == str(pid)
        assert rows[1][1] == str(p1_id)
        assert rows[1][3] == "approved"

        monkeypatch.setattr(
            pagesvc,
            "load_source_image",
            lambda _row: (_ for _ in ()).throw(FileNotFoundError("missing")),
        )
        with caplog.at_level(logging.WARNING, logger="app.services.searchable_pdf"):
            pdf_stream, pdf_name = project_export.export_project(
                pid, fmt="pdf", collection=str(col_a_id)
            )
            pdf_bytes = b"".join(pdf_stream)

        assert pdf_name.endswith(".pdf")
        assert pdf_bytes.startswith(b"%PDF-1.5")
        assert any(
            f"searchable PDF: page {p1_id} has no readable image" in r.getMessage()
            for r in caplog.records
        )
