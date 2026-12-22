"""DEPRECATED — geometric grid detector (whitespace-aligned).

This is the "geometry" part of the product: it deduces rows and columns from a crop's ink.
Tabularium is **model-agnostic** and the models do not give us that geometry: out of 248 saved
grids only one carries `vlines`/`hlines`/`row_columns`. Correcting the structure therefore goes
through the sheet (merge/split, row/column), not through boundaries on the pixels.

It stays in service for two uses that still rest on it — the OCR prefill's promotion to `Table`
(`services/prefill.py`) and the Studio's "Detect grid" button / re-detection on resize
(`api/blocks.py`, `AnnotationPage.tsx`) — and it is on a decided way out. Do not build on this
module: it is a proposal, never truth, and it is not the model-agnostic path.

--- historical note (still technically valid) ---

Detection of the structure of tables *without rules* (whitespace-aligned).

The Historic Shipping Index naval registers have no frame lines: the columns are held together
by the typesetting (constant alignments) and the fields are linked by leader dots. Table
structure models trained on modern ruled tables (PubTabNet & similar) do badly here, while the
page's geometry is extremely regular and is exploited directly.

## Why the rows come from the glyphs and not from the profile

The previous version derived the typographic pitch from the autocorrelation of the ink profile
on the y axis, and the text bands from there. Measured on the four real scans in `test/`, that
path worked on **one page out of four**, and the three diagnoses are distinct:

| Page | Estimated pitch | True pitch | Break |
|---|---|---|---|
| page `A` | 40 px | 40 px | — |
| page `B` | 156 px | 39 px | autocorrelation locked onto a **harmonic** (4×) |
| page `C` | 117 px | 38 px | tight leading: the profile **never returns to zero** between the rows |
| page `D` | 10 px | 39 px | skew −1.45°: over 3500 px the row **smears** across 90 px |

None of the three is repaired by touching up thresholds: the horizontal profile is a sum over
the whole width, so anything that smears or welds the rows destroys it before the threshold can
see them.

**Connected components** do not have this flaw: a glyph stays a separate object even when its
band overlaps the neighbouring row's, and it carries its own position. From there:

1. **Baselines** — histogram of the *bottoms* of the components. The bottom is much more stable
   than the centre, which depends on ascenders and descenders; the histogram's peaks are the
   baselines, and their median distance is the pitch. No autocorrelation, so no harmonics.
2. **Skew** — sought as the **shear** (`tan θ`) that makes that histogram sharpest. The image
   **is not rotated**: the correction is applied to the components' coordinates, so the returned
   boundaries stay in the original crop's frame of reference and nobody has to know.
3. **Vertical gutters** — page columns without ink on all the rows: strong but incomplete
   evidence (the leader dots fill them).
4. **Recurring word edges** — histogram of the left and right edges of the words over all the
   rows. A left-aligned column produces a peak of left edges, a right-aligned one a peak of
   right edges. A column boundary lies between a right peak and the next left peak.

The leader dots are suppressed before point 4: they are ink, so they weld together words that
belong to different columns and erase precisely the boundaries that are needed.

Every boundary comes out with a **support** (on how many rows it is attested): the detector does
not invent structure, it proposes and declares how sure it is. The boundaries the geometry
cannot prove — two adjacent columns with neither gutter nor constant alignment — are left to the
annotator, who adds them by dragging.

`warnings` carries only what the detector can **measure**. Today it is `skewed`: beyond ~0.2° of
skew a horizontal row boundary can no longer follow the line of text, and the page must be
straightened before annotating it.

There is instead no warning "this is not a table but a multi-column page". The two verifiable
hypotheses were measured on `LSIVS_11652_006`, which is a five-column newspaper supplement, and
**neither works**: the widest page gutter there is 0.62 pitches against 1.07 pitches for the
widest *inner* gutter of `LSI_17186_015`, which is a single table; and the baselines do not go
out of line, because the five columns are set on the same typographic grid (median residual
0.125 pitches, in between those of the two single-table pages). A warning that fires on the
wrong pages is worse than no warning: it teaches people to ignore warnings. The case remains
solved by the flow, where it is the user who draws the `Table` block and on such a page would
draw five `Column` blocks.

Output coordinates: `vlines`/`hlines` normalised 0–1 on the crop, that is, the convention
`TableGrid` already uses (`cols+1` and `rows+1` increasing values).

Dependencies: only `numpy` and `Pillow`, like the rest of the backend. Connected components are
implemented here (`_components`) with runs + union-find; the outcome is verified bit by bit
against `cv2.connectedComponentsWithStats` in the tests.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

import numpy as np
from PIL import Image

# Geometric thresholds. Expressed as fractions of the row height where possible, so they stay
# valid at different scan resolutions.
_MIN_XHEIGHT = 3           # minimum credible height for a glyph (px)
_MAX_SHEAR = 0.045         # ricerca inclinazione: ±0.045 ≈ ±2.6°
_SHEAR_REPORT = 0.0035     # oltre ~0.2° l'inclinazione va dichiarata
_ASCENDER = 0.72           # from the baseline to the top of the row, in pitches
_DESCENDER = 0.26          # from the baseline to the bottom of the row, in pitches
_PEAK_SEPARATION = 0.62    # minimum distance between two baselines, in pitches
_FUNDAMENTAL_FRAC = 0.60   # minimum strength of a peak to count as the fundamental
_WORD_GAP_FRAC = 0.35      # gap between words of the same cell, fraction of the pitch
_DOT_W_FRAC = 0.20         # maximum width of a dot, fraction of the pitch
_DOT_H_FRAC = 0.20         # maximum height of a dot, fraction of the pitch
_PEAK_TOL_FRAC = 0.15      # clustering tolerance of the edges, fraction of the pitch
_SNAP_SEARCH = 1.5         # how far to look for a row's gap, in pitches
_SNAP_DISTANCE_COST = 0.5  # how much moving away from the prior costs, in px of gap
_MIN_GAP_PX = 3            # minimum width of a credible stretch of white
_GLYPH_CAP_FLOOR_PX = 64   # a glyph is never ruled out as a rule below this (corpus: 27–30 px)


@dataclass
class GridDetection:
    """Outcome of the detection, with the diagnostics that make it verifiable."""

    rows: int
    cols: int
    vlines: list[float]
    hlines: list[float]
    column_support: list[int] = field(default_factory=list)
    diagnostics: dict[str, Any] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "rows": self.rows,
            "cols": self.cols,
            "vlines": self.vlines,
            "hlines": self.hlines,
            "column_support": self.column_support,
            "diagnostics": self.diagnostics,
            "warnings": self.warnings,
        }


# --------------------------------------------------------------------------
# Binarizzazione
# --------------------------------------------------------------------------

def _otsu(gray: np.ndarray) -> int:
    """Otsu's threshold. A fixed threshold at 128 is wrong on faded scans.

    On the current corpus Otsu falls between 142 and 152, that is, always *above* 128: the fixed
    threshold systematically lost the lightest ink of the thin strokes, which is exactly what
    holds a glyph together.
    """
    hist = np.bincount(gray.reshape(-1), minlength=256).astype(float)
    total = hist.sum()
    if total <= 0:
        return 128
    levels = np.arange(256, dtype=float)
    w0 = np.cumsum(hist)
    w1 = total - w0
    valid = (w0 > 0) & (w1 > 0)
    if not valid.any():
        return 128
    sum0 = np.cumsum(hist * levels)
    total_sum = sum0[-1]
    mu0 = np.divide(sum0, w0, out=np.zeros_like(sum0), where=w0 > 0)
    mu1 = np.divide(total_sum - sum0, w1, out=np.zeros_like(sum0), where=w1 > 0)
    between = w0 * w1 * (mu0 - mu1) ** 2
    between[~valid] = -1.0
    return int(np.argmax(between))


# --------------------------------------------------------------------------
# Connected components (8-connected) with runs + union-find, numpy only
# --------------------------------------------------------------------------

def _components(ink: np.ndarray) -> np.ndarray:
    """Boxes of the connected components: columns `[x0, x1, y0, y1, area]`.

    Half-open bounds (`x1`/`y1` excluded), like `cv2`. It goes over the rows only once, joining
    the runs that overlap those of the previous row; the cost is linear in the runs, not in the
    pixels.
    """
    height, width = ink.shape
    parent: list[int] = []

    def find(a: int) -> int:
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    def union(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[max(ra, rb)] = min(ra, rb)

    previous: list[tuple[int, int, int]] = []
    runs: list[tuple[int, int, int, int]] = []  # (y, x0, x1, label)

    for y in range(height):
        row = ink[y]
        if not row.any():
            previous = []
            continue
        delta = np.diff(row.astype(np.int8))
        starts = np.flatnonzero(delta == 1) + 1
        ends = np.flatnonzero(delta == -1) + 1
        if row[0]:
            starts = np.concatenate(([0], starts))
        if row[-1]:
            ends = np.concatenate((ends, [width]))

        current: list[tuple[int, int, int]] = []
        cursor = 0
        for x0, x1 in zip(starts, ends):
            label = -1
            # The previous runs are sorted: they are walked forward once.
            while cursor < len(previous) and previous[cursor][1] < x0:
                cursor += 1
            probe = cursor
            while probe < len(previous) and previous[probe][0] <= x1:
                if label < 0:
                    label = previous[probe][2]
                else:
                    union(label, previous[probe][2])
                probe += 1
            if label < 0:
                label = len(parent)
                parent.append(label)
            current.append((int(x0), int(x1), label))
            runs.append((y, int(x0), int(x1), label))
        previous = current

    if not runs:
        return np.zeros((0, 5), dtype=np.int64)

    roots = np.array([find(run[3]) for run in runs])
    ys = np.array([run[0] for run in runs])
    xs0 = np.array([run[1] for run in runs])
    xs1 = np.array([run[2] for run in runs])
    _, index = np.unique(roots, return_inverse=True)

    count = int(index.max()) + 1
    big = np.iinfo(np.int64).max
    out = np.zeros((count, 5), dtype=np.int64)
    out[:, 0] = big
    out[:, 2] = big
    np.minimum.at(out[:, 0], index, xs0)
    np.maximum.at(out[:, 1], index, xs1)
    np.minimum.at(out[:, 2], index, ys)
    np.maximum.at(out[:, 3], index, ys + 1)
    np.add.at(out[:, 4], index, xs1 - xs0)
    return out


def _glyphs(comps: np.ndarray, height: int, width: int) -> np.ndarray:
    """Components that are plausibly *glyphs*: away with dirt, rules and stains."""
    if len(comps) == 0:
        return comps
    w = comps[:, 1] - comps[:, 0]
    h = comps[:, 3] - comps[:, 2]
    keep = (
        (comps[:, 4] >= 6)              # area: below this it is scan grain
        & (h >= _MIN_XHEIGHT)
        # Above this it is a rule or a stain. A tenth of the crop alone threw away the real
        # glyphs of a crop a few rows tall.
        & (h <= max(_GLYPH_CAP_FLOOR_PX, height // 10))
        & (w <= max(4, width // 4))     # a whole word is not a glyph
    )
    return comps[keep]


def _glyph_height(glyphs: np.ndarray) -> float:
    """Height of the dominant glyph: median of the heights **weighted by area**.

    Without the weight the leader dots and the punctuation win, being the most numerous but the
    smallest, and the row height collapses to 3–4 px.
    """
    if len(glyphs) == 0:
        return float(_MIN_XHEIGHT)
    h = (glyphs[:, 3] - glyphs[:, 2]).astype(float)
    area = glyphs[:, 4].astype(float)
    order = np.argsort(h)
    h, area = h[order], area[order]
    cumulative = np.cumsum(area)
    if cumulative[-1] <= 0:
        return float(np.median(h))
    return float(h[int(np.searchsorted(cumulative, cumulative[-1] / 2.0))])


# --------------------------------------------------------------------------
# Skew and baselines
# --------------------------------------------------------------------------

def _baseline_histogram(
    bottoms: np.ndarray, centres: np.ndarray, shear: float, height: int, x_mid: float
) -> np.ndarray:
    """Histogram of the glyphs' bottoms, corrected by the shear `shear`."""
    corrected = bottoms - (centres - x_mid) * shear
    idx = np.clip(np.rint(corrected).astype(int), 0, height - 1)
    return np.bincount(idx, minlength=height).astype(float)


