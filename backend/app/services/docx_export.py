"""Native OOXML Word (.docx) serializer built with Python standard library modules.

Produces valid WordprocessingML archives that open cleanly in Microsoft Word and
LibreOffice Writer, rendering headings, paragraphs, list items, tables, optional
page breaks, optional page headers, optional line breaks, and styled standoff tags.
"""

from __future__ import annotations

import os
import tempfile
import zipfile
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from xml.etree.ElementTree import Element, SubElement, tostring

from . import export_formats, run_documents

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
XML_NS = "http://www.w3.org/XML/1998/namespace"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types"
CP_NS = "http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
DC_NS = "http://purl.org/dc/elements/1.1/"
DCTERMS_NS = "http://purl.org/dc/terms/"
XSI_NS = "http://www.w3.org/2001/XMLSchema-instance"

_ZIP_CHUNK_BYTES = 64 * 1024
# Twentieths of a point between the margins of the A4 page declared in `w:sectPr`.
_TEXT_WIDTH = 11906 - 2 * 1440


def _content_types_xml() -> bytes:
    root = Element("Types", {"xmlns": CT_NS})
    SubElement(
        root,
        "Default",
        {
            "Extension": "rels",
            "ContentType": "application/vnd.openxmlformats-package.relationships+xml",
        },
    )
    SubElement(root, "Default", {"Extension": "xml", "ContentType": "application/xml"})
    SubElement(
        root,
        "Override",
        {
            "PartName": "/word/document.xml",
            "ContentType": (
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"
            ),
        },
    )
    SubElement(
        root,
        "Override",
        {
            "PartName": "/word/styles.xml",
            "ContentType": (
                "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"
            ),
        },
    )
    SubElement(
        root,
        "Override",
        {
            "PartName": "/docProps/core.xml",
            "ContentType": "application/vnd.openxmlformats-package.core-properties+xml",
        },
    )
    return tostring(root, encoding="utf-8", xml_declaration=True)


def _root_rels_xml() -> bytes:
    root = Element("Relationships", {"xmlns": REL_NS})
    SubElement(
        root,
        "Relationship",
        {
            "Id": "rId1",
            "Type": "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument",
            "Target": "word/document.xml",
        },
    )
    SubElement(
        root,
        "Relationship",
        {
            "Id": "rId2",
            "Type": "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties",
            "Target": "docProps/core.xml",
        },
    )
    return tostring(root, encoding="utf-8", xml_declaration=True)


def _document_rels_xml() -> bytes:
    root = Element("Relationships", {"xmlns": REL_NS})
    SubElement(
        root,
        "Relationship",
        {
            "Id": "rId1",
            "Type": "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles",
            "Target": "styles.xml",
        },
    )
    return tostring(root, encoding="utf-8", xml_declaration=True)


def _core_props_xml(title: str, now: str) -> bytes:
    root = Element(
        "cp:coreProperties",
        {
            "xmlns:cp": CP_NS,
            "xmlns:dc": DC_NS,
            "xmlns:dcterms": DCTERMS_NS,
            "xmlns:xsi": XSI_NS,
        },
    )
    SubElement(root, "dc:title").text = title
    SubElement(root, "dc:creator").text = "Tabularium"
    created = SubElement(root, "dcterms:created", {"xsi:type": "dcterms:W3CDTF"})
    created.text = now
    return export_formats.xml_document(root)


