"""PAGE XML and ALTO XML annotation import with automatic filename matching.

Parses PAGE XML (2019-07-15 and earlier schema versions) and ALTO XML (v2–v4) using
safe XML parsing that rejects DTD declarations and external entities (preventing XXE
and billion-laughs attacks). Matches parsed XML pages to existing project pages by
filename/stem/PHYSICAL_IMG_NR, maps region types to the project's active label schema,
and writes unconfirmed draft blocks through `PageWriter`.
"""

from __future__ import annotations

import io
import re
import stat
import zipfile
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any, Literal
from urllib.parse import unquote
from xml.etree import ElementTree as ET
from xml.parsers import expat as pyexpat

from .. import config
from ..adapters import blocks as blockstore
from ..adapters import pages as pagestore
from ..adapters import projects as projectstore
from . import images as imgmod
from . import labeling, model_labels, zip_import
from .i18n import msg

ImportMode = Literal["merge", "replace_drafts", "replace"]

_PAGE_NS_RE = re.compile(r"pagecontent/(\d{4}-\d{2}-\d{2})", re.IGNORECASE)
_ALTO_NS_RE = re.compile(r"ns-v(\d+)", re.IGNORECASE)
_CUSTOM_TYPE_RE = re.compile(r"structure\s*\{[^}]*?\btype\s*:\s*([^;}\s]+)", re.IGNORECASE)
_SECONDARY_XML_SUFFIXES = (".alto", ".page", ".pcgts")
_PREFILL_SOURCE = "xml_import"
_FALLBACK_LABEL = "Text"

# Common PAGE / ALTO / SegmOnto region type names mapped to Tabularium canonical labels.
# Checked only when the project's own labels and aliases do not already match directly,
# and only accepted if the target label exists in the project's active schema.
_XML_TYPE_SYNONYMS: dict[str, str] = {
    "paragraph": "Text",
    "text": "Text",
    "main": "Text",
    "mainzone": "Text",
    "body": "Text",
    "heading": "Title",
    "title": "Title",
    "titlepagezone": "Title",
    "chapter": "Section-header",
    "section": "Section-header",
    "subheading": "Section-header",
    "header": "Page-header",
    "runningtitlezone": "Page-header",
    "numberingzone": "Page-header",
    "page number": "Page-header",
    "pagenumber": "Page-header",
    "footer": "Page-footer",
    "signature mark": "Page-footer",
    "catch word": "Page-footer",
    "footnote": "Footnote",
    "footnote continued": "Footnote",
    "caption": "Caption",
    "marginalia": "Note",
    "margintextzone": "Note",
    "note": "Note",
    "floating": "Note",
    "table": "Table",
    "tablezone": "Table",
    "graphic": "Picture",
    "graphiczone": "Picture",
    "image": "Picture",
    "illustration": "Picture",
    "figure": "Picture",
    "maths": "Formula",
    "math": "Formula",
    "formula": "Formula",
    "list": "List-item",
    "toc entry": "List-item",
    "index": "List-item",
    "advertisement": "Advertisement",
    "drop capital": "Text",
    "credit": "Byline",
}


class XmlSafetyError(ValueError):
    """Raised when XML input contains forbidden DTD or entity declarations."""


class XmlFormatError(ValueError):
    """Raised when XML input is not a supported PAGE or ALTO document."""


@dataclass
class ParsedBlock:
    label: str
    raw_label: str
    points: list[list[float]]
    kind: str  # 'rect' | 'polygon'
    content: str
    order_idx: int
    used_fallback: bool = False


@dataclass
class ParsedPage:
    source_name: str
    format_name: str  # e.g. 'PAGE XML (2019-07-15)', 'ALTO v4'
    format_short: str  # e.g. 'PAGE XML', 'ALTO v4'
    image_filename: str | None = None
    page_id_attr: str | None = None
    physical_img_nr: int | None = None
    width: int | None = None
    height: int | None = None
    blocks: list[ParsedBlock] = field(default_factory=list)


@dataclass
class RawXmlInput:
    filename: str
    data: bytes


# --- Safe XML parsing (blocks XXE & billion laughs) ----------------------------


def _forbid_dtd(*_args: Any, **_kwargs: Any) -> None:
    raise XmlSafetyError("DTD and entity declarations are not permitted in XML imports")


def _forbid_external(*_args: Any, **_kwargs: Any) -> int:
    raise XmlSafetyError("External entity references are not permitted in XML imports")


def parse_xml_safe(data: bytes) -> ET.Element:
    """Parse XML bytes while blocking DTDs, entity declarations, and external entities."""
    if not data or not data.strip():
        raise ET.ParseError("empty XML document")
    if len(data) > config.ZIP_MAX_FILE_BYTES:
        raise ValueError("xml_too_large")

    builder = ET.TreeBuilder()
    parser = pyexpat.ParserCreate(namespace_separator="}")
    parser.buffer_text = True

    def _fix_name(name: str) -> str:
        return "{" + name if "}" in name else name

    def _start_element(name: str, attrs: dict[str, str]) -> None:
        fixed_attrs = {_fix_name(k): v for k, v in attrs.items()}
        builder.start(_fix_name(name), fixed_attrs)

    def _end_element(name: str) -> None:
        builder.end(_fix_name(name))

    parser.StartElementHandler = _start_element
    parser.EndElementHandler = _end_element
    parser.CharacterDataHandler = builder.data
    parser.StartDoctypeDeclHandler = _forbid_dtd
    parser.EntityDeclHandler = _forbid_dtd
    parser.UnparsedEntityDeclHandler = _forbid_dtd
    parser.NotationDeclHandler = _forbid_dtd
    parser.ExternalEntityRefHandler = _forbid_external

    try:
        parser.Parse(data, True)
        root = builder.close()
    except XmlSafetyError:
        raise
    except pyexpat.ExpatError as exc:
        raise ET.ParseError(str(exc)) from exc
    if root is None:
        raise ET.ParseError("empty XML document")
    return root


def _local_tag(tag: str) -> str:
    if "}" in tag:
        return tag.rsplit("}", 1)[1]
    return tag


def _namespace(tag: str) -> str:
    if tag.startswith("{") and "}" in tag:
        return tag[1:].split("}", 1)[0]
    return ""


def _child_by_local(parent: ET.Element, name: str) -> ET.Element | None:
    for child in parent:
        if _local_tag(child.tag) == name:
            return child
    return None


def _children_by_local(parent: ET.Element, name: str) -> list[ET.Element]:
    return [child for child in parent if _local_tag(child.tag) == name]


def _float_attr(el: ET.Element, name: str) -> float | None:
    raw = el.attrib.get(name)
    if raw is None:
        return None
    try:
        return float(raw)
    except ValueError:
        return None