def _estimate_shear(
    glyphs: np.ndarray, height: int, width: int, smooth: int
) -> float:
    """Shear `tan θ` that makes the histogram of the baselines *sharpest*.

    A straight page concentrates the bottoms on few rows; a skewed one smears them. The
    histogram's energy (sum of the squares) measures exactly this concentration, so the maximum
    is the right correction.
    """
    if len(glyphs) < 20:
        return 0.0
    bottoms = glyphs[:, 3].astype(float)
    centres = (glyphs[:, 0] + glyphs[:, 1]) / 2.0
    x_mid = width / 2.0
    kernel = np.ones(2 * smooth + 1)

    def sharpness(shear: float) -> float:
        hist = _baseline_histogram(bottoms, centres, shear, height, x_mid)
        return float(np.sum(np.convolve(hist, kernel, mode="same") ** 2))

    # Coarse grid then refinement: the function has a sharp maximum and no more than two passes
    # are needed.
    coarse = np.linspace(-_MAX_SHEAR, _MAX_SHEAR, 25)
    best = max(coarse, key=sharpness)
    fine = np.linspace(best - _MAX_SHEAR / 12, best + _MAX_SHEAR / 12, 13)
    return float(max(fine, key=sharpness))


def _pick_peaks(hist: np.ndarray, smooth: int, separation: int) -> list[int]:
    """Maxima of the histogram, from the strongest down, at least `separation` apart."""
    dense = np.convolve(hist, np.ones(2 * smooth + 1), mode="same")
    positive = dense[dense > 0]
    if positive.size == 0:
        return []
    # Threshold relative to the 95th percentile: a real line of text collects many bottoms, scan
    # noise a few scattered ones.
    threshold = max(3.0, 0.12 * float(np.percentile(positive, 95)))

    peaks: list[int] = []
    taken = np.zeros(len(dense), dtype=bool)
    for i in np.argsort(dense)[::-1]:
        if dense[i] < threshold:
            break
        lo = max(0, int(i) - separation)
        if taken[lo : int(i) + separation + 1].any():
            continue
        peaks.append(int(i))
        taken[int(i)] = True
    peaks.sort()
    return peaks


