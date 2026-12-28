"""Markdown and searchable PDF exports of a recognition run."""

from __future__ import annotations

import csv
import io
import logging
import re
import time
import zlib
from pathlib import Path

import pytest
from app.main import app
from app.services import run_documents, searchable_pdf
from fastapi.testclient import TestClient
from PIL import Image

# ── Markdown ────────────────────────────────────────────────────────────────


def test_labels_shape_the_markdown():
    assert (
        run_documents.block_markdown({"label": "Title", "content": "SAILING\nVESSELS."})
        == "# SAILING VESSELS."
    )
    assert (
        run_documents.block_markdown({"label": "Section-header", "content": "Arrivals"})
        == "## Arrivals"
    )
    assert (
        run_documents.block_markdown(
            {"label": "List-item", "content": "• Pamir, from Port Victoria"}
        )
        == "- Pamir, from Port Victoria"
    )
    assert run_documents.block_markdown({"label": "List-item", "content": "1. first"}) == "1. first"
    assert (
        run_documents.block_markdown({"label": "Formula", "content": "E = mc^2"})
        == "$$\nE = mc^2\n$$"
    )
    # A custom label is a paragraph, never dropped.
    assert run_documents.block_markdown({"label": "Ship-entry", "content": "Pamir"}) == "Pamir"
    assert run_documents.block_markdown({"label": "Picture", "content": ""}) == ""


def test_markdown_from_a_model_is_kept():
    assert (
        run_documents.block_markdown({"label": "Title", "content": "## Already marked"})
        == "## Already marked"
    )
    assert (
        run_documents.block_markdown({"label": "Text", "content": "Some **bold** text"})
        == "Some **bold** text"
    )


def test_html_table_becomes_a_pipe_table():
    html = (
        "<table><thead><tr><th>VESSEL</th><th>Flg</th></tr></thead>"
        "<tbody><tr><td>Pamir</td><td>Fi</td></tr>"
        "<tr><td colspan='2'>Port Victoria &amp; Falmouth</td></tr>"
        "<tr><td>A|B</td><td>x</td></tr></tbody></table>"
    )
    assert run_documents.block_markdown({"label": "Table", "content": html}) == (
        "| VESSEL | Flg |\n"
        "| --- | --- |\n"
        "| Pamir | Fi |\n"
        "| Port Victoria & Falmouth |   |\n"
        "| A\\|B | x |"
    )


def test_saved_grid_wins_and_drops_phantom_columns():
    grid = {
        "rows": 2,
        "cols": 3,
        "phantom_cols": [1],
        "header_rows": 1,
        "cells": [
            {"r": 0, "c": 0, "text": "Ship"},
            {"r": 0, "c": 1, "text": ""},
            {"r": 0, "c": 2, "text": "Port"},
            {"r": 1, "c": 0, "text": "Pamir"},
            {"r": 1, "c": 1, "text": ""},
            {"r": 1, "c": 2, "text": "Falmouth"},
        ],
    }
    block = {"id": 7, "label": "Table", "content": "<table><tr><td>stale</td></tr></table>"}
    assert (
        run_documents.block_markdown(block, grid)
        == "| Ship | Port |\n| --- | --- |\n| Pamir | Falmouth |"
    )


def test_run_markdown_marks_each_page_and_keeps_order():
    exported = {
        "scope": "reviewed",
        "run": {"id": 3},
        "pages": [
            {
                "page_id": 1,
                "rel_path": "volume.pdf",
                "pdf_page": 0,
                "blocks": [
                    {"id": 1, "label": "Title", "content": "Index"},
                    {"id": 2, "label": "Text", "content": "First."},
                ],
            },
            {
                "page_id": 2,
                "rel_path": "volume.pdf",
                "pdf_page": 1,
                "blocks": [{"id": 3, "label": "Text", "content": "Second."}],
            },
        ],
    }
    assert run_documents.run_markdown(exported, {}) == (
        "<!-- p. 1 · volume.pdf -->\n\n# Index\n\nFirst.\n\n<!-- p. 2 · volume.pdf -->\n\nSecond.\n"
    )
    assert run_documents.download_stem(exported) == "volume"
    assert run_documents.download_stem({**exported, "scope": "raw"}) == "volume-raw"
    mixed = {**exported, "pages": [{"rel_path": "a.png"}, {"rel_path": "b.png"}]}
    assert run_documents.download_stem(mixed) == "tabularium-run-3"


def test_plain_text_strips_markup():
    assert run_documents.plain_text("## Title") == "Title"
    assert run_documents.plain_text("a <b>bold</b><br>next &amp; last") == "a bold\nnext & last"