def _int_attr(el: ET.Element, name: str) -> int | None:
    val = _float_attr(el, name)
    return int(round(val)) if val is not None else None


# --- Geometry helpers ----------------------------------------------------------


def _parse_page_points(raw: str) -> list[list[float]]:
    points: list[list[float]] = []
    for token in (raw or "").strip().split():
        parts = token.split(",")
        if len(parts) != 2:
            continue
        try:
            points.append([float(parts[0]), float(parts[1])])
        except ValueError:
            continue
    return points


def _parse_alto_polygon(raw: str) -> list[list[float]]:
    tokens = re.split(r"[\s,]+", (raw or "").strip())
    nums: list[float] = []
    for tok in tokens:
        if not tok:
            continue
        try:
            nums.append(float(tok))
        except ValueError:
            continue
    points: list[list[float]] = []
    for i in range(0, len(nums) - 1, 2):
        points.append([nums[i], nums[i + 1]])
    return points


def _is_axis_aligned_rect(points: list[list[float]]) -> bool:
    if len(points) == 2:
        return True
    if len(points) != 4:
        return False
    xs = {round(p[0], 2) for p in points}
    ys = {round(p[1], 2) for p in points}
    return len(xs) == 2 and len(ys) == 2


def _normalize_geometry(points: list[list[float]]) -> tuple[list[list[float]], str] | None:
    if len(points) < 2:
        return None
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    x1, y1, x2, y2 = min(xs), min(ys), max(xs), max(ys)
    if x2 <= x1 and y2 <= y1:
        return None
    if _is_axis_aligned_rect(points):
        return ([[x1, y1], [x2, y2]], "rect")
    return (points, "polygon")


def _box_to_geometry(
    hpos: float, vpos: float, width: float, height: float
) -> tuple[list[list[float]], str] | None:
    if width <= 0 or height <= 0:
        return None
    return ([[hpos, vpos], [hpos + width, vpos + height]], "rect")


# --- Label resolution ----------------------------------------------------------


def resolve_xml_label(raw_label: str | None, schema_labels: list) -> tuple[str, bool]:
    """Map an XML region type to the project's active label schema.

    Returns `(resolved_label, used_fallback)`.
    """
    token = (raw_label or "").strip()
    if not token:
        return _FALLBACK_LABEL, False

    direct = model_labels.resolve_native_label(token, schema_labels)
    if direct is not None:
        return direct, False

    norm = model_labels.normalize_label(token)
    synonym = _XML_TYPE_SYNONYMS.get(norm)
    if synonym is not None:
        resolved = model_labels.resolve_native_label(synonym, schema_labels)
        if resolved is not None:
            return resolved, False

    # Unknown label: fall back to Text (or first label if Text somehow absent).
    fallback = model_labels.resolve_native_label(_FALLBACK_LABEL, schema_labels)
    return (fallback or _FALLBACK_LABEL), True


# --- PAGE XML parser -----------------------------------------------------------


def _page_reading_order(page_el: ET.Element) -> dict[str, int]:
    order: dict[str, int] = {}
    ro = _child_by_local(page_el, "ReadingOrder")
    if ro is None:
        return order

    counter = 0

    def walk(group: ET.Element) -> None:
        nonlocal counter
        indexed: list[tuple[int, int, ET.Element]] = []
        for pos, child in enumerate(group):
            local = _local_tag(child.tag)
            if local in ("RegionRefIndexed", "OrderedGroupIndexed", "UnorderedGroupIndexed"):
                idx = _int_attr(child, "index")
                indexed.append((idx if idx is not None else pos, pos, child))
            elif local in ("OrderedGroup", "UnorderedGroup", "RegionRef"):
                indexed.append((pos, pos, child))
        indexed.sort(key=lambda item: (item[0], item[1]))
        for _, _, child in indexed:
            local = _local_tag(child.tag)
            if local in ("RegionRefIndexed", "RegionRef"):
                ref = child.attrib.get("regionRef")
                if ref and ref not in order:
                    order[ref] = counter
                    counter += 1
            else:
                walk(child)

    for child in ro:
        walk(child)
    return order


def _extract_page_text_equiv(el: ET.Element) -> str:
    for te in _children_by_local(el, "TextEquiv"):
        uni = _child_by_local(te, "Unicode")
        if uni is not None and uni.text is not None:
            text = uni.text.strip()
            if text:
                return text
    return ""


def _extract_page_region_text(region: ET.Element) -> str:
    direct = _extract_page_text_equiv(region)
    if direct:
        return direct
    lines: list[str] = []
    for line in _children_by_local(region, "TextLine"):
        line_text = _extract_page_text_equiv(line)
        if line_text:
            lines.append(line_text)
    if lines:
        return "\n".join(lines)
    # TableRegion cells fallback
    cells: list[str] = []
    for cell in _children_by_local(region, "TableCell"):
        cell_text = _extract_page_region_text(cell)
        if cell_text:
            cells.append(cell_text)
    return "\n".join(cells)


def _page_region_raw_label(region: ET.Element, local_tag: str) -> str:
    custom = region.attrib.get("custom") or ""
    m = _CUSTOM_TYPE_RE.search(custom)
    if m:
        return m.group(1).strip()
    region_type = (region.attrib.get("type") or "").strip()
    if region_type:
        return region_type
    if local_tag == "TableRegion":
        return "Table"
    if local_tag in ("GraphicRegion", "ImageRegion", "ChartRegion"):
        return "Picture"
    if local_tag == "MathsRegion":
        return "Formula"
    return "Text"


_PAGE_REGION_TAGS = frozenset(
    {
        "TextRegion",
        "TableRegion",
        "GraphicRegion",
        "ImageRegion",
        "MathsRegion",
        "ChartRegion",
    }
)


