"""Page helpers: preview paths, on-demand generation."""

from __future__ import annotations

import json
import os
import re
import sqlite3
import tempfile
import threading
from collections import OrderedDict
from collections.abc import Mapping
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from fastapi import HTTPException
from PIL import Image

from .. import config
from ..adapters import pages as pagestore
from ..db import connect
from ..errors import AppError
from . import images as imgmod
from . import scan as scanmod

THUMB_SIDE = 512
PREVIEW_SIDE = 1600
TILE_SIZE = 512
TRANSFORM_VERSION = 4

PageRecord = sqlite3.Row | Mapping[str, Any]


def thumb_dir() -> Path:
    return config.ROOT_DIR / "thumbs"


def thumb_path(page_id: int) -> Path:
    return thumb_dir() / f"p{page_id}.jpg"


def preview_path(page_id: int) -> Path:
    return thumb_dir() / f"p{page_id}_preview.jpg"


def pdf_image_path(page_id: int) -> Path:
    """PNG materialised when the PDF is imported, a fast and lossless source."""
    return thumb_dir() / f"p{page_id}_source.png"


def original_preview_path(page_id: int) -> Path:
    return thumb_dir() / f"p{page_id}_original_preview.jpg"


def candidate_preview_path(page_id: int) -> Path:
    return thumb_dir() / f"p{page_id}_candidate_preview.jpg"


def deskew_path(page_id: int) -> Path:
    """Lossless transformed master used by canvas, OCR, crops and export."""
    return thumb_dir() / f"p{page_id}_transform.png"


def legacy_deskew_path(page_id: int) -> Path:
    return thumb_dir() / f"p{page_id}_deskew.jpg"


def candidate_path(page_id: int) -> Path:
    return thumb_dir() / f"p{page_id}_candidate.png"


def transform_meta_path(page_id: int) -> Path:
    return thumb_dir() / f"p{page_id}_deskew.json"


def candidate_meta_path(page_id: int) -> Path:
    return thumb_dir() / f"p{page_id}_candidate.json"


def mark_transform(
    page_id: int,
    level: str,
    size: tuple[int, int],
    *,
    path: Path | None = None,
    details: dict | None = None,
) -> dict:
    path = path or transform_meta_path(page_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    metadata = {
        "version": TRANSFORM_VERSION,
        "level": level,
        "engine": level,
        "size": list(size),
        "created_at": datetime.now(UTC).isoformat(),
        **(details or {}),
    }
    path.write_text(json.dumps(metadata, ensure_ascii=False, indent=2), encoding="utf-8")
    return metadata


def read_transform_meta(page_id: int, *, candidate: bool = False) -> dict | None:
    path = candidate_meta_path(page_id) if candidate else transform_meta_path(page_id)
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, TypeError, ValueError, json.JSONDecodeError):
        return None


def _active_transform_path(page_id: int) -> Path | None:
    current = deskew_path(page_id)
    if current.exists():
        return current
    legacy = legacy_deskew_path(page_id)
    return legacy if legacy.exists() else None


def has_active_transform(page) -> bool:
    """True when the canvas is a straightened master, not the pixels of the scan."""
    return _active_transform_path(page["id"]) is not None and not _has_invalid_transform(page)


def _has_invalid_transform(page: PageRecord) -> bool:
    """Recognise transformations derived from a canvas different from the original."""
    transformed = _active_transform_path(page["id"])
    metadata = transform_meta_path(page["id"])
    if transformed is None:
        return False
    try:
        details = json.loads(metadata.read_text(encoding="utf-8"))
        if details.get("version") not in {3, TRANSFORM_VERSION}:
            return True
        with Image.open(transformed) as img:
            return img.size != (int(page["width"]), int(page["height"]))
    except (OSError, TypeError, ValueError, json.JSONDecodeError):
        return True


def _purge_invalid_transform(page: PageRecord) -> None:
    """Delete only derived caches that are certainly incompatible with the source."""
    if not _has_invalid_transform(page):
        return
    deskew_path(page["id"]).unlink(missing_ok=True)
    legacy_deskew_path(page["id"]).unlink(missing_ok=True)
    transform_meta_path(page["id"]).unlink(missing_ok=True)
    thumb_path(page["id"]).unlink(missing_ok=True)
    preview_path(page["id"]).unlink(missing_ok=True)
    import shutil

    shutil.rmtree(config.ROOT_DIR / "tiles" / f"p{page['id']}", ignore_errors=True)