# ── Searchable PDF ──────────────────────────────────────────────────────────


def _objects(pdf: bytes) -> dict[int, bytes]:
    """Check the cross-reference table and return every object by number."""
    startxref = int(re.search(rb"startxref\n(\d+)\n%%EOF\n$", pdf).group(1))
    assert pdf[startxref:].startswith(b"xref\n")
    header, *rows = pdf[startxref:].split(b"\ntrailer")[0].decode().split("\n")[1:]
    first, count = map(int, header.split())
    assert first == 0 and len(rows) == count
    objects = {}
    for number, row in enumerate(rows):
        assert len(row) == 19  # 20 bytes with the newline
        if row.endswith("n "):
            offset = int(row[:10])
            assert pdf[offset:].startswith(f"{number} 0 obj\n".encode()), number
            end = pdf.index(b"\nendobj\n", offset)
            objects[number] = pdf[offset:end]
    return objects


def _stream(obj: bytes) -> bytes:
    data = obj[obj.index(b"stream\n") + 7 : obj.rindex(b"\nendstream")]
    length = int(re.search(rb"/Length (\d+)", obj).group(1))
    assert len(data) == length
    return zlib.decompress(data) if b"/FlateDecode" in obj.split(b"stream\n")[0] else data


def _shown_text(pdf: bytes) -> list[str]:
    out = []
    for obj in _objects(pdf).values():
        if b"stream\n" not in obj or b"/Subtype" in obj.split(b"stream\n")[0]:
            continue
        try:
            content = _stream(obj).decode("ascii")
        except (UnicodeDecodeError, zlib.error):
            continue
        out += [
            bytes.fromhex(h).decode("utf-16-be") for h in re.findall(r"<([0-9A-F]+)> Tj", content)
        ]
    return out


def _page(image: Image.Image, blocks, grids=None, dpi=200):
    return searchable_pdf.PdfPageInput(image=image, dpi=dpi, blocks=blocks, grids=grids or {})


def test_glyphless_font_is_a_valid_truetype_file():
    font = searchable_pdf.glyphless_font()
    assert font[:4] == b"\x00\x01\x00\x00"
    count = int.from_bytes(font[4:6], "big")
    tags = [font[12 + 16 * i : 16 + 16 * i] for i in range(count)]
    assert tags == sorted(tags)
    assert {
        b"cmap",
        b"glyf",
        b"head",
        b"hhea",
        b"hmtx",
        b"loca",
        b"maxp",
        b"name",
        b"post",
        b"OS/2",
    } == set(tags)
    # The whole-font checksum, with checkSumAdjustment in place, is the magic number.
    assert searchable_pdf._checksum(font) == 0xB1B0AFBA


def test_pdf_is_well_formed_and_carries_the_text(tmp_path: Path):
    image = Image.new("RGB", (1700, 2200), "white")
    blocks = [
        {
            "id": 1,
            "label": "Title",
            "content": "SAILING VESSELS.",
            "points": [[200, 180], [900, 260]],
        },
        {
            "id": 2,
            "label": "Text",
            "content": "Città di Genova — arrivi",
            "points": [[200, 300], [1500, 360]],
        },
        {"id": 3, "label": "Text", "content": "no box", "points": []},
    ]
    pdf = b"".join(searchable_pdf.write_pdf([_page(image, blocks), _page(None, [])], title="Prova"))
    assert pdf.startswith(b"%PDF-1.5")
    objects = _objects(pdf)
    pages = [obj for obj in objects.values() if b"/Type /Page " in obj]
    assert len(pages) == 2
    # 1700 px at 200 DPI is 612 pt: the page keeps the size of the original sheet.
    assert b"/MediaBox [0 0 612.000 792.000]" in pages[0]
    assert b"/Count 2" in next(obj for obj in objects.values() if b"/Type /Pages" in obj)
    assert _shown_text(pdf) == ["SAILING VESSELS.", "Città di Genova — arrivi", "no box"]
    content = next(
        _stream(o).decode()
        for o in objects.values()
        if b"stream\n" in o and b"BT 3 Tr" in _stream(o)
    )
    assert "BT 3 Tr /F1 1 Tf" in content  # invisible text over the image
    assert "/Im0 Do" in content


def test_paragraph_is_spread_over_the_lines_of_its_box():
    text = "one two three four five six seven eight nine ten eleven twelve"
    lines = searchable_pdf.text_lines(text, (0, 0, 400, 240))
    assert len(lines) == 3
    assert " ".join(line.text for line in lines) == text
    assert [round(line.y0) for line in lines] == [0, 80, 160]
    # A single recognised line (measured on a real scan) stays one line.
    line = "En San Felices de Buelna o en Corrales de Buelna (Santander). Incluido"
    assert len(searchable_pdf.text_lines(line, (0, 0, 741, 55))) == 1
    # A content that already says where lines break is kept as it is.
    assert [item.text for item in searchable_pdf.text_lines("a\nb", (0, 0, 400, 120))] == ["a", "b"]


