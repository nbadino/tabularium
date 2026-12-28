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


def test_tei_xml_emits_header_facsimile_structure_and_overlapping_standoff_tags():
    from app.services.export_formats import TEI_NS, build_tei_xml

    items = [
        {
            "page": {"id": 10, "width": 1000, "height": 1500, "rel_path": "folio_01.png"},
            "blocks": [
                {
                    "id": 1,
                    "label": "Title",
                    "order_idx": 1,
                    "points": "[[40,20],[600,80]]",
                    "content": "Codex Diplomaticus",
                },
                {
                    "id": 2,
                    "label": "Text",
                    "order_idx": 2,
                    "points": "[[40,100],[800,300]]",
                    "content": "Anno Dni 1450\nSecond line",
                },
                {
                    "id": 3,
                    "label": "List-item",
                    "order_idx": 3,
                    "points": "[[40,320],[500,360]]",
                    "content": "First item",
                },
                {
                    "id": 4,
                    "label": "Table",
                    "order_idx": 4,
                    "points": "[[40,400],[800,600]]",
                    "content": "",
                },
            ],
            "tables": {
                4: {
                    "rows": 2,
                    "cols": 2,
                    "header_rows": 1,
                    "cells": [
                        {"r": 0, "c": 0, "text": "Year"},
                        {"r": 0, "c": 1, "text": "Total"},
                        {"r": 1, "c": 0, "text": "1450"},
                        {"r": 1, "c": 1, "text": "42"},
                    ],
                }
            },
            "tags": {
                2: [
                    # Overlapping unclear [0, 8) ("Anno Dni") and abbreviation [5, 8) ("Dni")
                    # plus superscript [9, 13) ("1450"), strikethrough [14, 20) ("Second"), gap [21, 25) ("line")
                    {
                        "id": 1,
                        "tag_type": "unclear",
                        "start_offset": 0,
                        "end_offset": 8,
                        "attrs": {"reason": "faded"},
                    },
                    {
                        "id": 2,
                        "tag_type": "abbreviation",
                        "start_offset": 5,
                        "end_offset": 8,
                        "attrs": {"expansion": "Domini"},
                    },
                    {
                        "id": 3,
                        "tag_type": "superscript",
                        "start_offset": 9,
                        "end_offset": 13,
                        "attrs": {},
                    },
                    {
                        "id": 4,
                        "tag_type": "strikethrough",
                        "start_offset": 14,
                        "end_offset": 20,
                        "attrs": {},
                    },
                    {
                        "id": 5,
                        "tag_type": "gap",
                        "start_offset": 21,
                        "end_offset": 25,
                        "attrs": {"reason": "torn"},
                    },
                ]
            },
        }
    ]

    xml_bytes = build_tei_xml(items, title="Codex Test")
    root = ET.fromstring(xml_bytes)
    ns = {"t": TEI_NS}

    assert root.tag == f"{{{TEI_NS}}}TEI"
    assert root.find("t:teiHeader/t:fileDesc/t:titleStmt/t:title", ns).text == "Codex Test"
    surfaces = root.findall("t:facsimile/t:surface", ns)
    assert len(surfaces) == 1
    assert len(surfaces[0].findall("t:zone", ns)) == 4

    body = root.find("t:text/t:body", ns)
    assert body is not None
    pb = body.find("t:pb", ns)
    assert pb is not None
    assert pb.get("n") == "1"
    assert pb.get("facs") == "#facs_p10"

    assert "ed" not in pb.attrib
    assert body.find("t:div/*", ns).tag == f"{{{TEI_NS}}}head"
    assert body.find("t:div/t:head", ns).text == "Codex Diplomaticus"
    assert body.find("t:div/t:list/t:item", ns).text == "First item"
    tbl = body.find("t:div/t:table", ns)
    assert tbl is not None
    rows = tbl.findall("t:row", ns)
    assert len(rows) == 2
    assert rows[0].get("role") == "label"

    para = body.find("t:div/t:p", ns)
    assert para is not None
    assert para.find(".//t:unclear", ns) is not None
    assert para.find(".//t:abbr", ns).text == "Dni"
    assert para.find(".//t:expan", ns).text == "Domini"
    assert para.find(".//t:hi[@rend='superscript']", ns).text == "1450"
    assert para.find(".//t:del[@rend='strikethrough']", ns).text == "Second"
    gap = para.find("t:seg[@type='gap']/t:gap[@reason='torn']", ns)
    assert (gap.text, gap.tail) == (None, "line")
    assert para.find(".//t:lb", ns) is not None