def _parse_page_xml(root: ET.Element, source_name: str, schema_labels: list) -> list[ParsedPage]:
    ns = _namespace(root.tag)
    ver_match = _PAGE_NS_RE.search(ns)
    format_name = f"PAGE XML ({ver_match.group(1)})" if ver_match else "PAGE XML"
    format_short = "PAGE XML"

    pages: list[ParsedPage] = []
    for page_el in _children_by_local(root, "Page"):
        image_filename = (page_el.attrib.get("imageFilename") or "").strip() or None
        width = _int_attr(page_el, "imageWidth")
        height = _int_attr(page_el, "imageHeight")
        ro_map = _page_reading_order(page_el)

        raw_regions: list[tuple[int, int, ET.Element, str]] = []
        for doc_idx, child in enumerate(page_el):
            local = _local_tag(child.tag)
            if local not in _PAGE_REGION_TAGS:
                continue
            rid = child.attrib.get("id") or ""
            ro_idx = ro_map.get(rid, 1_000_000 + doc_idx)
            raw_regions.append((ro_idx, doc_idx, child, local))

        raw_regions.sort(key=lambda item: (item[0], item[1]))
        parsed_blocks: list[ParsedBlock] = []
        for order_idx, (_, _, region, local) in enumerate(raw_regions):
            coords_el = _child_by_local(region, "Coords")
            if coords_el is None:
                continue
            pts = _parse_page_points(coords_el.attrib.get("points") or "")
            geom = _normalize_geometry(pts)
            if geom is None:
                continue
            norm_pts, kind = geom
            raw_label = _page_region_raw_label(region, local)
            label, used_fallback = resolve_xml_label(raw_label, schema_labels)
            content = _extract_page_region_text(region)
            parsed_blocks.append(
                ParsedBlock(
                    label=label,
                    raw_label=raw_label,
                    points=norm_pts,
                    kind=kind,
                    content=content,
                    order_idx=len(parsed_blocks),
                    used_fallback=used_fallback,
                )
            )

        pages.append(
            ParsedPage(
                source_name=source_name,
                format_name=format_name,
                format_short=format_short,
                image_filename=image_filename,
                width=width,
                height=height,
                blocks=parsed_blocks,
            )
        )
    return pages


# --- ALTO XML parser -----------------------------------------------------------


def _alto_tags_map(root: ET.Element) -> dict[str, str]:
    tags: dict[str, str] = {}
    tags_el = _child_by_local(root, "Tags")
    if tags_el is None:
        return tags
    for child in tags_el:
        if _local_tag(child.tag) in ("OtherTag", "LayoutTag", "StructureTag"):
            tid = (child.attrib.get("ID") or "").strip()
            label = (child.attrib.get("LABEL") or "").strip()
            if tid and label:
                tags[tid] = label
    return tags


def _alto_source_filename(root: ET.Element) -> str | None:
    desc = _child_by_local(root, "Description")
    if desc is None:
        return None
    src = _child_by_local(desc, "sourceImageInformation")
    if src is None:
        return None
    fn = _child_by_local(src, "fileName")
    if fn is not None and fn.text and fn.text.strip():
        return fn.text.strip()
    return None


def _alto_block_geometry(el: ET.Element) -> tuple[list[list[float]], str] | None:
    shape = _child_by_local(el, "Shape")
    if shape is not None:
        poly = _child_by_local(shape, "Polygon")
        if poly is not None:
            pts = _parse_alto_polygon(poly.attrib.get("POINTS") or "")
            geom = _normalize_geometry(pts)
            if geom is not None:
                return geom
    hpos = _float_attr(el, "HPOS")
    vpos = _float_attr(el, "VPOS")
    width = _float_attr(el, "WIDTH")
    height = _float_attr(el, "HEIGHT")
    if None not in (hpos, vpos, width, height):
        return _box_to_geometry(hpos, vpos, width, height)  # type: ignore[arg-type]
    return None


def _alto_line_text(line_el: ET.Element) -> str:
    parts: list[str] = []
    for child in line_el:
        local = _local_tag(child.tag)
        if local == "String":
            content = child.attrib.get("CONTENT") or ""
            if content:
                parts.append(content)
        elif local == "HYP":
            content = child.attrib.get("CONTENT") or "-"
            if parts:
                parts[-1] = parts[-1] + content
    return " ".join(parts).strip()


def _alto_block_text(el: ET.Element) -> str:
    lines: list[str] = []
    for child in el:
        local = _local_tag(child.tag)
        if local == "TextLine":
            lt = _alto_line_text(child)
            if lt:
                lines.append(lt)
        elif local in ("TextBlock", "ComposedBlock"):
            nested = _alto_block_text(child)
            if nested:
                lines.append(nested)
    return "\n".join(lines)


def _alto_raw_label(el: ET.Element, local_tag: str, tags_map: dict[str, str]) -> str:
    tagrefs = (el.attrib.get("TAGREFS") or "").strip().split()
    for ref in tagrefs:
        if ref in tags_map:
            return tags_map[ref]
    block_type = (el.attrib.get("TYPE") or "").strip()
    if block_type:
        return block_type
    if local_tag in ("Illustration", "GraphicalElement"):
        return "Picture"
    return "Text"


def _collect_alto_blocks(
    container: ET.Element,
    tags_map: dict[str, str],
    schema_labels: list,
    out: list[ParsedBlock],
) -> None:
    for child in container:
        local = _local_tag(child.tag)
        if local == "TextBlock":
            geom = _alto_block_geometry(child)
            if geom is None:
                continue
            pts, kind = geom
            raw_label = _alto_raw_label(child, local, tags_map)
            label, used_fallback = resolve_xml_label(raw_label, schema_labels)
            out.append(
                ParsedBlock(
                    label=label,
                    raw_label=raw_label,
                    points=pts,
                    kind=kind,
                    content=_alto_block_text(child),
                    order_idx=len(out),
                    used_fallback=used_fallback,
                )
            )
        elif local == "ComposedBlock":
            raw_label = _alto_raw_label(child, local, tags_map)
            label, used_fallback = resolve_xml_label(raw_label, schema_labels)
            nested_blocks = [
                c
                for c in child
                if _local_tag(c.tag) in ("TextBlock", "ComposedBlock", "Illustration")
            ]
            # If a ComposedBlock is explicitly a Table (or has no nested block children),
            # emit it as a single region; otherwise recurse into its child blocks.
            if label == "Table" or not nested_blocks:
                geom = _alto_block_geometry(child)
                if geom is None:
                    continue
                pts, kind = geom
                out.append(
                    ParsedBlock(
                        label=label,
                        raw_label=raw_label,
                        points=pts,
                        kind=kind,
                        content=_alto_block_text(child),
                        order_idx=len(out),
                        used_fallback=used_fallback,
                    )
                )
            else:
                _collect_alto_blocks(child, tags_map, schema_labels, out)
        elif local in ("Illustration", "GraphicalElement"):
            geom = _alto_block_geometry(child)
            if geom is None:
                continue
            pts, kind = geom
            raw_label = _alto_raw_label(child, local, tags_map)
            label, used_fallback = resolve_xml_label(raw_label, schema_labels)
            out.append(
                ParsedBlock(
                    label=label,
                    raw_label=raw_label,
                    points=pts,
                    kind=kind,
                    content="",
                    order_idx=len(out),
                    used_fallback=used_fallback,
                )
            )


