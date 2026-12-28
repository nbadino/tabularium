"""ZIP import (docs/COLLECTIONS.md): chunked upload, safe extraction, layout.

The archive is inspected before anything is extracted. Unsafe entries (paths out
of the folder, links, encrypted or nested archives, non-images) are skipped and
reported; an archive over a global limit is refused whole.
"""

from __future__ import annotations

import io
import itertools
import stat
import time
import zipfile

import pytest
from app import config
from app.db import init_db
from app.main import app
from app.services import zip_import
from fastapi.testclient import TestClient
from PIL import Image

_PNG_SERIAL = itertools.count()


def _png(color: str = "white") -> bytes:
    """A small PNG, different on every call: identical files would be one page."""
    buf = io.BytesIO()
    image = Image.new("RGB", (30, 40), color)
    n = next(_PNG_SERIAL)
    image.putpixel((0, 0), (n % 256, (n // 256) % 256, 7))
    image.save(buf, format="PNG")
    return buf.getvalue()


def _pdf(pages: int = 2) -> bytes:
    buf = io.BytesIO()
    imgs = [Image.new("RGB", (60, 80), "white") for _ in range(pages)]
    imgs[0].save(buf, format="PDF", save_all=True, append_images=imgs[1:])
    return buf.getvalue()


def _zip(entries: dict[str, bytes], *, links: dict[str, str] | None = None) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            zf.writestr(name, data)
        for name, target in (links or {}).items():
            info = zipfile.ZipInfo(name)
            info.external_attr = (stat.S_IFLNK | 0o777) << 16
            zf.writestr(info, target)
    return buf.getvalue()


@pytest.fixture()
def client():
    init_db()
    with TestClient(app) as c:
        yield c


def _project(client) -> int:
    return client.post("/api/projects", json={"name": f"zip {time.time_ns()}"}).json()["id"]


def _upload(
    client, pid: int, data: bytes, name: str = "archive.zip", chunk: int | None = None
) -> str:
    r = client.post(f"/api/projects/{pid}/zip-uploads", json={"filename": name, "size": len(data)})
    assert r.status_code == 201, r.text
    uid = r.json()["upload_id"]
    step = chunk or r.json()["chunk_size"]
    for offset in range(0, len(data), step):
        r = client.put(
            f"/api/projects/{pid}/zip-uploads/{uid}",
            params={"offset": offset},
            content=data[offset : offset + step],
            headers={"content-type": "application/octet-stream"},
        )
        assert r.status_code == 200, r.text
    return uid


def _import(client, pid: int, uid: str, **body) -> dict:
    r = client.post(f"/api/projects/{pid}/zip-uploads/{uid}/import", json=body)
    assert r.status_code == 200, r.text
    job_id = r.json()["job_id"]
    for _ in range(200):
        job = client.get(f"/api/projects/{pid}/zip-jobs/{job_id}").json()
        if job["status"] != "running":
            assert job["status"] == "done", job
            return job["report"]
        time.sleep(0.05)
    raise AssertionError("import did not finish")


# --- inspection: what the archive contains, before extracting ----------------
def test_loose_files_import_directly_without_a_question(client):
    pid = _project(client)
    uid = _upload(client, pid, _zip({"a.png": _png(), "b.jpg": _png()}))
    plan = client.post(f"/api/projects/{pid}/zip-uploads/{uid}/inspect").json()
    assert plan["needs_choice"] is False
    assert plan["files"] == 2 and plan["folders"] == []


def test_single_wrapping_folder_is_unwrapped_then_folders_ask(client):
    pid = _project(client)
    data = _zip(
        {
            "Lloyds/Registri/1890/p1.png": _png(),
            "Lloyds/Registri/p2.png": _png(),
            "Lloyds/Lettere/l1.png": _png(),
            "Lloyds/indice.png": _png(),
        }
    )
    uid = _upload(client, pid, data, chunk=1000)  # several chunks
    plan = client.post(f"/api/projects/{pid}/zip-uploads/{uid}/inspect").json()
    assert plan["root"] == "Lloyds"
    assert plan["needs_choice"] is True
    assert plan["folders"] == [{"name": "Lettere", "files": 1}, {"name": "Registri", "files": 2}]
    assert plan["loose_files"] == 1


def test_one_folder_only_needs_no_choice(client):
    pid = _project(client)
    uid = _upload(client, pid, _zip({"Registri/a.png": _png(), "Registri/sub/b.png": _png()}))
    plan = client.post(f"/api/projects/{pid}/zip-uploads/{uid}/inspect").json()
    # One folder with a subfolder: unwrapped to Registri, whose only folder is `sub`
    # next to a loose file: still no choice.
    assert plan["needs_choice"] is False


# --- safety --------------------------------------------------------------------
def test_unsafe_entries_are_skipped_and_reported(client):
    pid = _project(client)
    data = _zip(
        {
            "../evil.png": _png(),
            "/abs.png": _png(),
            "C:/win.png": _png(),
            "ok/../../up.png": _png(),
            "notes.txt": b"hello",
            "inner.zip": b"PK",
            "__MACOSX/._a.png": b"x",
            ".DS_Store": b"x",
            "good.png": _png(),
        },
        links={"link.png": "/etc/passwd"},
    )
    uid = _upload(client, pid, data)
    plan = client.post(f"/api/projects/{pid}/zip-uploads/{uid}/inspect").json()
    reasons = {item["name"]: item["reason"] for item in plan["skipped"]}
    assert reasons["../evil.png"] == "unsafe_path"
    assert reasons["/abs.png"] == "unsafe_path"
    assert reasons["C:/win.png"] == "unsafe_path"
    assert reasons["ok/../../up.png"] == "unsafe_path"
    assert reasons["link.png"] == "symlink"
    assert reasons["notes.txt"] == "not_image"
    assert reasons["inner.zip"] == "nested_archive"
    assert plan["ignored"] == 2
    assert plan["files"] == 1

    report = _import(client, pid, uid, layout="flat", collection_id=None)
    assert report["registered"] == 1
    assert report["skipped_total"] == 7
    root = config.DATA_DIR / str(pid)
    assert not any(p.name in {"evil.png", "up.png", "link.png"} for p in root.rglob("*"))
    assert not (config.DATA_DIR.parent / "evil.png").exists()


def test_bomb_ratio_and_size_limits(client, monkeypatch):
    pid = _project(client)
    bomb = b"\0" * (3 * 1024 * 1024)  # compresses far better than 100:1
    uid = _upload(client, pid, _zip({"bomb.png": bomb, "good.png": _png()}))
    plan = client.post(f"/api/projects/{pid}/zip-uploads/{uid}/inspect").json()
    assert {i["name"]: i["reason"] for i in plan["skipped"]}["bomb.png"] == "suspicious_ratio"

    monkeypatch.setattr(config, "ZIP_MAX_ENTRIES", 2)
    uid = _upload(client, pid, _zip({"a.png": _png(), "b.png": _png(), "c.png": _png()}))
    r = client.post(f"/api/projects/{pid}/zip-uploads/{uid}/inspect")
    assert r.status_code == 413

    monkeypatch.setattr(config, "ZIP_MAX_ARCHIVE_BYTES", 10)
    r = client.post(f"/api/projects/{pid}/zip-uploads", json={"filename": "x.zip", "size": 11})
    assert r.status_code == 413


def test_lying_header_is_stopped_while_streaming(tmp_path, monkeypatch):
    target = tmp_path / "out.png"
    monkeypatch.setattr(config, "ZIP_MAX_FILE_BYTES", 100)
    with pytest.raises(zip_import.TooLarge):
        zip_import._copy_limited(io.BytesIO(b"x" * 1000), target, declared=10, budget=[10_000])
    assert not target.exists()


def test_chunks_must_arrive_in_order_and_not_overflow(client):
    pid = _project(client)
    r = client.post(f"/api/projects/{pid}/zip-uploads", json={"filename": "a.zip", "size": 10})
    uid = r.json()["upload_id"]
    bad = client.put(
        f"/api/projects/{pid}/zip-uploads/{uid}", params={"offset": 5}, content=b"12345"
    )
    assert bad.status_code == 409
    over = client.put(
        f"/api/projects/{pid}/zip-uploads/{uid}", params={"offset": 0}, content=b"x" * 11
    )
    assert over.status_code == 413
    assert client.post(f"/api/projects/{pid}/zip-uploads/{uid}/inspect").status_code == 409
    assert (
        client.put(
            f"/api/projects/{pid}/zip-uploads/not-an-id", params={"offset": 0}, content=b"x"
        ).status_code
        == 404
    )
    assert (
        client.post(
            f"/api/projects/{pid}/zip-uploads", json={"filename": "a.rar", "size": 10}
        ).status_code
        == 400
    )


def test_not_a_zip_is_refused(client):
    pid = _project(client)
    uid = _upload(client, pid, b"this is not a zip file at all")
    assert client.post(f"/api/projects/{pid}/zip-uploads/{uid}/inspect").status_code == 400


# --- import: where the pages go ------------------------------------------------
def test_one_collection_per_folder(client):
    pid = _project(client)
    existing = client.post(f"/api/projects/{pid}/collections", json={"name": "lettere"}).json()[
        "id"
    ]
    data = _zip(
        {
            "Lloyds/Registri/1890/p1.png": _png(),
            "Lloyds/Registri/p2.png": _png(),
            "Lloyds/Lettere/l1.png": _png(),
            "Lloyds/indice.png": _png(),
        }
    )
    uid = _upload(client, pid, data)
    report = _import(client, pid, uid, layout="collections")
    assert report["registered"] == 4
    by_name = {c["name"]: c for c in report["collections"]}
    assert by_name["lettere"]["created"] is False and by_name["lettere"]["id"] == existing
    assert by_name["lettere"]["pages"] == 1
    assert by_name["Registri"]["created"] is True and by_name["Registri"]["pages"] == 2
    assert report["unassigned_pages"] == 1

    pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
    rel = {p["rel_path"]: p["collection_id"] for p in pages}
    assert rel["Registri/1890/p1.png"] == by_name["Registri"]["id"]
    assert rel["indice.png"] is None
    # the archive itself is not kept once imported, and cannot be imported twice
    assert not any(p.name == "archive.zip" for p in (config.DATA_DIR / str(pid)).rglob("*"))
    assert (
        client.post(
            f"/api/projects/{pid}/zip-uploads/{uid}/import", json={"layout": "flat"}
        ).status_code
        == 409
    )


def test_flat_into_a_chosen_collection(client):
    pid = _project(client)
    cid = client.post(f"/api/projects/{pid}/collections", json={"name": "Liste"}).json()["id"]
    uid = _upload(client, pid, _zip({"A/a.png": _png(), "B/b.png": _png()}))
    report = _import(client, pid, uid, layout="flat", collection_id=cid)
    assert report["registered"] == 2
    pages = client.get(f"/api/projects/{pid}/pages", params={"collection": cid}).json()["items"]
    assert len(pages) == 2

    other = _project(client)
    foreign = client.post(f"/api/projects/{other}/collections", json={"name": "X"}).json()["id"]
    uid = _upload(client, pid, _zip({"c.png": _png()}))
    r = client.post(
        f"/api/projects/{pid}/zip-uploads/{uid}/import",
        json={"layout": "flat", "collection_id": foreign},
    )
    assert r.status_code == 404


def test_stale_uploads_are_removed(client, monkeypatch):
    pid = _project(client)
    r = client.post(f"/api/projects/{pid}/zip-uploads", json={"filename": "a.zip", "size": 10})
    uid = r.json()["upload_id"]
    folder = zip_import.upload_dir(pid, uid)
    assert folder.is_dir()
    monkeypatch.setattr(zip_import, "STALE_SECONDS", -1)
    client.post(f"/api/projects/{pid}/zip-uploads", json={"filename": "b.zip", "size": 10})
    assert not folder.exists()


def test_pdfs_follow_the_pdf_handling(client):
    pytest.importorskip("pypdfium2")
    pid = _project(client)
    uid = _upload(client, pid, _zip({"A/doc.pdf": _pdf(2), "B/x.png": _png()}))
    report = _import(client, pid, uid, layout="collections")
    assert report["registered"] == 3
    assert {c["name"]: c["pages"] for c in report["collections"]} == {"A": 2, "B": 1}


def test_flat_into_a_new_named_collection(client):
    pid = _project(client)
    uid = _upload(client, pid, _zip({"LSI1950/a.png": _png(), "LSI1950/b.png": _png()}))
    report = _import(client, pid, uid, layout="flat", collection_name="  LSI1950 ")
    assert report["collections"] == [
        {"id": report["collections"][0]["id"], "name": "LSI1950", "created": True, "pages": 2}
    ]
    assert report["unassigned_pages"] == 0
    cid = report["collections"][0]["id"]
    assert (
        len(client.get(f"/api/projects/{pid}/pages", params={"collection": cid}).json()["items"])
        == 2
    )

    # a second archive with the same name goes into the same collection
    uid = _upload(client, pid, _zip({"c.png": _png()}))
    report = _import(client, pid, uid, layout="flat", collection_name="lsi1950")
    assert report["collections"][0]["id"] == cid and report["collections"][0]["created"] is False
    assert (
        len(client.get(f"/api/projects/{pid}/pages", params={"collection": cid}).json()["items"])
        == 3
    )

    uid = _upload(client, pid, _zip({"d.png": _png()}))
    r = client.post(
        f"/api/projects/{pid}/zip-uploads/{uid}/import",
        json={"layout": "flat", "collection_id": cid, "collection_name": "X"},
    )
    assert r.status_code == 422


def test_status_says_where_an_interrupted_upload_resumes(client):
    pid = _project(client)
    data = _zip({"a.png": _png(), "b.png": _png()})
    r = client.post(
        f"/api/projects/{pid}/zip-uploads", json={"filename": "a.zip", "size": len(data)}
    )
    uid = r.json()["upload_id"]
    base = f"/api/projects/{pid}/zip-uploads/{uid}"
    assert client.get(base).json() == {"received": 0, "size": len(data), "imported": False}
    client.put(base, params={"offset": 0}, content=data[:100])
    # a piece whose answer was lost and is sent again is refused; the status says where to go on
    assert client.put(base, params={"offset": 0}, content=data[:100]).status_code == 409
    assert client.get(base).json()["received"] == 100
    client.put(base, params={"offset": 100}, content=data[100:])
    assert client.post(f"{base}/inspect").json()["files"] == 2
    assert client.get(f"/api/projects/{pid}/zip-uploads/{'0' * 32}").status_code == 404


def test_progress_counts_pdf_pages(client):
    pytest.importorskip("pypdfium2")
    pid = _project(client)
    uid = _upload(client, pid, _zip({"doc.pdf": _pdf(3), "x.png": _png()}))
    calls: list[tuple[str, int, int]] = []
    zip_import.run_import(
        pid,
        uid,
        layout="flat",
        collection_id=None,
        on_progress=lambda phase, current, total: calls.append((phase, current, total)),
    )
    registering = [(c, t) for phase, c, t in calls if phase == "registering"]
    assert {t for _c, t in registering} == {4}, "3 PDF pages + 1 image"
    assert [c for c, _t in registering] == sorted(c for c, _t in registering)
    assert registering[-1] == (4, 4)


def test_list_zip_jobs_returns_project_jobs_with_filename_and_prunes_old(client, monkeypatch):
    from app.api import zip_imports

    pid = _project(client)
    other = _project(client)
    uid = _upload(client, pid, _zip({"a.png": _png()}))
    report = _import(client, pid, uid, layout="flat")
    assert report["registered"] == 1

    res = client.get(f"/api/projects/{pid}/zip-jobs")
    assert res.status_code == 200
    items = res.json()["items"]
    assert len(items) == 1
    job = items[0]
    assert job["filename"] == "archive.zip"
    assert job["status"] == "done"
    assert job["phase"] in ("extracting", "registering")
    assert isinstance(job["current"], int) and isinstance(job["total"], int)
    assert job["report"]["registered"] == 1
    assert job["error"] is None

    # Isolated to the requested project, and 404 for unknown project.
    assert client.get(f"/api/projects/{other}/zip-jobs").json()["items"] == []
    assert client.get(f"/api/projects/{other + 999}/zip-jobs").status_code == 404

    # Retention cap keeps running jobs and at most _MAX_RECENT_JOBS_PER_PROJECT finished jobs.
    monkeypatch.setattr(zip_imports, "_MAX_RECENT_JOBS_PER_PROJECT", 2)
    now = time.time()
    with zip_imports._jobs_lock:
        for i in range(4):
            jid = f"finished-{pid}-{i}"
            zip_imports._jobs[jid] = {
                "id": jid,
                "project_id": pid,
                "filename": f"f{i}.zip",
                "status": "done",
                "phase": "registering",
                "current": 1,
                "total": 1,
                "report": None,
                "error": None,
                "created_at": now + i,
                "updated_at": now + i,
            }
        zip_imports._jobs[f"running-{pid}"] = {
            "id": f"running-{pid}",
            "project_id": pid,
            "filename": "live.zip",
            "status": "running",
            "phase": "registering",
            "current": 1,
            "total": 5,
            "report": None,
            "error": None,
            "created_at": now - 10,
            "updated_at": now - 10,
        }
    listed = client.get(f"/api/projects/{pid}/zip-jobs").json()["items"]
    assert listed[0]["id"] == f"running-{pid}"
    finished_ids = [j["id"] for j in listed if j["status"] != "running"]
    assert len(finished_ids) == 2
    assert finished_ids == [f"finished-{pid}-3", f"finished-{pid}-2"]
    with zip_imports._jobs_lock:
        zip_imports._jobs.pop(f"running-{pid}", None)


# --- bundled METS and PAGE / ALTO XML ------------------------------------------


def _page_xml(image_filename: str, text: str, region_type: str = "paragraph") -> bytes:
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<PcGts xmlns="http://schema.primaresearch.org/PAGE/gts/pagecontent/2019-07-15">\n'
        f'  <Page imageFilename="{image_filename}" imageWidth="30" imageHeight="40">\n'
        f'    <TextRegion id="r1" type="{region_type}">\n'
        '      <Coords points="2,2 28,2 28,38 2,38"/>\n'
        f"      <TextEquiv><Unicode>{text}</Unicode></TextEquiv>\n"
        "    </TextRegion>\n"
        "  </Page>\n"
        "</PcGts>\n"
    ).encode("utf-8")


def _alto_xml(image_filename: str, text: str) -> bytes:
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<alto xmlns="http://www.loc.gov/standards/alto/ns-v4#">\n'
        "  <Description>\n"
        f"    <sourceImageInformation><fileName>{image_filename}</fileName></sourceImageInformation>\n"
        "  </Description>\n"
        "  <Layout>\n"
        '    <Page ID="p1" PHYSICAL_IMG_NR="1" WIDTH="30" HEIGHT="40">\n'
        '      <PrintSpace HPOS="0" VPOS="0" WIDTH="30" HEIGHT="40">\n'
        '        <TextBlock ID="tb1" HPOS="2" VPOS="2" WIDTH="20" HEIGHT="12">\n'
        '          <TextLine HPOS="2" VPOS="2" WIDTH="20" HEIGHT="12">\n'
        f'            <String CONTENT="{text}" HPOS="2" VPOS="2" WIDTH="20" HEIGHT="12"/>\n'
        "          </TextLine>\n"
        "        </TextBlock>\n"
        "      </PrintSpace>\n"
        "    </Page>\n"
        "  </Layout>\n"
        "</alto>\n"
    ).encode("utf-8")


def _mets_xml(pages: list[tuple[str, str | None, str]]) -> bytes:
    """Build an eScriptorium-style METS.xml from `(img_href, xml_href, orderlabel)` tuples."""
    img_files = []
    xml_files = []
    divs = []
    for idx, (img_href, xml_href, label) in enumerate(pages, 1):
        img_files.append(
            f'      <mets:file ID="img{idx}" MIMETYPE="image/png">'
            f'<mets:FLocat LOCTYPE="OTHER" OTHERLOCTYPE="SYSTEM" xlink:href="{img_href}"/>'
            "</mets:file>"
        )
        fptrs = f'<mets:fptr FILEID="img{idx}"/>'
        if xml_href:
            xml_files.append(
                f'      <mets:file ID="xml{idx}" MIMETYPE="application/xml">'
                f'<mets:FLocat LOCTYPE="OTHER" OTHERLOCTYPE="SYSTEM" xlink:href="{xml_href}"/>'
                "</mets:file>"
            )
            fptrs += f'<mets:fptr FILEID="xml{idx}"/>'
        divs.append(
            f'      <mets:div TYPE="page" ID="p{idx}" ORDER="{idx}" ORDERLABEL="{label}">'
            f"{fptrs}</mets:div>"
        )
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<mets:mets xmlns:mets="http://www.loc.gov/METS/" '
        'xmlns:xlink="http://www.w3.org/1999/xlink">\n'
        "  <mets:fileSec>\n"
        '    <mets:fileGrp USE="image">\n' + "\n".join(img_files) + "\n    </mets:fileGrp>\n"
        '    <mets:fileGrp USE="export">\n' + "\n".join(xml_files) + "\n    </mets:fileGrp>\n"
        "  </mets:fileSec>\n"
        '  <mets:structMap TYPE="physical">\n'
        '    <mets:div TYPE="document">\n' + "\n".join(divs) + "\n    </mets:div>\n"
        "  </mets:structMap>\n"
        "</mets:mets>\n"
    ).encode("utf-8")