def test_table_cells_go_where_the_grid_puts_them():
    grid = {
        "rows": 2,
        "cols": 2,
        "vlines": [0, 0.5, 1],
        "hlines": [0, 0.5, 1],
        "cells": [
            {"r": 0, "c": 0, "text": "Ship"},
            {"r": 0, "c": 1, "text": "Port"},
            {"r": 1, "c": 0, "text": "Pamir"},
            {"r": 1, "c": 1, "text": ""},
        ],
    }
    block = {"id": 9, "label": "Table", "content": "", "points": [[100, 100], [300, 300]]}
    lines = searchable_pdf.block_lines(block, grid, (1000, 1000))
    assert [(item.text, item.x0, item.y0, item.x1, item.y1) for item in lines] == [
        ("Ship ", 100, 100, 200, 200),
        ("Port ", 200, 100, 300, 200),
        ("Pamir ", 100, 200, 200, 300),
    ]


def test_jpeg_scan_is_embedded_untouched(tmp_path: Path):
    path = tmp_path / "scan.jpg"
    Image.new("L", (300, 400), 200).save(path, quality=70, dpi=(300, 300))
    with Image.open(path) as image:
        assert searchable_pdf.page_dpi({"source_kind": "image"}, image) == 300
        pdf = b"".join(searchable_pdf.write_pdf([_page(image, [], dpi=300)]))
    assert path.read_bytes() in pdf


def test_text_is_extracted_by_a_real_pdf_engine(tmp_path: Path):
    pdfium = pytest.importorskip("pypdfium2")
    image = Image.new("RGB", (1700, 2200), "white")
    blocks = [
        {
            "id": 1,
            "label": "Title",
            "content": "SAILING VESSELS.",
            "points": [[200, 180], [900, 260]],
        },
        {
            "id": 2,
            "label": "Table",
            "content": "<table><tr><td>Pamir</td><td>Fi</td></tr></table>",
            "points": [[200, 600], [1500, 700]],
        },
    ]
    path = tmp_path / "out.pdf"
    path.write_bytes(b"".join(searchable_pdf.write_pdf([_page(image, blocks)])))
    document = pdfium.PdfDocument(str(path))
    text = document[0].get_textpage().get_text_bounded()
    assert "SAILING VESSELS." in text
    assert "Pamir Fi" in text


# ── HTTP ────────────────────────────────────────────────────────────────────


class FakeOcr:
    available = True
    name = "fake-ocr"

    def detect(self, _image):
        return [{"bbox": [10, 20, 180, 50], "text": "Recognized text", "score": 0.99}]


def test_run_exports_markdown_and_searchable_pdf(tmp_path, monkeypatch):
    from app.services import recognition

    monkeypatch.setattr(recognition.ocrmod, "OcrEngine", FakeOcr)
    archive = tmp_path / "archive"
    archive.mkdir()
    Image.new("RGB", (200, 300), "white").save(archive / "registro.png")
    with TestClient(app) as client:
        project_id = client.post(
            "/api/projects", json={"name": "Docs", "archive_dir": str(archive)}
        ).json()["id"]
        client.post(f"/api/projects/{project_id}/scan")
        page_ids = [
            p["id"] for p in client.get(f"/api/projects/{project_id}/pages").json()["items"]
        ]
        run_id = client.post(
            f"/api/projects/{project_id}/recognition-runs",
            json={
                "page_ids": page_ids,
                "engine": "ocr",
                "mode": "replace_drafts",
                "stop_policy": "none",
            },
        ).json()["id"]
        for _ in range(200):
            state = client.get(f"/api/projects/{project_id}/recognition-runs/{run_id}").json()[
                "state"
            ]
            if state not in {"queued", "running"}:
                break
            time.sleep(0.02)
        base = f"/api/projects/{project_id}/recognition-runs/{run_id}/export"

        markdown = client.get(base, params={"format": "markdown"})
        assert markdown.status_code == 200
        assert markdown.headers["content-type"].startswith("text/markdown")
        assert 'filename="registro.md"' in markdown.headers["content-disposition"]
        assert markdown.text == "<!-- registro.png -->\n\nRecognized text\n"

        pdf = client.get(base, params={"format": "pdf", "scope": "raw"})
        assert pdf.status_code == 200
        assert pdf.headers["content-type"] == "application/pdf"
        assert 'filename="registro-raw.pdf"' in pdf.headers["content-disposition"]
        assert _shown_text(pdf.content) == ["Recognized text"]

        text = client.get(base, params={"format": "text"})
        assert 'filename="registro.txt"' in text.headers["content-disposition"]
        assert client.get(base, params={"format": "rtf"}).status_code == 422