def _pitch(hist: np.ndarray, glyph_height: float) -> int:
    """Typographic pitch: the **fundamental** of the baselines' histogram.

    Autocorrelation is reliable here where it was not on the ink profile, because the histogram
    of the bottoms is a train of impulses and not a smeared sum: the baselines are already
    isolated when it gets there.

    The harmonics problem remains — a train of period `P` also correlates at `2P`, `3P`, `4P` —
    and the global maximum can fall on one of those: it was exactly how `LSI_8447_014` broke,
    where the pitch was estimated at 156 px instead of 39. So the **first** local maximum that
    reaches a fraction of the best is taken, that is, the fundamental, not the absolute maximum.
    """
    centred = hist - hist.mean()
    if not np.any(centred):
        return max(_MIN_XHEIGHT, int(round(glyph_height * 1.6)))
    ac = np.correlate(centred, centred, mode="full")[len(centred) - 1 :]
    if ac[0] <= 0:
        return max(_MIN_XHEIGHT, int(round(glyph_height * 1.6)))
    ac = ac / ac[0]

    lo = max(4, int(round(glyph_height * 0.6)))
    hi = min(int(round(glyph_height * 6)), len(ac) - 1)
    if hi <= lo + 2:
        return max(_MIN_XHEIGHT, int(round(glyph_height * 1.6)))
    window = ac[lo:hi]
    best = float(window.max())
    for i in range(1, len(window) - 1):
        if (
            window[i] >= _FUNDAMENTAL_FRAC * best
            and window[i] >= window[i - 1]
            and window[i] >= window[i + 1]
        ):
            return lo + i
    return lo + int(np.argmax(window))


