"""Tests for PAGE XML and ALTO XML annotation import, matching, security, and sidecars."""

from __future__ import annotations

import io
import itertools
import stat
import time
import zipfile
from pathlib import Path

import pytest
from app import config
from app.db import connect, init_db
from app.main import app
from app.services import export_formats, xml_import
from app.services import scan as scanmod
from fastapi.testclient import TestClient
from PIL import Image

_PNG_SERIAL = itertools.count(1)


def _png_bytes() -> bytes:
    buf = io.BytesIO()
    img = Image.new("RGB", (400, 600), "white")
    n = next(_PNG_SERIAL)
    img.putpixel((0, 0), (n % 256, (n // 256) % 256, 3))
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_zip(entries: dict[str, bytes], *, links: dict[str, str] | None = None) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            zf.writestr(name, data)
        for name, target in (links or {}).items():
            info = zipfile.ZipInfo(name)
            info.external_attr = (stat.S_IFLNK | 0o777) << 16
            zf.writestr(info, target)
    return buf.getvalue()


def _create_project_with_pages(client: TestClient, names: list[str]) -> tuple[int, list[dict]]:
    pid = client.post("/api/projects", json={"name": f"xml-{time.time_ns()}"}).json()["id"]
    files = [("files", (name, _png_bytes(), "image/png")) for name in names]
    r = client.post(f"/api/projects/{pid}/import-upload", files=files)
    assert r.status_code == 200, r.text
    pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
    assert len(pages) == len(names)
    return pid, pages


@pytest.fixture()
def client():
    init_db()
    with TestClient(app) as c:
        yield c


# --- Safe XML parsing (XXE & billion laughs) -----------------------------------


def test_xxe_and_billion_laughs_are_blocked():
    xxe = b"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>
<PcGts xmlns="http://schema.primaresearch.org/PAGE/gts/pagecontent/2019-07-15">
  <Page imageFilename="p1.png" imageWidth="100" imageHeight="100">
    <TextRegion id="r1"><Coords points="0,0 10,0 10,10 0,10"/><TextEquiv><Unicode>&xxe;</Unicode></TextEquiv></TextRegion>
  </Page>
</PcGts>"""
    with pytest.raises(xml_import.XmlSafetyError):
        xml_import.parse_xml_safe(xxe)

    billion_laughs = b"""<?xml version="1.0"?>
<!DOCTYPE lolz [
 <!ENTITY lol "lol">
 <!ENTITY lol1 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
]>
<alto><Layout><Page ID="p1"><PrintSpace><TextBlock HPOS="0" VPOS="0" WIDTH="10" HEIGHT="10"><TextLine><String CONTENT="&lol1;"/></TextLine></TextBlock></PrintSpace></Page></Layout></alto>"""
    with pytest.raises(xml_import.XmlSafetyError):
        xml_import.parse_xml_safe(billion_laughs)


# --- PAGE XML & ALTO XML parsing -----------------------------------------------


def test_parse_page_xml_versions_reading_order_and_regions():
    page_xml = b"""<?xml version="1.0" encoding="UTF-8"?>
<PcGts xmlns="http://schema.primaresearch.org/PAGE/gts/pagecontent/2013-07-15">
  <Page imageFilename="1952_01_p001.tif" imageWidth="400" imageHeight="600">
    <ReadingOrder>
      <OrderedGroup id="ro">
        <RegionRefIndexed index="0" regionRef="r_title"/>
        <RegionRefIndexed index="1" regionRef="r_table"/>
        <RegionRefIndexed index="2" regionRef="r_poly"/>
      </OrderedGroup>
    </ReadingOrder>
    <TextRegion id="r_poly" type="marginalia">
      <Coords points="10,10 90,15 85,80 12,75 5,40"/>
      <TextLine id="l1"><TextEquiv><Unicode>Line one</Unicode></TextEquiv></TextLine>
      <TextLine id="l2"><TextEquiv><Unicode>Line two</Unicode></TextEquiv></TextLine>
    </TextRegion>
    <TableRegion id="r_table">
      <Coords points="20,100 300,100 300,400 20,400"/>
      <TextEquiv><Unicode>Cell A</Unicode></TextEquiv>
    </TableRegion>
    <TextRegion id="r_title" type="heading">
      <Coords points="50,10 350,10 350,60 50,60"/>
      <TextEquiv><Unicode>Shipping Index</Unicode></TextEquiv>
    </TextRegion>
    <GraphicRegion id="r_img">
      <Coords points="310,100 390,100 390,200 310,200"/>
    </GraphicRegion>
  </Page>
</PcGts>"""
    from app.services import labeling

    schema = labeling.default_schema()
    parsed = xml_import.parse_xml_document(page_xml, "folio_001.xml", schema.labels)
    assert len(parsed) == 1
    p = parsed[0]
    assert p.format_name == "PAGE XML (2013-07-15)"
    assert p.image_filename == "1952_01_p001.tif"
    assert [b.label for b in p.blocks] == ["Title", "Table", "Note", "Picture"]
    assert p.blocks[0].content == "Shipping Index"
    assert p.blocks[0].kind == "rect"
    assert p.blocks[2].content == "Line one\nLine two"
    assert p.blocks[2].kind == "polygon"
    assert len(p.blocks[2].points) == 5


def test_parse_alto_v2_v4_tags_composed_block_and_fallback_label():
    alto_xml = b"""<?xml version="1.0" encoding="UTF-8"?>
<alto xmlns="http://www.loc.gov/standards/alto/ns-v4#">
  <Description>
    <sourceImageInformation>
      <fileName>1952_01_p002.tif</fileName>
    </sourceImageInformation>
  </Description>
  <Tags>
    <OtherTag ID="BT1" LABEL="RunningTitleZone"/>
    <OtherTag ID="BT2" LABEL="UnknownCustomRegion"/>
    <OtherTag ID="BT3" LABEL="TableZone"/>
  </Tags>
  <Layout>
    <Page ID="page_1" WIDTH="400" HEIGHT="600" PHYSICAL_IMG_NR="1">
      <PrintSpace HPOS="0" VPOS="0" WIDTH="400" HEIGHT="600">
        <TextBlock ID="tb1" TAGREFS="BT1" HPOS="10" VPOS="10" WIDTH="200" HEIGHT="30">
          <TextLine HPOS="10" VPOS="10" WIDTH="200" HEIGHT="30">
            <String CONTENT="LLOYD'S"/><SP/><String CONTENT="LIST"/>
          </TextLine>
        </TextBlock>
        <TextBlock ID="tb2" TAGREFS="BT2" HPOS="10" VPOS="60" WIDTH="200" HEIGHT="50">
          <TextLine HPOS="10" VPOS="60" WIDTH="200" HEIGHT="20">
            <String CONTENT="Fallback text"/>
          </TextLine>
        </TextBlock>
        <ComposedBlock ID="cb1" TAGREFS="BT3" HPOS="10" VPOS="120" WIDTH="300" HEIGHT="200">
          <TextBlock ID="tb_inner" HPOS="15" VPOS="125" WIDTH="100" HEIGHT="20">
            <TextLine><String CONTENT="Row 1"/></TextLine>
          </TextBlock>
        </ComposedBlock>
      </PrintSpace>
    </Page>
  </Layout>
</alto>"""
    from app.services import labeling

    schema = labeling.default_schema()
    parsed = xml_import.parse_xml_document(alto_xml, "p2.xml", schema.labels)
    assert len(parsed) == 1
    p = parsed[0]
    assert p.format_name == "ALTO v4"
    assert p.image_filename == "1952_01_p002.tif"
    assert [b.label for b in p.blocks] == ["Page-header", "Text", "Table"]
    assert p.blocks[0].content == "LLOYD'S LIST"
    assert p.blocks[1].used_fallback is True
    assert p.blocks[2].content == "Row 1"
    assert [b.order_idx for b in p.blocks] == [0, 1, 2]


def test_parse_alto_nested_composed_block_and_graphical_elements():
    alto_xml = b"""<?xml version="1.0" encoding="UTF-8"?>
<alto xmlns="http://www.loc.gov/standards/alto/ns-v4#">
  <Layout>
    <Page ID="page_1" WIDTH="400" HEIGHT="600" PHYSICAL_IMG_NR="1">
      <PrintSpace HPOS="0" VPOS="0" WIDTH="400" HEIGHT="600">
        <ComposedBlock ID="cb_container" TYPE="MainZone">
          <TextBlock ID="tb_nested" HPOS="10" VPOS="10" WIDTH="180" HEIGHT="40">
            <TextLine><String CONTENT="Nested line"/></TextLine>
          </TextBlock>
          <Illustration ID="ill_nested" HPOS="10" VPOS="60" WIDTH="120" HEIGHT="80"/>
        </ComposedBlock>
        <ComposedBlock ID="cb_leaf" TYPE="heading" HPOS="10" VPOS="150" WIDTH="180" HEIGHT="25">
          <TextLine><String CONTENT="Standalone heading"/></TextLine>
        </ComposedBlock>
        <GraphicalElement ID="ge1" HPOS="10" VPOS="190" WIDTH="300" HEIGHT="10"/>
      </PrintSpace>
    </Page>
  </Layout>
</alto>"""
    from app.services import labeling

    schema = labeling.default_schema()
    parsed = xml_import.parse_xml_document(alto_xml, "nested.xml", schema.labels)
    assert len(parsed) == 1
    blocks = parsed[0].blocks
    assert [b.label for b in blocks] == ["Text", "Picture", "Title", "Picture"]
    assert [b.content for b in blocks] == ["Nested line", "", "Standalone heading", ""]
    assert [b.order_idx for b in blocks] == [0, 1, 2, 3]


# --- Round-trip with export_formats.py (PAGE & ALTO) ---------------------------


def _get_page_state(client: TestClient, page_id: int) -> dict:
    with connect() as conn:
        row = conn.execute("SELECT * FROM pages WHERE id=?", (page_id,)).fetchone()
    assert row is not None
    return dict(row)


def test_roundtrip_tabularium_page_and_alto_exports(client: TestClient):
    pid, pages = _create_project_with_pages(client, ["1952_01_p001.png", "1952_01_p002.png"])
    p1, p2 = pages[0], pages[1]

    # Add blocks to both pages so export_formats writes them
    r1 = client.put(
        f"/api/pages/{p1['id']}/annotations",
        json={
            "items": [
                {
                    "label": "Title",
                    "kind": "rect",
                    "points": [[10, 20], [200, 60]],
                    "content": "Header One",
                    "order_idx": 0,
                },
                {
                    "label": "Text",
                    "kind": "rect",
                    "points": [[10, 80], [300, 200]],
                    "content": "Body paragraph",
                    "order_idx": 1,
                },
            ],
            "expected_revision": p1["annotation_revision"],
        },
    )
    assert r1.status_code == 200, r1.text
    r2 = client.put(
        f"/api/pages/{p2['id']}/annotations",
        json={
            "items": [
                {
                    "label": "Table",
                    "kind": "rect",
                    "points": [[20, 30], [350, 400]],
                    "content": "Col1 Col2",
                    "order_idx": 0,
                },
            ],
            "expected_revision": p2["annotation_revision"],
        },
    )
    assert r2.status_code == 200, r2.text

    exported = export_formats.export_formats(pid, formats=("page", "alto"))
    page_dir = Path(exported["formats"]["page"])
    alto_path = Path(exported["formats"]["alto"])

    # Clear blocks on both pages, then import PAGE XML ZIP back
    for page in (p1, p2):
        rev = _get_page_state(client, page["id"])["annotation_revision"]
        r_clr = client.put(
            f"/api/pages/{page['id']}/annotations", json={"items": [], "expected_revision": rev}
        )
        assert r_clr.status_code == 200, r_clr.text

    page_zip = _make_zip({f.name: f.read_bytes() for f in sorted(page_dir.glob("*.xml"))})
    prev = client.post(
        f"/api/projects/{pid}/import-annotations/preview",
        files=[("files", ("page_export.zip", page_zip, "application/zip"))],
    )
    assert prev.status_code == 200, prev.text
    pdata = prev.json()
    assert pdata["matched_count"] == 2
    assert pdata["unmatched_count"] == 0
    assert pdata["total_blocks"] == 3

    commit = client.post(
        f"/api/projects/{pid}/import-annotations",
        files=[("files", ("page_export.zip", page_zip, "application/zip"))],
        data={"mode": "replace"},
    )
    assert commit.status_code == 200, commit.text
    cdata = commit.json()
    assert cdata["pages_updated"] == 2
    assert cdata["blocks_imported"] == 3

    p1_blocks = client.get(f"/api/pages/{p1['id']}/annotations").json()["items"]
    assert len(p1_blocks) == 2
    assert p1_blocks[0]["label"] == "Title"
    assert p1_blocks[0]["content"] == "Header One"
    assert p1_blocks[0]["prefill_source"] == "xml_import"
    assert p1_blocks[0]["confirmed"] is False

    # Now test round-trip of multi-page ALTO XML exported by Tabularium
    alto_bytes = alto_path.read_bytes()
    prev_alto = client.post(
        f"/api/projects/{pid}/import-annotations/preview",
        files=[("files", ("annotations.alto.xml", alto_bytes, "application/xml"))],
    )
    assert prev_alto.status_code == 200, prev_alto.text
    adata = prev_alto.json()
    assert adata["matched_count"] == 2
    assert adata["total_blocks"] == 3

    commit_alto = client.post(
        f"/api/projects/{pid}/import-annotations",
        files=[("files", ("annotations.alto.xml", alto_bytes, "application/xml"))],
        data={"mode": "replace"},
    )
    assert commit_alto.status_code == 200, commit_alto.text
    assert commit_alto.json()["pages_updated"] == 2
    assert commit_alto.json()["blocks_imported"] == 3


# --- Conflict modes: merge, replace_drafts, replace ----------------------------


def test_conflict_modes_preserve_or_replace_and_revert_approved(client: TestClient):
    pid, pages = _create_project_with_pages(client, ["folio_001.png"])
    page_id = pages[0]["id"]

    # Seed one human-confirmed block and one unconfirmed prefill draft block
    with connect() as conn:
        conn.execute(
            "INSERT INTO blocks (page_id, label, kind, points, content, order_idx, prefill_source, confirmed, edited) "
            "VALUES (?, 'Title', 'rect', '[[1,1],[50,20]]', 'Verified title', 0, NULL, 1, 0)",
            (page_id,),
        )
        conn.execute(
            "INSERT INTO blocks (page_id, label, kind, points, content, order_idx, prefill_source, confirmed, edited) "
            "VALUES (?, 'Text', 'rect', '[[1,30],[50,60]]', 'Old draft', 1, 'ocr', 0, 0)",
            (page_id,),
        )
        conn.execute("UPDATE pages SET status='approved' WHERE id=?", (page_id,))

    xml_payload = b"""<?xml version="1.0" encoding="UTF-8"?>
<PcGts xmlns="http://schema.primaresearch.org/PAGE/gts/pagecontent/2019-07-15">
  <Page imageFilename="folio_001.png" imageWidth="400" imageHeight="600">
    <TextRegion id="r1" type="paragraph">
      <Coords points="10,100 200,100 200,150 10,150"/>
      <TextEquiv><Unicode>Imported draft</Unicode></TextEquiv>
    </TextRegion>
  </Page>
</PcGts>"""

    # 1. merge: keeps both existing blocks and appends imported block
    rev_before = _get_page_state(client, page_id)["annotation_revision"]
    r_merge = client.post(
        f"/api/projects/{pid}/import-annotations",
        files=[("files", ("folio_001.xml", xml_payload, "application/xml"))],
        data={"mode": "merge"},
    )
    assert r_merge.status_code == 200, r_merge.text
    assert r_merge.json()["blocks_removed"] == 0
    assert r_merge.json()["blocks_imported"] == 1
    blocks_after_merge = client.get(f"/api/pages/{page_id}/annotations").json()["items"]
    assert len(blocks_after_merge) == 3
    rev_after_merge = _get_page_state(client, page_id)["annotation_revision"]
    assert rev_after_merge == rev_before + 1

    # 2. replace_drafts: replaces the 2 unconfirmed draft blocks, preserves the human verified block
    r_drafts = client.post(
        f"/api/projects/{pid}/import-annotations",
        files=[("files", ("folio_001.xml", xml_payload, "application/xml"))],
        data={"mode": "replace_drafts"},
    )
    assert r_drafts.status_code == 200, r_drafts.text
    assert r_drafts.json()["blocks_removed"] == 2
    assert r_drafts.json()["blocks_imported"] == 1
    blocks_after_drafts = client.get(f"/api/pages/{page_id}/annotations").json()["items"]
    assert [b["content"] for b in blocks_after_drafts] == ["Verified title", "Imported draft"]

    # 3. replace: wipes all blocks, reverts approved page status to 'review', bumps revision
    rev_before_replace = _get_page_state(client, page_id)["annotation_revision"]
    r_replace = client.post(
        f"/api/projects/{pid}/import-annotations",
        files=[("files", ("folio_001.xml", xml_payload, "application/xml"))],
        data={"mode": "replace"},
    )
    assert r_replace.status_code == 200, r_replace.text
    assert r_replace.json()["blocks_removed"] == 2
    assert r_replace.json()["blocks_imported"] == 1
    page_after = _get_page_state(client, page_id)
    assert page_after["status"] == "review"
    assert page_after["annotation_revision"] == rev_before_replace + 1
    blocks_after_replace = client.get(f"/api/pages/{page_id}/annotations").json()["items"]
    assert [b["content"] for b in blocks_after_replace] == ["Imported draft"]


# --- Mixed ZIP: matched, unmatched, malformed, unsafe paths --------------------


def test_zip_mixed_valid_unmatched_malformed_and_unsafe_entries(client: TestClient):
    pid, _ = _create_project_with_pages(client, ["1952_01_p001.png"])
    valid_xml = b"""<?xml version="1.0" encoding="UTF-8"?>
<PcGts xmlns="http://schema.primaresearch.org/PAGE/gts/pagecontent/2019-07-15">
  <Page imageFilename="1952_01_p001.png" imageWidth="400" imageHeight="600">
    <TextRegion id="r1"><Coords points="0,0 100,0 100,50 0,50"/><TextEquiv><Unicode>Valid</Unicode></TextEquiv></TextRegion>
  </Page>
</PcGts>"""
    unmatched_xml = b"""<?xml version="1.0" encoding="UTF-8"?>
<PcGts xmlns="http://schema.primaresearch.org/PAGE/gts/pagecontent/2019-07-15">
  <Page imageFilename="missing_page.png" imageWidth="400" imageHeight="600">
    <TextRegion id="r1"><Coords points="0,0 100,0 100,50 0,50"/></TextRegion>
  </Page>
</PcGts>"""
    malformed_xml = b"<PcGts><Page><broken"
    xxe_xml = (
        b"""<?xml version="1.0"?><!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><PcGts/>"""
    )

    archive = _make_zip(
        {
            "1952_01_p001.xml": valid_xml,
            "notes_extra.xml": unmatched_xml,
            "broken.xml": malformed_xml,
            "xxe.xml": xxe_xml,
            "../evil.xml": valid_xml,
            "readme.txt": b"ignored",
        },
        links={"link.xml": "/etc/passwd"},
    )

    r = client.post(
        f"/api/projects/{pid}/import-annotations/preview",
        files=[("files", ("mixed.zip", archive, "application/zip"))],
        headers={"Accept-Language": "en"},
    )
    assert r.status_code == 200, r.text
    data = r.json()
    assert data["matched_count"] == 1
    assert data["unmatched_count"] == 1
    assert data["invalid_count"] == 4  # broken.xml, xxe.xml, ../evil.xml, link.xml

    # Committing imports the valid page without crashing on the invalid/unmatched ones
    r_commit = client.post(
        f"/api/projects/{pid}/import-annotations",
        files=[("files", ("mixed.zip", archive, "application/zip"))],
        data={"mode": "replace_drafts"},
    )
    assert r_commit.status_code == 200, r_commit.text
    assert r_commit.json()["pages_updated"] == 1
    assert r_commit.json()["blocks_imported"] == 1


def test_preview_reports_unsupported_format_no_pages_and_invalid_zip(client: TestClient):
    pid, _ = _create_project_with_pages(client, ["p1.png"])
    unsupported_xml = b'<?xml version="1.0" encoding="UTF-8"?><document><body/></document>'
    empty_alto_xml = (
        b'<?xml version="1.0" encoding="UTF-8"?>'
        b'<alto xmlns="http://www.loc.gov/standards/alto/ns-v4#"><Layout/></alto>'
    )
    corrupt_zip = b"not-a-valid-zip-archive"

    r = client.post(
        f"/api/projects/{pid}/import-annotations/preview",
        files=[
            ("files", ("unsupported.xml", unsupported_xml, "application/xml")),
            ("files", ("empty.xml", empty_alto_xml, "application/xml")),
            ("files", ("broken.zip", corrupt_zip, "application/zip")),
        ],
        headers={"Accept-Language": "en"},
    )
    assert r.status_code == 200, r.text
    data = r.json()
    assert data["matched_count"] == 0
    assert data["invalid_count"] == 3

    by_name = {item["file_name"]: item for item in data["items"]}
    expected_keys = {
        "file_name",
        "format",
        "format_short",
        "page_id",
        "page_rel_path",
        "blocks_count",
        "existing_blocks",
        "existing_drafts",
        "existing_human_blocks",
        "page_status",
        "fallback_labels",
        "status",
        "reason_code",
        "reason",
    }
    for name in ("unsupported.xml", "empty.xml", "broken.zip"):
        assert set(by_name[name].keys()) == expected_keys
        assert by_name[name]["reason"]

    assert by_name["unsupported.xml"]["status"] == "invalid"
    assert by_name["unsupported.xml"]["reason_code"] == "xml_unsupported_format"
    assert by_name["empty.xml"]["status"] == "invalid"
    assert by_name["empty.xml"]["reason_code"] == "xml_no_pages"
    assert by_name["broken.zip"]["status"] == "skipped"
    assert by_name["broken.zip"]["reason_code"] == "zip_invalid"


def test_zip_enforces_entry_limit(client: TestClient, monkeypatch):
    pid, _ = _create_project_with_pages(client, ["p1.png"])
    monkeypatch.setattr(config, "ZIP_MAX_ENTRIES", 2)
    archive = _make_zip({"a.xml": b"<PcGts/>", "b.xml": b"<PcGts/>", "c.xml": b"<PcGts/>"})
    r = client.post(
        f"/api/projects/{pid}/import-annotations/preview",
        files=[("files", ("too_many.zip", archive, "application/zip"))],
    )
    assert r.status_code == 413


# --- Sidecar XML during local archive scan -------------------------------------


def test_local_archive_scan_imports_sidecar_xml(client: TestClient, tmp_path: Path):
    archive_dir = tmp_path / "archive"
    archive_dir.mkdir()
    (archive_dir / "folio_001.png").write_bytes(_png_bytes())
    (archive_dir / "folio_001.xml").write_bytes(
        b"""<?xml version="1.0" encoding="UTF-8"?>
<PcGts xmlns="http://schema.primaresearch.org/PAGE/gts/pagecontent/2019-07-15">
  <Page imageFilename="folio_001.png" imageWidth="400" imageHeight="600">
    <TextRegion id="r1" type="heading">
      <Coords points="10,10 200,10 200,50 10,50"/>
      <TextEquiv><Unicode>Sidecar Title</Unicode></TextEquiv>
    </TextRegion>
  </Page>
</PcGts>"""
    )

    pid = client.post(
        "/api/projects", json={"name": f"sidecar-{time.time_ns()}", "archive_dir": str(archive_dir)}
    ).json()["id"]

    report = scanmod.run_scan(pid, archive_dir, lang="en")
    assert report.registered == 1
    assert not report.errors

    pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
    assert len(pages) == 1
    blocks = client.get(f"/api/pages/{pages[0]['id']}/annotations").json()["items"]
    assert len(blocks) == 1
    assert blocks[0]["label"] == "Title"
    assert blocks[0]["content"] == "Sidecar Title"
    assert blocks[0]["prefill_source"] == "xml_import"
    assert blocks[0]["confirmed"] is False

    # Rescanning does not duplicate or overwrite blocks
    report2 = scanmod.run_scan(pid, archive_dir, lang="en")
    assert report2.registered == 0
    assert report2.duplicates == 1
    blocks_after = client.get(f"/api/pages/{pages[0]['id']}/annotations").json()["items"]
    assert len(blocks_after) == 1