def test_pdf_page_size_follows_the_source_document(monkeypatch):
    # The import renders each PDF at the resolution of its scan: a 242.88 pt wide
    # page stored 1013 px wide was rendered at 300 DPI and must come back 242.88 pt.
    monkeypatch.setattr(searchable_pdf, "_pdf_page_widths", lambda path, mtime: (242.88, 264.48))
    monkeypatch.setattr(searchable_pdf.Path, "stat", lambda self: type("S", (), {"st_mtime": 0})())
    row = {"source_kind": "pdf", "abs_path": "/x/volume.pdf", "pdf_page": 0, "width": 1013}
    assert round(searchable_pdf.page_dpi(row, None)) == 300
    assert round(searchable_pdf.page_dpi({**row, "pdf_page": 1, "width": 1102}, None)) == 300
    # Unreadable source: the page still gets a size, from the image resolution.
    monkeypatch.setattr(searchable_pdf, "_pdf_page_widths", lambda path, mtime: 1 / 0)
    assert searchable_pdf.page_dpi(row, None) == searchable_pdf.DEFAULT_IMAGE_DPI


def test_run_exports_text_and_csv_include_saved_table_grids(tmp_path, monkeypatch):
    from app.db import connect
    from app.services import recognition

    monkeypatch.setattr(recognition.ocrmod, "OcrEngine", FakeOcr)
    archive = tmp_path / "archive"
    archive.mkdir()
    Image.new("RGB", (200, 300), "white").save(archive / "tabella.png")
    with TestClient(app) as client:
        project_id = client.post(
            "/api/projects", json={"name": "Tables", "archive_dir": str(archive)}
        ).json()["id"]
        client.post(f"/api/projects/{project_id}/scan")
        page_id = client.get(f"/api/projects/{project_id}/pages").json()["items"][0]["id"]
        run_id = client.post(
            f"/api/projects/{project_id}/recognition-runs",
            json={
                "page_ids": [page_id],
                "engine": "ocr",
                "mode": "replace_drafts",
                "stop_policy": "none",
            },
        ).json()["id"]
        for _ in range(200):
            state = client.get(f"/api/projects/{project_id}/recognition-runs/{run_id}").json()[
                "state"
            ]
            if state not in {"queued", "running"}:
                break
            time.sleep(0.02)
        with connect() as conn:
            cur = conn.execute(
                "INSERT INTO blocks(page_id, recognition_run_id, label, kind, points, content, order_idx, confirmed) "
                "VALUES (?, ?, 'Table', 'box', '[[10,10],[190,290]]', '', 2, 1)",
                (page_id, run_id),
            )
            block_id = int(cur.lastrowid)
            conn.execute(
                "INSERT INTO tables(block_id, grid_json) VALUES (?, ?)",
                (
                    block_id,
                    '{"rows": 2, "cols": 2, "header_rows": 1, '
                    '"cells": [{"r":0,"c":0,"text":"Vessel"},{"r":0,"c":1,"text":"Port"},'
                    '{"r":1,"c":0,"text":"Pamir"},{"r":1,"c":1,"text":"Falmouth"}]}',
                ),
            )
        base = f"/api/projects/{project_id}/recognition-runs/{run_id}/export"
        text = client.get(base, params={"scope": "reviewed", "format": "text"})
        assert text.status_code == 200
        assert "Vessel\tPort\nPamir\tFalmouth" in text.text

        csv_resp = client.get(base, params={"scope": "reviewed", "format": "csv"})
        assert csv_resp.status_code == 200
        assert "Pamir\tFalmouth" in csv_resp.text


