"""Project-level document and archival XML export (works with or without recognition runs)."""

from __future__ import annotations

import re
from typing import Any

from ..adapters import collections as collectionstore
from ..adapters import exports as exportstore
from ..adapters import projects as projectstore
from ..errors import AppError
from . import bibliographic_metadata, docx_export, export_formats, run_documents, searchable_pdf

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
    exclude_labels: str | None = None,
    tag_mode: str = "all",
    tag_types: str | None = None,
    page_breaks: bool = True,
    line_breaks: bool = False,
    include_page_headers: bool = True,
) -> tuple[Any, str]:
    """Build a project-level export in `fmt` and return `(payload_or_stream, filename)`."""
    if fmt not in PROJECT_EXPORT_FORMATS:
        raise AppError(422, "export_invalid")

    try:
        wanted_page_ids = export_formats.parse_export_page_ids(page_ids)
        excluded_labels = export_formats.parse_export_labels(exclude_labels)
        allowed_tag_types = export_formats.parse_export_tag_filter(tag_mode, tag_types)
    except ValueError as exc:
        raise AppError(422, "export_invalid") from exc

    project = projectstore.get(project_id)
    if project is None:
        raise AppError(404, "project_not_found")

    collection_out: dict[str, Any] | None = None
    collection_suffix = ""
    collection_filter: int | str | None = None
    if collection is not None:
        if collection == "none":
            collection_filter = "none"
            collection_out = {"id": None, "name": None}
            collection_suffix = "-unassigned"
        else:
            if not collection.isdigit():
                raise AppError(400, "collection_filter_invalid")
            cid = int(collection)
            col_row = collectionstore.get(project_id, cid)
            if col_row is None:
                raise AppError(404, "collection_not_found")
            collection_filter = cid
            collection_out = {"id": cid, "name": str(col_row["name"])}
            collection_suffix = f"-{_safe_stem(str(col_row['name']), f'collection-{cid}')}"

    raw_data = exportstore.pages_with_blocks(
        project_id,
        approved_only=approved_only,
        collection_id=collection_filter,
    )

    items: list[dict[str, Any]] = []
    for item in raw_data.values():
        page = item["page"]
        pid = int(page["id"])
        if wanted_page_ids is not None and pid not in wanted_page_ids:
            continue
        blocks = item["blocks"]
        if excluded_labels:
            blocks = [b for b in blocks if str(b.get("label") or "") not in excluded_labels]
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
    metadata = bibliographic_metadata.load_metadata_from_project_row(project)
    stem = _safe_stem(project_name, f"tabularium-project-{project_id}") + collection_suffix

    if fmt == "page_zip":
        stream = export_formats.stream_archival_zip(
            items,
            xml_format="page",
            include_mets=include_mets,
            include_images=include_images,
            title=project_name,
            allowed_tag_types=allowed_tag_types,
            metadata=metadata,
        )
        return stream, f"{stem}-page.zip"

    if fmt == "alto_zip":
        stream = export_formats.stream_archival_zip(
            items,
            xml_format="alto",
            include_mets=include_mets,
            include_images=include_images,
            title=project_name,
            metadata=metadata,
        )
        return stream, f"{stem}-alto.zip"

    if fmt == "tei_xml":
        xml_bytes = export_formats.build_tei_xml(
            items,
            title=project_name,
            source_description=project_name,
            allowed_tag_types=allowed_tag_types,
            metadata=metadata,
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
        return run_documents.run_text(exported, grids), f"{stem}.txt"
    if fmt == "markdown":
        return run_documents.run_markdown(exported, grids), f"{stem}.md"
    if fmt == "csv":
        return (
            run_documents.pages_csv(
                exported_pages,
                grids,
                id_column="project_id",
                id_value=project_id,
                status_column="page_status",
                status_key="status",
            ),
            f"{stem}.csv",
        )
    page_rows = {int(item["page"]["id"]): item["page"] for item in items}
    return (
        searchable_pdf.write_pages_pdf(exported_pages, grids, title=stem, page_rows=page_rows),
        f"{stem}.pdf",
    )
