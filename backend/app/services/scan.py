"""Scan of the archive folder: finding images/PDFs and page candidates.

PDF rendering is lazy (pypdfium2): when it cannot be loaded, the PDFs are flagged as unsupported in
the report.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from ..adapters import pages as pagestore
from ..db import connect
from . import content_identity
from . import images as imgmod

SUPPORTED_IMAGE_EXTS = imgmod.SUPPORTED_IMAGE_EXTS


@dataclass(frozen=True)
class Candidate:
    path: Path
    source_kind: str  # 'image' | 'pdf'


@dataclass
class ScanReport:
    found_files: int = 0
    registered: int = 0
    duplicates: int = 0
    unsupported: int = 0
    missing: int = 0
    errors: list[str] = field(default_factory=list)
    # Files skipped because their content is already a page of the project (they are
    # counted in `duplicates` too): a folder sent again names what it did not add.
    already_present: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "found_files": self.found_files,
            "registered": self.registered,
            "duplicates": self.duplicates,
            "unsupported": self.unsupported,
            "missing": self.missing,
            "errors": self.errors,
            "already_present": self.already_present,
        }


def find_missing_page_ids(conn, project_id: int, candidates: list[Candidate]) -> list[int]:
    """Hide the pages whose source file is no longer in the archive.

    It deletes no rows, blocks or results: a page can therefore become available again if the
    file is restored and scanned once more.
    """
    paths = {str(c.path.resolve()) for c in candidates}
    return [
        row["id"] for row in pagestore.existing_paths(project_id) if row["abs_path"] not in paths
    ]


def mark_missing_pages(conn, page_ids: list[int]) -> int:
    return pagestore.mark_missing(page_ids, conn)


def scan_archive(root_dir: str | Path) -> list[Candidate]:
    """Walk the folder recursively and return the supported files."""
    root = Path(root_dir)
    candidates: list[Candidate] = []
    for p in sorted(root.rglob("*")):
        if not p.is_file():
            continue
        ext = p.suffix.lower()
        if ext in SUPPORTED_IMAGE_EXTS:
            candidates.append(Candidate(p, "image"))
        elif ext == ".pdf":
            candidates.append(Candidate(p, "pdf"))
    return candidates


# Default for pages with no raster image (born-digital PDFs).
PDF_DEFAULT_DPI = 200
# Scanned pages render at the resolution of their embedded scan, within these bounds.
PDF_MIN_DPI = 200
PDF_MAX_DPI = 600
# Pages of a PDF saved per commit: they appear in the project as the import goes.
PDF_COMMIT_PAGES = 20
# Guard against a huge page size times a high DPI exhausting memory.
PDF_MAX_PIXELS = 60_000_000


def pdf_render_scale(page, *, target_width: int | None = None) -> float:
    """Scale (pixels per PDF point) to render `page` at.

    With `target_width` (a page already registered) the scale reproduces that
    width, so stored coordinates stay valid. Otherwise it follows the largest
    embedded image, so a scan is not downsampled.
    """
    width_pt, height_pt = page.get_size()
    if target_width and width_pt > 0:
        return target_width / width_pt
    dpi = float(PDF_DEFAULT_DPI)
    try:
        import pypdfium2.raw as pdfium_c

        best_area = 0.0
        for obj in page.get_objects(filter=(pdfium_c.FPDF_PAGEOBJ_IMAGE,), max_depth=2):
            px_w, px_h = obj.get_px_size()
            # get_bounds() in pypdfium2 >= 5, get_pos() before.
            bounds = getattr(obj, "get_bounds", None) or obj.get_pos
            left, bottom, right, top = bounds()
            shown_w, shown_h = right - left, top - bottom
            area = shown_w * shown_h
            if px_w <= 0 or px_h <= 0 or shown_w <= 0 or shown_h <= 0 or area <= best_area:
                continue
            best_area = area
            dpi = max(px_w / (shown_w / 72), px_h / (shown_h / 72))
    except Exception:  # noqa: BLE001 - an unreadable object falls back to the default
        dpi = float(PDF_DEFAULT_DPI)
    dpi = min(max(dpi, PDF_MIN_DPI), PDF_MAX_DPI)
    scale = dpi / 72
    pixels = width_pt * scale * height_pt * scale
    if pixels > PDF_MAX_PIXELS:
        scale *= (PDF_MAX_PIXELS / pixels) ** 0.5
    return scale


def render_pdf_pages(pdf_path: str | Path) -> list[tuple[object, tuple[int, int]]]:
    """Render all the pages of a PDF into PIL images. Requires pypdfium2."""
    return list(iter_pdf_pages(pdf_path))


def iter_pdf_pages(pdf_path: str | Path, skip: frozenset[int] | set[int] = frozenset()):
    """Iterate over the pages with a single PdfDocument, releasing them one at a time.

    For the indices in `skip` (pages already registered) it yields `None` without rendering.
    """
    try:
        import pypdfium2 as pdfium
    except ImportError as exc:  # pragma: no cover
        raise RuntimeError(
            "The PDF format requires the optional pypdfium2 component on the server."
        ) from exc
    pdf = pdfium.PdfDocument(str(pdf_path))
    try:
        for index in range(len(pdf)):
            if index in skip:
                yield None
                continue
            page = pdf[index]
            try:
                bitmap = page.render(scale=pdf_render_scale(page))
                try:
                    pil = bitmap.to_pil().convert("RGB")
                    yield pil, (pil.width, pil.height)
                finally:
                    close_bitmap = getattr(bitmap, "close", None)
                    if callable(close_bitmap):
                        close_bitmap()
            finally:
                # pypdfium2 keeps the PdfPages in its own ObjectTracker: closing them at once
                # avoids hundreds of "dead" weakrefs on multi-page PDFs and releases memory
                # before the next page.
                close_page = getattr(page, "close", None)
                if callable(close_page):
                    close_page()
    finally:
        close = getattr(pdf, "close", None)
        if callable(close):
            close()


def render_pdf_page(
    pdf_path: str | Path,
    index: int,
    *,
    target_width: int | None = None,
) -> tuple[object, tuple[int, int]] | None:
    """Render a single page: preview/recognition must not render the whole PDF at every click."""
    try:
        import pypdfium2 as pdfium
    except ImportError as exc:
        raise RuntimeError(
            "The PDF format requires the optional pypdfium2 component on the server."
        ) from exc
    pdf = pdfium.PdfDocument(str(pdf_path))
    try:
        if index < 0 or index >= len(pdf):
            return None
        page = pdf[index]
        try:
            bitmap = page.render(scale=pdf_render_scale(page, target_width=target_width))
            try:
                pil = bitmap.to_pil().convert("RGB")
                return pil, (pil.width, pil.height)
            finally:
                close = getattr(bitmap, "close", None)
                if callable(close):
                    close()
        finally:
            close = getattr(page, "close", None)
            if callable(close):
                close()
    finally:
        close = getattr(pdf, "close", None)
        if callable(close):
            close()


def pdf_page_count(pdf_path: str | Path) -> int:
    """Return the number of pages without rendering the document."""
    try:
        import pypdfium2 as pdfium
    except ImportError as exc:  # pragma: no cover
        raise RuntimeError(
            "The PDF format requires the optional pypdfium2 component on the server."
        ) from exc
    pdf = pdfium.PdfDocument(str(pdf_path))
    try:
        return len(pdf)
    finally:
        close = getattr(pdf, "close", None)
        if callable(close):
            close()


def rel_archive(path: Path, archive_dir: str | Path) -> str:
    """The page's path relative to the archive folder (absolute when outside)."""
    try:
        return str(path.relative_to(Path(archive_dir).resolve()))
    except ValueError:
        return str(path)