def test_plan_detects_mets_and_bundled_xml_without_skipping_as_not_image(client):
    pid = _project(client)
    data = _zip(
        {
            "export/METS.xml": _mets_xml([("fol_001r.png", "fol_001r.xml", "1r")]),
            "export/fol_001r.png": _png(),
            "export/fol_001r.xml": _page_xml("fol_001r.png", "Hello Venice"),
            "export/readme.txt": b"notes",
        }
    )
    uid = _upload(client, pid, data, name="escriptorium-export.zip")
    plan = client.post(f"/api/projects/{pid}/zip-uploads/{uid}/inspect").json()
    assert plan["files"] == 1
    assert plan["xml_files"] == 1
    assert plan["has_mets"] is True
    assert plan["mets_filename"] == "METS.xml"
    assert plan["xml_formats"] == ["PAGE XML"]
    assert plan["skipped_total"] == 1
    assert plan["skipped"] == [{"name": "export/readme.txt", "reason": "not_image"}]


def test_mets_archive_registers_pages_in_structmap_order_and_imports_paired_annotations(client):
    pid = _project(client)
    # METS puts z_cover.png FIRST and a_body.png SECOND (reverse alphabetical),
    # and pairs XML files whose filenames do NOT match the image stems.
    mets = _mets_xml(
        [
            ("z_cover.png", "xml/export_first.xml", "cover"),
            ("a_body.png", "xml/export_second.xml", "1v"),
        ]
    )
    data = _zip(
        {
            "METS.xml": mets,
            "a_body.png": _png(),
            "z_cover.png": _png(),
            "xml/export_first.xml": _page_xml("unrelated_1.png", "Cover text"),
            "xml/export_second.xml": _page_xml("unrelated_2.png", "Body text"),
        }
    )
    uid = _upload(client, pid, data, name="escriptorium.zip")
    phases: list[str] = []
    report = zip_import.run_import(
        pid,
        uid,
        layout="flat",
        collection_id=None,
        import_annotations=True,
        annotation_mode="replace_drafts",
        on_progress=lambda phase, _cur, _tot: phases.append(phase),
    )
    assert report["registered"] == 2
    assert report["annotations_imported"] is True
    assert report["annotations_pages_updated"] == 2
    assert report["annotations_blocks_imported"] == 2
    assert report["annotations_unmatched"] == 0
    assert report["annotations_invalid"] == 0
    assert "extracting" in phases and "registering" in phases and "annotating" in phases

    pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
    # Registration order (page IDs) matches METS structMap order: z_cover first, a_body second.
    by_id = sorted(pages, key=lambda p: p["id"])
    assert [p["rel_path"] for p in by_id] == ["z_cover.png", "a_body.png"]
    assert [p["page_no"] for p in by_id] == ["cover", "1v"]

    cover_blocks = client.get(f"/api/pages/{by_id[0]['id']}/annotations").json()["items"]
    body_blocks = client.get(f"/api/pages/{by_id[1]['id']}/annotations").json()["items"]
    assert len(cover_blocks) == 1 and cover_blocks[0]["content"] == "Cover text"
    assert cover_blocks[0]["confirmed"] is False
    assert cover_blocks[0]["prefill_source"] == "xml_import"
    assert len(body_blocks) == 1 and body_blocks[0]["content"] == "Body text"


