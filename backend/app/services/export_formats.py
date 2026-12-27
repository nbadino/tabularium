"""Model-independent exporters (COCO layout, canonical JSON, PAGE XML 2019-07-15, ALTO v4, METS ZIP)."""

from __future__ import annotations

import io
import json
import mimetypes
import os
import tempfile
import zipfile
from collections.abc import Iterable, Iterator
from datetime import datetime, timezone
from html import escape
from pathlib import Path
from typing import Any
from xml.etree.ElementTree import Element, ElementTree, SubElement, tostring

from . import run_documents
from .annotation_schema import from_records
from .dataset_builder import _project_dir, collect_pages_with_blocks, parse_points
from .standoff import format_page_xml_custom

PAGE_NS = "http://schema.primaresearch.org/PAGE/gts/pagecontent/2019-07-15"
ALTO_NS = "http://www.loc.gov/standards/alto/ns-v4#"
METS_NS = "http://www.loc.gov/METS/"
XLINK_NS = "http://www.w3.org/1999/xlink"

_ZIP_CHUNK_BYTES = 64 * 1024


def _bbox(points: list[list[float]]) -> list[float]:
    xs, ys = [float(p[0]) for p in points], [float(p[1]) for p in points]
    x1, y1, x2, y2 = min(xs), min(ys), max(xs), max(ys)
    return [x1, y1, max(0.0, x2 - x1), max(0.0, y2 - y1)]


def _points(raw: Any) -> list[list[float]]:
    if isinstance(raw, list):
        pts = raw
    else:
        pts = parse_points(str(raw or "[]"))
    out: list[list[float]] = []
    for p in pts:
        if isinstance(p, (list, tuple)) and len(p) >= 2:
            try:
                out.append([float(p[0]), float(p[1])])
            except (TypeError, ValueError):
                continue
    return out


def _polygon(points: list[list[float]]) -> list[list[float]]:
    if len(points) == 2:
        (x1, y1), (x2, y2) = points
        return [[x1, y1], [x2, y1], [x2, y2], [x1, y2]]
    return points


def _points_attr(points: list[list[float]]) -> str:
    return " ".join(f"{int(round(x))},{int(round(y))}" for x, y in points)


def _rect_points(x0: float, y0: float, x1: float, y1: float) -> str:
    ix0, iy0, ix1, iy1 = int(round(x0)), int(round(y0)), int(round(x1)), int(round(y1))
    return f"{ix0},{iy0} {ix1},{iy0} {ix1},{iy1} {ix0},{iy1}"


