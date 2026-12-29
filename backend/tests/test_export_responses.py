"""Unit tests for the shared API export response helper module."""

from __future__ import annotations

import asyncio
import inspect
import io
import json
from typing import get_args

import pytest
from app.api import projects, recognition
from app.api._export_responses import (
    ExportFormat,
    build_export_response,
    export_attachment_headers,
)
from fastapi.responses import JSONResponse, PlainTextResponse, Response, StreamingResponse

EXPECTED_FORMATS = (
    "page_zip",
    "alto_zip",
    "tei_xml",
    "docx",
    "pdf",
    "markdown",
    "text",
    "csv",
    "json",
)


async def _collect_stream(response: StreamingResponse) -> bytes:
    chunks: list[bytes] = []
    async for chunk in response.body_iterator:
        if isinstance(chunk, bytes):
            chunks.append(chunk)
        else:
            chunks.append(chunk.encode("utf-8"))
    return b"".join(chunks)


def test_export_format_literal_covers_all_nine_formats():
    assert set(get_args(ExportFormat)) == set(EXPECTED_FORMATS)
    assert len(get_args(ExportFormat)) == 9


def test_export_attachment_headers_ascii_and_inline():
    assert export_attachment_headers("report.pdf") == {
        "Content-Disposition": "attachment; filename=\"report.pdf\"; filename*=UTF-8''report.pdf"
    }
    assert export_attachment_headers("report.json", inline=True) == {
        "Content-Disposition": "inline; filename=\"report.json\"; filename*=UTF-8''report.json"
    }
    assert export_attachment_headers("report.json", True) == {
        "Content-Disposition": "inline; filename=\"report.json\"; filename*=UTF-8''report.json"
    }


def test_export_attachment_headers_non_ascii_and_special_chars():
    filename = 'résumé "2026"? final.csv'
    headers = export_attachment_headers(filename)
    assert headers == {
        "Content-Disposition": (
            'attachment; filename="r_sum_ _2026__ final.csv"; '
            "filename*=UTF-8''r%C3%A9sum%C3%A9%20%222026%22%3F%20final.csv"
        )
    }


@pytest.mark.parametrize(
    ("fmt", "filename", "expected_media_type"),
    [
        ("page_zip", "archive.zip", "application/zip"),
        ("alto_zip", "alto.zip", "application/zip"),
        (
            "docx",
            "document.docx",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ),
        ("pdf", "document.pdf", "application/pdf"),
    ],
)
def test_build_export_response_streaming_formats(
    fmt: ExportFormat, filename: str, expected_media_type: str
):
    payload = b"binary-export-payload"
    resp = build_export_response(fmt, io.BytesIO(payload), filename)
    assert isinstance(resp, StreamingResponse)
    assert resp.media_type == expected_media_type
    assert (
        resp.headers["content-disposition"]
        == export_attachment_headers(filename)["Content-Disposition"]
    )
    assert asyncio.run(_collect_stream(resp)) == payload


def test_build_export_response_tei_xml():
    xml = "<TEI><text>hello</text></TEI>"
    resp = build_export_response("tei_xml", xml, "doc.tei.xml")
    assert type(resp) is Response
    assert resp.headers["content-type"] == "application/xml; charset=utf-8"
    assert (
        resp.headers["content-disposition"]
        == export_attachment_headers("doc.tei.xml")["Content-Disposition"]
    )
    assert resp.body == xml.encode("utf-8")


def test_build_export_response_markdown():
    md = "# Heading\n\nParagraph\n"
    resp = build_export_response("markdown", md, "doc.md")
    assert type(resp) is Response
    assert resp.headers["content-type"] == "text/markdown; charset=utf-8"
    assert (
        resp.headers["content-disposition"]
        == export_attachment_headers("doc.md")["Content-Disposition"]
    )
    assert resp.body == md.encode("utf-8")


def test_build_export_response_text():
    text = "Plain text export"
    resp = build_export_response("text", text, "doc.txt")
    assert isinstance(resp, PlainTextResponse)
    assert resp.headers["content-type"] == "text/plain; charset=utf-8"
    assert (
        resp.headers["content-disposition"]
        == export_attachment_headers("doc.txt")["Content-Disposition"]
    )
    assert resp.body == text.encode("utf-8")


def test_build_export_response_csv_adds_utf8_bom():
    csv_text = "a,b\n1,2\n"
    resp = build_export_response("csv", csv_text, "table.csv")
    assert type(resp) is Response
    assert resp.headers["content-type"] == "text/csv; charset=utf-8"
    assert (
        resp.headers["content-disposition"]
        == export_attachment_headers("table.csv")["Content-Disposition"]
    )
    assert resp.body == ("\ufeff" + csv_text).encode("utf-8")


def test_build_export_response_json_is_inline():
    data = {"pages": [{"id": 1, "text": "hello"}]}
    resp = build_export_response("json", data, "export.json")
    assert isinstance(resp, JSONResponse)
    assert resp.headers["content-type"] == "application/json"
    assert (
        resp.headers["content-disposition"]
        == export_attachment_headers("export.json", inline=True)["Content-Disposition"]
    )
    assert json.loads(resp.body) == data


def test_routers_preserve_defaults_and_remove_duplicated_helpers():
    project_sig = inspect.signature(projects.export_project_route)
    assert project_sig.parameters["format"].default == "page_zip"
    assert not hasattr(projects, "_export_attachment")

    rec_sig = inspect.signature(recognition.export_recognition_run)
    assert rec_sig.parameters["format"].default == "json"
    assert not hasattr(recognition, "_attachment")