def test_combined_zip_without_mets_matches_annotations_by_filename(client):
    pid = _project(client)
    data = _zip(
        {
            "images/p001.png": _png(),
            "images/p002.png": _png(),
            "xml/p001.xml": _page_xml("p001.png", "Page one text"),
            "xml/p002.alto.xml": _alto_xml("p002.png", "Alto two"),
        }
    )
    uid = _upload(client, pid, data)
    plan = client.post(f"/api/projects/{pid}/zip-uploads/{uid}/inspect").json()
    assert plan["files"] == 2
    assert plan["xml_files"] == 2
    assert plan["has_mets"] is False
    assert set(plan["xml_formats"]) == {"PAGE XML", "ALTO XML"}

    report = _import(client, pid, uid, layout="flat")
    assert report["registered"] == 2
    assert report["annotations_pages_updated"] == 2
    assert report["annotations_blocks_imported"] == 2

    pages = {
        p["rel_path"]: p["id"] for p in client.get(f"/api/projects/{pid}/pages").json()["items"]
    }
    b1 = client.get(f"/api/pages/{pages['p001.png']}/annotations").json()["items"]
    b2 = client.get(f"/api/pages/{pages['p002.png']}/annotations").json()["items"]
    assert b1[0]["content"] == "Page one text"
    assert b2[0]["content"] == "Alto two"