def _parse_alto_xml(root: ET.Element, source_name: str, schema_labels: list) -> list[ParsedPage]:
    ns = _namespace(root.tag)
    ver_match = _ALTO_NS_RE.search(ns)
    ver = f"v{ver_match.group(1)}" if ver_match else ""
    format_name = f"ALTO {ver}".strip()
    format_short = format_name

    tags_map = _alto_tags_map(root)
    doc_filename = _alto_source_filename(root)
    layout = _child_by_local(root, "Layout")
    if layout is None:
        return []

    page_els = _children_by_local(layout, "Page")
    pages: list[ParsedPage] = []
    for page_el in page_els:
        page_id_attr = (page_el.attrib.get("ID") or "").strip() or None
        phys_nr = _int_attr(page_el, "PHYSICAL_IMG_NR")
        width = _int_attr(page_el, "WIDTH")
        height = _int_attr(page_el, "HEIGHT")
        # A single-page ALTO file associates Description/sourceImageInformation/fileName with that page.
        image_filename = doc_filename if len(page_els) == 1 else None

        blocks_out: list[ParsedBlock] = []
        for section_name in (
            "TopMargin",
            "LeftMargin",
            "PrintSpace",
            "RightMargin",
            "BottomMargin",
        ):
            sec = _child_by_local(page_el, section_name)
            if sec is not None:
                _collect_alto_blocks(sec, tags_map, schema_labels, blocks_out)
        # Fallback if blocks sit directly under <Page>
        if not blocks_out:
            _collect_alto_blocks(page_el, tags_map, schema_labels, blocks_out)

        pages.append(
            ParsedPage(
                source_name=source_name,
                format_name=format_name,
                format_short=format_short,
                image_filename=image_filename,
                page_id_attr=page_id_attr,
                physical_img_nr=phys_nr,
                width=width,
                height=height,
                blocks=blocks_out,
            )
        )
    return pages


def parse_xml_document(data: bytes, source_name: str, schema_labels: list) -> list[ParsedPage]:
    """Parse a PAGE XML or ALTO XML document into one or more `ParsedPage` objects."""
    root = parse_xml_safe(data)
    local = _local_tag(root.tag)
    if local == "PcGts":
        return _parse_page_xml(root, source_name, schema_labels)
    if local == "alto":
        return _parse_alto_xml(root, source_name, schema_labels)
    raise XmlFormatError(f"Unsupported XML root element: {local}")


# --- Filename matching ---------------------------------------------------------


def _norm_path(value: str) -> str:
    return value.replace("\\", "/").strip().lstrip("./").lower()


def _clean_stem(filename: str) -> str:
    name = PurePosixPath(filename.replace("\\", "/")).name
    stem = PurePosixPath(name).stem
    lower = stem.lower()
    for suffix in _SECONDARY_XML_SUFFIXES:
        if lower.endswith(suffix) and len(stem) > len(suffix):
            stem = stem[: -len(suffix)]
            break
    return stem.lower()


@dataclass
class PageInfo:
    id: int
    rel_path: str
    abs_path: str
    status: str
    page_no: str | None
    existing_blocks: int
    existing_drafts: int
    existing_human_blocks: int


class ProjectPageMatcher:
    """Matches parsed XML pages to active pages of a project."""

    def __init__(self, pages: list[PageInfo]) -> None:
        self.pages = pages
        self.by_id: dict[int, PageInfo] = {p.id: p for p in pages}
        self.by_rel: dict[str, PageInfo] = {}
        self.by_name: dict[str, list[PageInfo]] = {}
        self.by_stem: dict[str, list[PageInfo]] = {}

        for p in pages:
            rel_norm = _norm_path(p.rel_path)
            self.by_rel[rel_norm] = p
            for candidate in (p.rel_path, p.abs_path):
                if not candidate:
                    continue
                base = PurePosixPath(candidate.replace("\\", "/")).name.lower()
                if base:
                    self.by_name.setdefault(base, [])
                    if p not in self.by_name[base]:
                        self.by_name[base].append(p)
                stem = PurePosixPath(base).stem.lower()
                if stem:
                    self.by_stem.setdefault(stem, [])
                    if p not in self.by_stem[stem]:
                        self.by_stem[stem].append(p)

    def match(self, parsed: ParsedPage, *, is_multipage: bool = False) -> PageInfo | None:
        # 1. Exact rel_path match on image_filename
        if parsed.image_filename:
            rel_key = _norm_path(parsed.image_filename)
            if rel_key in self.by_rel:
                return self.by_rel[rel_key]
            # 2. Basename match on image_filename
            base = PurePosixPath(parsed.image_filename.replace("\\", "/")).name.lower()
            matches = self.by_name.get(base) or []
            if len(matches) == 1:
                return matches[0]
            # 3. Stem match on image_filename
            stem = PurePosixPath(base).stem.lower()
            matches = self.by_stem.get(stem) or []
            if len(matches) == 1:
                return matches[0]

        # 4. XML filename stem match (skip for multi-page ALTO where one file holds many pages)
        if not is_multipage:
            xml_stem = _clean_stem(parsed.source_name)
            if xml_stem:
                matches = self.by_stem.get(xml_stem) or []
                if len(matches) == 1:
                    return matches[0]

        # 5. ALTO Page/@ID like 'p12' (Tabularium export_formats.py convention)
        if parsed.page_id_attr:
            m = re.fullmatch(r"p(\d+)", parsed.page_id_attr, re.IGNORECASE)
            if m:
                pid = int(m.group(1))
                if pid in self.by_id:
                    return self.by_id[pid]

        # 6. ALTO PHYSICAL_IMG_NR (1-based index into project pages in reading order)
        if parsed.physical_img_nr is not None and 1 <= parsed.physical_img_nr <= len(self.pages):
            return self.pages[parsed.physical_img_nr - 1]

        return None


def _load_project_pages(project_id: int) -> list[PageInfo]:
    rows = pagestore.active_with_block_counts(project_id)
    return [
        PageInfo(
            id=int(r["id"]),
            rel_path=str(r["rel_path"]),
            abs_path=str(r["abs_path"]),
            status=str(r["status"]),
            page_no=r["page_no"],
            existing_blocks=int(r["total_blocks"] or 0),
            existing_drafts=int(r["draft_blocks"] or 0),
            existing_human_blocks=int(r["human_blocks"] or 0),
        )
        for r in rows
    ]


# --- ZIP & upload extraction with safety limits --------------------------------


def _read_zip_entry_limited(src, *, declared: int, budget: list[int]) -> bytes:
    limit = min(declared, config.ZIP_MAX_FILE_BYTES)
    chunks: list[bytes] = []
    written = 0
    while True:
        chunk = src.read(1024 * 1024)
        if not chunk:
            break
        written += len(chunk)
        if written > limit or written > budget[0]:
            raise zip_import.TooLarge()
        chunks.append(chunk)
    budget[0] -= written
    return b"".join(chunks)