def _styles_xml() -> bytes:
    root = Element("w:styles", {"xmlns:w": W_NS})

    # Normal paragraph style
    normal = SubElement(
        root, "w:style", {"w:type": "paragraph", "w:default": "1", "w:styleId": "Normal"}
    )
    SubElement(normal, "w:name", {"w:val": "Normal"})
    ppr = SubElement(normal, "w:pPr")
    SubElement(ppr, "w:spacing", {"w:after": "120", "w:line": "276", "w:lineRule": "auto"})
    rpr = SubElement(normal, "w:rPr")
    SubElement(rpr, "w:rFonts", {"w:ascii": "Georgia", "w:hAnsi": "Georgia"})
    SubElement(rpr, "w:sz", {"w:val": "22"})

    # Heading1
    h1 = SubElement(root, "w:style", {"w:type": "paragraph", "w:styleId": "Heading1"})
    SubElement(h1, "w:name", {"w:val": "heading 1"})
    SubElement(h1, "w:basedOn", {"w:val": "Normal"})
    h1_ppr = SubElement(h1, "w:pPr")
    SubElement(h1_ppr, "w:keepNext")
    SubElement(h1_ppr, "w:spacing", {"w:before": "240", "w:after": "120"})
    SubElement(h1_ppr, "w:outlineLvl", {"w:val": "0"})
    h1_rpr = SubElement(h1, "w:rPr")
    SubElement(h1_rpr, "w:b")
    SubElement(h1_rpr, "w:sz", {"w:val": "32"})

    # Heading2
    h2 = SubElement(root, "w:style", {"w:type": "paragraph", "w:styleId": "Heading2"})
    SubElement(h2, "w:name", {"w:val": "heading 2"})
    SubElement(h2, "w:basedOn", {"w:val": "Normal"})
    h2_ppr = SubElement(h2, "w:pPr")
    SubElement(h2_ppr, "w:keepNext")
    SubElement(h2_ppr, "w:spacing", {"w:before": "200", "w:after": "80"})
    SubElement(h2_ppr, "w:outlineLvl", {"w:val": "1"})
    h2_rpr = SubElement(h2, "w:rPr")
    SubElement(h2_rpr, "w:b")
    SubElement(h2_rpr, "w:sz", {"w:val": "26"})

    # ListParagraph
    lp = SubElement(root, "w:style", {"w:type": "paragraph", "w:styleId": "ListParagraph"})
    SubElement(lp, "w:name", {"w:val": "List Paragraph"})
    SubElement(lp, "w:basedOn", {"w:val": "Normal"})
    lp_ppr = SubElement(lp, "w:pPr")
    SubElement(lp_ppr, "w:spacing", {"w:after": "60"})
    SubElement(lp_ppr, "w:ind", {"w:left": "360", "w:hanging": "180"})

    # PageHeader (subtle page reference above each scan's blocks)
    ph = SubElement(root, "w:style", {"w:type": "paragraph", "w:styleId": "PageHeader"})
    SubElement(ph, "w:name", {"w:val": "Page Header"})
    SubElement(ph, "w:basedOn", {"w:val": "Normal"})
    ph_ppr = SubElement(ph, "w:pPr")
    ph_bdr = SubElement(ph_ppr, "w:pBdr")
    SubElement(
        ph_bdr,
        "w:bottom",
        {"w:val": "single", "w:sz": "4", "w:space": "4", "w:color": "D6D1C7"},
    )
    SubElement(ph_ppr, "w:spacing", {"w:before": "120", "w:after": "100"})
    ph_rpr = SubElement(ph, "w:rPr")
    SubElement(ph_rpr, "w:color", {"w:val": "6B655E"})
    SubElement(ph_rpr, "w:sz", {"w:val": "18"})

    return tostring(root, encoding="utf-8", xml_declaration=True)


def _append_run_text(
    p_el: Element,
    text: str,
    *,
    line_breaks: bool,
    italic: bool = False,
    bold: bool = False,
    strike: bool = False,
    superscript: bool = False,
    dotted_underline: bool = False,
    color: str | None = None,
) -> None:
    if not text:
        return
    r_el = SubElement(p_el, "w:r")
    if italic or bold or strike or superscript or dotted_underline or color:
        rpr = SubElement(r_el, "w:rPr")
        if bold:
            SubElement(rpr, "w:b")
        if italic:
            SubElement(rpr, "w:i")
        if strike:
            SubElement(rpr, "w:strike")
        if dotted_underline:
            SubElement(rpr, "w:u", {"w:val": "dotted"})
        if color:
            SubElement(rpr, "w:color", {"w:val": color})
        if superscript:
            SubElement(rpr, "w:vertAlign", {"w:val": "superscript"})

    if line_breaks and "\n" in text:
        lines = text.split("\n")
        for idx, line in enumerate(lines):
            if idx > 0:
                SubElement(r_el, "w:br")
            if line:
                t_el = SubElement(r_el, "w:t", {"xml:space": "preserve"})
                t_el.text = line
    else:
        normalized = " ".join(text.splitlines()) if not line_breaks else text
        if normalized:
            t_el = SubElement(r_el, "w:t", {"xml:space": "preserve"})
            t_el.text = normalized