def _seed_multipage_reviewed_run(
    tmp_path: Path, monkeypatch, *, n_pages: int, with_tables: bool, soft_delete_last: bool = False
) -> int:
    import json

    from app import config, db

    monkeypatch.setattr(config, "DB_PATH", tmp_path / "export_batch.db")
    monkeypatch.setattr(config, "DATA_DIR", tmp_path / "data")
    db.init_db()

    grid_json = json.dumps(
        {
            "rows": 2,
            "cols": 2,
            "header_rows": 1,
            "cells": [
                {"r": 0, "c": 0, "text": "Vessel"},
                {"r": 0, "c": 1, "text": "Port"},
                {"r": 1, "c": 0, "text": "Pamir"},
                {"r": 1, "c": 1, "text": "Falmouth"},
            ],
        }
    )

    with db.connect() as conn:
        project_id = conn.execute(
            "INSERT INTO projects(name, root_dir) VALUES (?, ?)",
            ("BatchExport", str(tmp_path)),
        ).lastrowid
        run_id = conn.execute(
            "INSERT INTO recognition_runs(project_id, engine, mode, model_mode, state, "
            "total_pages, completed_pages, succeeded_pages, failed_pages, model_name, "
            "adapter_id, provider, created_at, ended_at) "
            "VALUES (?, 'ocr', 'replace_drafts', 'native', 'finished', ?, ?, ?, 0, "
            "'fake-ocr', 'local-ocr', 'local', '2026-01-01T00:00:00Z', '2026-01-01T00:01:00Z')",
            (project_id, n_pages, n_pages, n_pages),
        ).lastrowid
        for idx in range(n_pages):
            deleted_at = (
                "2026-01-02T00:00:00Z" if (soft_delete_last and idx == n_pages - 1) else None
            )
            page_id = conn.execute(
                "INSERT INTO pages(project_id, rel_path, abs_path, width, height, status, deleted_at) "
                "VALUES (?, ?, ?, 200, 300, 'reviewed', ?)",
                (
                    project_id,
                    f"page_{idx:03d}.png",
                    str(tmp_path / f"missing_{idx:03d}.png"),
                    deleted_at,
                ),
            ).lastrowid
            conn.execute(
                "INSERT INTO recognition_run_items(run_id, page_id, state, detected, inserted, result_json) "
                "VALUES (?, ?, 'finished', 2, 2, '{\"blocks\": []}')",
                (run_id, page_id),
            )
            conn.execute(
                "INSERT INTO blocks(page_id, recognition_run_id, label, kind, points, content, order_idx, confirmed) "
                "VALUES (?, ?, 'Text', 'rect', '[[10,10],[180,50]]', ?, 0, 1)",
                (page_id, run_id, f"Page {idx} text"),
            )
            if with_tables:
                bid = conn.execute(
                    "INSERT INTO blocks(page_id, recognition_run_id, label, kind, points, content, order_idx, confirmed) "
                    "VALUES (?, ?, 'Table', 'rect', '[[10,60],[180,260]]', '', 1, 1)",
                    (page_id, run_id),
                ).lastrowid
                conn.execute(
                    "INSERT INTO tables(block_id, grid_json) VALUES (?, ?)",
                    (bid, grid_json),
                )
    return int(run_id)


# Connections a format opens beyond the plain ones, whatever the number of pages: one for the page
# rows, one for the block tags.
EXTRA_CONNECTIONS = {"pdf": 1, "page_zip": 2, "alto_zip": 2, "tei_xml": 2, "docx": 2}


def test_reviewed_export_batches_sqlite_connections_and_reuses_table_grids(tmp_path, monkeypatch):
    """Multi-page reviewed exports keep SQLite connections O(1) and load each table grid once."""
    from app import db
    from app.adapters import pages as pagestore
    from app.adapters import runs as runstore
    from app.services import recognition

    n_pages = 12
    run_id = _seed_multipage_reviewed_run(
        tmp_path, monkeypatch, n_pages=n_pages, with_tables=True, soft_delete_last=True
    )

    orig_connect = db.connect
    orig_table_grids = runstore.table_grids

    for fmt in recognition.EXPORT_FORMATS:
        counts = {"connects": 0, "table_queries": 0, "table_rows": 0}

        def counted_connect():
            counts["connects"] += 1
            conn = orig_connect()

            def _trace(sql: str) -> None:
                if "FROM tables" in sql:
                    counts["table_queries"] += 1

            conn.set_trace_callback(_trace)
            return conn

        def counted_table_grids(block_ids):
            res = orig_table_grids(block_ids)
            counts["table_rows"] += len(res)
            return res

        monkeypatch.setattr(db, "connect", counted_connect)
        monkeypatch.setattr(runstore, "connect", counted_connect)
        monkeypatch.setattr(pagestore, "connect", counted_connect)
        monkeypatch.setattr(runstore, "table_grids", counted_table_grids)

        payload, _filename = recognition.export_document(run_id, "reviewed", fmt)
        if fmt in {"page_zip", "alto_zip", "pdf"}:
            data = b"".join(payload)
            assert len(data) > 0
            assert counts["connects"] <= 4 + EXTRA_CONNECTIONS.get(fmt, 0), (
                f"{fmt} opened {counts['connects']} connections"
            )
        else:
            assert counts["connects"] <= 4 + EXTRA_CONNECTIONS.get(fmt, 0), (
                f"{fmt} opened {counts['connects']} connections"
            )
            if fmt in {"text", "csv", "markdown"}:
                assert "Pamir" in payload
                assert "Falmouth" in payload

        assert counts["table_rows"] == n_pages, (
            f"{fmt} loaded {counts['table_rows']} table grids for {n_pages} tables"
        )
        assert counts["table_queries"] == 1, f"{fmt} ran {counts['table_queries']} table queries"