def test_tei_xml_handles_partially_overlapping_standoff_tags_without_losing_text():
    from app.services.export_formats import TEI_NS, build_tei_xml

    items = [
        {
            "page": {"id": 1, "width": 500, "height": 500, "rel_path": "p1.png"},
            "blocks": [
                {
                    "id": 1,
                    "label": "Text",
                    "order_idx": 1,
                    "points": "[[0,0],[100,100]]",
                    "content": "abcdefghi",
                }
            ],
            "tables": {},
            "tags": {
                1: [
                    {
                        "id": 1,
                        "tag_type": "unclear",
                        "start_offset": 0,
                        "end_offset": 6,
                        "attrs": {},
                    },
                    {
                        "id": 2,
                        "tag_type": "strikethrough",
                        "start_offset": 3,
                        "end_offset": 9,
                        "attrs": {},
                    },
                ]
            },
        }
    ]
    root = ET.fromstring(build_tei_xml(items, title="Overlap"))
    ns = {"t": TEI_NS}
    para = root.find("t:text/t:body/t:p", ns)
    assert "".join(para.itertext()) == "abcdefghi"
    assert para.find(".//t:unclear", ns) is not None
    assert para.find(".//t:del", ns) is not None


def test_docx_export_builds_valid_ooxml_with_structure_layout_flags_and_tags():
    from app.services.docx_export import W_NS, stream_docx

    items = [
        {
            "page": {"id": 1, "width": 800, "height": 1200, "rel_path": "f1.png"},
            "blocks": [
                {"id": 1, "label": "Title", "order_idx": 1, "content": "Chapter One"},
                {"id": 2, "label": "Text", "order_idx": 2, "content": "Line A\nLine B"},
                {"id": 3, "label": "Table", "order_idx": 3, "content": ""},
            ],
            "tables": {
                3: {
                    "rows": 2,
                    "cols": 2,
                    "header_rows": 1,
                    "cells": [
                        {"r": 0, "c": 0, "text": "Col1"},
                        {"r": 0, "c": 1, "text": "Col2"},
                        {"r": 1, "c": 0, "text": "Val1"},
                        {"r": 1, "c": 1, "text": "Val2"},
                    ],
                }
            },
            "tags": {
                2: [
                    {
                        "id": 1,
                        "tag_type": "unclear",
                        "start_offset": 0,
                        "end_offset": 4,
                        "attrs": {},
                    },
                    {
                        "id": 2,
                        "tag_type": "strikethrough",
                        "start_offset": 2,
                        "end_offset": 6,
                        "attrs": {},
                    },
                    {
                        "id": 3,
                        "tag_type": "superscript",
                        "start_offset": 7,
                        "end_offset": 11,
                        "attrs": {},
                    },
                ]
            },
        },
        {
            "page": {"id": 2, "width": 800, "height": 1200, "rel_path": "f2.png"},
            "blocks": [{"id": 4, "label": "List-item", "order_idx": 1, "content": "Entry one"}],
            "tables": {},
            "tags": {},
        },
    ]

    raw = b"".join(
        stream_docx(
            items,
            title="Test Doc",
            page_breaks=True,
            line_breaks=True,
            include_page_headers=True,
        )
    )
    with zipfile.ZipFile(io.BytesIO(raw)) as zf:
        names = set(zf.namelist())
        assert {
            "[Content_Types].xml",
            "_rels/.rels",
            "docProps/core.xml",
            "word/_rels/document.xml.rels",
            "word/styles.xml",
            "word/document.xml",
        }.issubset(names)
        doc = ET.fromstring(zf.read("word/document.xml"))
        ns = {"w": W_NS}
        body_text = "".join(doc.itertext())
        assert "Chapter One" in body_text
        assert "f1.png" in body_text
        assert "f2.png" in body_text
        assert "Val2" in body_text
        assert "Entry one" in body_text
        assert doc.find(".//w:tbl", ns) is not None
        assert doc.find(".//w:br[@w:type='page']", ns) is not None
        assert doc.find(".//w:strike", ns) is not None
        assert doc.find(".//w:vertAlign[@w:val='superscript']", ns) is not None
        assert "[Line?]" in body_text or ("[" in body_text and "?]" in body_text)

    # Disabling page breaks and page headers omits both
    raw_compact = b"".join(
        stream_docx(
            items,
            title="Test Doc",
            page_breaks=False,
            line_breaks=False,
            include_page_headers=False,
        )
    )
    with zipfile.ZipFile(io.BytesIO(raw_compact)) as zf:
        doc = ET.fromstring(zf.read("word/document.xml"))
        ns = {"w": W_NS}
        assert doc.find(".//w:br[@w:type='page']", ns) is None
        assert "f1.png" not in "".join(doc.itertext())