def _baselines(hist: np.ndarray, glyph_height: float) -> tuple[list[int], int]:
    """Baselines and typographic pitch.

    The minimum distance between two baselines is the **pitch**, not the glyph's height: tying
    it to the height is wrong in both directions, because the ratio between body size and
    leading changes from one year to another. On the current corpus the dominant height is 27–30
    px with a pitch of 39–40 px, so a separation of `1.1 × height` erases one row in six, and
    one of `0.55 × height` splits every row in two on the descenders.
    """
    smoothed = np.convolve(hist, np.ones(5), mode="same")
    pitch = _pitch(smoothed, glyph_height)
    peaks = _pick_peaks(
        hist,
        max(1, int(round(pitch * 0.22))),
        max(3, int(round(pitch * _PEAK_SEPARATION))),
    )
    if len(peaks) < 3:
        return peaks, pitch
    # The pitch measured on the lines found is the check on the estimate: when the two diverge a
    # lot, the lines are in command, because they are what is seen.
    return peaks, max(_MIN_XHEIGHT, int(round(float(np.median(np.diff(peaks))))))


def _row_boundaries(peaks: list[int], pitch: int, height: int) -> list[int]:
    """Row boundaries: in the white between one row's descender and the next one's ascender.

    The extents are fractions of the **pitch** and not of the glyph's height: the pitch is what
    really separates two baselines, and it is the only measure that stays correct when body size
    and leading are not in a fixed proportion.
    """
    descender = pitch * _DESCENDER
    ascender = pitch * _ASCENDER
    bounds = [max(0, int(round(peaks[0] - ascender)))]
    for upper, lower in zip(peaks, peaks[1:]):
        lo = upper + descender
        hi = lower - ascender
        middle = (lo + hi) / 2.0 if hi > lo else (upper + lower) / 2.0
        bounds.append(int(round(min(max(middle, upper + 1), lower - 1))))
    bounds.append(min(height, int(round(peaks[-1] + descender)) + 1))
    return bounds


# --------------------------------------------------------------------------
# Columns
# --------------------------------------------------------------------------

def _runs(mask: np.ndarray, min_len: int = 1) -> list[tuple[int, int]]:
    """Bounds [start, end) of the consecutive True runs at least min_len long."""
    out: list[tuple[int, int]] = []
    start: int | None = None
    for i, value in enumerate(mask):
        if value and start is None:
            start = i
        elif not value and start is not None:
            if i - start >= min_len:
                out.append((start, i))
            start = None
    if start is not None and len(mask) - start >= min_len:
        out.append((start, len(mask)))
    return out


def _shear_row_profile(
    ink: np.ndarray, start: int, end: int, shear: float, y_mid: float
) -> np.ndarray:
    """x profile of a band, brought back to the straightened system by translation."""
    profile = ink[start:end].sum(axis=0).astype(float)
    if not shear:
        return profile
    offset = int(round(((start + end) / 2.0 - y_mid) * shear))
    if not offset:
        return profile
    profile = np.roll(profile, offset)
    if offset > 0:
        profile[:offset] = 0
    else:
        profile[offset:] = 0
    return profile