def test_import_annotations_false_skips_xml_extraction_and_annotations(client):
    pid = _project(client)
    data = _zip(
        {
            "p001.png": _png(),
            "p001.xml": _page_xml("p001.png", "Should not be imported"),
        }
    )
    uid = _upload(client, pid, data)
    report = _import(client, pid, uid, layout="flat", import_annotations=False)
    assert report["registered"] == 1
    assert report["annotations_imported"] is False
    assert report["annotations_pages_updated"] == 0
    assert report["annotations_blocks_imported"] == 0

    pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
    assert len(pages) == 1
    assert client.get(f"/api/pages/{pages[0]['id']}/annotations").json()["items"] == []


def test_reimport_combined_archive_conflict_modes(client):
    from app.adapters import blocks as blockstore

    pid = _project(client)
    img_bytes = _png()
    first = _zip(
        {
            "METS.xml": _mets_xml([("fol1.png", "fol1.xml", "1")]),
            "fol1.png": img_bytes,
            "fol1.xml": _page_xml("fol1.png", "Initial draft"),
        }
    )
    uid1 = _upload(client, pid, first)
    r1 = _import(client, pid, uid1, layout="flat")
    assert r1["registered"] == 1
    assert r1["annotations_blocks_imported"] == 1
    page_id = client.get(f"/api/projects/{pid}/pages").json()["items"][0]["id"]

    # Add a human-verified block alongside the initial draft block.
    with blockstore.writing() as writer:
        writer.insert_block(
            page_id,
            label="Text",
            points=[[1, 1], [10, 10]],
            content="Human verified",
            order_idx=1,
            prefill_source=None,
            kind="rect",
        )

    # 1. merge: keeps both human + initial draft and appends new draft
    rev_merge = _zip(
        {
            "METS.xml": _mets_xml([("fol1.png", "fol1.xml", "1")]),
            "fol1.png": img_bytes,
            "fol1.xml": _page_xml("fol1.png", "Merged draft"),
        }
    )
    r_merge = _import(
        client, pid, _upload(client, pid, rev_merge), layout="flat", annotation_mode="merge"
    )
    assert r_merge["registered"] == 0 and r_merge["duplicates"] == 1
    assert r_merge["annotations_pages_updated"] == 1
    contents = [
        b["content"] for b in client.get(f"/api/pages/{page_id}/annotations").json()["items"]
    ]
    assert contents == ["Initial draft", "Human verified", "Merged draft"]

    # 2. replace_drafts: removes draft blocks, preserves human-verified block, adds revised draft
    rev_drafts = _zip(
        {
            "METS.xml": _mets_xml([("fol1.png", "fol1.xml", "1")]),
            "fol1.png": img_bytes,
            "fol1.xml": _page_xml("fol1.png", "Replaced draft"),
        }
    )
    r_drafts = _import(
        client,
        pid,
        _upload(client, pid, rev_drafts),
        layout="flat",
        annotation_mode="replace_drafts",
    )
    assert r_drafts["duplicates"] == 1
    assert r_drafts["annotations_pages_updated"] == 1
    contents = [
        b["content"] for b in client.get(f"/api/pages/{page_id}/annotations").json()["items"]
    ]
    assert contents == ["Human verified", "Replaced draft"]

    # 3. replace: overwrites all blocks including human-verified
    rev_replace = _zip(
        {
            "METS.xml": _mets_xml([("fol1.png", "fol1.xml", "1")]),
            "fol1.png": img_bytes,
            "fol1.xml": _page_xml("fol1.png", "Overwrite all"),
        }
    )
    r_replace = _import(
        client, pid, _upload(client, pid, rev_replace), layout="flat", annotation_mode="replace"
    )
    assert r_replace["duplicates"] == 1
    assert r_replace["annotations_pages_updated"] == 1
    contents = [
        b["content"] for b in client.get(f"/api/pages/{page_id}/annotations").json()["items"]
    ]
    assert contents == ["Overwrite all"]