def _append_tagged_runs(
    p_el: Element,
    text: str,
    tags: list[dict[str, Any]],
    *,
    line_breaks: bool,
) -> None:
    if not text:
        return
    if not tags:
        _append_run_text(p_el, text, line_breaks=line_breaks)
        return

    segments = export_formats.segment_tagged_text(text, tags)
    # Track which tag IDs have already emitted opening/closing markers so split
    # overlapping spans only emit brackets/expansions once at the tag's edges.
    starts_at: dict[int, list[dict[str, Any]]] = {}
    ends_at: dict[int, list[dict[str, Any]]] = {}
    for tag in tags:
        s = int(tag.get("start_offset", 0))
        e = int(tag.get("end_offset", 0))
        if 0 <= s < e <= len(text):
            starts_at.setdefault(s, []).append(tag)
            ends_at.setdefault(e, []).append(tag)

    for seg_start, seg_end, seg_text, covering in segments:
        for tag in starts_at.get(seg_start, []):
            ttype = str(tag.get("tag_type") or "")
            if ttype == "unclear":
                _append_run_text(p_el, "[", line_breaks=False, italic=True, color="6B655E")
            elif ttype == "gap":
                _append_run_text(p_el, "[", line_breaks=False, italic=True, color="6B655E")

        types = {str(t.get("tag_type") or "") for t in covering}
        is_unclear = "unclear" in types
        is_gap = "gap" in types
        _append_run_text(
            p_el,
            seg_text,
            line_breaks=line_breaks,
            italic=is_unclear or is_gap,
            strike="strikethrough" in types,
            superscript="superscript" in types,
            dotted_underline="abbreviation" in types,
            color="6B655E" if (is_unclear or is_gap) else None,
        )

        for tag in ends_at.get(seg_end, []):
            ttype = str(tag.get("tag_type") or "")
            raw_attrs = tag.get("attrs")
            attrs: dict[str, Any] = raw_attrs if isinstance(raw_attrs, dict) else {}
            if ttype == "unclear":
                _append_run_text(p_el, "?]", line_breaks=False, italic=True, color="6B655E")
            elif ttype == "gap":
                reason = str(attrs.get("reason") or "").strip()
                suffix = f"… {reason}]" if reason else "…]"
                _append_run_text(p_el, suffix, line_breaks=False, italic=True, color="6B655E")
            elif ttype == "abbreviation":
                expansion = str(attrs.get("expansion") or "").strip()
                if expansion:
                    _append_run_text(
                        p_el, f" ({expansion})", line_breaks=False, italic=True, color="6B655E"
                    )


def _append_paragraph(
    body: Element,
    text: str,
    tags: list[dict[str, Any]],
    *,
    style: str | None = None,
    prefix: str = "",
    line_breaks: bool = False,
) -> None:
    p_el = SubElement(body, "w:p")
    if style:
        ppr = SubElement(p_el, "w:pPr")
        SubElement(ppr, "w:pStyle", {"w:val": style})
    if prefix:
        _append_run_text(p_el, prefix, line_breaks=False)
    _append_tagged_runs(p_el, text, tags, line_breaks=line_breaks)


