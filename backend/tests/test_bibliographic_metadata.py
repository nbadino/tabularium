"""Tests for project bibliographic metadata API, IIIF/METS import extraction, and TEI/METS export."""

from __future__ import annotations

import io
import zipfile
from xml.etree import ElementTree as ET

import httpx
import pytest
from app import config, db
from app.domain import iiif
from app.main import app
from app.services import auth as authsvc
from app.services import export_formats, iiif_import, xml_import, zip_import
from app.services import users as usersvc
from app.services.export_formats import DC_NS, METS_NS, TEI_NS
from fastapi.testclient import TestClient
from PIL import Image


def _isolated_client(monkeypatch, tmp_path) -> TestClient:
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "tabularium.db")
    monkeypatch.setattr(config, "DATA_DIR", tmp_path / "data")
    config.DATA_DIR.mkdir(parents=True, exist_ok=True)
    db.init_db()
    return TestClient(app)


def _jpeg_bytes() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (120, 80), (220, 210, 195)).save(buf, "JPEG")
    return buf.getvalue()


def _png_bytes() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (120, 80), (220, 210, 195)).save(buf, "PNG")
    return buf.getvalue()


def test_metadata_get_put_persists_in_settings_json(monkeypatch, tmp_path):
    client = _isolated_client(monkeypatch, tmp_path)
    created = client.post("/api/projects", json={"name": "Aden Trade Sample"})
    assert created.status_code == 201
    pid = created.json()["id"]

    initial = client.get(f"/api/projects/{pid}/metadata")
    assert initial.status_code == 200
    assert initial.json()["author"] == ""
    assert initial.json()["custom"] == []

    payload = {
        "author": "Government of Bombay, Political Department",
        "date": "1908–1913",
        "language": "English (en)",
        "script": "Latin — Printed",
        "read_direction": "ltr",
        "repository": "British Library, India Office Records",
        "shelfmark": "IOR/V/17/214",
        "rights": "Public Domain Mark 1.0",
        "attribution": "British Library",
        "description": "Annual trade returns for the Port of Aden.",
        "custom": [
            {"key": "Series", "value": "Trade and Navigation Returns of Aden"},
            {"key": "IIIF Manifest", "value": "Imported from Gallica"},
            {"key": "   ", "value": "ignored empty key"},
        ],
    }
    saved = client.put(f"/api/projects/{pid}/metadata", json=payload)
    assert saved.status_code == 200
    body = saved.json()
    assert body["author"] == "Government of Bombay, Political Department"
    assert body["read_direction"] == "ltr"
    assert body["custom"] == [
        {"key": "Series", "value": "Trade and Navigation Returns of Aden"},
        {"key": "IIIF Manifest", "value": "Imported from Gallica"},
    ]

    reloaded = client.get(f"/api/projects/{pid}/metadata")
    assert reloaded.status_code == 200
    assert reloaded.json() == body

    # Stored inside projects.settings_json without schema changes.
    project = client.get(f"/api/projects/{pid}").json()
    assert project["settings_json"]["bibliographic_metadata"]["shelfmark"] == "IOR/V/17/214"


def test_metadata_permissions_viewer_read_only_and_non_member_404(monkeypatch, tmp_path):
    client = _isolated_client(monkeypatch, tmp_path)
    monkeypatch.setattr(config, "AUTH_MODE", "on")

    with db.connect() as conn:
        admin = usersvc.create_user(conn, "admin_meta", "password1234", role="admin")
        viewer = usersvc.create_user(conn, "viewer_meta", "password1234", role="viewer")
        outsider = usersvc.create_user(conn, "outsider_meta", "password1234", role="editor")

    admin_token = authsvc.create_session(admin["id"])[0]
    viewer_token = authsvc.create_session(viewer["id"])[0]
    outsider_token = authsvc.create_session(outsider["id"])[0]

    client.cookies[config.SESSION_COOKIE] = admin_token
    pid = client.post("/api/projects", json={"name": "Cataloged Ledger"}).json()["id"]
    res = client.put(
        f"/api/projects/{pid}/metadata",
        json={"author": "Archivist A", "shelfmark": "MS-42"},
    )
    assert res.status_code == 200

    # Add viewer to the project.
    member_res = client.put(
        f"/api/projects/{pid}/members/{viewer['id']}",
        json={"role": "viewer"},
    )
    assert member_res.status_code == 200

    # Viewer can read but cannot write.
    client.cookies[config.SESSION_COOKIE] = viewer_token
    viewer_get = client.get(f"/api/projects/{pid}/metadata")
    assert viewer_get.status_code == 200
    assert viewer_get.json()["author"] == "Archivist A"
    viewer_put = client.put(
        f"/api/projects/{pid}/metadata",
        json={"author": "Unauthorized edit"},
    )
    assert viewer_put.status_code == 403

    # Outsider receives 404 (not 403).
    client.cookies[config.SESSION_COOKIE] = outsider_token
    assert client.get(f"/api/projects/{pid}/metadata").status_code == 404
    assert client.put(f"/api/projects/{pid}/metadata", json={"author": "X"}).status_code == 404