def test_reviewed_export_with_zero_tables_skips_table_grid_queries(tmp_path, monkeypatch):
    """A reviewed run with zero tables skips all `tables` queries and opens no table_grids connection."""
    from app import db
    from app.adapters import pages as pagestore
    from app.adapters import runs as runstore
    from app.services import recognition

    run_id = _seed_multipage_reviewed_run(tmp_path, monkeypatch, n_pages=10, with_tables=False)
    orig_connect = db.connect
    orig_tg = runstore.table_grids

    for fmt in recognition.EXPORT_FORMATS:
        counts = {"connects": 0, "table_queries": 0, "table_grids_connects": 0}
        in_table_grids = False

        def counted_connect():
            counts["connects"] += 1
            if in_table_grids:
                counts["table_grids_connects"] += 1
            conn = orig_connect()

            def _trace(sql: str) -> None:
                if "FROM tables" in sql:
                    counts["table_queries"] += 1

            conn.set_trace_callback(_trace)
            return conn

        def wrapped_table_grids(block_ids):
            nonlocal in_table_grids
            in_table_grids = True
            try:
                return orig_tg(block_ids)
            finally:
                in_table_grids = False

        monkeypatch.setattr(db, "connect", counted_connect)
        monkeypatch.setattr(runstore, "connect", counted_connect)
        monkeypatch.setattr(pagestore, "connect", counted_connect)
        monkeypatch.setattr(runstore, "table_grids", wrapped_table_grids)

        payload, _filename = recognition.export_document(run_id, "reviewed", fmt)
        if fmt in {"page_zip", "alto_zip", "pdf"}:
            assert len(b"".join(payload)) > 0
            assert counts["connects"] <= 3 + EXTRA_CONNECTIONS.get(fmt, 0), (
                f"{fmt} opened {counts['connects']} connections"
            )
        else:
            assert counts["connects"] <= 3 + EXTRA_CONNECTIONS.get(fmt, 0), (
                f"{fmt} opened {counts['connects']} connections"
            )

        assert counts["table_queries"] == 0, f"{fmt} queried tables on a 0-table run"
        assert counts["table_grids_connects"] == 0, f"{fmt} opened a connection in table_grids"