def _shear_profiles(
    ink: np.ndarray, bands: list[tuple[int, int]], shear: float
) -> tuple[np.ndarray, np.ndarray]:
    """Cumulated x profile and count of the occupied rows, both straightened.

    The first says how much ink there is at every x, the second on how many rows there is any: a
    *page* gutter is an x where the second is zero almost everywhere, and that is a different
    question from "how much ink".
    """
    width = ink.shape[1]
    y_mid = ink.shape[0] / 2.0
    total = np.zeros(width)
    occupied = np.zeros(width)
    for start, end in bands:
        profile = _shear_row_profile(ink, start, end, shear, y_mid)
        total += profile
        occupied += profile > 0
    return total, occupied


def _suppress_leaders(row_profile: np.ndarray, pitch: int) -> tuple[np.ndarray, int]:
    """Zero the leader dots (and the dirt) in a row's x profile.

    A dot is a narrow AND low run: letters, even narrow ones like "i", are as tall as the row.
    Returns the cleaned profile and how many it removed.
    """
    cleaned = row_profile.copy()
    max_w = max(3, int(_DOT_W_FRAC * pitch))
    max_h = max(3, int(_DOT_H_FRAC * pitch))
    removed = 0
    for start, end in _runs(cleaned > 0, 1):
        if end - start <= max_w and cleaned[start:end].max() <= max_h:
            cleaned[start:end] = 0
            removed += 1
    return cleaned, removed


def _word_edges(
    ink: np.ndarray,
    bands: list[tuple[int, int]],
    pitch: int,
    suppress_leaders: bool,
    shear: float,
    y_mid: float,
) -> tuple[np.ndarray, np.ndarray, int]:
    """Histograms of the left and right edges of the words over all the rows.

    The shear is compensated by **translating every row's profile** instead of rotating the
    image: rotation would cost an interpolation over the whole crop and would move the
    boundaries into a frame of reference different from the one in which they must be returned.
    On a page skewed by 1.5° the edges of a column over a 3500 px width smear across 90 px and
    no peak survives.
    """
    width = ink.shape[1]
    left = np.zeros(width)
    right = np.zeros(width)
    gap = max(4, int(_WORD_GAP_FRAC * pitch))
    dots = 0

    for start, end in bands:
        profile = _shear_row_profile(ink, start, end, shear, y_mid)
        if suppress_leaders:
            profile, removed = _suppress_leaders(profile, pitch)
            dots += removed
        merged: list[list[int]] = []
        for word_start, word_end in _runs(profile > 0, 2):
            if merged and word_start - merged[-1][1] < gap:
                merged[-1][1] = word_end
            else:
                merged.append([word_start, word_end])
        for word_start, word_end in merged:
            left[word_start] += 1
            right[min(word_end, width - 1)] += 1

    return left, right, dots


def _peaks(
    hist: np.ndarray, lo: int, hi: int, tol: int, min_count: float
) -> list[tuple[int, float]]:
    """Local maxima of the histogram, after smoothing over ±tol."""
    smooth = np.convolve(hist, np.ones(2 * tol + 1), mode="same")
    out: list[tuple[int, float]] = []
    for x in range(lo, hi):
        value = smooth[x]
        if value < min_count:
            continue
        if value != smooth[max(0, x - tol) : x + tol + 1].max():
            continue
        if not out or x - out[-1][0] > 2 * tol:
            out.append((x, float(value)))
        elif value > out[-1][1]:
            out[-1] = (x, float(value))
    return out