def test_iiif_parse_extracts_v2_and_v3_metadata():
    v2 = {
        "@context": "http://iiif.io/api/presentation/2/context.json",
        "@id": "https://library.example.org/manifest.json",
        "@type": "sc:Manifest",
        "label": "Shipping Register",
        "license": "https://creativecommons.org/publicdomain/mark/1.0/",
        "attribution": "<b>BnF</b> Gallica",
        "metadata": [
            {"label": "Creator", "value": "Port Authority"},
            {"label": "Date", "value": ["1908", "1913"]},
            {"label": "Series", "value": "<i>Maritime</i> Returns"},
        ],
        "sequences": [
            {
                "canvases": [
                    {
                        "@id": "https://library.example.org/canvas/1",
                        "@type": "sc:Canvas",
                        "label": "f. 1r",
                        "images": [
                            {
                                "@type": "oa:Annotation",
                                "resource": {
                                    "@id": "https://library.example.org/img/1.jpg",
                                    "@type": "dctypes:Image",
                                },
                            }
                        ],
                    }
                ]
            }
        ],
    }
    parsed_v2 = iiif.parse(v2, "https://library.example.org/manifest.json")
    assert parsed_v2.metadata == (
        ("Creator", "Port Authority"),
        ("Date", "1908; 1913"),
        ("Series", "Maritime Returns"),
    )

    v3 = {
        "@context": "http://iiif.io/api/presentation/3/context.json",
        "id": "https://library.example.org/v3/manifest.json",
        "type": "Manifest",
        "label": {"en": ["Aden Ledger"]},
        "metadata": [
            {"label": {"en": ["Author"]}, "value": {"en": ["Government of Bombay"]}},
            {"label": {"en": ["Shelfmark"]}, "value": {"none": ["IOR/V/17/214"]}},
            {"label": {"fr": ["Collection"]}, "value": {"fr": ["India Office", "Trade"]}},
        ],
        "items": [
            {
                "id": "https://library.example.org/v3/canvas/1",
                "type": "Canvas",
                "label": {"none": ["p. 1"]},
                "items": [
                    {
                        "type": "AnnotationPage",
                        "items": [
                            {
                                "type": "Annotation",
                                "body": {
                                    "id": "https://library.example.org/v3/img/1.jpg",
                                    "type": "Image",
                                },
                            }
                        ],
                    }
                ],
            }
        ],
    }
    parsed_v3 = iiif.parse(v3, "https://library.example.org/v3/manifest.json")
    assert parsed_v3.metadata == (
        ("Author", "Government of Bombay"),
        ("Shelfmark", "IOR/V/17/214"),
        ("Collection", "India Office; Trade"),
    )