def source_missing(page: PageRecord) -> HTTPException:
    """A 404 that says *which* file is missing.

    Page paths are absolute in the database: renaming or moving the project's folder invalidates
    them all at once, and a bare "source file not present" forces you to query the database to
    understand. The expected path makes the diagnosis immediate.
    """
    try:
        expected = page["abs_path"]
    except (KeyError, IndexError):
        expected = None
    if expected:
        return AppError(404, "source_not_found_at", params={"path": expected})
    return AppError(404, "source_not_found")


def _load_source_image(page: PageRecord, use_deskew: bool = True) -> Image.Image | None:
    """Return the page's source image (deskewed when active, otherwise the original image or
    pdf+index)."""
    if use_deskew:
        d = _active_transform_path(page["id"])
        if d is not None and not _has_invalid_transform(page):
            return Image.open(d)
    src = page["abs_path"]
    if not Path(src).exists():
        return None
    if page["source_kind"] == "pdf":
        # The name is deterministic: it lets pages imported before the PNG materialisation be
        # reused and completed too.
        cached = pdf_image_path(int(page["id"]))
        if cached.exists():
            return Image.open(cached)
        try:
            extracted = json.loads(page["meta_json"] or "{}").get("extracted_path")
            if extracted and Path(extracted).exists():
                return Image.open(extracted)
        except (TypeError, ValueError, OSError):
            pass
        idx = page["pdf_page"] or 0
        rendered = scanmod.render_pdf_page(src, idx, target_width=page["width"])
        if rendered is None:
            return None
        image = rendered[0]
        if not isinstance(image, Image.Image):
            raise TypeError("rendered PDF page is not a PIL Image")
        # Lazy materialisation for PDFs already in the database: the first opening converts only
        # that page, without reading the document again.
        cached.parent.mkdir(parents=True, exist_ok=True)
        image.save(cached, format="PNG")
        return Image.open(cached)
    return Image.open(src)


def load_source_image(page: PageRecord) -> Image.Image | None:
    """Public wrapper: the page's source image (prefers the deskew)."""
    return _load_source_image(page)


def load_original_source_image(page: PageRecord) -> Image.Image | None:
    """ORIGINAL image (without deskew), to regenerate the deskew."""
    return _load_source_image(page, use_deskew=False)


def maybe_auto_deskew(
    page: sqlite3.Row, threshold: float = 0.10, *, may_transform: bool = True
) -> tuple[Image.Image, float]:
    """Use the accepted master; only in its absence apply the auto-deskew.

    `may_transform=False` when the page keeps blocks: rotating the master under them would
    misplace their coordinates, which the deskew endpoints refuse without an explicit
    confirmation (R9). The original pixels are used instead.

    Never starting again from the original when a dewarp exists is intentional: prefill, crops
    and export must see the same pixels as the canvas.
    """
    import shutil

    active = _active_transform_path(page["id"])
    if active is not None and not _has_invalid_transform(page):
        active_img = Image.open(active)
        active_img.load()  # reads the pixels and releases the file handle
        return active_img, 0.0
    img = _load_source_image(page, use_deskew=False)
    if img is None:
        raise source_missing(page)
    if not may_transform:
        return img, 0.0
    aligned, angle = imgmod.deskew(img)
    if abs(angle) >= threshold:
        desk = deskew_path(page["id"])
        desk.parent.mkdir(parents=True, exist_ok=True)
        aligned.convert("RGB").save(desk, "PNG", compress_level=4)
        mark_transform(
            page["id"],
            "deskew",
            aligned.size,
            details={"requested_engine": "auto", "actual_engine": "deskew", "angle": angle},
        )
        for p in (thumb_path(page["id"]), preview_path(page["id"])):
            if p.exists():
                p.unlink(missing_ok=True)
        tiles = config.ROOT_DIR / "tiles" / f"p{page['id']}"
        if tiles.exists():
            shutil.rmtree(tiles, ignore_errors=True)
    return aligned, angle


def peek_page_image_for_prefetch(
    page,
    *,
    may_transform: bool = True,
) -> Image.Image | None:
    """Load the master image for background CPU layout prefetch without touching disk.

    Never persists deskew files, thumbnails, or PDF extractions so cancelling a batch
    before `page` starts leaves zero side effects (R9).
    """
    try:
        active = _active_transform_path(page["id"])
        if active is not None and not _has_invalid_transform(page):
            with Image.open(active) as raw:
                return raw.convert("RGB")
        if page["source_kind"] == "pdf" and not pdf_image_path(int(page["id"])).exists():
            return None
        src = Path(page["abs_path"])
        if not src.exists():
            return None
        img = _load_source_image(page, use_deskew=False)
        if img is None:
            return None
        img.load()
        if not may_transform:
            return img
        aligned, _angle = imgmod.deskew(img)
        return aligned
    except Exception:  # noqa: BLE001 - best-effort prefetch only
        return None