def _append_table(body: Element, table: run_documents.TableRows) -> None:
    if not table.rows:
        return
    width = max((len(row) for row in table.rows), default=0)
    if width <= 0:
        return

    tbl = SubElement(body, "w:tbl")
    tbl_pr = SubElement(tbl, "w:tblPr")
    SubElement(tbl_pr, "w:tblW", {"w:w": "5000", "w:type": "pct"})
    borders = SubElement(tbl_pr, "w:tblBorders")
    for side in ("top", "left", "bottom", "right", "insideH", "insideV"):
        SubElement(
            borders,
            f"w:{side}",
            {"w:val": "single", "w:sz": "4", "w:space": "0", "w:color": "C8C2B8"},
        )

    grid = SubElement(tbl, "w:tblGrid")
    for _ in range(width):
        SubElement(grid, "w:gridCol", {"w:w": str(_TEXT_WIDTH // width)})

    for r_idx, row in enumerate(table.rows):
        tr = SubElement(tbl, "w:tr")
        is_header = r_idx < table.header_rows
        if is_header:
            tr_pr = SubElement(tr, "w:trPr")
            SubElement(tr_pr, "w:tblHeader")
        padded = row + [""] * (width - len(row))
        for cell_text in padded:
            tc = SubElement(tr, "w:tc")
            if is_header:
                tc_pr = SubElement(tc, "w:tcPr")
                SubElement(
                    tc_pr,
                    "w:shd",
                    {"w:val": "clear", "w:color": "auto", "w:fill": "F4F1EC"},
                )
            p_el = SubElement(tc, "w:p")
            if cell_text:
                _append_run_text(p_el, str(cell_text), line_breaks=True, bold=is_header)

    # Word joins two tables that touch into one.
    SubElement(body, "w:p")


def build_document_xml(
    items: list[dict[str, Any]],
    *,
    page_breaks: bool = True,
    line_breaks: bool = False,
    include_page_headers: bool = True,
    allowed_tag_types: set[str] | None = None,
) -> bytes:
    """Serialize exported pages/blocks/tables/tags into WordprocessingML `word/document.xml`."""
    root = Element("w:document", {"xmlns:w": W_NS, "xmlns:r": R_NS})
    body = SubElement(root, "w:body")

    for page_idx, item in enumerate(items):
        if page_idx > 0 and page_breaks:
            br_p = SubElement(body, "w:p")
            br_r = SubElement(br_p, "w:r")
            SubElement(br_r, "w:br", {"w:type": "page"})

        page = item["page"]
        if include_page_headers:
            header_text = run_documents.page_label(
                {
                    "page_id": page.get("id", page.get("page_id", page_idx + 1)),
                    "rel_path": page.get("rel_path") or "",
                    "pdf_page": page.get("pdf_page"),
                }
            )
            _append_paragraph(body, header_text, [], style="PageHeader", line_breaks=False)

        tables_map = item.get("tables") or {}
        tags_map = item.get("tags") or {}
        for block in export_formats._sorted_blocks(item.get("blocks") or []):  # noqa: SLF001
            label = str(block.get("label") or "Text")
            bid = block.get("id")
            grid = (
                tables_map.get(int(bid))
                if bid is not None and int(bid) in tables_map
                else block.get("grid")
            )
            if label == run_documents.TABLE:
                table = run_documents.block_table(block, grid)
                if table is not None:
                    _append_table(body, table)
                    continue

            content = str(block.get("content") or "")
            if not content.strip():
                continue

            raw_tags = tags_map.get(int(bid), []) if bid is not None else []
            active_tags = export_formats.filter_block_tags(raw_tags, allowed_tag_types)

            if label in run_documents.HEADING_1:
                _append_paragraph(
                    body, content, active_tags, style="Heading1", line_breaks=line_breaks
                )
            elif label in run_documents.HEADING_2:
                _append_paragraph(
                    body, content, active_tags, style="Heading2", line_breaks=line_breaks
                )
            elif label in run_documents.LIST_ITEM:
                _append_paragraph(
                    body,
                    content,
                    active_tags,
                    style="ListParagraph",
                    prefix="• ",
                    line_breaks=line_breaks,
                )
            else:
                _append_paragraph(body, content, active_tags, line_breaks=line_breaks)

    sect_pr = SubElement(body, "w:sectPr")
    SubElement(sect_pr, "w:pgSz", {"w:w": "11906", "w:h": "16838"})
    SubElement(
        sect_pr,
        "w:pgMar",
        {"w:top": "1440", "w:right": "1440", "w:bottom": "1440", "w:left": "1440"},
    )
    return export_formats.xml_document(root)


def stream_docx(
    items: list[dict[str, Any]],
    *,
    title: str,
    page_breaks: bool = True,
    line_breaks: bool = False,
    include_page_headers: bool = True,
    allowed_tag_types: set[str] | None = None,
    now: str | None = None,
) -> Iterator[bytes]:
    """Build a `.docx` archive in a temporary file and stream it in chunks."""
    timestamp = now or datetime.now(UTC).replace(microsecond=0).strftime("%Y-%m-%dT%H:%M:%SZ")
    fd, tmp_name = tempfile.mkstemp(prefix="tabularium-export-", suffix=".docx")
    os.close(fd)
    tmp_path = Path(tmp_name)

    try:
        doc_xml = build_document_xml(
            items,
            page_breaks=page_breaks,
            line_breaks=line_breaks,
            include_page_headers=include_page_headers,
            allowed_tag_types=allowed_tag_types,
        )
        with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("[Content_Types].xml", _content_types_xml())
            zf.writestr("_rels/.rels", _root_rels_xml())
            zf.writestr("docProps/core.xml", _core_props_xml(title, timestamp))
            zf.writestr("word/_rels/document.xml.rels", _document_rels_xml())
            zf.writestr("word/styles.xml", _styles_xml())
            zf.writestr("word/document.xml", doc_xml)

        with tmp_path.open("rb") as fh:
            while chunk := fh.read(_ZIP_CHUNK_BYTES):
                yield chunk
    finally:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