def test_batched_adapter_helpers_chunk_and_preserve_semantics(tmp_path, monkeypatch):
    """Chunked adapter helpers skip empty lists, use one connection across chunks, and match single-row helpers."""
    from app import config, db
    from app.adapters import pages as pagestore
    from app.adapters import runs as runstore

    monkeypatch.setattr(config, "DB_PATH", tmp_path / "adapter_chunks.db")
    monkeypatch.setattr(config, "DATA_DIR", tmp_path / "data")
    db.init_db()

    page_ids: list[int] = []
    block_ids: list[int] = []
    with db.connect() as conn:
        pid = conn.execute("INSERT INTO projects(name, root_dir) VALUES ('Chunk', '/c')").lastrowid
        for idx in range(5):
            deleted_at = "2026-01-02T00:00:00Z" if idx == 4 else None
            page_id = conn.execute(
                "INSERT INTO pages(project_id, rel_path, abs_path, width, height, deleted_at) "
                "VALUES (?, ?, ?, 100, 100, ?)",
                (pid, f"p{idx}.png", f"/c/p{idx}.png", deleted_at),
            ).lastrowid
            page_ids.append(int(page_id))
            # Insert out-of-order order_idx (including NULL) to verify COALESCE(order_idx,999999), id ordering
            b_null = conn.execute(
                "INSERT INTO blocks(page_id, label, points, content, order_idx) "
                "VALUES (?, 'Text', '[]', 'null-order', NULL)",
                (page_id,),
            ).lastrowid
            b_second = conn.execute(
                "INSERT INTO blocks(page_id, label, points, content, order_idx) "
                "VALUES (?, 'Table', '[]', '', 2)",
                (page_id,),
            ).lastrowid
            b_first = conn.execute(
                "INSERT INTO blocks(page_id, label, points, content, order_idx) "
                "VALUES (?, 'Title', '[]', 'first', 1)",
                (page_id,),
            ).lastrowid
            conn.execute(
                "INSERT INTO tables(block_id, grid_json) VALUES (?, ?)",
                (b_second, f'{{"rows": {idx + 1}}}'),
            )
            block_ids.append(int(b_second))
            assert b_null and b_first

    orig_connect = db.connect
    connect_calls = 0

    def counted_connect():
        nonlocal connect_calls
        connect_calls += 1
        return orig_connect()

    monkeypatch.setattr(runstore, "connect", counted_connect)
    monkeypatch.setattr(pagestore, "connect", counted_connect)
    monkeypatch.setattr(runstore, "_SQLITE_BIND_CHUNK", 2)
    monkeypatch.setattr(pagestore, "_SQLITE_BIND_CHUNK", 2)

    # Empty lists return {} without opening a connection
    assert runstore.reviewed_blocks_by_pages([]) == {}
    assert runstore.table_grids([]) == {}
    assert pagestore.get_many([]) == {}
    assert connect_calls == 0

    # reviewed_blocks_by_pages uses one connection across 3 chunks and matches reviewed_blocks exactly
    by_page = runstore.reviewed_blocks_by_pages(page_ids + [page_ids[0]])
    assert connect_calls == 1
    assert set(by_page.keys()) == set(page_ids)
    for page_id in page_ids:
        assert by_page[page_id] == runstore.reviewed_blocks(page_id)
        assert [b["content"] for b in by_page[page_id]] == ["first", "", "null-order"]

    # table_grids uses one connection across 3 chunks
    connect_calls = 0
    grids = runstore.table_grids(block_ids + [block_ids[0]])
    assert connect_calls == 1
    assert grids == {bid: {"rows": idx + 1} for idx, bid in enumerate(block_ids)}

    # pagestore.get_many filters deleted_at IS NULL by default and includes deleted when requested
    connect_calls = 0
    active_pages = pagestore.get_many(page_ids)
    assert connect_calls == 1
    assert set(active_pages.keys()) == set(page_ids[:4])
    assert active_pages[page_ids[0]] == pagestore.get(page_ids[0])

    connect_calls = 0
    all_pages = pagestore.get_many(page_ids, include_deleted=True)
    assert connect_calls == 1
    assert set(all_pages.keys()) == set(page_ids)
    assert all_pages[page_ids[4]] == pagestore.get(page_ids[4], include_deleted=True)