def test_mets_and_xml_security_guards_and_partial_errors(client):
    from app.services import xml_import

    # 1. METS path-safety rejection on FLocat hrefs
    unsafe_mets = _mets_xml(
        [
            ("../escape.png", "../../escape.xml", "1"),
            ("/etc/passwd", "http://evil.example/x.xml", "2"),
            ("good.png", "good.xml", "3"),
        ]
    )
    parsed_mets = xml_import.parse_mets_manifest(unsafe_mets)
    assert parsed_mets.ordered_image_keys == [("good.png",)]
    assert parsed_mets.xml_to_image == {("good.xml",): ("good.png",)}
    assert len(parsed_mets.warnings) == 4

    # 2. XXE / DTD in METS.xml is rejected safely; pages and valid XML still import!
    xxe_mets = (
        b'<?xml version="1.0"?><!DOCTYPE mets [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><mets/>'
    )
    xxe_page = (
        b'<?xml version="1.0"?><!DOCTYPE PcGts [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><PcGts/>'
    )
    data = _zip(
        {
            "METS.xml": xxe_mets,
            "good.png": _png(),
            "other.png": _png(),
            "good.xml": _page_xml("good.png", "Valid block"),
            "other.xml": xxe_page,
            "broken.xml": b"<PcGts><unclosed>",
            "../evil.xml": _page_xml("good.png", "Traversal"),
        },
        links={"link.xml": "/etc/passwd"},
    )
    pid = _project(client)
    uid = _upload(client, pid, data)
    plan = client.post(f"/api/projects/{pid}/zip-uploads/{uid}/inspect").json()
    skipped_reasons = {s["name"]: s["reason"] for s in plan["skipped"]}
    assert skipped_reasons["../evil.xml"] == "unsafe_path"
    assert skipped_reasons["link.xml"] == "symlink"

    report = _import(client, pid, uid, layout="flat")
    assert report["registered"] == 2
    assert report["annotations_pages_updated"] == 1
    assert report["annotations_blocks_imported"] == 1
    assert report["annotations_invalid"] == 2  # other.xml (XXE) + broken.xml (malformed)
    assert len(report["errors"]) >= 3  # METS XXE + other.xml XXE + broken.xml malformed

    pages = {
        p["rel_path"]: p["id"] for p in client.get(f"/api/projects/{pid}/pages").json()["items"]
    }
    good_blocks = client.get(f"/api/pages/{pages['good.png']}/annotations").json()["items"]
    assert len(good_blocks) == 1 and good_blocks[0]["content"] == "Valid block"