def test_project_and_run_export_api_tei_docx_and_filters(tmp_path):
    from app.adapters import runs as runstore
    from app.services.docx_export import W_NS
    from app.services.export_formats import TEI_NS

    with TestClient(app) as client:
        pid, p1_id, p2_id, _col_a_id = _seed_project(client, tmp_path)

        # Fetch block IDs on p1 and add standoff tags to its Text block
        p1_blocks = client.get(f"/api/pages/{p1_id}/annotations").json()["items"]
        text_block = next(b for b in p1_blocks if b["label"] == "Text")
        bid = text_block["id"]

        for tag_payload in (
            {"tag_type": "unclear", "start_offset": 0, "end_offset": 5, "attrs": {}},
            {
                "tag_type": "abbreviation",
                "start_offset": 6,
                "end_offset": 9,
                "attrs": {"expansion": "numero"},
            },
            {"tag_type": "strikethrough", "start_offset": 10, "end_offset": 13, "attrs": {}},
        ):
            tr = client.post(f"/api/blocks/{bid}/tags", json=tag_payload)
            assert tr.status_code == 201, tr.text

        # 1. Project TEI-XML with page_ids, exclude_labels, and selected tag_types
        r_tei = client.get(
            f"/api/projects/{pid}/export",
            params={
                "format": "tei_xml",
                "page_ids": str(p1_id),
                "exclude_labels": "Table",
                "tag_mode": "selected",
                "tag_types": "unclear,abbreviation",
            },
        )
        assert r_tei.status_code == 200, r_tei.text
        assert r_tei.headers["content-type"].startswith("application/xml")
        tei_root = ET.fromstring(r_tei.content)
        tns = {"t": TEI_NS}
        assert len(tei_root.findall("t:text/t:body/t:pb", tns)) == 1
        assert tei_root.find(".//t:table", tns) is None  # Table excluded
        assert tei_root.find(".//t:unclear", tns) is not None
        assert tei_root.find(".//t:abbr", tns) is not None
        assert tei_root.find(".//t:del", tns) is None  # strikethrough excluded

        # 2. Project DOCX with tag_mode=none and page_ids
        r_docx = client.get(
            f"/api/projects/{pid}/export",
            params={
                "format": "docx",
                "page_ids": f"{p1_id},{p2_id}",
                "exclude_labels": "Title",
                "tag_mode": "none",
                "page_breaks": "false",
                "include_page_headers": "true",
            },
        )
        assert r_docx.status_code == 200, r_docx.text
        assert "wordprocessingml" in r_docx.headers["content-type"]
        with zipfile.ZipFile(io.BytesIO(r_docx.content)) as zf:
            doc_xml = ET.fromstring(zf.read("word/document.xml"))
            wns = {"w": W_NS}
            assert doc_xml.find(".//w:tbl", wns) is not None
            assert doc_xml.find(".//w:strike", wns) is None
            assert doc_xml.find(".//w:br[@w:type='page']", wns) is None

        # 3. Validation errors
        assert (
            client.get(
                f"/api/projects/{pid}/export",
                params={"format": "tei_xml", "page_ids": "abc"},
            ).status_code
            == 422
        )
        assert (
            client.get(
                f"/api/projects/{pid}/export",
                params={"format": "tei_xml", "tag_mode": "selected", "tag_types": "unknown_tag"},
            ).status_code
            == 422
        )
        assert (
            client.get(
                f"/api/projects/{pid}/export",
                params={"format": "tei_xml", "page_ids": "999999"},
            ).status_code
            == 400
        )

        # 4. Recognition run export: TEI-XML and DOCX with filters and reviewed standoff tags
        run_id = runstore.create(
            pid,
            [p1_id, p2_id],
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
        for item in runstore.items_for_run(run_id):
            runstore.mark_item(
                item["id"],
                "finished",
                result_json=json.dumps({"summary": {"detected": 1}, "blocks": []}),
                ended_at="t",
            )

        rr_tei = client.get(
            f"/api/projects/{pid}/recognition-runs/{run_id}/export",
            params={
                "format": "tei_xml",
                "scope": "reviewed",
                "page_ids": str(p1_id),
                "exclude_labels": "Table",
                "tag_mode": "selected",
                "tag_types": "unclear",
            },
        )
        assert rr_tei.status_code == 200, rr_tei.text
        rr_root = ET.fromstring(rr_tei.content)
        assert len(rr_root.findall("t:text/t:body/t:pb", tns)) == 1
        assert rr_root.find(".//t:unclear", tns) is not None
        assert rr_root.find(".//t:abbr", tns) is None

        rr_docx = client.get(
            f"/api/projects/{pid}/recognition-runs/{run_id}/export",
            params={"format": "docx", "scope": "reviewed", "page_ids": str(p1_id)},
        )
        assert rr_docx.status_code == 200, rr_docx.text
        with zipfile.ZipFile(io.BytesIO(rr_docx.content)) as zf:
            assert "word/document.xml" in zf.namelist()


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


def test_excluding_a_label_keeps_classes_the_dialog_does_not_list(tmp_path):
    from app.adapters import blocks as blockstore
    from app.adapters import runs as runstore

    with TestClient(app) as client:
        pid, _p1_id, p2_id, _col_a_id = _seed_project(client, tmp_path)
        with blockstore.writing() as writer:
            for idx, label in enumerate(("Footnote", "Issue-date", "My class", "Formula"), 10):
                writer.insert_block(
                    p2_id,
                    label=label,
                    points=[[1, idx], [9, idx + 1]],
                    content=f"Content of {label}",
                    order_idx=idx,
                    prefill_source=None,
                    kind="rect",
                )
        run_id = runstore.create(
            pid,
            [p2_id],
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
        for item in runstore.items_for_run(run_id):
            runstore.mark_item(
                item["id"],
                "finished",
                result_json=json.dumps({"summary": {"detected": 1}, "blocks": []}),
                ended_at="t",
            )
        for path in (
            f"/api/projects/{pid}/export",
            f"/api/projects/{pid}/recognition-runs/{run_id}/export",
        ):
            for fmt in ("tei_xml", "text"):
                r = client.get(path, params={"format": fmt, "exclude_labels": "Formula"})
                assert r.status_code == 200, r.text
                for label in ("Footnote", "Issue-date", "My class"):
                    assert f"Content of {label}" in r.text, (path, fmt)
                assert "Content of Formula" not in r.text


def test_tei_and_docx_stay_readable_with_control_characters_in_the_text():
    from app.services.docx_export import stream_docx
    from app.services.export_formats import build_tei_xml

    bad = "\x00\x01\x0b\x0c\x1f\ufffe\uffff"
    items = [
        {
            "page": {"id": 1, "width": 10, "height": 10, "rel_path": f"f{bad}1.png"},
            "blocks": [
                {"id": 1, "label": "Text", "order_idx": 1, "content": f"{bad}ab{bad}cd"},
                {"id": 2, "label": "Table", "order_idx": 2, "content": ""},
            ],
            "tables": {2: {"rows": 1, "cols": 1, "cells": [{"r": 0, "c": 0, "text": "x\x01y"}]}},
            # Offsets count the characters that are dropped: the tag covers "ab".
            "tags": {
                1: [
                    {
                        "id": 1,
                        "tag_type": "abbreviation",
                        "start_offset": len(bad),
                        "end_offset": len(bad) + 2,
                        "attrs": {"expansion": f"alp{bad}ha"},
                    }
                ]
            },
        }
    ]
    root = ET.fromstring(build_tei_xml(items, title=f"T{bad}itle"))
    ns = {"t": "http://www.tei-c.org/ns/1.0"}
    assert root.find(".//t:abbr", ns).text == "ab"
    assert root.find(".//t:expan", ns).text == "alpha"
    assert root.find(".//t:cell", ns).text == "xy"
    for line_breaks in (False, True):
        raw = b"".join(stream_docx(items, title=f"T{bad}itle", line_breaks=line_breaks))
        with zipfile.ZipFile(io.BytesIO(raw)) as zf:
            for name in zf.namelist():
                ET.fromstring(zf.read(name))
            assert "xy" in "".join(ET.fromstring(zf.read("word/document.xml")).itertext())


def test_tei_mappings_of_alternative_readings_headings_and_formulas():
    from app.services.export_formats import TEI_NS, build_tei_xml

    labels = ("Text", "Title", "Text", "Formula", "Section-header")
    items = [
        {
            "page": {"id": n, "width": 10, "height": 10, "rel_path": "my scan.png"},
            "blocks": [
                {"id": n * 10 + i, "label": label, "order_idx": i, "content": f"c{i}"}
                for i, label in enumerate(labels)
            ],
            "tags": {
                n * 10: [
                    {
                        "id": 1,
                        "tag_type": "unclear",
                        "start_offset": 0,
                        "end_offset": 2,
                        "attrs": {"alternative": "Smyth or Smithe"},
                    }
                ]
            },
        }
        for n in (1, 2)
    ]
    root = ET.fromstring(build_tei_xml(items, title="T"))
    ns = {"t": TEI_NS}
    body = root.find("t:text/t:body", ns)
    readings = body.findall("t:p/t:choice/t:unclear", ns)
    assert [(r.text, r.attrib) for r in readings] == [("c0", {}), ("Smyth or Smithe", {})]
    # Every heading starts its own division, also after a page break.
    heads = root.findall(".//t:head", ns)
    divs = body.findall("t:div", ns)
    assert len(heads) == len(divs) == 4
    assert [div[0] for div in divs] == heads
    assert body.find("t:formula", ns) is None
    assert len(body.findall(".//t:p/t:formula", ns)) == 2
    assert [pb.attrib for pb in root.iter(f"{{{TEI_NS}}}pb")] == [
        {"n": "1", "facs": "#facs_p1"},
        {"n": "2", "facs": "#facs_p2"},
    ]


def test_docx_tables_are_separated_and_properties_follow_the_schema_order():
    from app.services.docx_export import W_NS, _styles_xml, build_document_xml

    def grid(text):
        return {
            "rows": 1,
            "cols": 2,
            "cells": [{"r": 0, "c": 0, "text": text}, {"r": 0, "c": 1, "text": "z"}],
        }

    items = [
        {
            "page": {"id": 1, "rel_path": "f.png"},
            "blocks": [{"id": i, "label": "Table", "order_idx": i, "content": ""} for i in (1, 2)],
            "tables": {1: grid("A"), 2: grid("B")},
        }
    ]
    body = ET.fromstring(build_document_xml(items, include_page_headers=False))[0]
    tags = [el.tag.removeprefix(f"{{{W_NS}}}") for el in body]
    assert tags == ["tbl", "p", "tbl", "p", "sectPr"]
    ns = {"w": W_NS}
    for table in body.findall("w:tbl", ns):
        assert [el.tag.removeprefix(f"{{{W_NS}}}") for el in table] == ["tblPr", "tblGrid", "tr"]
        assert len(table.findall("w:tblGrid/w:gridCol", ns)) == 2

    order = ["keepNext", "pBdr", "spacing", "ind", "outlineLvl"]
    for ppr in ET.fromstring(_styles_xml()).iter(f"{{{W_NS}}}pPr"):
        names = [el.tag.removeprefix(f"{{{W_NS}}}") for el in ppr]
        assert names == sorted(names, key=order.index)