def _column_bounds(
    ink: np.ndarray,
    bands: list[tuple[int, int]],
    pitch: int,
    min_support: float,
    suppress_leaders: bool,
    shear: float = 0.0,
) -> tuple[list[int], list[int], dict[str, Any]]:
    """Inner column boundaries (px) with their support."""
    n_rows = len(bands)
    # x profile summed **row by row with the shear's translation**: summing the whole image
    # would give the same smearing the detector is trying to cancel, and the gutters would
    # vanish precisely where they are needed.
    xprof, _ = _shear_profiles(ink, bands, shear)
    noise = max(1.0, 0.01 * n_rows)

    # The edge of the content must be sought with a high threshold: a real column has ink on
    # many rows, while the scan's margins have scattered dirt that the noise threshold alone
    # would mistake for content.
    solid = _runs(xprof > max(2.0, 0.05 * n_rows), max(5, pitch // 3))
    if not solid:
        return [], [], {"reason": "nessun contenuto"}
    x_min, x_max = solid[0][0], solid[-1][1]

    gutters = [
        (start + end) // 2
        for start, end in _runs(xprof <= noise, max(6, pitch // 4))
        if x_min < (start + end) // 2 < x_max
    ]

    left, right, dots = _word_edges(
        ink, bands, pitch, suppress_leaders, shear, ink.shape[0] / 2.0
    )
    tol = max(3, int(_PEAK_TOL_FRAC * pitch))
    need = min_support * n_rows
    left_peaks = _peaks(left, x_min, x_max, tol, need)
    right_peaks = _peaks(right, x_min, x_max, tol, need)

    events = sorted(
        [(x, "L", v) for x, v in left_peaks] + [(x, "R", v) for x, v in right_peaks]
    )
    bounds: list[tuple[int, int]] = []
    for (x1, kind1, v1), (x2, kind2, v2) in zip(events, events[1:]):
        # One column ends (aligned right edges) and the next begins (aligned left edges): the
        # boundary is in between.
        if kind1 == "R" and kind2 == "L" and x2 - x1 >= max(6, pitch // 6):
            bounds.append(((x1 + x2) // 2, int(min(v1, v2))))

    # A white gutter is worth more than an alignment: it is ink absent on all the rows, not a
    # statistical recurrence. It enters as a candidate with full support and, in case of
    # collision, it wins on the position.
    candidates = [(x, s, False) for x, s in bounds]
    candidates += [(g, n_rows, True) for g in gutters]
    candidates.sort()

    merged: list[tuple[int, int, bool]] = []
    for x, s, is_gutter in candidates:
        # Two boundaries closer than ~3/4 of a row are the same boundary seen by different
        # signals: no column of text can be narrower than that (a single character already takes
        # up about half the row's height).
        if merged and x - merged[-1][0] <= max(2 * tol, int(0.75 * pitch)):
            prev_x, prev_s, prev_gutter = merged[-1]
            # The same boundary seen by two signals: keep the more reliable position and the
            # higher support, without splitting the column.
            keep_x = x if (is_gutter and not prev_gutter) else prev_x
            merged[-1] = (keep_x, max(prev_s, s), prev_gutter or is_gutter)
        else:
            merged.append((x, s, is_gutter))

    xs = [x for x, _, _ in merged]
    support = [s for _, s, _ in merged]
    diagnostics = {
        "content_x": [int(x_min), int(x_max)],
        "gutters": [int(g) for g in gutters],
        "leader_dots_suppressed": int(dots),
        "left_peaks": [[int(x), int(v)] for x, v in left_peaks],
        "right_peaks": [[int(x), int(v)] for x, v in right_peaks],
    }
    return xs, support, diagnostics


def _row_gaps(
    ink: np.ndarray,
    band: tuple[int, int],
    pitch: int,
    shear: float,
    y_mid: float,
    suppress_leaders: bool,
) -> list[tuple[int, int]]:
    """White gaps of a row: `(centre, width)`, in the straightened system.

    Deliberately the words are **not** grouped first. The merge threshold (`_WORD_GAP_FRAC`,
    0.35 pitches ≈ 14 px) serves to decide what a word is, but a gap between two columns of
    these registers is about fifteen pixels wide: using it here erases precisely the gap being
    sought, before seeking it. So the raw runs of white are taken, and it will be the score that
    prefers the wide ones.
    """
    profile = _shear_row_profile(ink, band[0], band[1], shear, y_mid)
    if suppress_leaders:
        profile, _ = _suppress_leaders(profile, pitch)
    return [
        ((start + end) // 2, end - start)
        for start, end in _runs(profile <= 0, _MIN_GAP_PX)
    ]


def snap_boundaries(
    ink: np.ndarray,
    bands: list[tuple[int, int]],
    vlines_px: list[float],
    pitch: int,
    shear: float,
    *,
    search: float = _SNAP_SEARCH,
    suppress_leaders: bool = True,
) -> tuple[list[list[int]], list[list[bool]]]:
    """Bring every boundary, row by row, into the most suitable **white gap**.

    A column of these registers does not stay still: set by hand and photographed from a curved
    page, it drifts on the way down. Measured on the sample, every inner boundary moves by 25 to
    77 px from the top to the bottom of the page, that is, 0.6 to 2.0 typographic pitches. A
    digit is about twenty pixels wide: a *straight* cut at the median ends up inside a number on
    many rows, and the value breaks across two cells.

    The remedy is not a more precise line — no straight line can follow a drift — but a boundary
    that **bends**. The straight boundary remains the prior, and on every row it moves into the
    best gap within `search` pitches, where "best" weighs the width against the distance from
    the prior: the gap between two columns is wide, the one between two letters is not, and
    simply taking the nearest would often end up inside a word.

    Returns, for every band, the boundaries in pixels and a flag per boundary that says whether
    a gap was really found. Where there is none (two columns that touch on that row) the prior
    stays, and the flag declares it `False` instead of pretending it is a measurement.
    """
    width = ink.shape[1]
    y_mid = ink.shape[0] / 2.0
    reach = max(pitch, int(round(search * pitch)))

    all_bounds: list[list[int]] = []
    all_found: list[list[bool]] = []
    for band in bands:
        gaps = _row_gaps(ink, band, pitch, shear, y_mid, suppress_leaders)

        bounds: list[int] = []
        found: list[bool] = []
        previous = 0
        for i in range(1, len(vlines_px) - 1):
            prior = int(round(vlines_px[i]))
            candidates = [
                (centre, gap_width)
                for centre, gap_width in gaps
                if abs(centre - prior) <= reach and centre > previous
            ]
            if candidates:
                chosen = max(
                    candidates,
                    key=lambda g: g[1] - _SNAP_DISTANCE_COST * abs(g[0] - prior),
                )[0]
                found.append(True)
            else:
                chosen = max(prior, previous + 1)
                found.append(False)
            chosen = min(width - 1, max(previous + 1, chosen))
            bounds.append(chosen)
            previous = chosen
        all_bounds.append(bounds)
        all_found.append(found)
    return all_bounds, all_found


# --------------------------------------------------------------------------
# Ingresso pubblico
# --------------------------------------------------------------------------

def detect_grid(
    image: Image.Image,
    *,
    min_support: float = 0.22,
    suppress_leaders: bool = True,
) -> GridDetection:
    """Detect rows and columns in the crop of a table without rules.

    `min_support` is the fraction of rows on which an alignment must recur to count as a column
    boundary: raising it gives fewer but more solid columns.

    Deprecated: see the module's header. It is not the model-agnostic path.
    """
    gray = np.asarray(image.convert("L"))
    if gray.ndim != 2 or gray.size == 0:
        raise ValueError("immagine non valida per il rilevamento griglia")
    threshold = _otsu(gray)
    # `<=`: Otsu returns the level *included* in the dark class, the same convention as
    # `cv2.threshold(..., THRESH_OTSU)`. With `<` an image with only two levels (0 and 255, that
    # is, every synthetic test) loses all the ink.
    ink = gray <= threshold
    height, width = ink.shape

    glyphs = _glyphs(_components(ink), height, width)
    if len(glyphs) == 0:
        raise ValueError("nessun glifo rilevato nel ritaglio")
    glyph_height = _glyph_height(glyphs)

    smooth = max(1, int(round(glyph_height * 0.30)))
    shear = _estimate_shear(glyphs, height, width, smooth)
    hist = _baseline_histogram(
        glyphs[:, 3].astype(float),
        (glyphs[:, 0] + glyphs[:, 1]) / 2.0,
        shear,
        height,
        width / 2.0,
    )
    peaks, pitch = _baselines(hist, glyph_height)
    if not peaks:
        raise ValueError("nessuna riga di testo rilevata nel ritaglio")

    hlines_px = _row_boundaries(peaks, pitch, height)
    bands = [
        (max(0, lo), min(height, hi))
        for lo, hi in zip(hlines_px, hlines_px[1:])
        if hi > lo
    ]

    vbounds, support, diagnostics = _column_bounds(
        ink, bands, pitch, min_support, suppress_leaders, shear
    )
    x_min, x_max = diagnostics.get("content_x", [0, width])
    vlines_px = [max(0, x_min - pitch // 6), *vbounds, min(width, x_max + pitch // 6)]
    # The outer edges are not "attested": mark them with the number of full rows.
    column_support = [len(bands), *support, len(bands)]

    # Bent boundaries: where the cut really passes on each row. They serve to draw them and to
    # fill the cells without breaking values; the API response also copies them into the
    # persistable grid, while the diagnostics stay useful for compatibility and to show the
    # algorithm's measurements.
    if len(vlines_px) > 2:
        row_bounds, row_proven = snap_boundaries(
            ink, bands, vlines_px, pitch, shear, suppress_leaders=suppress_leaders
        )
    else:
        row_bounds, row_proven = [], []
    unproven = sum(1 for flags in row_proven for f in flags if not f)

    warnings: list[str] = []
    if abs(shear) > _SHEAR_REPORT:
        warnings.append("skewed")
    # No "the column drifts" warning: it drifts on all four pages of the sample (from 7% to 41%
    # of cuts without a gap), so it would always fire and people would learn to ignore it — the
    # same reason why there is no `multi_column`. The drift is not a condition of the scan, it
    # is a per-cell property: `row_columns_unproven` counts it and `fill_cells` marks the single
    # cells, so the annotator goes where it is needed instead of reading an alarm that holds for
    # every page.

    diagnostics.update(
        {
            "pitch_px": int(pitch),
            "glyph_height_px": round(float(glyph_height), 1),
            "row_bands": len(bands),
            "glyphs": int(len(glyphs)),
            "otsu": int(threshold),
            "shear": round(float(shear), 5),
            "row_columns": [
                [round(x / width, 6) for x in bounds] for bounds in row_bounds
            ],
            "row_columns_proven": [list(flags) for flags in row_proven],
            "row_columns_unproven": int(unproven),
            "skew_deg": round(float(np.degrees(np.arctan(shear))), 3),
            "image_size": [int(width), int(height)],
        }
    )

    return GridDetection(
        rows=len(bands),
        cols=len(vlines_px) - 1,
        vlines=[round(x / width, 6) for x in vlines_px],
        hlines=[round(y / height, 6) for y in hlines_px],
        column_support=column_support,
        diagnostics=diagnostics,
        warnings=warnings,
    )


def empty_cells(rows: int, cols: int) -> list[dict[str, Any]]:
    """Empty 1x1 cells that cover the whole grid."""
    return [
        {"r": r, "c": c, "rowspan": 1, "colspan": 1, "text": ""}
        for r in range(rows)
        for c in range(cols)
    ]


# A cell's crop must be widened and enlarged before giving it to the OCR engine: recognisers are
# trained on lines of text with a little air around and at a typical height, and on narrow cells
# ("Da", "57") without this treatment they almost always come back empty.
_CELL_PAD_FRAC = 0.25      # padding around the cell, fraction of the pitch
_CELL_TARGET_H = 2.5       # height to bring the crop to, in pitches


def fill_cells(
    image: Image.Image,
    vlines: list[float],
    hlines: list[float],
    engine: Any,
    *,
    pitch: int,
    min_score: float = 0.0,
    skip_blank: bool = True,
    shear: float = 0.0,
    snap: bool = True,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Fill the cells with OCR, **assigning the values** instead of cutting at a fixed x.

    It is the point where line OCR stops being counterproductive: the box comes from the grid,
    so the engine can no longer merge different columns into a single string and every error
    stays confined to its cell.

    But the box cannot be a rectangle. A column of these registers drifts horizontally on the
    way down — measured: 25 to 77 px, that is, up to two typographic pitches — and a digit is
    about twenty pixels wide, so a straight cut ends up inside a number and sends half of it to
    the cell next to it. With `snap` the boundary moves, row by row, into the nearest gap
    between words: on the sample, where a gap exists (86% of the cuts) **none of the 1486 cuts
    breaks a value**; where it does not exist the straight boundary stays and the cell is
    counted among the `uncertain` ones, because that is where to look.

    Cells without ink are not even passed to the engine: they are legitimate empty cells (`ecel`
    in OTSL) and querying them would only produce noise.
    """
    gray = np.asarray(image.convert("L"))
    ink = gray <= _otsu(gray)
    height, width = ink.shape
    rows, cols = len(hlines) - 1, len(vlines) - 1
    pad = max(2, int(_CELL_PAD_FRAC * pitch))
    target_h = max(24, int(_CELL_TARGET_H * pitch))

    hlines_px = [round(v * height) for v in hlines]
    bands = [(a, b) for a, b in zip(hlines_px, hlines_px[1:])]
    vlines_px = [v * width for v in vlines]
    if snap and cols > 1 and bands:
        row_bounds, row_proven = snap_boundaries(
            ink, bands, vlines_px, pitch, shear
        )
    else:
        straight = [int(round(v)) for v in vlines_px[1:-1]]
        row_bounds = [straight for _ in bands]
        row_proven = [[True] * len(straight) for _ in bands]

    cells: list[dict[str, Any]] = []
    filled = blank = low = uncertain = 0
    scores: list[float] = []

    for r in range(rows):
        y0, y1 = hlines_px[r], hlines_px[r + 1]
        edges = [0, *row_bounds[r], width] if r < len(row_bounds) else [
            int(round(v)) for v in vlines_px
        ]
        # The outer edges stay the global ones: they delimit the content, they do not separate
        # two columns, so there is no gap to look for.
        edges[0] = int(round(vlines_px[0]))
        edges[-1] = int(round(vlines_px[-1]))
        proven = row_proven[r] if r < len(row_proven) else [True] * max(0, cols - 1)

        for c in range(cols):
            x0, x1 = edges[c], edges[c + 1]
            # A cell is uncertain when one of its two inner boundaries was not proven by a gap
            # on this row.
            sure = (c == 0 or proven[c - 1]) and (c == cols - 1 or proven[c])
            text, score = "", 0.0
            if x1 - x0 >= 2 and y1 - y0 >= 2:
                has_ink = bool(ink[y0:y1, x0:x1].any())
                if not has_ink and skip_blank:
                    blank += 1
                else:
                    crop = image.crop(
                        (
                            max(0, x0 - pad),
                            max(0, y0 - pad),
                            min(width, x1 + pad),
                            min(height, y1 + pad),
                        )
                    )
                    if crop.width >= 2 and crop.height >= 2:
                        scale = target_h / crop.height
                        crop = crop.resize(
                            (max(8, int(crop.width * scale)), target_h), Image.LANCZOS
                        )
                        text, score = engine.recognize_line(crop)
                    if score < min_score:
                        low += 1
                        text = ""
                    elif text:
                        filled += 1
                        scores.append(score)
                        if not sure:
                            uncertain += 1
            cell: dict[str, Any] = {
                "r": r,
                "c": c,
                "rowspan": 1,
                "colspan": 1,
                "text": text,
            }
            if text and not sure:
                # This cell's boundary is not proven: it must be looked at.
                cell["uncertain"] = True
            cells.append(cell)

    stats = {
        "cells": rows * cols,
        "filled": filled,
        "blank": blank,
        "below_threshold": low,
        "uncertain": uncertain,
        "snapped": bool(snap and cols > 1),
        "mean_score": round(sum(scores) / len(scores), 4) if scores else 0.0,
    }
    return cells, stats