def ensure_transform_preview(page: sqlite3.Row, kind: str) -> Path:
    """Derived JPEG preview; the original/transformed masters stay lossless."""
    if kind == "original":
        expected = original_preview_path(page["id"])
        image = load_original_source_image(page)
    elif kind == "candidate":
        expected = candidate_preview_path(page["id"])
        source = candidate_path(page["id"])
        image = Image.open(source) if source.exists() else None
    else:
        raise AppError(400, "transform_preview_kind_invalid")
    if expected.exists():
        return expected
    if image is None:
        raise AppError(404, "transform_preview_missing")
    expected.parent.mkdir(parents=True, exist_ok=True)
    preview = image.convert("RGB")
    preview.thumbnail((PREVIEW_SIDE, PREVIEW_SIDE), Image.Resampling.LANCZOS)
    preview.save(expected, "JPEG", quality=90)
    return expected


def clear_candidate(page_id: int) -> None:
    candidate_path(page_id).unlink(missing_ok=True)
    candidate_meta_path(page_id).unlink(missing_ok=True)
    candidate_preview_path(page_id).unlink(missing_ok=True)


_ROTATE_TRANSPOSE = {
    90: Image.Transpose.ROTATE_270,  # 90° clockwise
    180: Image.Transpose.ROTATE_180,  # 180°
    270: Image.Transpose.ROTATE_90,  # 90° counter-clockwise
}


def original_size_from_meta(page: sqlite3.Row | dict, meta: dict | None) -> tuple[int, int]:
    """Return the original scan dimensions recorded in metadata, or the page's current dimensions."""
    if isinstance(meta, dict):
        orig = meta.get("original_size")
        if (
            isinstance(orig, (list, tuple))
            and len(orig) == 2
            and all(isinstance(v, (int, float)) and int(v) > 0 for v in orig)
        ):
            return int(orig[0]), int(orig[1])
    return int(page["width"]), int(page["height"])


def rotate_page_master(page: sqlite3.Row | dict, angle: int) -> tuple[tuple[int, int], dict]:
    """Losslessly rotate the page master by 90, 180, or 270 degrees clockwise.

    Preserves the original scan file on disk as immutable, stores the rotated lossless PNG
    master under the transform path, updates `pages.width`/`pages.height` on 90/270 swaps,
    and records `original_size` in transform metadata so `_has_invalid_transform` stays valid
    and `DELETE /api/pages/{page_id}/deskew` can restore original dimensions.
    """
    transpose = _ROTATE_TRANSPOSE.get(angle)
    if transpose is None:
        raise ValueError(f"unsupported rotation angle: {angle}")
    page_id = int(page["id"])
    prev_meta = read_transform_meta(page_id)
    original_size = original_size_from_meta(page, prev_meta)
    img = load_source_image(page)
    if img is None:
        raise source_missing(page)
    try:
        rotated = img.convert("RGB").transpose(transpose)
    finally:
        img.close()
    new_w, new_h = rotated.size
    desk = deskew_path(page_id)
    desk.parent.mkdir(parents=True, exist_ok=True)
    rotated.save(desk, "PNG", compress_level=4)
    legacy_deskew_path(page_id).unlink(missing_ok=True)
    if (new_w, new_h) != (int(page["width"]), int(page["height"])):
        pagestore.update_fields(page_id, {"width": new_w, "height": new_h})
    prev_angle = 0
    if isinstance(prev_meta, dict) and prev_meta.get("actual_engine") == "rotate":
        prev_angle = int(prev_meta.get("cumulative_angle") or prev_meta.get("angle") or 0)
    cumulative_angle = (prev_angle + angle) % 360
    metadata = mark_transform(
        page_id,
        "rotate",
        (new_w, new_h),
        details={
            "requested_engine": "rotate",
            "actual_engine": "rotate",
            "angle": angle,
            "cumulative_angle": cumulative_angle,
            "original_size": [original_size[0], original_size[1]],
        },
    )
    return (new_w, new_h), metadata


def restore_original_dimensions(page: sqlite3.Row | dict, meta: dict | None) -> tuple[int, int]:
    """Restore `pages.width`/`pages.height` from transform metadata (or the original image)."""
    page_id = int(page["id"])
    orig_w, orig_h = original_size_from_meta(page, meta)
    if (orig_w, orig_h) != (int(page["width"]), int(page["height"])):
        pagestore.update_fields(page_id, {"width": orig_w, "height": orig_h})
    return orig_w, orig_h