def register_candidate(
    conn,
    project_id: int,
    cand: Candidate,
    archive_dir: Path,
    report: ScanReport,
    lang: str = "it",
    collection_id: int | None = None,
    on_page=None,
    index: content_identity.ProjectIndex | None = None,
    on_duplicate=None,
    page_no: str | None = None,
    extra_meta: dict | None = None,
) -> None:
    """Register a candidate (image or PDF) as pages of the project.

    A PDF's pages are saved in blocks of `PDF_COMMIT_PAGES`, so they appear while the import
    goes on; `on_page(done, total)` follows the PDF page by page.

    It updates the report with the outcome (registered, duplicate, unsupported, error). It is
    the logic shared by scan and manual import: the router stays an HTTP door.

    A file not registered yet whose content is already a page of the project (see
    `content_identity`) is skipped and named in `report.already_present`; `on_duplicate(path)`
    lets an upload delete its redundant copy. Pass one `index` for a whole batch: building it
    reads every page of the project.

    `page_no` and `extra_meta` are what the source says of an image (a library's manifest):
    they win over what its file name suggests.
    """
    import json  # noqa: PLC0415

    from . import page_meta as pagemeta  # noqa: PLC0415
    from . import pages as pagesvc  # noqa: PLC0415  (import lazy: pages→scan)
    from .i18n import msg  # noqa: PLC0415

    abs_path = str(cand.path.resolve())
    rel_path = rel_archive(cand.path, archive_dir)

    # The content check runs only for a path not registered yet: a rescan of an archive
    # finds its pages by path and never reads them again.
    content_sha256: str | None = None
    file_size: int | None = None
    if not pagestore.path_registered(conn, project_id, abs_path):
        try:
            content_sha256, file_size = content_identity.hash_file(cand.path)
        except OSError as exc:
            report.errors.append(f"{cand.path.name}: {exc}")
            return
        if index is None:
            index = content_identity.ProjectIndex(conn, project_id)
        if index.contains(content_sha256, cand.path.name, file_size):
            pages_in_file = 1
            if cand.source_kind == "pdf":
                try:
                    pages_in_file = max(1, pdf_page_count(cand.path))
                except Exception:  # noqa: BLE001 - the count is only for the report
                    pages_in_file = 1
            report.duplicates += pages_in_file
            report.already_present.append(cand.path.name)
            if on_duplicate is not None:
                on_duplicate(cand.path)
            return

    if cand.source_kind == "image":
        try:
            width, height = imgmod.image_size(cand.path)
        except Exception:  # noqa: BLE001 - the library's text is English and names a server path
            report.errors.append(msg("file_unreadable", lang, name=cand.path.name))
            return
        if len(imgmod.tiff_pages(cand.path)) > 1:
            # Uploads are split before they get here; an archive's own files are never rewritten.
            report.errors.append(msg("tiff_first_page_only", lang, name=cand.path.name))
        # EXIF carries the *digitisation* date, not the newspaper's: keeping it as issue_date
        # would falsify the split by year. The file name, instead, encodes masthead/number/page
        # reliably.
        meta = pagemeta.parse_filename(cand.path.name)
        extra = {"scan_date": imgmod.exif_datetime(cand.path) or None}
        if meta.publication:
            extra["publication"] = meta.publication
        extra.update(extra_meta or {})
        page_id = pagestore.insert_image_page(
            conn,
            project_id=project_id,
            rel_path=rel_path,
            abs_path=abs_path,
            width=width,
            height=height,
            issue_no=meta.issue_no,
            page_no=page_no or meta.page_no,
            page_type=meta.page_type,
            meta_json=json.dumps(extra),
            collection_id=collection_id,
            content_sha256=content_sha256,
            file_size=file_size,
        )
        if page_id is None:
            report.duplicates += 1
            return
        thumb = pagesvc.thumb_path(page_id)
        imgmod.make_thumbnail(cand.path, thumb)
        pagestore.set_thumb(conn, page_id, str(thumb))
        report.registered += 1
        if index is not None and content_sha256:
            index.add(content_sha256)
        # Sidecar PAGE/ALTO XML in the same folder: import as unconfirmed draft blocks
        # when the page is newly registered (rescans leave existing annotations untouched).
        from . import xml_import as xmlmod  # noqa: PLC0415

        sidecar = xmlmod.find_sidecar_xml(cand.path)
        if sidecar is not None:
            _imported, sidecar_err = xmlmod.import_sidecar_for_page(
                conn, project_id, page_id, sidecar, lang=lang
            )
            if sidecar_err:
                report.errors.append(sidecar_err)
        return

    # -- PDF -----------------------------------------------------------------
    try:
        page_count = pdf_page_count(cand.path)
    except Exception as exc:
        report.unsupported += 1
        report.errors.append(f"{cand.path.name}: {exc}")
        return
    if page_count <= 0:
        report.unsupported += 1
        report.errors.append(f"{cand.path.name}: {msg('no_pages_rendered', lang)}")
        return
    # Known pages are not rendered again: rendering a page at full resolution only to
    # learn it was a duplicate cost minutes per archive. A PDF left half imported
    # (an error, a restart) is completed by rendering just the missing pages.
    known = pagestore.registered_pdf_pages(conn, project_id, abs_path)
    if known:
        pagestore.revive_pdf_pages(conn, project_id, abs_path)
    if known >= set(range(page_count)):
        report.duplicates += page_count
        if on_page is not None:
            on_page(page_count, page_count)
        return
    meta = pagemeta.parse_filename(cand.path.name)
    extra = {"publication": meta.publication} if meta.publication else {}
    # Pages are committed in blocks, so they show up while the rest renders. A page
    # that fails rolls back only its own block: committed blocks stay, the error is
    # reported, and a rescan renders just the pages still missing.
    registered = duplicates = 0
    block: list[Path] = []
    block_registered = 0

    def open_block() -> None:
        if not conn.in_transaction:
            conn.execute("BEGIN")
        conn.execute("SAVEPOINT pdf_block")

    def close_block() -> None:
        nonlocal registered, block_registered
        conn.execute("RELEASE pdf_block")
        conn.commit()
        registered += block_registered
        block_registered = 0
        block.clear()

    open_block()
    done = 0
    try:
        for page_idx, rendered in enumerate(iter_pdf_pages(cand.path, skip=known)):
            if rendered is None:
                duplicates += 1
            else:
                pil_img, (width, height) = rendered
                page_id = pagestore.insert_pdf_page(
                    conn,
                    project_id=project_id,
                    rel_path=rel_path,
                    abs_path=abs_path,
                    pdf_page=page_idx,
                    width=width,
                    height=height,
                    issue_no=meta.issue_no,
                    # In a multi-page PDF the page number is the index, not the file name's
                    # suffix (which identifies the whole issue).
                    page_no=meta.page_no if page_count == 1 else str(page_idx + 1),
                    page_type=meta.page_type,
                    meta_json=json.dumps(extra),
                    collection_id=collection_id,
                    content_sha256=content_sha256,
                    file_size=file_size,
                )
                if page_id is None:
                    duplicates += 1
                    pil_img.close()
                else:
                    block.extend([pagesvc.pdf_image_path(page_id), pagesvc.thumb_path(page_id)])
                    extracted = pagesvc.pdf_image_path(page_id)
                    # optimize=True costs ~1.5 s a page for ~4% less space.
                    pil_img.save(extracted, format="PNG")
                    pagestore.set_meta(
                        conn, page_id, json.dumps({**extra, "extracted_path": str(extracted)})
                    )
                    thumb = pagesvc.save_pdf_thumb(pil_img, page_id)
                    pagestore.set_thumb(conn, page_id, str(thumb))
                    pil_img.close()
                    block_registered += 1
                    if block_registered >= PDF_COMMIT_PAGES:
                        close_block()
                        open_block()
            done += 1
            if on_page is not None:
                on_page(done, page_count)
    except Exception as exc:  # noqa: BLE001 - any render/save failure is a per-file error
        conn.execute("ROLLBACK TO pdf_block")
        conn.execute("RELEASE pdf_block")
        for path in block:
            path.unlink(missing_ok=True)
        report.registered += registered
        report.duplicates += duplicates
        report.unsupported += 1
        report.errors.append(f"{cand.path.name}: {exc}")
        return
    close_block()
    report.registered += registered
    report.duplicates += duplicates
    if index is not None and content_sha256 and registered:
        index.add(content_sha256)