def test_run_documents_text_and_pages_csv_for_project_and_run():
    grid = {
        "rows": 2,
        "cols": 2,
        "header_rows": 1,
        "cells": [
            {"r": 0, "c": 0, "text": "Vessel"},
            {"r": 0, "c": 1, "text": "Port"},
            {"r": 1, "c": 0, "text": "Pamir"},
            {"r": 1, "c": 1, "text": "Falmouth"},
        ],
    }
    table_block = {"id": 10, "label": "Table", "kind": "box", "content": "", "points": [[0, 0]]}
    text_block = {
        "id": 11,
        "label": "Text",
        "kind": "rect",
        "content": "  Arrivals — Genova  ",
        "order_idx": 1,
        "confirmed": 1,
        "prefill_source": "ocr",
        "points": [[1, 2], [3, 4]],
    }
    grids = {10: grid}

    assert run_documents.block_table_text(table_block, grids) == "Vessel\tPort\nPamir\tFalmouth"
    assert run_documents.block_table_text(text_block, grids) == ""
    assert run_documents.block_text(table_block, grids) == "Vessel\tPort\nPamir\tFalmouth"
    assert run_documents.block_text(text_block, grids) == "Arrivals — Genova"

    pages = [
        {
            "page_id": 1,
            "rel_path": "p1.png",
            "status": "approved",
            "state": "finished",
            "blocks": [text_block, table_block],
        },
        {
            "page_id": 2,
            "rel_path": "p2.png",
            "status": "new",
            "state": "finished",
            "blocks": [],
        },
    ]
    assert run_documents.run_text({"pages": pages}, grids) == (
        "=== p1.png ===\nArrivals — Genova\n\nVessel\tPort\nPamir\tFalmouth\n\n=== p2.png ===\n"
    )

    project_csv = run_documents.pages_csv(
        pages,
        grids,
        id_column="project_id",
        id_value=7,
        status_column="page_status",
        status_key="status",
    )
    project_rows = list(csv.reader(io.StringIO(project_csv)))
    assert project_rows[0] == [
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
    assert project_rows[1] == [
        "7",
        "1",
        "p1.png",
        "approved",
        "11",
        "Text",
        "rect",
        "Arrivals — Genova",
        "1",
        "1",
        "ocr",
        "[[1, 2], [3, 4]]",
    ]
    assert project_rows[2][7] == "Vessel\tPort\nPamir\tFalmouth"
    assert project_rows[3] == ["7", "2", "p2.png", "new", "", "", "", "", "", "", "", "[]"]

    run_csv = run_documents.pages_csv(
        pages,
        grids,
        id_column="run_id",
        id_value=42,
        status_column="page_state",
        status_key="state",
    )
    run_rows = list(csv.reader(io.StringIO(run_csv)))
    assert run_rows[0][:4] == ["run_id", "page_id", "rel_path", "page_state"]
    assert run_rows[0][4:] == project_rows[0][4:]
    assert run_rows[1][:4] == ["42", "1", "p1.png", "finished"]
    assert run_rows[3][:4] == ["42", "2", "p2.png", "finished"]


def test_write_pages_pdf_logs_warning_and_falls_back_on_unreadable_image(monkeypatch, caplog):
    from app.adapters import pages as pagestore
    from app.services import pages as pagesvc

    monkeypatch.setattr(
        pagestore,
        "get_many",
        lambda pids: {
            int(pid): {"id": int(pid), "width": 200, "height": 300, "source_kind": "image"}
            for pid in pids
        },
    )

    def _boom(_row):
        raise FileNotFoundError("missing scan")

    monkeypatch.setattr(pagesvc, "load_source_image", _boom)

    pages = [
        {
            "page_id": 5,
            "blocks": [
                {
                    "id": 1,
                    "label": "Text",
                    "content": "Fallback text",
                    "points": [[10, 20], [180, 50]],
                }
            ],
        }
    ]
    with caplog.at_level(logging.WARNING, logger="app.services.searchable_pdf"):
        pdf_bytes = b"".join(searchable_pdf.write_pages_pdf(pages, {}, title="fallback"))

    assert pdf_bytes.startswith(b"%PDF-1.5")
    assert _shown_text(pdf_bytes) == ["Fallback text"]
    assert any(
        "searchable PDF: page 5 has no readable image" in r.getMessage() for r in caplog.records
    )


def test_run_export_csv_headers_and_missing_image_pdf_fallback(tmp_path, monkeypatch, caplog):
    from app.services import pages as pagesvc
    from app.services import recognition

    monkeypatch.setattr(recognition.ocrmod, "OcrEngine", FakeOcr)
    archive = tmp_path / "archive"
    archive.mkdir()
    img_path = archive / "missing.png"
    Image.new("RGB", (200, 300), "white").save(img_path)
    with TestClient(app) as client:
        project_id = client.post(
            "/api/projects", json={"name": "FallbackRun", "archive_dir": str(archive)}
        ).json()["id"]
        client.post(f"/api/projects/{project_id}/scan")
        page_id = client.get(f"/api/projects/{project_id}/pages").json()["items"][0]["id"]
        run_id = client.post(
            f"/api/projects/{project_id}/recognition-runs",
            json={
                "page_ids": [page_id],
                "engine": "ocr",
                "mode": "replace_drafts",
                "stop_policy": "none",
            },
        ).json()["id"]
        for _ in range(200):
            state = client.get(f"/api/projects/{project_id}/recognition-runs/{run_id}").json()[
                "state"
            ]
            if state not in {"queued", "running"}:
                break
            time.sleep(0.02)

        csv_payload, csv_name = recognition.export_document(run_id, "reviewed", "csv")
        assert csv_name == "missing.csv"
        rows = list(csv.reader(io.StringIO(csv_payload)))
        assert rows[0] == [
            "run_id",
            "page_id",
            "rel_path",
            "page_state",
            "block_id",
            "label",
            "kind",
            "content",
            "order",
            "confirmed",
            "source",
            "points",
        ]
        assert rows[1][0] == str(run_id)
        assert rows[1][3] == "finished"

        monkeypatch.setattr(
            pagesvc,
            "load_source_image",
            lambda _row: (_ for _ in ()).throw(FileNotFoundError("gone")),
        )
        with caplog.at_level(logging.WARNING, logger="app.services.searchable_pdf"):
            pdf_stream, pdf_name = recognition.export_document(run_id, "reviewed", "pdf")
            pdf_bytes = b"".join(pdf_stream)

        assert pdf_name == "missing.pdf"
        assert pdf_bytes.startswith(b"%PDF-1.5")
        assert _shown_text(pdf_bytes) == ["Recognized text"]
        assert any(
            f"searchable PDF: page {page_id} has no readable image" in r.getMessage()
            for r in caplog.records
        )