def ensure_thumbnail(page: dict) -> Path:
    """Return the page's JPEG thumbnail (generated when missing)."""
    _purge_invalid_transform(page)
    expected = thumb_path(page["id"])
    if expected.exists():
        return expected
    img = _load_source_image(page)
    if img is None:
        raise source_missing(page)
    expected.parent.mkdir(parents=True, exist_ok=True)
    img = img.convert("RGB")
    img.thumbnail((THUMB_SIDE, THUMB_SIDE), Image.Resampling.LANCZOS)
    img.save(expected, "JPEG", quality=82)
    with connect() as conn:
        pagestore.set_thumb(conn, page["id"], str(expected))
    return expected


def ensure_preview(page: dict) -> Path:
    """Return a higher-resolution preview (generated when missing)."""
    _purge_invalid_transform(page)
    expected = preview_path(page["id"])
    if expected.exists():
        return expected
    img = _load_source_image(page)
    if img is None:
        raise source_missing(page)
    expected.parent.mkdir(parents=True, exist_ok=True)
    img = img.convert("RGB")
    img.thumbnail((PREVIEW_SIDE, PREVIEW_SIDE), Image.Resampling.LANCZOS)
    img.save(expected, "JPEG", quality=88)
    return expected


def save_pdf_thumb(pil_image: Image.Image, page_id: int) -> Path:
    """Save the thumbnail of a rendered PDF page."""
    thumb = thumb_path(page_id)
    thumb.parent.mkdir(parents=True, exist_ok=True)
    img = pil_image.convert("RGB")
    img.thumbnail((THUMB_SIDE, THUMB_SIDE), Image.Resampling.LANCZOS)
    img.save(thumb, "JPEG", quality=82)
    return thumb


def crop_block_image(page: PageRecord, bbox: tuple[int, int, int, int]) -> Image.Image:
    """Crop of the region (page pixels) as a PIL image.

    Source identical to the one served to the canvas: whoever analyses the crop (grid detector,
    OCR) works on the same pixels the user sees.
    """
    img = _decoded_source(page)
    if img is None:
        raise source_missing(page)
    x1, y1, x2, y2 = bbox
    crop = img.crop((max(0, x1), max(0, y1), min(img.width, x2), min(img.height, y2)))
    if crop.width <= 0 or crop.height <= 0:
        raise AppError(400, "crop_empty")
    # Convert after cropping: the conversion is per pixel, so the result is the
    # same as converting the whole page, on a few thousand pixels instead of 11 million.
    return crop.convert("RGB")


# Decoded source pages, for crops. The Studio asks for one crop per block of
# the open page (hundreds, all at once): without a cache each one decoded the
# whole TIFF again (~12 MB LZW, ~0.25 s), and a single page kept every CPU busy
# for tens of seconds, slowing down every other request. The key is the file
# actually read plus its mtime and size: a new deskew or a new source changes
# the key by itself. Few entries: a greyscale page is ~11 MB, a colour one ~33 MB.
_DECODED_MAX = 4
_decoded: OrderedDict[tuple, Image.Image] = OrderedDict()
_decoded_lock = threading.Lock()
_decoding: dict[tuple, threading.Lock] = {}


def _source_file(page: PageRecord) -> Path | None:
    """The file `_load_source_image` would open, when it is already on disk.

    `None` when the source must be produced first (a PDF page never
    materialised) or is missing: then `_load_source_image` runs, uncached.
    """
    active = _active_transform_path(page["id"])
    if active is not None and not _has_invalid_transform(page):
        return active
    src = Path(page["abs_path"])
    if page["source_kind"] != "pdf":
        return src if src.exists() else None
    cached = pdf_image_path(int(page["id"]))
    return cached if cached.exists() else None


def _decoded_source(page: PageRecord) -> Image.Image | None:
    """The decoded source image, shared by the crops of the same page.

    The returned image is shared: callers only read it (`crop` makes a copy),
    never modify it in place.
    """
    path = _source_file(page)
    if path is None:
        opened = _load_source_image(page)
        if opened is None:
            return None
        with opened:
            opened.load()
            return opened.copy()
    try:
        st = path.stat()
    except OSError:
        return None
    key = (int(page["id"]), str(path), st.st_mtime_ns, st.st_size)
    with _decoded_lock:
        hit = _decoded.get(key)
        if hit is not None:
            _decoded.move_to_end(key)
            return hit
        gate = _decoding.setdefault(key, threading.Lock())
    # One decode per page: requests that arrive together wait for this one
    # instead of each decoding the same file.
    with gate:
        with _decoded_lock:
            hit = _decoded.get(key)
            if hit is not None:
                _decoded.move_to_end(key)
                return hit
        try:
            with Image.open(path) as opened:
                opened.load()
                img = opened.copy()
        except BaseException:
            with _decoded_lock:
                _decoding.pop(key, None)
            raise
        with _decoded_lock:
            # Older versions of the same page are no longer needed.
            for old in [k for k in _decoded if k[0] == key[0]]:
                del _decoded[old]
            _decoded[key] = img
            while len(_decoded) > _DECODED_MAX:
                _decoded.popitem(last=False)
            _decoding.pop(key, None)
        return img