def _extract_inputs(
    uploads: list[RawXmlInput], lang: str
) -> tuple[list[RawXmlInput], list[dict[str, Any]]]:
    """Expand `.xml` and `.zip` uploads into XML payloads + skipped entries."""
    xml_files: list[RawXmlInput] = []
    skipped: list[dict[str, Any]] = []

    def add_skip(name: str, reason_code: str, **params: Any) -> None:
        skipped.append(
            {
                "file_name": name,
                "format": "",
                "format_short": "",
                "page_id": None,
                "page_rel_path": None,
                "blocks_count": 0,
                "existing_blocks": 0,
                "existing_drafts": 0,
                "existing_human_blocks": 0,
                "page_status": None,
                "fallback_labels": 0,
                "status": "invalid" if reason_code.startswith("xml_") else "skipped",
                "reason_code": reason_code,
                "reason": msg(reason_code, lang, **params),
            }
        )

    for item in uploads:
        name = PurePosixPath(item.filename.replace("\\", "/")).name or item.filename
        ext = PurePosixPath(name).suffix.lower()
        if ext == ".xml":
            if len(item.data) > config.ZIP_MAX_FILE_BYTES:
                add_skip(name, "xml_too_large")
                continue
            xml_files.append(RawXmlInput(filename=name, data=item.data))
        elif ext == ".zip":
            try:
                zf = zipfile.ZipFile(io.BytesIO(item.data))
            except (zipfile.BadZipFile, OSError):
                add_skip(name, "zip_invalid")
                continue
            with zf:
                infos = zf.infolist()
                if len(infos) > config.ZIP_MAX_ENTRIES:
                    raise zip_import.UploadError(
                        "zip_too_many_entries", 413, n=config.ZIP_MAX_ENTRIES
                    )
                seen: set[tuple[str, ...]] = set()
                total_declared = 0
                kept: list[tuple[zipfile.ZipInfo, tuple[str, ...]]] = []
                for info in infos:
                    if info.is_dir():
                        continue
                    parts = zip_import._safe_parts(info.filename)
                    if parts is None:
                        add_skip(info.filename, "xml_unsafe_path")
                        continue
                    if zip_import._is_junk(parts):
                        continue
                    kind = zip_import._unix_type(info)
                    if kind == stat.S_IFLNK:
                        add_skip(info.filename, "xml_unsafe_path")
                        continue
                    if kind not in (0, stat.S_IFREG):
                        add_skip(info.filename, "xml_not_xml")
                        continue
                    if info.flag_bits & 0x1:
                        add_skip(info.filename, "xml_zip_encrypted")
                        continue
                    entry_ext = PurePosixPath(parts[-1]).suffix.lower()
                    if entry_ext != ".xml":
                        continue
                    if info.file_size > config.ZIP_MAX_FILE_BYTES:
                        add_skip("/".join(parts), "xml_too_large")
                        continue
                    if (
                        info.file_size > zip_import._RATIO_FLOOR
                        and info.file_size > config.ZIP_MAX_RATIO * max(info.compress_size, 1)
                    ):
                        add_skip("/".join(parts), "xml_suspicious_ratio")
                        continue
                    key = tuple(p.lower() for p in parts)
                    if key in seen:
                        continue
                    seen.add(key)
                    total_declared += info.file_size
                    kept.append((info, parts))

                if total_declared > config.ZIP_MAX_TOTAL_BYTES:
                    raise zip_import.UploadError(
                        "zip_too_large_unpacked",
                        413,
                        mb=config.ZIP_MAX_TOTAL_BYTES // (1024 * 1024),
                    )

                budget = [config.ZIP_MAX_TOTAL_BYTES]
                for info, parts in kept:
                    display_name = "/".join(parts)
                    try:
                        with zf.open(info) as src:
                            payload = _read_zip_entry_limited(
                                src, declared=info.file_size, budget=budget
                            )
                    except zip_import.TooLarge:
                        add_skip(display_name, "xml_too_large")
                        continue
                    except (
                        zipfile.BadZipFile,
                        OSError,
                        EOFError,
                        RuntimeError,
                        NotImplementedError,
                    ):
                        add_skip(display_name, "xml_malformed")
                        continue
                    xml_files.append(RawXmlInput(filename=display_name, data=payload))
        else:
            add_skip(name, "xml_not_xml")

    return xml_files, skipped


# --- Preview & Commit ----------------------------------------------------------


