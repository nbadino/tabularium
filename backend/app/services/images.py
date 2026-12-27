"""Image utilities: size, previews, EXIF metadata.

No heavy dependency: only Pillow. The geometric operations (deskew, perspective) use OpenCV when
it is there, and its presence is checked by **importing it**, not only by looking for the
module: the OCR engine installs `opencv-python`, which on a Linux without `libGL` exists as a
file but fails at import. With `find_spec` the app would have said "deskew available" and then
crashed at the first click.
"""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageOps

SUPPORTED_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".bmp", ".webp", ".tif", ".tiff"}

_cv2_ready: bool | None = None


def cv2_available() -> bool:
    """True only when OpenCV really imports (result memoised)."""
    global _cv2_ready
    if _cv2_ready is None:
        try:
            import cv2  # noqa: F401

            _cv2_ready = True
        except Exception:  # noqa: BLE001 - also the ImportError of a system library
            _cv2_ready = False
    return _cv2_ready


# Relevant EXIF tags (decimal data)
_EXIF_DATETIME_ORIGINAL = 0x9003
_EXIF_DATETIME = 0x0132


def image_size(path: str | Path) -> tuple[int, int]:
    with Image.open(path) as im:
        im = ImageOps.exif_transpose(im)
        return im.size


def tiff_pages(path: str | Path) -> list[int]:
    """Frames of a TIFF that are pages; a smaller one is a preview of the scan."""
    if Path(path).suffix.lower() not in {".tif", ".tiff"}:
        return [0]
    try:
        with Image.open(path) as im:
            widths = []
            for index in range(getattr(im, "n_frames", 1)):
                im.seek(index)
                widths.append(im.width)
    except (OSError, ValueError):
        return [0]
    return [index for index, width in enumerate(widths) if width * 2 > max(widths)]


def split_tiff(path: Path) -> None:
    """Turn an uploaded multi-page TIFF into one lossless file per page, in place."""
    pages = tiff_pages(path)
    if len(pages) < 2:
        return
    written: list[Path] = []
    try:
        with Image.open(path) as im:
            for number, index in enumerate(pages, start=1):
                im.seek(index)
                target = path.with_name(f"{path.stem}_p{number:03d}{path.suffix}")
                if target.exists():
                    raise FileExistsError(target)
                written.append(target)
                extra = {"dpi": im.info["dpi"]} if im.info.get("dpi") else {}
                im.copy().save(target, format="TIFF", compression="tiff_lzw", **extra)
    except (OSError, ValueError):
        # The original stays, and its first page is imported as before.
        for target in written:
            target.unlink(missing_ok=True)
        return
    path.unlink()


def make_thumbnail(src: str | Path, dst: str | Path, max_side: int = 512) -> None:
    """Generate a preview JPEG (longest side `max_side`), preserving the orientation."""
    dst = Path(dst)
    dst.parent.mkdir(parents=True, exist_ok=True)
    with Image.open(src) as im:
        im = ImageOps.exif_transpose(im).convert("RGB")
        im.thumbnail((max_side, max_side), Image.LANCZOS)
        im.save(dst, "JPEG", quality=82)


def exif_datetime(path: str | Path) -> str | None:
    """Attempt at a shooting/scanning date from EXIF (YYYY-MM-DD string), when present."""
    try:
        with Image.open(path) as im:
            exif = im.getexif()
            if not exif:
                return None
            raw = exif.get(_EXIF_DATETIME_ORIGINAL) or exif.get(_EXIF_DATETIME) or None
            if raw:
                return str(raw).strip()[:10]
    except Exception:
        return None
    return None


# --- deskew (needs OpenCV, already there with rapidocr) ------------------------


def _projection_skew(gray, lo: float = -5.0, hi: float = 5.0, step: float = 0.2) -> float:
    """Angle that maximises the variance of the horizontal projection profile.

    Robust method (Tesseract style) on dense documents: the lines of text produce sharp peaks
    when the image is aligned.
    """
    import cv2
    import numpy as np

    thresh = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY_INV | cv2.THRESH_OTSU)[1]
    h, w = thresh.shape[:2]

    def score_at(ang: float) -> float:
        m = cv2.getRotationMatrix2D((w / 2.0, h / 2.0), ang, 1.0)
        rotated = cv2.warpAffine(
            thresh,
            m,
            (w, h),
            flags=cv2.INTER_LINEAR,
            borderMode=cv2.BORDER_CONSTANT,
            borderValue=0,
        )
        # variance of the sums per row (lines of text = "full" rows)
        proj = rotated.sum(axis=1) / 255.0
        return float(proj.var())

    best_angle = 0.0
    best_score = -1.0
    for ang in np.arange(lo, hi + step / 2, step):
        score = score_at(float(ang))
        if score > best_score:
            best_score = score
            best_angle = float(ang)
    # Angular refinement: 0.2° is enough for the coarse skew, but leaves the lines visibly
    # crooked after the dewarp. Search around the maximum with a 0.05° step.
    fine_step = min(0.05, step / 4)
    for ang in np.arange(best_angle - step, best_angle + step + fine_step / 2, fine_step):
        score = score_at(float(ang))
        if score > best_score:
            best_score = score
            best_angle = float(ang)
    # An empty/non-text page has a flat profile: do not read the first angle tried (-5°) as a
    # real rotation.
    return best_angle if best_score > 0.0 else 0.0