def test_iiif_import_populates_empty_fields_without_overwriting_user_edits(monkeypatch, tmp_path):
    client = _isolated_client(monkeypatch, tmp_path)
    pid = client.post("/api/projects", json={"name": "IIIF Project"}).json()["id"]

    # User pre-populates Author and one custom entry.
    client.put(
        f"/api/projects/{pid}/metadata",
        json={
            "author": "User Edited Author",
            "custom": [{"key": "Series", "value": "Trade Returns"}],
        },
    )

    img_bytes = _jpeg_bytes()
    transport = httpx.MockTransport(
        lambda req: httpx.Response(200, content=img_bytes, headers={"content-type": "image/jpeg"})
    )
    monkeypatch.setattr(iiif_import, "_client", lambda: httpx.Client(transport=transport))

    manifest = iiif.Manifest(
        id="https://library.example.org/m",
        label="Aden Trade",
        rights="https://creativecommons.org/publicdomain/mark/1.0/",
        attribution="British Library",
        canvases=(
            iiif.Canvas(
                id="https://library.example.org/c/1",
                label="p. 1",
                images=("https://library.example.org/img/1.jpg",),
                width=120,
            ),
        ),
        metadata=(
            ("Author", "Manifest Author Should Not Overwrite"),
            ("Date", "1908–1913"),
            ("Language", "English (en)"),
            ("Repository", "British Library, India Office Records"),
            ("Shelfmark", "IOR/V/17/214"),
            ("Series", "Trade Returns"),  # duplicate of existing custom pair
            ("IIIF Manifest", "Imported from Gallica"),
        ),
    )

    iiif_import.run_import(pid, manifest)

    meta = client.get(f"/api/projects/{pid}/metadata").json()
    assert meta["author"] == "User Edited Author"
    assert meta["date"] == "1908–1913"
    assert meta["language"] == "English (en)"
    assert meta["repository"] == "British Library, India Office Records"
    assert meta["shelfmark"] == "IOR/V/17/214"
    assert meta["rights"] == "https://creativecommons.org/publicdomain/mark/1.0/"
    assert meta["attribution"] == "British Library"
    assert meta["custom"] == [
        {"key": "Series", "value": "Trade Returns"},
        {"key": "IIIF Manifest", "value": "Imported from Gallica"},
    ]


def test_mets_dmdsec_parse_and_zip_import_populates_empty_fields(monkeypatch, tmp_path):
    client = _isolated_client(monkeypatch, tmp_path)
    pid = client.post("/api/projects", json={"name": "METS Import Project"}).json()["id"]

    # Pre-set shelfmark so we verify it is NOT overwritten.
    client.put(f"/api/projects/{pid}/metadata", json={"shelfmark": "LOCAL-001"})

    mets_xml = f"""<?xml version="1.0" encoding="UTF-8"?>
    <mets xmlns="{METS_NS}" xmlns:xlink="http://www.w3.org/1999/xlink">
      <metsHdr CREATEDATE="2026-01-01T00:00:00Z"/>
      <dmdSec ID="dmd_1">
        <mdWrap MDTYPE="DC">
          <xmlData xmlns:dc="{DC_NS}">
            <dc:title>Ignored Title</dc:title>
            <dc:creator>Archival Author</dc:creator>
            <dc:date>1895</dc:date>
            <dc:language>it</dc:language>
            <dc:source>Archivio di Stato di Genova</dc:source>
            <dc:identifier>SHOULD-NOT-OVERWRITE</dc:identifier>
            <dc:rights>CC0 1.0</dc:rights>
            <dc:format>script: Latin — Handwritten</dc:format>
            <dc:format>read_direction: ltr</dc:format>
            <dc:relation>Provenance: Fondo Notarile</dc:relation>
          </xmlData>
        </mdWrap>
      </dmdSec>
      <fileSec>
        <fileGrp ID="image" USE="IMAGE">
          <file ID="img_1" MIMETYPE="image/png">
            <FLocat LOCTYPE="OTHER" xlink:href="page_1.png"/>
          </file>
        </fileGrp>
      </fileSec>
      <structMap TYPE="physical">
        <div TYPE="document">
          <div TYPE="page" ORDER="1">
            <fptr FILEID="img_1"/>
          </div>
        </div>
      </structMap>
    </mets>""".encode()

    parsed = xml_import.parse_mets_manifest(mets_xml)
    assert parsed.metadata_fields["author"] == "Archival Author"
    assert parsed.metadata_fields["repository"] == "Archivio di Stato di Genova"
    assert parsed.metadata_fields["script"] == "Latin — Handwritten"
    assert parsed.metadata_fields["read_direction"] == "ltr"
    assert ("Provenance", "Fondo Notarile") in parsed.metadata_custom

    zip_buf = io.BytesIO()
    with zipfile.ZipFile(zip_buf, "w") as zf:
        zf.writestr("METS.xml", mets_xml)
        zf.writestr("page_1.png", _png_bytes())

    zip_bytes = zip_buf.getvalue()
    upload_id = zip_import.start_upload(pid, "archive.zip", len(zip_bytes))["upload_id"]
    zip_import.append_chunk(pid, upload_id, 0, zip_bytes)
    zip_import.run_import(pid, upload_id, layout="flat", collection_id=None)

    meta = client.get(f"/api/projects/{pid}/metadata").json()
    assert meta["author"] == "Archival Author"
    assert meta["date"] == "1895"
    assert meta["language"] == "it"
    assert meta["repository"] == "Archivio di Stato di Genova"
    assert meta["shelfmark"] == "LOCAL-001"
    assert meta["rights"] == "CC0 1.0"
    assert meta["script"] == "Latin — Handwritten"
    assert meta["read_direction"] == "ltr"
    assert meta["custom"] == [{"key": "Provenance", "value": "Fondo Notarile"}]