def _seed_reviewed_page(client, pid: int, name: str) -> int:
    """A page already in the project, with a model draft and a block drawn by a person."""
    from app.adapters import blocks as blockstore

    _import(client, pid, _upload(client, pid, _zip({name: _png()})), layout="flat")
    page_id = client.get(f"/api/projects/{pid}/pages").json()["items"][0]["id"]
    with blockstore.writing() as writer:
        for idx, (content, source) in enumerate((("Model draft", "model"), ("Human", None))):
            writer.insert_block(
                page_id,
                label="Text",
                points=[[1, 1], [9, 9]],
                content=content,
                order_idx=idx,
                prefill_source=source,
                kind="rect",
            )
    return page_id


def _contents(client, pid: int) -> dict[int, tuple[str, list[str]]]:
    return {
        p["id"]: (
            p["rel_path"],
            [b["content"] for b in client.get(f"/api/pages/{p['id']}/annotations").json()["items"]],
        )
        for p in client.get(f"/api/projects/{pid}/pages").json()["items"]
    }


@pytest.mark.parametrize("mode", ["replace_drafts", "replace"])
def test_same_names_in_two_folders_pair_inside_their_folder(client, mode):
    pid = _project(client)
    old = _seed_reviewed_page(client, pid, "a_existing.png")
    entries = {}
    for volume in ("vol1", "vol2"):
        for name in ("p001", "p002"):
            entries[f"{volume}/{name}.png"] = _png()
            entries[f"{volume}/{name}.xml"] = _alto_xml(f"{name}.png", f"{volume} {name}")
    report = _import(
        client,
        pid,
        _upload(client, pid, _zip(entries)),
        layout="collections",
        annotation_mode=mode,
    )

    pages = _contents(client, pid)
    assert pages.pop(old) == ("a_existing.png", ["Model draft", "Human"])
    assert dict(pages.values()) == {
        f"{volume}/{name}.png": [f"{volume} {name}"]
        for volume in ("vol1", "vol2")
        for name in ("p001", "p002")
    }
    assert report["annotations_pages_updated"] == 4
    assert report["annotations_blocks_removed"] == 0