def _analyze_inputs(
    project_id: int, uploads: list[RawXmlInput], lang: str
) -> tuple[dict[str, Any], list[tuple[PageInfo, ParsedPage]]]:
    settings = projectstore.settings_json(project_id)
    schema = labeling.project_schema(settings)
    pages = _load_project_pages(project_id)
    matcher = ProjectPageMatcher(pages)

    xml_files, skipped_items = _extract_inputs(uploads, lang)
    items: list[dict[str, Any]] = []
    matched_work: list[tuple[PageInfo, ParsedPage]] = []
    formats_seen: list[str] = []

    for raw in xml_files:
        try:
            parsed_pages = parse_xml_document(raw.data, raw.filename, schema.labels)
        except XmlSafetyError:
            items.append(
                {
                    "file_name": raw.filename,
                    "format": "",
                    "format_short": "",
                    "page_id": None,
                    "page_rel_path": None,
                    "blocks_count": 0,
                    "existing_blocks": 0,
                    "existing_drafts": 0,
                    "existing_human_blocks": 0,
                    "page_status": None,
                    "fallback_labels": 0,
                    "status": "invalid",
                    "reason_code": "xml_unsafe_dtd",
                    "reason": msg("xml_unsafe_dtd", lang),
                }
            )
            continue
        except XmlFormatError:
            items.append(
                {
                    "file_name": raw.filename,
                    "format": "",
                    "format_short": "",
                    "page_id": None,
                    "page_rel_path": None,
                    "blocks_count": 0,
                    "existing_blocks": 0,
                    "existing_drafts": 0,
                    "existing_human_blocks": 0,
                    "page_status": None,
                    "fallback_labels": 0,
                    "status": "invalid",
                    "reason_code": "xml_unsupported_format",
                    "reason": msg("xml_unsupported_format", lang),
                }
            )
            continue
        except (ET.ParseError, ValueError):
            items.append(
                {
                    "file_name": raw.filename,
                    "format": "",
                    "format_short": "",
                    "page_id": None,
                    "page_rel_path": None,
                    "blocks_count": 0,
                    "existing_blocks": 0,
                    "existing_drafts": 0,
                    "existing_human_blocks": 0,
                    "page_status": None,
                    "fallback_labels": 0,
                    "status": "invalid",
                    "reason_code": "xml_malformed",
                    "reason": msg("xml_malformed", lang),
                }
            )
            continue

        if not parsed_pages:
            items.append(
                {
                    "file_name": raw.filename,
                    "format": "",
                    "format_short": "",
                    "page_id": None,
                    "page_rel_path": None,
                    "blocks_count": 0,
                    "existing_blocks": 0,
                    "existing_drafts": 0,
                    "existing_human_blocks": 0,
                    "page_status": None,
                    "fallback_labels": 0,
                    "status": "invalid",
                    "reason_code": "xml_no_pages",
                    "reason": msg("xml_no_pages", lang),
                }
            )
            continue

        is_multipage = len(parsed_pages) > 1
        for idx, parsed in enumerate(parsed_pages, start=1):
            if parsed.format_name and parsed.format_name not in formats_seen:
                formats_seen.append(parsed.format_name)
            display_name = f"{raw.filename} (#{idx})" if is_multipage else raw.filename
            fallbacks = sum(1 for b in parsed.blocks if b.used_fallback)
            page_match = matcher.match(parsed, is_multipage=is_multipage)
            if page_match is None:
                items.append(
                    {
                        "file_name": display_name,
                        "format": parsed.format_name,
                        "format_short": parsed.format_short,
                        "page_id": None,
                        "page_rel_path": None,
                        "blocks_count": len(parsed.blocks),
                        "existing_blocks": 0,
                        "existing_drafts": 0,
                        "existing_human_blocks": 0,
                        "page_status": None,
                        "fallback_labels": fallbacks,
                        "status": "unmatched",
                        "reason_code": "xml_no_matching_page",
                        "reason": msg("xml_no_matching_page", lang),
                    }
                )
                continue

            matched_work.append((page_match, parsed))
            items.append(
                {
                    "file_name": display_name,
                    "format": parsed.format_name,
                    "format_short": parsed.format_short,
                    "page_id": page_match.id,
                    "page_rel_path": page_match.rel_path,
                    "blocks_count": len(parsed.blocks),
                    "existing_blocks": page_match.existing_blocks,
                    "existing_drafts": page_match.existing_drafts,
                    "existing_human_blocks": page_match.existing_human_blocks,
                    "page_status": page_match.status,
                    "fallback_labels": fallbacks,
                    "status": "matched",
                    "reason_code": None,
                    "reason": None,
                }
            )

    items.extend(skipped_items)

    matched_pages = {p.id for p, _ in matched_work}
    matched_count = sum(1 for it in items if it["status"] == "matched")
    unmatched_count = sum(1 for it in items if it["status"] == "unmatched")
    invalid_count = sum(1 for it in items if it["status"] in ("invalid", "skipped"))
    total_blocks = sum(it["blocks_count"] for it in items if it["status"] == "matched")
    fallback_labels_total = sum(it["fallback_labels"] for it in items if it["status"] == "matched")

    # Pages that have existing blocks / human-verified work / approved status
    unique_matched_pages: dict[int, PageInfo] = {p.id: p for p, _ in matched_work}
    pages_with_existing = sum(1 for p in unique_matched_pages.values() if p.existing_blocks > 0)
    existing_blocks_total = sum(p.existing_blocks for p in unique_matched_pages.values())
    existing_drafts_total = sum(p.existing_drafts for p in unique_matched_pages.values())
    existing_human_blocks_total = sum(
        p.existing_human_blocks for p in unique_matched_pages.values()
    )
    verified_pages_affected = sum(
        1
        for p in unique_matched_pages.values()
        if p.existing_human_blocks > 0 or p.status in ("approved", "exported")
    )

    summary = {
        "total_xml_files": len(xml_files),
        "formats": formats_seen,
        "matched_count": matched_count,
        "matched_pages_count": len(matched_pages),
        "unmatched_count": unmatched_count,
        "invalid_count": invalid_count,
        "total_blocks": total_blocks,
        "fallback_labels_total": fallback_labels_total,
        "pages_with_existing": pages_with_existing,
        "existing_blocks_total": existing_blocks_total,
        "existing_drafts_total": existing_drafts_total,
        "existing_human_blocks_total": existing_human_blocks_total,
        "verified_pages_affected": verified_pages_affected,
        "items": items,
    }
    return summary, matched_work


def preview_import(
    project_id: int, uploads: list[RawXmlInput], *, lang: str = "en"
) -> dict[str, Any]:
    """Dry-run analysis of XML/ZIP annotation uploads against a project's pages."""
    summary, _ = _analyze_inputs(project_id, uploads, lang)
    return summary


def apply_parsed_blocks(
    grouped: dict[int, list[ParsedBlock]],
    mode: ImportMode = "replace_drafts",
) -> tuple[int, int, int]:
    """Persist grouped `ParsedBlock` lists onto project pages through `PageWriter`.

    Returns `(pages_updated, blocks_imported, blocks_removed)`.
    """
    pages_updated = 0
    blocks_imported = 0
    blocks_removed = 0

    if not grouped:
        return pages_updated, blocks_imported, blocks_removed

    with blockstore.writing() as writer:
        for page_id, blocks_to_add in grouped.items():
            removed = writer.replace_blocks(page_id, mode)
            blocks_removed += removed["blocks"]

            # Determine starting order_idx after any kept blocks
            next_idx = writer.next_order_idx(page_id)

            for offset, blk in enumerate(blocks_to_add):
                writer.insert_block(
                    page_id,
                    label=blk.label,
                    points=blk.points,
                    content=blk.content,
                    order_idx=next_idx + offset,
                    prefill_source=_PREFILL_SOURCE,
                    kind=blk.kind,
                )
                blocks_imported += 1

            writer.bump_revision(page_id)
            pages_updated += 1

    return pages_updated, blocks_imported, blocks_removed


def commit_import(
    project_id: int,
    uploads: list[RawXmlInput],
    *,
    mode: ImportMode = "replace_drafts",
    lang: str = "en",
) -> dict[str, Any]:
    """Parse, match, and write XML annotations onto project pages through `PageWriter`."""
    summary, matched_work = _analyze_inputs(project_id, uploads, lang)

    # Group matched blocks by page_id so replace_blocks and bump_revision run once per page.
    grouped: dict[int, list[ParsedBlock]] = {}
    for page_info, parsed in matched_work:
        grouped.setdefault(page_info.id, []).extend(parsed.blocks)

    pages_updated, blocks_imported, blocks_removed = apply_parsed_blocks(grouped, mode)

    summary.update(
        {
            "mode": mode,
            "pages_updated": pages_updated,
            "blocks_imported": blocks_imported,
            "blocks_removed": blocks_removed,
        }
    )
    return summary


# --- METS manifest parsing & format sniffing (for combined ZIP archives) -------

_URI_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")
_SNIFF_TAG_RE = re.compile(rb"<\s*(?:[A-Za-z_][\w.-]*:)?(PcGts|alto|mets)\b")