def _sorted_blocks(blocks: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    def key(block: dict[str, Any]) -> tuple[int, int]:
        raw_order = block.get("order_idx")
        try:
            order = int(raw_order) if raw_order is not None else 2147483647
        except (TypeError, ValueError):
            order = 2147483647
        try:
            bid = int(block.get("id") or 0)
        except (TypeError, ValueError):
            bid = 0
        return (order, bid)

    return sorted(blocks, key=key)


def _text_lines(content: Any) -> list[str]:
    text = str(content or "")
    if not text.strip():
        return []
    lines = [line.strip() for line in text.splitlines()]
    return [line for line in lines if line]


def _line_boxes(box: list[float], count: int) -> list[tuple[float, float, float, float]]:
    """Divide a block bounding box [x, y, w, h] proportionally across `count` text lines."""
    x, y, w, h = box
    n = max(1, count)
    step = h / n if h > 0 else 0.0
    result: list[tuple[float, float, float, float]] = []
    for i in range(n):
        ly0 = y + i * step
        ly1 = y + (i + 1) * step
        result.append((x, ly0, w, max(0.0, ly1 - ly0)))
    return result


def _normalized_lines(grid: dict[str, Any], key: str, count: int) -> list[float]:
    values = grid.get(key) or []
    if len(values) == count + 1:
        try:
            return [min(1.0, max(0.0, float(v))) for v in values]
        except (TypeError, ValueError):
            pass
    return [i / count for i in range(count + 1)]


def _table_cells(
    block: dict[str, Any],
    grid: dict[str, Any] | None,
    box: list[float],
) -> list[tuple[int, int, int, int, float, float, float, float, str]]:
    """Extract table cells as `(row, col, row_span, col_span, x0, y0, x1, y1, text)` in pixel coords."""
    bx, by, bw, bh = box
    resolved = grid or (block.get("grid") if isinstance(block.get("grid"), dict) else None)
    if resolved:
        rows_n = int(resolved.get("rows", 0) or 0)
        cols_n = int(resolved.get("cols", 0) or 0)
        raw_cells = [c for c in resolved.get("cells", []) if isinstance(c, dict)]
        if rows_n > 0 and cols_n > 0 and raw_cells:
            phantom = {
                int(c) for c in resolved.get("phantom_cols", []) if str(c).lstrip("-").isdigit()
            }
            hlines = _normalized_lines(resolved, "hlines", rows_n)
            vlines = _normalized_lines(resolved, "vlines", cols_n)
            bent = resolved.get("row_columns") or []
            cells_out: list[tuple[int, int, int, int, float, float, float, float, str]] = []
            for cell in raw_cells:
                r = int(cell.get("r", 0) or 0)
                c = int(cell.get("c", 0) or 0)
                if not (0 <= r < rows_n and 0 <= c < cols_n) or c in phantom:
                    continue
                rowspan = max(1, int(cell.get("rowspan", 1) or 1))
                colspan = max(1, int(cell.get("colspan", 1) or 1))
                r1 = min(rows_n, r + rowspan)
                c1 = min(cols_n, c + colspan)
                row_v = vlines
                if r < len(bent) and len(bent[r]) == cols_n + 1:
                    try:
                        row_v = [min(1.0, max(0.0, float(v))) for v in bent[r]]
                    except (TypeError, ValueError):
                        row_v = vlines
                x0 = bx + row_v[c] * bw
                x1 = bx + row_v[c1] * bw
                y0 = by + hlines[r] * bh
                y1 = by + hlines[r1] * bh
                text = str(cell.get("text", "") or "").strip()
                cells_out.append((r, c, rowspan, colspan, x0, y0, x1, y1, text))
            cells_out.sort(key=lambda item: (item[0], item[1]))
            return cells_out

    if block.get("label") == "Table":
        table = run_documents.html_table_rows(str(block.get("content") or ""))
        if table and table.rows:
            rows_n = len(table.rows)
            cols_n = max((len(row) for row in table.rows), default=0)
            if cols_n > 0:
                cells_out = []
                for r, row in enumerate(table.rows):
                    for c, text in enumerate(row):
                        x0 = bx + (c / cols_n) * bw
                        x1 = bx + ((c + 1) / cols_n) * bw
                        y0 = by + (r / rows_n) * bh
                        y1 = by + ((r + 1) / rows_n) * bh
                        cells_out.append((r, c, 1, 1, x0, y0, x1, y1, str(text or "").strip()))
                return cells_out
    return []


def _append_page_text_lines(
    parent: Element,
    prefix: str,
    lines: list[str],
    box: list[float],
) -> None:
    for idx, line_text in enumerate(lines, start=1):
        lx, ly, lw, lh = _line_boxes(box, len(lines))[idx - 1]
        line_el = SubElement(parent, "TextLine", {"id": f"{prefix}_l{idx}"})
        SubElement(line_el, "Coords", {"points": _rect_points(lx, ly, lx + lw, ly + lh)})
        baseline_y = int(round(ly + lh * 0.85))
        SubElement(
            line_el,
            "Baseline",
            {"points": f"{int(round(lx))},{baseline_y} {int(round(lx + lw))},{baseline_y}"},
        )
        SubElement(SubElement(line_el, "TextEquiv"), "Unicode").text = line_text


def build_page_xml(
    page: dict[str, Any],
    blocks: Iterable[dict[str, Any]],
    tables: dict[int, dict[str, Any]] | None = None,
    *,
    tags: dict[int, list[dict[str, Any]]] | None = None,
    image_filename: str | None = None,
    now: str | None = None,
) -> bytes:
    """Serialize one page into PAGE XML 2019-07-15 with ReadingOrder, TableRegion cells, and TextLines."""
    timestamp = now or datetime.now(timezone.utc).replace(microsecond=0).isoformat()
    tables_map = tables or {}
    root = Element("PcGts", {"xmlns": PAGE_NS})
    meta = SubElement(root, "Metadata")
    SubElement(meta, "Creator").text = "Tabularium"
    SubElement(meta, "Created").text = timestamp
    SubElement(meta, "LastChange").text = timestamp

    img_name = image_filename or str(
        page.get("rel_path") or Path(str(page.get("abs_path") or "")).name
    )
    page_el = SubElement(
        root,
        "Page",
        {
            "imageFilename": img_name,
            "imageWidth": str(int(page.get("width") or 0)),
            "imageHeight": str(int(page.get("height") or 0)),
        },
    )

    ordered: list[tuple[dict[str, Any], list[list[float]], list[float], str]] = []
    for idx, block in enumerate(_sorted_blocks(blocks), start=1):
        pts = _points(block.get("points"))
        if len(pts) < 2:
            continue
        poly = _polygon(pts)
        box = _bbox(poly)
        bid = block.get("id")
        region_id = f"b{bid}" if bid is not None else f"b_{idx}"
        ordered.append((block, poly, box, region_id))

    if ordered:
        ro = SubElement(page_el, "ReadingOrder")
        group = SubElement(ro, "OrderedGroup", {"id": "ro_1"})
        for order_index, (_, _, _, region_id) in enumerate(ordered):
            SubElement(
                group,
                "RegionRefIndexed",
                {"index": str(order_index), "regionRef": region_id},
            )

    for block, poly, box, region_id in ordered:
        label = str(block.get("label") or "Text")
        bid = block.get("id")
        grid = tables_map.get(int(bid)) if bid is not None and int(bid) in tables_map else None
        cells = _table_cells(block, grid, box) if label == "Table" else []
        if label == "Table" and cells:
            table_el = SubElement(
                page_el,
                "TableRegion",
                {"id": region_id, "custom": f"structure {{type:{label};}}"},
            )
            SubElement(table_el, "Coords", {"points": _points_attr(poly)})
            for r, c, rowspan, colspan, x0, y0, x1, y1, text in cells:
                cell_id = f"{region_id}_r{r}_c{c}"
                cell_el = SubElement(
                    table_el,
                    "TableCellRegion",
                    {
                        "id": cell_id,
                        "row": str(r),
                        "col": str(c),
                        "rowSpan": str(rowspan),
                        "colSpan": str(colspan),
                    },
                )
                SubElement(cell_el, "Coords", {"points": _rect_points(x0, y0, x1, y1)})
                cell_lines = _text_lines(text)
                if cell_lines:
                    _append_page_text_lines(
                        cell_el, cell_id, cell_lines, [x0, y0, max(0.0, x1 - x0), max(0.0, y1 - y0)]
                    )
                    SubElement(SubElement(cell_el, "TextEquiv"), "Unicode").text = text
        else:
            block_tags = (tags or {}).get(bid) or [] if bid is not None else []
            custom_attr = format_page_xml_custom(label, block_tags)
            region = SubElement(
                page_el,
                "TextRegion",
                {"id": region_id, "custom": custom_attr},
            )
            SubElement(region, "Coords", {"points": _points_attr(poly)})
            lines = _text_lines(block.get("content"))
            if lines:
                _append_page_text_lines(region, region_id, lines, box)
            if block.get("content"):
                SubElement(SubElement(region, "TextEquiv"), "Unicode").text = str(block["content"])

    return tostring(root, encoding="utf-8", xml_declaration=True)


def _alto_box_attrs(x: float, y: float, w: float, h: float) -> dict[str, str]:
    return {
        "HPOS": str(int(round(x))),
        "VPOS": str(int(round(y))),
        "WIDTH": str(int(round(max(0.0, w)))),
        "HEIGHT": str(int(round(max(0.0, h)))),
    }


def _append_alto_text_lines(
    block_el: Element,
    prefix: str,
    lines: list[str],
    box: list[float],
) -> None:
    boxes = _line_boxes(box, len(lines))
    for idx, (line_text, (lx, ly, lw, lh)) in enumerate(zip(lines, boxes), start=1):
        attrs = _alto_box_attrs(lx, ly, lw, lh)
        line_el = SubElement(block_el, "TextLine", {"ID": f"{prefix}_l{idx}", **attrs})
        SubElement(line_el, "String", {"CONTENT": line_text, **attrs})


def _append_alto_page(
    layout: Element,
    page: dict[str, Any],
    blocks: Iterable[dict[str, Any]],
    tables: dict[int, dict[str, Any]] | None = None,
    *,
    physical_img_nr: int = 1,
) -> Element:
    tables_map = tables or {}
    width = str(int(page.get("width") or 0))
    height = str(int(page.get("height") or 0))
    page_el = SubElement(
        layout,
        "Page",
        {
            "ID": f"p{page.get('id', physical_img_nr)}",
            "WIDTH": width,
            "HEIGHT": height,
            "PHYSICAL_IMG_NR": str(physical_img_nr),
        },
    )
    space = SubElement(
        page_el,
        "PrintSpace",
        {"HPOS": "0", "VPOS": "0", "WIDTH": width, "HEIGHT": height},
    )
    for idx, block in enumerate(_sorted_blocks(blocks), start=1):
        pts = _points(block.get("points"))
        if len(pts) < 2:
            continue
        box = _bbox(pts)
        bid = block.get("id")
        block_id = f"b{bid}" if bid is not None else f"b_{idx}"
        box_attrs = _alto_box_attrs(*box)
        label = str(block.get("label") or "Text")
        grid = tables_map.get(int(bid)) if bid is not None and int(bid) in tables_map else None
        cells = _table_cells(block, grid, box) if label == "Table" else []
        if label == "Table" and cells:
            composed = SubElement(
                space, "ComposedBlock", {"ID": block_id, "TYPE": "table", **box_attrs}
            )
            for r, c, _rowspan, _colspan, x0, y0, x1, y1, text in cells:
                cell_id = f"{block_id}_r{r}_c{c}"
                cell_box = [x0, y0, max(0.0, x1 - x0), max(0.0, y1 - y0)]
                cell_block = SubElement(
                    composed, "TextBlock", {"ID": cell_id, **_alto_box_attrs(*cell_box)}
                )
                cell_lines = _text_lines(text)
                if cell_lines:
                    _append_alto_text_lines(cell_block, cell_id, cell_lines, cell_box)
        else:
            region = SubElement(space, "TextBlock", {"ID": block_id, **box_attrs})
            lines = _text_lines(block.get("content"))
            if lines:
                _append_alto_text_lines(region, block_id, lines, box)
    return page_el


def build_alto_xml(
    page: dict[str, Any],
    blocks: Iterable[dict[str, Any]],
    tables: dict[int, dict[str, Any]] | None = None,
    *,
    physical_img_nr: int = 1,
) -> bytes:
    """Serialize one page into an ALTO v4 XML document."""
    root = Element("alto", {"xmlns": ALTO_NS})
    layout = SubElement(root, "Layout")
    _append_alto_page(layout, page, blocks, tables, physical_img_nr=physical_img_nr)
    return tostring(root, encoding="utf-8", xml_declaration=True)


def build_mets_xml(
    entries: list[dict[str, Any]],
    *,
    title: str | None = None,
    xml_format: str = "PAGE",
    now: str | None = None,
) -> bytes:
    """Generate a METS XML manifest (`METS.xml`) listing exported per-page XML files and optional images."""
    timestamp = now or datetime.now(timezone.utc).replace(microsecond=0).isoformat()
    attrs = {"xmlns": METS_NS, "xmlns:xlink": XLINK_NS}
    if title:
        attrs["LABEL"] = title
    root = Element("mets", attrs)

    hdr = SubElement(root, "metsHdr", {"CREATEDATE": timestamp})
    agent = SubElement(hdr, "agent", {"ROLE": "CREATOR", "TYPE": "OTHER", "OTHERTYPE": "SOFTWARE"})
    SubElement(agent, "name").text = "Tabularium"

    file_sec = SubElement(root, "fileSec")
    xml_grp = SubElement(file_sec, "fileGrp", {"ID": "export", "USE": xml_format.upper()})
    has_images = any(entry.get("image_href") for entry in entries)
    img_grp = (
        SubElement(file_sec, "fileGrp", {"ID": "image", "USE": "IMAGE"}) if has_images else None
    )

    for idx, entry in enumerate(entries, start=1):
        xml_id = f"xml_{idx}"
        xml_file = SubElement(xml_grp, "file", {"ID": xml_id, "MIMETYPE": "application/xml"})
        SubElement(
            xml_file,
            "FLocat",
            {"LOCTYPE": "OTHER", "OTHERLOCTYPE": "SYSTEM", "xlink:href": str(entry["xml_href"])},
        )
        if img_grp is not None and entry.get("image_href"):
            img_id = f"img_{idx}"
            mime = str(entry.get("image_mime") or "image/png")
            img_file = SubElement(img_grp, "file", {"ID": img_id, "MIMETYPE": mime})
            SubElement(
                img_file,
                "FLocat",
                {
                    "LOCTYPE": "OTHER",
                    "OTHERLOCTYPE": "SYSTEM",
                    "xlink:href": str(entry["image_href"]),
                },
            )

    struct_map = SubElement(root, "structMap", {"TYPE": "physical"})
    doc_div = SubElement(
        struct_map, "div", {"TYPE": "document", **({"LABEL": title} if title else {})}
    )
    for idx, entry in enumerate(entries, start=1):
        page_div = SubElement(
            doc_div,
            "div",
            {
                "TYPE": "page",
                "ORDER": str(entry.get("order", idx)),
                "LABEL": str(entry.get("label") or f"page_{idx}"),
            },
        )
        SubElement(page_div, "fptr", {"FILEID": f"xml_{idx}"})
        if entry.get("image_href"):
            SubElement(page_div, "fptr", {"FILEID": f"img_{idx}"})

    return tostring(root, encoding="utf-8", xml_declaration=True)


def _page_image_bytes(page: dict[str, Any]) -> tuple[bytes, str, str] | None:
    """Return `(bytes, ext, mime_type)` for a page's active image, or `None` if unavailable."""
    from . import pages as pagesvc  # noqa: PLC0415

    # If the page has no active transform and is a plain image file on disk, copy raw bytes directly.
    abs_path = page.get("abs_path")
    source_kind = page.get("source_kind")
    if (
        abs_path
        and source_kind != "pdf"
        and page.get("id") is not None
        and not pagesvc.has_active_transform(page)
    ):
        src = Path(str(abs_path))
        if src.is_file():
            ext = src.suffix.lower() or ".png"
            mime = mimetypes.guess_type(src.name)[0] or "image/png"
            return src.read_bytes(), ext, mime

    try:
        image = pagesvc.load_source_image(page)
    except Exception:  # noqa: BLE001
        return None
    if image is None:
        return None
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue(), ".png", "image/png"


def stream_archival_zip(
    items: list[dict[str, Any]],
    *,
    xml_format: str,
    include_mets: bool = True,
    include_images: bool = False,
    title: str | None = None,
) -> Iterator[bytes]:
    """Build an archival PAGE or ALTO ZIP in a temporary file and stream it in chunks."""
    fmt = xml_format.lower()
    if fmt not in {"page", "alto"}:
        raise ValueError(f"unsupported archival xml format: {xml_format}")

    now = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
    fd, tmp_name = tempfile.mkstemp(prefix="tabularium-export-", suffix=".zip")
    os.close(fd)
    tmp_path = Path(tmp_name)

    try:
        entries: list[dict[str, Any]] = []
        with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for order, item in enumerate(items, start=1):
                page = item["page"]
                blocks = item.get("blocks") or []
                tables = item.get("tables") or {}
                page_id = page.get("id", order)
                xml_href = f"page_{page_id}.xml"

                image_href: str | None = None
                image_mime: str | None = None
                if include_images:
                    img = _page_image_bytes(page)
                    if img is not None:
                        img_bytes, ext, mime = img
                        image_href = f"images/page_{page_id}{ext}"
                        image_mime = mime
                        zf.writestr(image_href, img_bytes)

                if fmt == "page":
                    xml_bytes = build_page_xml(
                        page,
                        blocks,
                        tables,
                        image_filename=image_href
                        or str(page.get("rel_path") or Path(str(page.get("abs_path") or "")).name),
                        now=now,
                    )
                else:
                    xml_bytes = build_alto_xml(
                        page,
                        blocks,
                        tables,
                        physical_img_nr=order,
                    )
                zf.writestr(xml_href, xml_bytes)
                entries.append(
                    {
                        "order": order,
                        "label": str(page.get("rel_path") or f"page_{page_id}"),
                        "xml_href": xml_href,
                        "image_href": image_href,
                        "image_mime": image_mime,
                    }
                )

            if include_mets:
                mets_bytes = build_mets_xml(
                    entries,
                    title=title,
                    xml_format=fmt.upper(),
                    now=now,
                )
                zf.writestr("METS.xml", mets_bytes)

        with tmp_path.open("rb") as fh:
            while chunk := fh.read(_ZIP_CHUNK_BYTES):
                yield chunk
    finally:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass


def export_formats(project_id: int, formats: tuple[str, ...] = ("internal", "coco")) -> dict:
    """Write derived views without altering existing annotations or snapshots."""
    data = collect_pages_with_blocks(project_id)
    out_dir = _project_dir(project_id) / "exports"
    out_dir.mkdir(parents=True, exist_ok=True)
    written: dict[str, str] = {}
    if "internal" in formats:
        pages = []
        for item in data.values():
            page = item["page"]
            ann = from_records(
                page,
                item["blocks"],
                item["tables"],
                tags=item.get("tags"),
                comments=item.get("comments"),
            )
            pages.append(ann.to_dict())
        path = out_dir / "annotations.json"
        path.write_text(
            json.dumps({"schema_version": "1.0", "pages": pages}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        written["internal"] = str(path)
    if "coco" in formats:
        categories: dict[str, int] = {}
        images, annotations = [], []
        ann_id = 1
        for item in data.values():
            page = item["page"]
            images.append(
                {
                    "id": int(page["id"]),
                    "file_name": str(page["abs_path"]),
                    "width": int(page["width"]),
                    "height": int(page["height"]),
                }
            )
            for block in item["blocks"]:
                points = parse_points(block["points"])
                if len(points) < 2:
                    continue
                label = str(block["label"])
                categories.setdefault(label, len(categories) + 1)
                segmentation = (
                    [coord for p in points for coord in (float(p[0]), float(p[1]))]
                    if len(points) >= 3
                    else []
                )
                annotations.append(
                    {
                        "id": ann_id,
                        "image_id": int(page["id"]),
                        "category_id": categories[label],
                        "bbox": _bbox(points),
                        "area": _bbox(points)[2] * _bbox(points)[3],
                        "iscrowd": 0,
                        **({"segmentation": [segmentation]} if segmentation else {}),
                    }
                )
                ann_id += 1
        path = out_dir / "layout.coco.json"
        path.write_text(
            json.dumps(
                {
                    "images": images,
                    "annotations": annotations,
                    "categories": [{"id": i, "name": n} for n, i in categories.items()],
                },
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )
        written["coco"] = str(path)
    if "html" in formats:
        path = out_dir / "tables.html"
        chunks = ["<!doctype html><html lang='it'><meta charset='utf-8'><body>"]
        for item in data.values():
            for block in item["blocks"]:
                if block["label"] != "Table" or block["id"] not in item["tables"]:
                    continue
                grid = item["tables"][block["id"]]
                chunks.append(
                    f"<table data-page='{item['page']['id']}' data-block='{block['id']}'>"
                )
                cells = {(int(c.get("r", 0)), int(c.get("c", 0))): c for c in grid.get("cells", [])}
                for r in range(int(grid.get("rows", 0))):
                    chunks.append("<tr>")
                    for c in range(int(grid.get("cols", 0))):
                        cell = cells.get((r, c))
                        if not cell:
                            continue
                        attrs = []
                        if int(cell.get("rowspan", 1)) > 1:
                            attrs.append(f"rowspan='{int(cell['rowspan'])}'")
                        if int(cell.get("colspan", 1)) > 1:
                            attrs.append(f"colspan='{int(cell['colspan'])}'")
                        chunks.append(
                            f"<td {' '.join(attrs)}>{escape(str(cell.get('text', '')))}</td>"
                        )
                    chunks.append("</tr>")
                chunks.append("</table>")
        chunks.append("</body></html>")
        path.write_text("\n".join(chunks), encoding="utf-8")
        written["html"] = str(path)
    if "alto" in formats:
        root = Element("alto", {"xmlns": ALTO_NS})
        layout = SubElement(root, "Layout")
        for number, item in enumerate(data.values(), start=1):
            _append_alto_page(
                layout,
                item["page"],
                item["blocks"],
                item.get("tables") or {},
                physical_img_nr=number,
            )
        path = out_dir / "annotations.alto.xml"
        ElementTree(root).write(path, encoding="utf-8", xml_declaration=True)
        written["alto"] = str(path)
    if "page" in formats:
        # PAGE describes one image per document: one file per page.
        page_dir = out_dir / "page"
        page_dir.mkdir(exist_ok=True)
        now = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
        for item in data.values():
            page = item["page"]
            xml_bytes = build_page_xml(
                page, item["blocks"], item.get("tables") or {}, tags=item.get("tags"), now=now
            )
            (page_dir / f"page_{page['id']}.xml").write_bytes(xml_bytes)
        written["page"] = str(page_dir)
    return {"project_id": project_id, "formats": written}