def crop_block_jpeg(page: PageRecord, bbox: tuple[int, int, int, int]) -> bytes:
    """Crop of the region (page pixels) as an in-memory JPEG."""
    from io import BytesIO

    buf = BytesIO()
    crop_block_image(page, bbox).save(buf, "JPEG", quality=90)
    return buf.getvalue()


def tile_path(page_id: int, level: int, x: int, y: int) -> Path:
    return config.ROOT_DIR / "tiles" / f"p{page_id}" / f"z{level}" / f"{x}_{y}.jpg"


def _level_path(page_id: int, level: int) -> Path:
    return config.ROOT_DIR / "tiles" / f"p{page_id}" / f"z{level}" / "_level.jpg"


_tile_level_locks_guard = threading.Lock()
_tile_level_locks: dict[tuple[int, int], tuple[threading.Lock, int]] = {}


@contextmanager
def _tile_level_lock(page_id: int, level: int):
    """Per-(page_id, level) mutex that evicts itself once the last waiter finishes."""
    key = (page_id, level)
    with _tile_level_locks_guard:
        entry = _tile_level_locks.get(key)
        if entry is None:
            lock = threading.Lock()
            _tile_level_locks[key] = (lock, 1)
        else:
            lock, waiters = entry
            _tile_level_locks[key] = (lock, waiters + 1)
    try:
        with lock:
            yield
    finally:
        with _tile_level_locks_guard:
            cur_lock, waiters = _tile_level_locks[key]
            if waiters <= 1:
                del _tile_level_locks[key]
            else:
                _tile_level_locks[key] = (cur_lock, waiters - 1)


def _save_jpeg_atomic(image: Image.Image, target: Path) -> None:
    """Write a JPEG to a unique temporary file in the target directory and publish via os.replace."""
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(
        prefix=f".{target.stem}-", suffix=".jpg.tmp", dir=target.parent
    )
    try:
        with os.fdopen(fd, "wb") as stream:
            image.save(stream, "JPEG", quality=86, optimize=True)
        os.replace(temporary, target)
    finally:
        try:
            if os.path.exists(temporary):
                os.unlink(temporary)
        except OSError:
            pass


def _crop_and_save_tile(level_img: Image.Image, out: Path, x: int, y: int) -> Path:
    width, height = level_img.size
    max_x = (width + TILE_SIZE - 1) // TILE_SIZE
    max_y = (height + TILE_SIZE - 1) // TILE_SIZE
    if x >= max_x or y >= max_y:
        raise AppError(404, "tile_out_image")
    left, top = x * TILE_SIZE, y * TILE_SIZE
    tile = level_img.crop((left, top, min(left + TILE_SIZE, width), min(top + TILE_SIZE, height)))
    _save_jpeg_atomic(tile, out)
    return out