def sniff_xml_format(prefix: bytes) -> str | None:
    """Quickly identify the XML family from a bounded file prefix without full parsing."""
    m = _SNIFF_TAG_RE.search(prefix)
    if not m:
        return None
    tag = m.group(1)
    if tag == b"PcGts":
        return "PAGE XML"
    if tag == b"alto":
        return "ALTO XML"
    if tag == b"mets":
        return "METS"
    return None


@dataclass
class MetsManifest:
    """Safe, normalized representation of a METS `dmdSec` + `fileSec` + `structMap` manifest."""

    ordered_image_keys: list[tuple[str, ...]] = field(default_factory=list)
    xml_to_image: dict[tuple[str, ...], tuple[str, ...]] = field(default_factory=dict)
    image_order_labels: dict[tuple[str, ...], str] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)
    metadata_fields: dict[str, str] = field(default_factory=dict)
    metadata_custom: list[tuple[str, str]] = field(default_factory=list)

    def merge(self, other: MetsManifest) -> None:
        """Add another manifest of the same archive; what is already known wins."""
        known = set(self.ordered_image_keys)
        self.ordered_image_keys += [k for k in other.ordered_image_keys if k not in known]
        self.xml_to_image = {**other.xml_to_image, **self.xml_to_image}
        self.image_order_labels = {**other.image_order_labels, **self.image_order_labels}
        self.warnings += other.warnings
        for key, value in other.metadata_fields.items():
            if value and not self.metadata_fields.get(key):
                self.metadata_fields[key] = value
        seen = {(k.casefold(), v.casefold()) for k, v in self.metadata_custom}
        for key, value in other.metadata_custom:
            sig = (key.casefold(), value.casefold())
            if sig not in seen:
                seen.add(sig)
                self.metadata_custom.append((key, value))


def _attr_by_local(el: ET.Element, name: str) -> str | None:
    for key, val in el.attrib.items():
        if _local_tag(key) == name:
            return val
    return None


def _resolve_mets_href(href: str, mets_dir: tuple[str, ...]) -> tuple[str, ...] | None:
    """Resolve an `FLocat` href relative to `mets_dir`, rejecting traversal or external URIs."""
    raw = unquote((href or "").strip()).replace("\\", "/")
    if not raw or "\0" in raw or raw.startswith("/") or _URI_SCHEME_RE.match(raw):
        return None
    # Strip query/fragment if any
    raw = raw.split("#", 1)[0].split("?", 1)[0]
    if not raw:
        return None
    segments: list[str] = list(mets_dir)
    for part in PurePosixPath(raw).parts:
        if part in ("", "."):
            continue
        if part == "..":
            if not segments:
                return None
            segments.pop()
            continue
        segments.append(part)
    if not segments:
        return None
    joined = "/".join(segments)
    return zip_import._safe_parts(joined)


def _is_mets_image(parts: tuple[str, ...], mimetype: str) -> bool:
    ext = PurePosixPath(parts[-1]).suffix.lower()
    if ext in imgmod.SUPPORTED_IMAGE_EXTS or ext == ".pdf":
        return True
    mime = mimetype.lower()
    return mime.startswith("image/") or mime == "application/pdf"


def _is_mets_xml(parts: tuple[str, ...], mimetype: str) -> bool:
    ext = PurePosixPath(parts[-1]).suffix.lower()
    if ext == ".xml":
        return True
    return "xml" in mimetype.lower()


_METS_DC_FIELD_MAP: dict[str, str] = {
    "creator": "author",
    "date": "date",
    "created": "date",
    "issued": "date",
    "language": "language",
    "source": "repository",
    "publisher": "repository",
    "identifier": "shelfmark",
    "rights": "rights",
    "contributor": "attribution",
    "description": "description",
}


def _parse_mets_dmdsec(root: ET.Element, manifest: MetsManifest) -> None:
    """Extract Dublin Core elements from METS `<dmdSec>` into `manifest.metadata_*`."""
    seen_custom: set[tuple[str, str]] = set()
    for dmd_sec in _children_by_local(root, "dmdSec"):
        for md_wrap in _children_by_local(dmd_sec, "mdWrap"):
            md_type = (_attr_by_local(md_wrap, "MDTYPE") or "").strip().upper()
            if md_type and md_type not in {"DC", "DCTERMS", "OTHER"}:
                continue
            xml_data = _child_by_local(md_wrap, "xmlData")
            if xml_data is None:
                continue
            # Support direct dc:* children or wrapped inside a single container element (e.g. <dc>).
            elements: list[ET.Element] = []
            for child in xml_data:
                if list(child) and not (child.text or "").strip():
                    elements.extend(list(child))
                else:
                    elements.append(child)
            for el in elements:
                tag = _local_tag(el.tag).strip().lower()
                val = " ".join("".join(el.itertext()).split())
                if not tag or not val or tag == "title":
                    continue
                if tag == "format":
                    low = val.lower()
                    if low.startswith("script:"):
                        manifest.metadata_fields.setdefault("script", val.split(":", 1)[1].strip())
                        continue
                    if low.startswith("read_direction:"):
                        manifest.metadata_fields.setdefault(
                            "read_direction", val.split(":", 1)[1].strip()
                        )
                        continue
                mapped = _METS_DC_FIELD_MAP.get(tag)
                if mapped and not manifest.metadata_fields.get(mapped):
                    manifest.metadata_fields[mapped] = val
                elif tag == "relation" and ":" in val:
                    k, v = (part.strip() for part in val.split(":", 1))
                    if k and v:
                        sig = (k.casefold(), v.casefold())
                        if sig not in seen_custom:
                            seen_custom.add(sig)
                            manifest.metadata_custom.append((k, v))
                elif tag not in _METS_DC_FIELD_MAP:
                    sig = (tag.casefold(), val.casefold())
                    if sig not in seen_custom:
                        seen_custom.add(sig)
                        manifest.metadata_custom.append((tag, val))


