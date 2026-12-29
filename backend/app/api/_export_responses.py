"""Shared export format typing, Content-Disposition headers, and HTTP responses."""

from __future__ import annotations

from typing import Any, Literal
from urllib.parse import quote

from fastapi.responses import JSONResponse, PlainTextResponse, Response, StreamingResponse

ExportFormat = Literal[
    "page_zip",
    "alto_zip",
    "tei_xml",
    "docx",
    "pdf",
    "markdown",
    "text",
    "csv",
    "json",
]


def export_attachment_headers(filename: str, inline: bool = False) -> dict[str, str]:
    """`Content-Disposition` with an ASCII fallback and the UTF-8 name (RFC 6266)."""
    fallback = filename.encode("ascii", "replace").decode().replace("?", "_").replace('"', "_")
    kind = "inline" if inline else "attachment"
    return {
        "Content-Disposition": f"{kind}; filename=\"{fallback}\"; filename*=UTF-8''{quote(filename)}"
    }


def build_export_response(fmt: ExportFormat, body: Any, filename: str) -> Response:
    """Build the FastAPI response for one of the nine shared export formats."""
    if fmt in {"page_zip", "alto_zip"}:
        return StreamingResponse(
            body, media_type="application/zip", headers=export_attachment_headers(filename)
        )
    if fmt == "tei_xml":
        return Response(
            body,
            media_type="application/xml; charset=utf-8",
            headers=export_attachment_headers(filename),
        )
    if fmt == "docx":
        return StreamingResponse(
            body,
            media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            headers=export_attachment_headers(filename),
        )
    if fmt == "pdf":
        return StreamingResponse(
            body, media_type="application/pdf", headers=export_attachment_headers(filename)
        )
    if fmt == "markdown":
        return Response(
            body,
            media_type="text/markdown; charset=utf-8",
            headers=export_attachment_headers(filename),
        )
    if fmt == "text":
        return PlainTextResponse(body, headers=export_attachment_headers(filename))
    if fmt == "csv":
        return Response(
            "\ufeff" + body,
            media_type="text/csv; charset=utf-8",
            headers=export_attachment_headers(filename),
        )
    return JSONResponse(body, headers=export_attachment_headers(filename, inline=True))