def test_xml_without_its_image_in_the_archive_stays_unmatched(client):
    pid = _project(client)
    old = _seed_reviewed_page(client, pid, "a_existing.png")
    # `Page ID="p<n>"` and `PHYSICAL_IMG_NR="1"` both point at the page already in the project.
    stray = _alto_xml("elsewhere.png", "Stray").replace(b'ID="p1"', f'ID="p{old}"'.encode())
    data = _zip(
        {
            "new.png": _png(),
            "stray.xml": stray,
            "named.xml": _page_xml("a_existing.png", "Names a project page"),
        }
    )
    report = _import(client, pid, _upload(client, pid, data), layout="flat")
    assert report["annotations_unmatched"] == 2
    assert report["annotations_pages_updated"] == 0
    assert _contents(client, pid)[old][1] == ["Model draft", "Human"]


def test_xml_of_an_unreadable_image_does_not_go_to_a_namesake(client):
    pid = _project(client)
    old = _seed_reviewed_page(client, pid, "p001.png")
    data = _zip(
        {
            "vol1/p001.png": b"not an image",
            "vol1/p001.xml": _page_xml("p001.png", "Of the broken scan"),
            "vol2/p001.png": _png(),
        }
    )
    report = _import(client, pid, _upload(client, pid, data), layout="collections")
    assert report["annotations_unmatched"] == 1
    pages = _contents(client, pid)
    assert pages.pop(old)[1] == ["Model draft", "Human"]
    assert list(pages.values()) == [("vol2/p001.png", [])]