def parse_mets_manifest(
    data: bytes, *, mets_dir: tuple[str, ...] = (), lang: str = "en"
) -> MetsManifest:
    """Parse a METS manifest safely, extracting descriptive metadata, page order, and pairings."""
    root = parse_xml_safe(data)
    if _local_tag(root.tag).lower() != "mets":
        raise XmlFormatError(f"Unsupported METS root element: {_local_tag(root.tag)}")

    manifest = MetsManifest()
    _parse_mets_dmdsec(root, manifest)
    files_by_id: dict[str, tuple[tuple[str, ...], str]] = {}

    file_sec = _child_by_local(root, "fileSec")
    if file_sec is not None:
        for file_grp in _children_by_local(file_sec, "fileGrp"):
            for file_el in _children_by_local(file_grp, "file"):
                file_id = _attr_by_local(file_el, "ID")
                if not file_id:
                    continue
                mimetype = (_attr_by_local(file_el, "MIMETYPE") or "").strip()
                flocat = _child_by_local(file_el, "FLocat")
                if flocat is None:
                    continue
                href = _attr_by_local(flocat, "href")
                if not href:
                    continue
                resolved = _resolve_mets_href(href, mets_dir)
                if resolved is None:
                    manifest.warnings.append(msg("xml_mets_unsafe_path", lang, name=href))
                    continue
                files_by_id[file_id] = (resolved, mimetype)

    struct_maps = _children_by_local(root, "structMap")
    if not struct_maps:
        return manifest
    chosen_map = next(
        (sm for sm in struct_maps if (_attr_by_local(sm, "TYPE") or "").lower() == "physical"),
        struct_maps[0],
    )

    page_divs: list[tuple[int, int | None, ET.Element]] = []

    def _collect_divs(el: ET.Element) -> None:
        for child in _children_by_local(el, "div"):
            fptrs = _children_by_local(child, "fptr")
            if fptrs:
                order_attr = _int_attr(child, "ORDER")
                page_divs.append((len(page_divs), order_attr, child))
            _collect_divs(child)

    _collect_divs(chosen_map)

    if page_divs and all(order is not None for _, order, _ in page_divs):
        page_divs.sort(key=lambda item: (item[1] if item[1] is not None else 0, item[0]))

    seen_images: set[tuple[str, ...]] = set()
    for _doc_idx, _order, div in page_divs:
        fptrs = _children_by_local(div, "fptr")
        image_keys: list[tuple[str, ...]] = []
        xml_keys: list[tuple[str, ...]] = []
        for fptr in fptrs:
            fid = _attr_by_local(fptr, "FILEID")
            if not fid or fid not in files_by_id:
                continue
            parts, mimetype = files_by_id[fid]
            key = tuple(p.lower() for p in parts)
            if _is_mets_image(parts, mimetype):
                image_keys.append(key)
            elif _is_mets_xml(parts, mimetype):
                xml_keys.append(key)

        if not image_keys:
            continue
        primary_img = image_keys[0]
        if primary_img not in seen_images:
            seen_images.add(primary_img)
            manifest.ordered_image_keys.append(primary_img)
        order_label = (
            _attr_by_local(div, "ORDERLABEL") or _attr_by_local(div, "ORDER") or ""
        ).strip()
        if order_label and primary_img not in manifest.image_order_labels:
            manifest.image_order_labels[primary_img] = order_label
        for xml_key in xml_keys:
            manifest.xml_to_image.setdefault(xml_key, primary_img)

    return manifest


class ArchiveImageMatcher:
    """Pairs an XML bundled in a ZIP with an image of the same ZIP.

    Keys are lower-case path segments. A name found more than once is no match, and pages
    already in the project are never considered: a ZIP import has no preview to catch a wrong
    pairing (`ProjectPageMatcher` serves the import that has one).
    """

    def __init__(
        self,
        image_keys: set[tuple[str, ...]],
        xml_to_image: dict[tuple[str, ...], tuple[str, ...]],
    ) -> None:
        self.image_keys = image_keys
        self.xml_to_image = xml_to_image
        self.by_name: dict[str, set[tuple[str, ...]]] = {}
        self.in_folder: dict[tuple[str, ...], set[tuple[str, ...]]] = {}
        for key in image_keys:
            for name in (key[-1], PurePosixPath(key[-1]).stem):
                self.by_name.setdefault(name, set()).add(key)
                self.in_folder.setdefault((*key[:-1], name), set()).add(key)

    def match(
        self, xml_key: tuple[str, ...], image_filename: str | None, *, multipage: bool = False
    ) -> tuple[str, ...] | None:
        paired = self.xml_to_image.get(xml_key)
        stem = _clean_stem(xml_key[-1])
        own: list[set[tuple[str, ...]]] = [
            {paired} & self.image_keys if paired else set(),
            self.in_folder.get((*xml_key[:-1], stem), set()),
        ]
        named: list[set[tuple[str, ...]]] = []
        if image_filename:
            path = _resolve_mets_href(image_filename, xml_key[:-1])
            if path is not None:
                named.append({tuple(p.lower() for p in path)} & self.image_keys)
            base = PurePosixPath(image_filename.replace("\\", "/")).name.lower()
            named += [self.by_name.get(n, set()) for n in (base, PurePosixPath(base).stem)]
        # Each page of a multi-page XML may name its own image.
        clues = [*named, *own] if multipage else [*own, *named]
        for found in (*clues, self.by_name.get(stem, set())):
            if len(found) == 1:
                return next(iter(found))
        return None


# --- Sidecar XML support for local archive scans -------------------------------


def find_sidecar_xml(image_path: Path) -> Path | None:
    """Return a sidecar PAGE/ALTO `.xml` file in the same folder as `image_path`, if present."""
    parent = image_path.parent
    stem = image_path.stem
    candidates = [
        parent / f"{stem}.xml",
        parent / f"{stem}.page.xml",
        parent / f"{stem}.alto.xml",
        parent / f"{image_path.name}.xml",
    ]
    for cand in candidates:
        if cand.is_file():
            return cand
    return None


def import_sidecar_for_page(
    conn,
    project_id: int,
    page_id: int,
    xml_path: Path,
    *,
    lang: str = "en",
) -> tuple[int, str | None]:
    """Import blocks from a local sidecar XML file onto a newly registered page.

    Uses the caller's SQLite connection (inside `scan.register_candidate`) and writes
    unconfirmed draft blocks with `prefill_source='xml_import'`.
    Returns `(blocks_imported, error_message_or_None)`.
    """
    try:
        raw = xml_path.read_bytes()
    except OSError as exc:
        return 0, f"{xml_path.name}: {exc}"

    settings = projectstore.settings_json(project_id)
    schema = labeling.project_schema(settings)
    try:
        parsed_pages = parse_xml_document(raw, xml_path.name, schema.labels)
    except XmlSafetyError:
        return 0, f"{xml_path.name}: {msg('xml_unsafe_dtd', lang)}"
    except XmlFormatError:
        return 0, f"{xml_path.name}: {msg('xml_unsupported_format', lang)}"
    except (ET.ParseError, ValueError):
        return 0, f"{xml_path.name}: {msg('xml_malformed', lang)}"

    if not parsed_pages:
        return 0, None

    # Pick the first parsed page (a sidecar XML corresponds to this single image).
    parsed = parsed_pages[0]
    if not parsed.blocks:
        return 0, None

    writer = blockstore.PageWriter(conn)
    for idx, blk in enumerate(parsed.blocks):
        writer.insert_block(
            page_id,
            label=blk.label,
            points=blk.points,
            content=blk.content,
            order_idx=idx,
            prefill_source=_PREFILL_SOURCE,
            kind=blk.kind,
        )
    writer.bump_revision(page_id)
    return len(parsed.blocks), None
