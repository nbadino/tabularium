"""Project-level document and archival XML export (works with or without recognition runs)."""

from __future__ import annotations

import csv
import io
import json
import logging
import re
from typing import Any

from ..adapters import collections as collectionstore
from ..adapters import exports as exportstore
from ..adapters import pages as pagestore
from ..adapters import projects as projectstore
from ..errors import AppError
from . import docx_export, export_formats, run_documents, searchable_pdf
from . import pages as pagesvc
from . import recognition as recognitionsvc

log = logging.getLogger(__name__)

PROJECT_EXPORT_FORMATS = (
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
_UNSAFE_RE = re.compile(r"[^\w.\- ]+", re.UNICODE)


def _safe_stem(name: str, fallback: str) -> str:
    cleaned = _UNSAFE_RE.sub("_", (name or "").strip()).strip(" ._")
    return cleaned[:100] if cleaned else fallback


def export_project(
    project_id: int,
    *,
    fmt: str,
    collection: str | None = None,
    approved_only: bool = False,
    include_mets: bool = True,
    include_images: bool = False,
    page_ids: str | None = None,
    labels: str | None = None,
    tag_mode: str = "all",
    tag_types: str | None = None,
    page_breaks: bool = True,
    line_breaks: bool = False,
    include_page_headers: bool = True,
    lang: str | None = None,
) -> tuple[Any, str]:
    """Build a project-level export in `fmt` and return `(payload_or_stream, filename)`."""
    if fmt not in PROJECT_EXPORT_FORMATS:
        raise AppError(422, "export_invalid")

    try:
        wanted_page_ids = export_formats.parse_export_page_ids(page_ids)
        wanted_labels = export_formats.parse_export_labels(labels)
        allowed_tag_types = export_formats.parse_export_tag_filter(tag_mode, tag_types)
    except ValueError as exc:
        raise AppError(422, "export_invalid") from exc

    project = projectstore.get(project_id)
    if project is None:
        raise AppError(404, "project_not_found")

    collection_out: dict[str, Any] | None = None
    collection_suffix = ""
    if collection is not None:
        if collection == "none":
            wanted: int | None = None
            collection_out = {"id": None, "name": None}
            collection_suffix = "-unassigned"
        else:
            if not collection.isdigit():
                raise AppError(400, "collection_filter_invalid")
            cid = int(collection)
            col_row = collectionstore.get(project_id, cid)
            if col_row is None:
                raise AppError(404, "collection_not_found")
            wanted = cid
            collection_out = {"id": cid, "name": str(col_row["name"])}
            collection_suffix = f"-{_safe_stem(str(col_row['name']), f'collection-{cid}')}"

    raw_data = exportstore.pages_with_blocks(project_id)
    of_page = collectionstore.page_collections(project_id) if collection is not None else {}

    items: list[dict[str, Any]] = []
    for item in raw_data.values():
        page = item["page"]
        pid = int(page["id"])
        if collection is not None and of_page.get(pid) != wanted:
            continue
        if approved_only and str(page.get("status") or "") not in {"approved", "exported"}:
            continue
        if wanted_page_ids is not None and pid not in wanted_page_ids:
            continue
        blocks = item["blocks"]
        if wanted_labels is not None:
            blocks = [b for b in blocks if str(b.get("label") or "") in wanted_labels]
        kept_ids = {int(b["id"]) for b in blocks if b.get("id") is not None}
        tables = {bid: grid for bid, grid in (item.get("tables") or {}).items() if bid in kept_ids}
        tags = {
            bid: export_formats.filter_block_tags(btags, allowed_tag_types)
            for bid, btags in (item.get("tags") or {}).items()
            if bid in kept_ids
        }
        items.append(
            {
                "page": page,
                "blocks": blocks,
                "tables": tables,
                "tags": tags,
                "comments": item.get("comments") or {},
            }
        )

    if not items:
        raise AppError(400, "export_no_pages")

    project_name = str(project.get("name") or f"project-{project_id}")
    stem = _safe_stem(project_name, f"tabularium-project-{project_id}") + collection_suffix

    if fmt == "page_zip":
        stream = export_formats.stream_archival_zip(
            items,
            xml_format="page",
            include_mets=include_mets,
            include_images=include_images,
            title=project_name,
            allowed_tag_types=allowed_tag_types,
        )
        return stream, f"{stem}-page.zip"

    if fmt == "alto_zip":
        stream = export_formats.stream_archival_zip(
            items,
            xml_format="alto",
            include_mets=include_mets,
            include_images=include_images,
            title=project_name,
        )
        return stream, f"{stem}-alto.zip"

    if fmt == "tei_xml":
        xml_bytes = export_formats.build_tei_xml(
            items,
            title=project_name,
            source_description=project_name,
            allowed_tag_types=allowed_tag_types,
        )
        return xml_bytes, f"{stem}-tei.xml"

    if fmt == "docx":
        stream = docx_export.stream_docx(
            items,
            title=project_name,
            page_breaks=page_breaks,
            line_breaks=line_breaks,
            include_page_headers=include_page_headers,
            allowed_tag_types=allowed_tag_types,
        )
        return stream, f"{stem}.docx"

    grids: dict[int, dict[str, Any]] = {}
    exported_pages: list[dict[str, Any]] = []
    for item in items:
        page = item["page"]
        tables = item.get("tables") or {}
        grids.update(tables)
        blocks_out: list[dict[str, Any]] = []
        for block in item["blocks"]:
            value = dict(block)
            value["points"] = export_formats._points(value.get("points"))  # noqa: SLF001
            bid = value.get("id")
            if bid is not None and int(bid) in tables:
                value["grid"] = tables[int(bid)]
            blocks_out.append(value)
        exported_pages.append(
            {
                "page_id": int(page["id"]),
                "rel_path": str(page.get("rel_path") or ""),
                "pdf_page": page.get("pdf_page"),
                "status": str(page.get("status") or ""),
                "state": str(page.get("status") or ""),
                "blocks": blocks_out,
            }
        )

    exported: dict[str, Any] = {
        "schema": "tabularium-project-export/v1",
        "project": {"id": int(project["id"]), "name": project_name},
        "approved_only": approved_only,
        "collection": collection_out,
        "pages": exported_pages,
    }

    if fmt == "json":
        return exported, f"{stem}.json"
    if fmt == "text":
        return recognitionsvc._run_text(exported, grids), f"{stem}.txt"  # noqa: SLF001
    if fmt == "markdown":
        return run_documents.run_markdown(exported, grids), f"{stem}.md"
    if fmt == "csv":
        return _project_csv(project_id, exported_pages, grids), f"{stem}.csv"
    return _project_pdf(exported_pages, grids, title=stem), f"{stem}.pdf"


def _project_csv(
    project_id: int,
    pages: list[dict[str, Any]],
    grids: dict[int, dict[str, Any]],
) -> str:
    output = io.StringIO(newline="")
    writer = csv.writer(output)
    writer.writerow(
        (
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
        )
    )
    for page in pages:
        blocks = page["blocks"] or [{}]
        for block in blocks:
            writer.writerow(
                (
                    project_id,
                    page["page_id"],
                    page["rel_path"],
                    page["status"],
                    block.get("id", ""),
                    block.get("label", ""),
                    block.get("kind", ""),
                    recognitionsvc._block_text(block, grids) if block else "",  # noqa: SLF001
                    block.get("order_idx", ""),
                    block.get("confirmed", ""),
                    block.get("prefill_source", ""),
                    json.dumps(block.get("points", []), ensure_ascii=False),
                )
            )
    return output.getvalue()


def _project_pdf(
    pages: list[dict[str, Any]],
    grids: dict[int, dict[str, Any]],
    *,
    title: str,
):
    def page_inputs():
        for page in pages:
            row = pagestore.get(int(page["page_id"]))
            image = None
            if row is not None:
                try:
                    image = pagesvc.load_source_image(row)
                except Exception:  # noqa: BLE001
                    log.warning(
                        "searchable PDF: page %s has no readable image",
                        page["page_id"],
                        exc_info=True,
                    )
            yield searchable_pdf.PdfPageInput(
                image=image,
                dpi=searchable_pdf.page_dpi(row, image),
                blocks=page["blocks"],
                grids=grids,
                size_px=(int(row["width"] or 0), int(row["height"] or 0)) if row else None,
            )

    return searchable_pdf.write_pdf(page_inputs(), title=title)