def test_tei_and_mets_export_headers_and_empty_fallbacks():
    items = [
        {
            "page": {
                "id": 1,
                "width": 1000,
                "height": 1400,
                "rel_path": "p1.png",
                "abs_path": "/tmp/p1.png",
            },
            "blocks": [
                {
                    "id": 1,
                    "label": "Text",
                    "order_idx": 1,
                    "points": "[[10,10],[100,50]]",
                    "content": "Hello archive",
                }
            ],
            "tables": {},
            "tags": {},
        }
    ]
    entries = [{"order": 1, "label": "p1.png", "xml_href": "page_1.xml"}]

    # Empty metadata preserves backward-compatible TEI fallback and omits METS dmdSec.
    tei_empty = ET.fromstring(export_formats.build_tei_xml(items, title="Empty Project"))
    ns_tei = {"t": TEI_NS}
    assert tei_empty.findtext(
        "t:teiHeader/t:fileDesc/t:publicationStmt/t:p", namespaces=ns_tei
    ) == ("Exported from Tabularium")
    assert tei_empty.findtext("t:teiHeader/t:fileDesc/t:sourceDesc/t:p", namespaces=ns_tei) == (
        "Empty Project"
    )
    assert tei_empty.find("t:teiHeader/t:profileDesc", ns_tei) is None

    mets_empty = ET.fromstring(export_formats.build_mets_xml(entries, title="Empty Project"))
    ns_mets = {"m": METS_NS, "dc": DC_NS}
    assert mets_empty.find("m:dmdSec", ns_mets) is None

    # Without an attribution, <publisher> still comes first: TEI requires it before <date>.
    tei_date = ET.fromstring(
        export_formats.build_tei_xml(items, title="Dated", metadata={"date": "1908"})
    )
    pub_stmt = tei_date.find("t:teiHeader/t:fileDesc/t:publicationStmt", ns_tei)
    assert pub_stmt is not None
    assert [(el.tag.split("}")[1], el.text) for el in pub_stmt] == [
        ("publisher", "Tabularium"),
        ("date", "1908"),
    ]

    # Populated metadata with XML special characters and control chars.
    meta = {
        "author": "Bombay & Aden <Dept>\x07",
        "date": "1908–1913",
        "language": "English (en)",
        "script": "Latin — Printed",
        "read_direction": "ltr",
        "repository": "British Library & IOR",
        "shelfmark": "IOR/V/17/214",
        "rights": "Public Domain Mark 1.0",
        "attribution": "British Library",
        "description": "Returns <1908>",
        "custom": [{"key": "Series", "value": "Trade & Navigation"}],
    }

    tei_root = ET.fromstring(export_formats.build_tei_xml(items, title="Aden Trade", metadata=meta))
    assert (
        tei_root.findtext("t:teiHeader/t:fileDesc/t:titleStmt/t:author", namespaces=ns_tei)
        == "Bombay & Aden <Dept>"
    )
    assert (
        tei_root.findtext("t:teiHeader/t:fileDesc/t:publicationStmt/t:publisher", namespaces=ns_tei)
        == "British Library"
    )
    assert (
        tei_root.findtext(
            "t:teiHeader/t:fileDesc/t:publicationStmt/t:availability/t:p", namespaces=ns_tei
        )
        == "Public Domain Mark 1.0"
    )
    assert (
        tei_root.findtext(
            "t:teiHeader/t:fileDesc/t:sourceDesc/t:msDesc/t:msIdentifier/t:repository",
            namespaces=ns_tei,
        )
        == "British Library & IOR"
    )
    assert (
        tei_root.findtext(
            "t:teiHeader/t:fileDesc/t:sourceDesc/t:msDesc/t:msIdentifier/t:idno",
            namespaces=ns_tei,
        )
        == "IOR/V/17/214"
    )
    script_note = tei_root.find(
        "t:teiHeader/t:fileDesc/t:sourceDesc/t:msDesc/t:physDesc/t:scriptDesc/t:scriptNote",
        ns_tei,
    )
    assert script_note is not None
    assert script_note.text == "Latin — Printed"
    assert script_note.get("rend") == "ltr"
    lang_el = tei_root.find("t:teiHeader/t:profileDesc/t:langUsage/t:language", ns_tei)
    assert lang_el is not None
    assert lang_el.get("ident") == "en"
    assert lang_el.text == "English (en)"
    note_el = tei_root.find("t:teiHeader/t:fileDesc/t:notesStmt/t:note", ns_tei)
    assert note_el is not None
    assert note_el.get("n") == "Series"
    assert note_el.text == "Trade & Navigation"

    mets_root = ET.fromstring(
        export_formats.build_mets_xml(entries, title="Aden Trade", metadata=meta)
    )
    child_tags = [child.tag.split("}")[-1] for child in list(mets_root)]
    assert child_tags.index("dmdSec") < child_tags.index("fileSec")
    dmd = mets_root.find("m:dmdSec[@ID='dmd_1']/m:mdWrap[@MDTYPE='DC']/m:xmlData", ns_mets)
    assert dmd is not None
    assert dmd.findtext("dc:creator", namespaces=ns_mets) == "Bombay & Aden <Dept>"
    assert dmd.findtext("dc:source", namespaces=ns_mets) == "British Library & IOR"
    assert dmd.findtext("dc:identifier", namespaces=ns_mets) == "IOR/V/17/214"
    assert dmd.findtext("dc:rights", namespaces=ns_mets) == "Public Domain Mark 1.0"
    assert dmd.findtext("dc:relation", namespaces=ns_mets) == "Series: Trade & Navigation"