def test_xml_of_a_pdf_needs_one_xml_page_per_pdf_page(client):
    def alto(pages: int) -> bytes:
        text = _alto_xml("book.pdf", "PAGE").decode()
        start, end = text.index("    <Page "), text.index("  </Layout>")
        body = "".join(text[start:end].replace("PAGE", f"Leaf {n + 1}") for n in range(pages))
        return (text[:start] + body + text[end:]).encode()

    for xml_pages, expected in ((2, [["Leaf 1"], ["Leaf 2"]]), (1, [[], []])):
        pid = _project(client)
        data = _zip({"book.pdf": _pdf(2), "book.xml": alto(xml_pages)})
        report = _import(client, pid, _upload(client, pid, data), layout="flat")
        assert report["registered"] == 2
        assert [found for _, (_, found) in sorted(_contents(client, pid).items())] == expected


def test_every_mets_of_the_archive_is_used(client):
    pid = _project(client)
    entries = {}
    # The second manifest is only recognisable by its content, after more XML than a sample.
    for volume, manifest in (("vol1", "METS.xml"), ("vol2", "z_manifest.xml")):
        pages = [(f"{n}.png", f"alto/x{n}.xml", f"{volume}-{n}") for n in "edcba"]
        entries[f"{volume}/{manifest}"] = _mets_xml(pages)
        for n in "abcde":
            entries[f"{volume}/{n}.png"] = _png()
            entries[f"{volume}/alto/x{n}.xml"] = _page_xml("scan.png", f"{volume} {n}")
    report = _import(client, pid, _upload(client, pid, _zip(entries)), layout="collections")
    assert report["annotations_unmatched"] == 0
    assert report["annotations_invalid"] == 0
    pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
    assert [p["page_no"] for p in sorted(pages, key=lambda p: p["id"])] == [
        f"{volume}-{n}" for volume in ("vol1", "vol2") for n in "edcba"
    ]
    assert dict(_contents(client, pid).values()) == {
        f"{volume}/{n}.png": [f"{volume} {n}"] for volume in ("vol1", "vol2") for n in "abcde"
    }


def test_unsafe_mets_path_is_reported_in_the_reader_language(client):
    pid = _project(client)
    data = _zip({"METS.xml": _mets_xml([("../x.png", None, "1")]), "a.png": _png()})
    uid = _upload(client, pid, data)
    report = zip_import.run_import(pid, uid, layout="flat", collection_id=None, lang="fr")
    assert report["errors"] == ["chemin METS non sûr ignoré : ../x.png"]