def estimate_skew(
    image: Image.Image,
    min_line_len: int = 60,
    hough_threshold: int = 80,
    max_angle: float = 45.0,
) -> float:
    """Skew angle of the text (degrees), robust on dense documents.

    Uses the horizontal projection (OCR method) as the main method.
    """
    import numpy as np

    img = image.convert("L")
    # downscale for speed and stability (the angle does not change with the scale). Relatively
    # large pages must stay fast too: the search tries many rotations and the cost grows with
    # the number of pixels.
    longest = max(img.size)
    if longest > 1200:
        scale = 1200 / longest
        img = img.resize((int(img.width * scale), int(img.height * scale)), Image.LANCZOS)
    gray = np.asarray(img)
    if gray.size == 0:
        return 0.0
    return _projection_skew(gray)


def deskew(image: Image.Image, min_line_len: int = 60) -> tuple[Image.Image, float]:
    """Straighten the page: returns (deskewed image, applied angle in degrees).

    An estimated angle ~0 (|<0.05°|) is treated as "no rotation".
    """
    import cv2
    import numpy as np

    angle = estimate_skew(image, min_line_len=min_line_len)
    if abs(angle) < 0.05:
        return image, 0.0
    arr = np.asarray(image.convert("RGB"))
    h, w = arr.shape[:2]
    # OpenCV convention (y downwards): positive angle = visually clockwise
    matrix = cv2.getRotationMatrix2D((w / 2.0, h / 2.0), angle, 1.0)
    rotated = cv2.warpAffine(
        arr,
        matrix,
        (w, h),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=(255, 255, 255),
    )
    return Image.fromarray(rotated), angle


def perspective_rectify(
    image: Image.Image,
    points: list[tuple[float, float]] | list[list[float]],
) -> Image.Image:
    """Rectify a quadrilateral onto the original canvas.

    ``points`` is ordered TL, TR, BR, BL and expressed in source pixels. The canvas stays
    unchanged: every later coordinate therefore keeps using ``pages.width``/``pages.height``.
    """
    import cv2
    import numpy as np

    if len(points) != 4:
        raise ValueError("perspective_requires_four_points")
    src = np.asarray(points, dtype=np.float32)
    if src.shape != (4, 2) or not np.isfinite(src).all():
        raise ValueError("perspective_points_invalid")
    width, height = image.size
    if (
        (src[:, 0] < 0).any()
        or (src[:, 0] > width - 1).any()
        or (src[:, 1] < 0).any()
        or (src[:, 1] > height - 1).any()
    ):
        raise ValueError("perspective_points_outside")
    # A concave or self-intersecting quadrilateral would produce a folded page: OpenCV accepts
    # it, but it is not a useful result for OCR.
    if not cv2.isContourConvex(src.reshape((-1, 1, 2))):
        raise ValueError("perspective_points_not_convex")
    if abs(float(cv2.contourArea(src.reshape((-1, 1, 2))))) < width * height * 0.05:
        raise ValueError("perspective_area_too_small")
    dst = np.asarray(
        [[0, 0], [width - 1, 0], [width - 1, height - 1], [0, height - 1]],
        dtype=np.float32,
    )
    matrix = cv2.getPerspectiveTransform(src, dst)
    out = cv2.warpPerspective(
        np.asarray(image.convert("RGB")),
        matrix,
        (width, height),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=(255, 255, 255),
    )
    return Image.fromarray(out)


def mesh_rectify(
    image: Image.Image,
    grid: list[list[list[float]]] | list[list[tuple[float, float]]],
) -> Image.Image:
    """Rectify a normalised manual grid with quadrilateral cells.

    The source points are normalised 0–1; the destination is a uniform grid over the whole
    canvas. It is the same principle as the manual mesh of digitisation tools: the user makes
    the grid lines follow the curved paper, then every cell is brought back to a rectangle.
    """
    import numpy as np

    if len(grid) < 2 or any(len(row) < 2 for row in grid):
        raise ValueError("mesh_grid_too_small")
    cols = len(grid[0])
    if any(len(row) != cols for row in grid):
        raise ValueError("mesh_grid_ragged")
    arr = np.asarray(grid, dtype=float)
    if arr.shape != (len(grid), cols, 2) or not np.isfinite(arr).all():
        raise ValueError("mesh_points_invalid")
    if (arr < 0).any() or (arr > 1).any():
        raise ValueError("mesh_points_outside")
    # Rows and columns cannot be inverted: it prevents folded or overlapping cells, which Pillow
    # would transform without reporting the error.
    if (np.diff(arr[:, :, 0], axis=1) <= 0).any() or (np.diff(arr[:, :, 1], axis=0) <= 0).any():
        raise ValueError("mesh_points_crossed")

    width, height = image.size
    px = arr.copy()
    px[:, :, 0] *= width - 1
    px[:, :, 1] *= height - 1
    rows = len(grid)
    mesh: list[tuple[tuple[int, int, int, int], tuple[float, ...]]] = []
    for r in range(rows - 1):
        top = round(r * height / (rows - 1))
        bottom = round((r + 1) * height / (rows - 1))
        for c in range(cols - 1):
            left = round(c * width / (cols - 1))
            right = round((c + 1) * width / (cols - 1))
            tl, tr = px[r, c], px[r, c + 1]
            bl, br = px[r + 1, c], px[r + 1, c + 1]
            # Pillow QUAD: UL, LL, LR, UR.
            quad = (*tl, *bl, *br, *tr)
            mesh.append(((left, top, right, bottom), tuple(float(v) for v in quad)))
    return image.convert("RGB").transform(
        (width, height),
        Image.Transform.MESH,
        mesh,
        resample=Image.Resampling.BICUBIC,
        fillcolor="white",
    )