def run_scan(
    project_id: int,
    archive_dir: str | Path,
    *,
    confirm_missing: bool = False,
    lang: str = "it",
    on_progress=None,
) -> ScanReport:
    """Scan an archive into the project, committing file by file.

    The router used to open the connection and pass it down, which is why the last
    statements of `api/projects.py` still lived there. The scan owns the connection and
    reports progress through a callback for the streaming job. It commits after each
    file: one transaction over a large archive held SQLite's write lock for minutes, and
    every other writer failed with "database is locked". A rescan is idempotent, so an
    interrupted scan resumes by scanning again.
    """
    root = Path(archive_dir)
    with connect() as conn:
        candidates = scan_archive(root)
        missing_ids = find_missing_page_ids(conn, project_id, candidates)
        report = ScanReport(found_files=len(candidates), missing=len(missing_ids))
        if confirm_missing:
            mark_missing_pages(conn, missing_ids)
        contents = content_identity.ProjectIndex(conn, project_id)
        for index, candidate in enumerate(candidates, 1):
            register_candidate(conn, project_id, candidate, root, report, lang=lang, index=contents)
            conn.commit()
            if on_progress is not None:
                on_progress(index, candidate, report)
    return report


def register_uploads(
    project_id: int,
    session_dir: str | Path,
    report: ScanReport,
    *,
    lang: str = "it",
    collection_id: int | None = None,
) -> None:
    """Register a folder of uploaded files, committing file by file (see `run_scan`).

    An uploaded file whose content is already in the project is deleted again: the
    upload folder keeps only the files that became pages.
    """
    root = Path(session_dir)
    for path in [p for p in root.rglob("*") if p.suffix.lower() in {".tif", ".tiff"}]:
        imgmod.split_tiff(path)
    with connect() as conn:
        contents = content_identity.ProjectIndex(conn, project_id)
        for candidate in scan_archive(root):
            register_candidate(
                conn,
                project_id,
                candidate,
                root,
                report,
                lang=lang,
                collection_id=collection_id,
                index=contents,
                on_duplicate=lambda path: path.unlink(missing_ok=True),
            )
            conn.commit()