@pytest.mark.parametrize("fmt", ["page_zip", "alto_zip", "tei_xml"])
def test_project_export_endpoint_includes_saved_bibliographic_metadata(monkeypatch, tmp_path, fmt):
    client = _isolated_client(monkeypatch, tmp_path)
    pid = client.post("/api/projects", json={"name": "Exported Corpus"}).json()["id"]
    img_path = tmp_path / "p1.png"
    img_path.write_bytes(_png_bytes())
    with img_path.open("rb") as fh:
        up = client.post(
            f"/api/projects/{pid}/import-upload",
            files=[("files", ("p1.png", fh, "image/png"))],
        )
    assert up.status_code == 200
    page_id = client.get(f"/api/projects/{pid}/pages").json()["items"][0]["id"]
    ann = client.put(
        f"/api/pages/{page_id}/annotations",
        json={
            "items": [
                {
                    "label": "Text",
                    "order_idx": 1,
                    "points": [[10, 10], [100, 50]],
                    "content": "Exported line",
                }
            ]
        },
    )
    assert ann.status_code == 200

    client.put(
        f"/api/projects/{pid}/metadata",
        json={
            "author": "Cataloged Author",
            "language": "French (fr)",
            "repository": "BnF",
            "shelfmark": "MS Fr. 123",
            "rights": "Public Domain",
        },
    )

    resp = client.get(f"/api/projects/{pid}/export?format={fmt}")
    assert resp.status_code == 200

    if fmt == "tei_xml":
        root = ET.fromstring(resp.content)
        ns = {"t": TEI_NS}
        assert (
            root.findtext("t:teiHeader/t:fileDesc/t:titleStmt/t:author", namespaces=ns)
            == "Cataloged Author"
        )
    else:
        with zipfile.ZipFile(io.BytesIO(resp.content)) as zf:
            mets_root = ET.fromstring(zf.read("METS.xml"))
        ns = {"m": METS_NS, "dc": DC_NS}
        assert (
            mets_root.findtext(
                "m:dmdSec[@ID='dmd_1']/m:mdWrap[@MDTYPE='DC']/m:xmlData/dc:creator",
                namespaces=ns,
            )
            == "Cataloged Author"
        )