def ensure_tile(page: sqlite3.Row, level: int, x: int, y: int) -> Path:
    """Generate a JPEG tile on demand, cached per page/level."""
    if not (0 <= level <= 8 and x >= 0 and y >= 0):
        raise AppError(400, "tile_invalid")
    page_id = int(page["id"])
    out = tile_path(page_id, level, x, y)
    if out.exists():
        return out

    level_file = _level_path(page_id, level)
    if level_file.exists():
        try:
            with Image.open(level_file) as level_img:
                return _crop_and_save_tile(level_img, out, x, y)
        except FileNotFoundError:
            pass

    built_level_img: Image.Image | None = None
    with _tile_level_lock(page_id, level):
        if out.exists():
            return out
        if not level_file.exists():
            img = _decoded_source(page)
            if img is None:
                raise source_missing(page)
            # level 0 is the most detailed view; every next level halves it.
            scale = 2**level
            width = max(1, (img.width + scale - 1) // scale)
            height = max(1, (img.height + scale - 1) // scale)
            max_x = (width + TILE_SIZE - 1) // TILE_SIZE
            max_y = (height + TILE_SIZE - 1) // TILE_SIZE
            if x >= max_x or y >= max_y:
                raise AppError(404, "tile_out_image")
            rendered: Image.Image = img if img.mode == "RGB" else img.convert("RGB")
            if level > 0 and rendered.size != (width, height):
                rendered = rendered.resize((width, height), Image.Resampling.LANCZOS)
            _save_jpeg_atomic(rendered, level_file)
            built_level_img = rendered

    if built_level_img is not None:
        return _crop_and_save_tile(built_level_img, out, x, y)

    if out.exists():
        return out
    with Image.open(level_file) as level_img:
        return _crop_and_save_tile(level_img, out, x, y)


def _confirm_page_content(conn, page_id: int, *, confirmed_only: bool = False) -> dict:
    """Accept page content after explicit human approval, including table cells."""
    from .table_provenance import with_cell_provenance

    blocks = 0 if confirmed_only else pagestore.confirm_blocks(page_id, conn)
    cells = 0
    tables = 0
    rows = pagestore.confirmed_tables(page_id, conn)
    for row in rows:
        grid = with_cell_provenance(json.loads(row["grid_json"] or "{}"), row["prefill_source"])
        changed = 0
        for cell in grid.get("cells", []):
            if cell.get("verified") is False:
                cell.update(verified=True, verification_source="page_approval")
                changed += 1
        if changed:
            pagestore.set_table_grid(row["id"], json.dumps(grid, ensure_ascii=False), conn)
            cells += changed
            tables += 1
    revision = (
        pagestore.bump_revision(page_id, conn)
        if (blocks or cells)
        else pagestore.revision(page_id, conn)
    )
    return {
        "confirmed_blocks": blocks,
        "confirmed_cells": cells,
        "confirmed_tables": tables,
        "annotation_revision": revision,
    }


def _compute_readiness(
    conn, page_id: int, lang: str = "it", *, require_verified_cells: bool = True
) -> dict:
    """Annotation steps completed for a page, and what blocks approval.

    It is the definition of "page ready" shared by readiness, approval and the annotation queue:
    structure (blocks with geometry), content (transcriptions), tables (valid OTSL grid) and
    review. The router exposes it over HTTP; the logic is here.
    """
    from ..domain import otsl as otslmod  # noqa: PLC0415
    from .i18n import msg  # noqa: PLC0415

    page = pagestore.get(page_id)
    if page is None:
        raise AppError(404, "page_not_found")
    blocks = pagestore.ordered_blocks(page_id, conn)
    errors: list[str] = []
    warnings: list[str] = []
    content_ok = True
    tables_ok = True
    geometry_ok = True
    if not blocks:
        errors.append(msg("no_blocks", lang))
    for block in blocks:
        try:
            points = json.loads(block["points"] or "[]")
        except (TypeError, ValueError):
            points = []
        if len(points) < 2:
            geometry_ok = False
            errors.append(msg("geometry_missing", lang, id=block["id"]))
        if not block["confirmed"]:
            # An unconfirmed pseudo-label is not ground truth. Leaving it as a mere warning
            # allowed raw model/OCR predictions to be approved and then exported directly.
            errors.append(msg("not_confirmed", lang, id=block["id"]))
        label = block["label"]
        if (
            label in {"Text", "Headline", "Byline", "Issue-header", "Advertisement", "Note/Adder"}
            and not (block["content"] or "").strip()
        ):
            content_ok = False
            errors.append(msg("empty_transcription", lang, id=block["id"]))
        if label == "Table":
            grid_json = pagestore.table_grid(block["id"], conn)
            if grid_json is None:
                tables_ok = False
                errors.append(msg("table_grid_missing", lang, id=block["id"]))
            else:
                try:
                    grid = json.loads(grid_json or "{}")
                    from .table_provenance import with_cell_provenance

                    grid = with_cell_provenance(grid, block["prefill_source"])
                    otslmod.grid_to_otsl(grid)
                    text_cells = [
                        cell for cell in grid.get("cells", []) if (cell.get("text") or "").strip()
                    ]
                    unverified = sum(cell.get("verified") is False for cell in text_cells)
                    if unverified:
                        if require_verified_cells:
                            tables_ok = False
                        target = errors if require_verified_cells else warnings
                        target.append(
                            msg(
                                "table_unverified_cells",
                                lang,
                                id=block["id"],
                                n=unverified,
                                total=len(text_cells),
                            )
                        )
                except (TypeError, ValueError) as exc:
                    tables_ok = False
                    errors.append(msg("table_grid_invalid", lang, id=block["id"], exc=exc))
    structure_ok = bool(blocks) and geometry_ok
    return {
        "page_id": page_id,
        "status": page["status"],
        "ready": not errors,
        "errors": errors,
        "warnings": warnings,
        "stages": {
            "structure": structure_ok,
            "content": structure_ok and content_ok,
            "table": structure_ok and tables_ok,
            "review": not errors and not warnings,
        },
    }


def confirm_page_content(page_id: int, *, confirmed_only: bool = False, conn=None) -> dict:
    """Accept page content (and table cells) after explicit human approval.

    Pass a connection when the caller is inside a transaction that must stay
    atomic with the approval; leave it out and the service owns one.
    """
    if conn is not None:
        return _confirm_page_content(conn, page_id, confirmed_only=confirmed_only)
    with connect() as own:
        return _confirm_page_content(own, page_id, confirmed_only=confirmed_only)


def compute_readiness(
    page_id: int, lang: str = "it", *, require_verified_cells: bool = True, conn=None
) -> dict:
    """Whether a page is ready to approve. Same connection rule as above."""
    if conn is not None:
        return _compute_readiness(
            conn, page_id, lang=lang, require_verified_cells=require_verified_cells
        )
    with connect() as own:
        return _compute_readiness(
            own, page_id, lang=lang, require_verified_cells=require_verified_cells
        )


def approve_page(
    page_id: int,
    *,
    confirm_drafts: bool = False,
    lang: str = "it",
    actor: dict | None = None,
) -> dict:
    """Approve one page: readiness, optional draft confirmation, status, audit.

    One transaction, because "approved" must never survive without the content it
    claims: confirming the drafts and writing the status are the same act.
    """
    from ..adapters import revisions as revstore
    from . import audit as auditsvc
    from . import page_work as worksvc
    from . import revisions as revisionsvc
    from .i18n import msg

    with connect() as conn:
        if worksvc.configured(conn, page_id):
            worksvc.fail("work_use_review", lang)
        accepted = _confirm_page_content(conn, page_id) if confirm_drafts else {}
        readiness = _compute_readiness(conn, page_id, lang=lang)
        page = pagestore.get(page_id)
        if page is None:
            raise AppError(404, "page_not_found")
        gold = _gold_pages(page["project_id"])
        if page_id in gold:
            if not pagestore.has_passing_review(page_id, conn):
                readiness["errors"].append(msg("gold_review", lang))
                readiness["ready"] = False
        if not readiness["ready"]:
            raise AppError(409, "page_not_ready", extra=readiness)
        pagestore.set_status(page_id, "approved", conn)
        current_rev = revstore.page_current_revision(conn, page_id) or 0
        revisionsvc.record_snapshot(
            conn,
            page_id,
            revision=current_rev,
            actor=actor,
            trigger="approve",
        )
        auditsvc.record(
            conn,
            actor,
            "page.approved",
            resource_type="page",
            resource_id=page_id,
            payload=accepted,
        )
    readiness["status"] = "approved"
    readiness.update(accepted)
    return readiness


def approve_pages(
    project_id: int,
    page_ids: list[int] | None = None,
    *,
    confirm_drafts: bool = False,
    lang: str = "it",
    actor: dict | None = None,
) -> dict:
    """Bulk approval: the same act as `approve_page`, page by page, with one report."""
    from ..adapters import revisions as revstore
    from . import audit as auditsvc
    from . import revisions as revisionsvc
    from .i18n import msg

    with connect() as conn:
        ids = pagestore.ids_of_project(project_id, conn)
        if page_ids is not None:
            wanted = {int(value) for value in page_ids}
            ids = [pid for pid in ids if pid in wanted]
        approved = 0
        confirmed_blocks = 0
        confirmed_cells = 0
        accepted_revisions: dict[int, int] = {}
        skipped: list[dict] = []
        from . import page_work as worksvc

        for pid in ids:
            if worksvc.configured(conn, pid):
                skipped.append({"page_id": pid, "reasons": [msg("work_use_review", lang)]})
                continue
            readiness = _compute_readiness(conn, pid, lang=lang)
            if not readiness["ready"] and confirm_drafts:
                accepted = _confirm_page_content(conn, pid)
                confirmed_blocks += accepted["confirmed_blocks"]
                confirmed_cells += accepted["confirmed_cells"]
                accepted_revisions[pid] = accepted["annotation_revision"]
                readiness = _compute_readiness(conn, pid, lang=lang)
            if readiness["ready"]:
                pagestore.set_status(pid, "approved", conn)
                current_rev = revstore.page_current_revision(conn, pid) or 0
                revisionsvc.record_snapshot(
                    conn,
                    pid,
                    revision=current_rev,
                    actor=actor,
                    trigger="approve",
                )
                approved += 1
            else:
                skipped.append({"page_id": pid, "reasons": readiness.get("errors") or []})
        auditsvc.record(
            conn,
            actor,
            "pages.approved_bulk",
            resource_type="project",
            resource_id=project_id,
            payload={
                "approved": approved,
                "confirmed_blocks": confirmed_blocks,
                "confirmed_cells": confirmed_cells,
                "skipped": len(skipped),
            },
        )
    return {
        "approved": approved,
        "confirmed_blocks": confirmed_blocks,
        "confirmed_cells": confirmed_cells,
        "skipped_count": len(skipped),
        "skipped": skipped[:50],
        "accepted_revisions": accepted_revisions,
    }


def _gold_pages(project_id: int) -> set[int]:
    """Pages protected by the study protocol: they need a passing review to approve."""
    from ..adapters import projects as projectstore  # noqa: PLC0415

    settings = projectstore.settings_json(project_id)
    try:
        return {int(value) for value in settings.get("study_protocol", {}).get("gold_pages", [])}
    except (TypeError, ValueError, KeyError):
        return set()


_UPLOAD_PREFIX_RE = re.compile(r"^\d{6}_")
_NATURAL_CHUNK_RE = re.compile(r"(\d+)")


def _clean_rel_path(rel_path: str) -> str:
    idx = rel_path.rfind("/")
    if idx == -1:
        return _UPLOAD_PREFIX_RE.sub("", rel_path)
    return f"{rel_path[: idx + 1]}{_UPLOAD_PREFIX_RE.sub('', rel_path[idx + 1 :])}"


def _natural_filename_key(row: dict) -> tuple:
    clean = _clean_rel_path(str(row.get("rel_path") or ""))
    chunks = [
        (0, int(part)) if part.isdecimal() else (1, part.casefold())
        for part in _NATURAL_CHUNK_RE.split(clean)
        if part
    ]
    pdf_page = row.get("pdf_page")
    return (chunks, -1 if pdf_page is None else int(pdf_page), int(row["id"]))


def _display_order_key(row: dict) -> tuple:
    """The order the page list shows: manual positions first, then natural file names."""
    order = row["sort_order"]
    return (order is None, order or 0, _natural_filename_key(row))


def reorder_pages(
    project_id: int,
    *,
    page_ids: list[int],
    target_position: int | None = None,
    before_page_id: int | None = None,
    after_page_id: int | None = None,
    reset_to_filename: bool = False,
) -> dict:
    """Atomically reorder a project's active pages and persist 1-based `sort_order`."""
    if reset_to_filename:
        items = pagestore.reorder_in_transaction(
            project_id,
            lambda rows: [int(r["id"]) for r in sorted(rows, key=_natural_filename_key)],
        )
        return {"items": items, "updated": len(items)}

    targets_provided = sum(v is not None for v in (target_position, before_page_id, after_page_id))
    if not page_ids or targets_provided != 1:
        raise AppError(400, "page_reorder_invalid")

    requested_ids = list(dict.fromkeys(int(pid) for pid in page_ids))
    moving_set = set(requested_ids)

    def _compute(rows: list[dict]) -> list[int]:
        ordered_ids = [int(r["id"]) for r in sorted(rows, key=_display_order_key)]
        active_set = set(ordered_ids)
        if any(pid not in active_set for pid in requested_ids):
            raise AppError(404, "pages_not_in_project")

        moving = [pid for pid in ordered_ids if pid in moving_set]
        remaining = [pid for pid in ordered_ids if pid not in moving_set]

        if target_position is not None:
            idx = max(0, min(target_position - 1, len(remaining)))
            return remaining[:idx] + moving + remaining[idx:]

        if before_page_id is not None:
            ref = int(before_page_id)
            if ref not in active_set:
                raise AppError(404, "page_not_in_project", params={"id": ref})
            if ref in moving_set:
                return ordered_ids
            idx = remaining.index(ref)
            return remaining[:idx] + moving + remaining[idx:]

        ref = int(after_page_id)  # type: ignore[arg-type]
        if ref not in active_set:
            raise AppError(404, "page_not_in_project", params={"id": ref})
        if ref in moving_set:
            return ordered_ids
        idx = remaining.index(ref) + 1
        return remaining[:idx] + moving + remaining[idx:]

    items = pagestore.reorder_in_transaction(project_id, _compute)
    return {"items": items, "updated": len(items)}
