"""OCR engine for pseudo-labeling.

Lazy import of RapidOCR (preferred: light, onnxruntime) or PaddleOCR. Returns text boxes in
image pixels (= page pixels) with a score.

There are two RapidOCR packages: `rapidocr` (3.x, the current one, the only one that installs on
Python 3.13) and `rapidocr_onnxruntime` (1.x, stopped at Python 3.12). The calls are the same;
only the shape of the result changes — tuples in the old one, an object with
`boxes`/`txts`/`scores` in the new. Whichever the environment has is used, so an existing
installation keeps working.
"""

from __future__ import annotations

import importlib.util
import statistics
from typing import Any

from PIL import Image

from .. import config


def _detection_bbox(detection: dict[str, Any]) -> list[float] | None:
    bbox = detection.get("bbox")
    if isinstance(bbox, (list, tuple)) and len(bbox) == 4:
        return [float(bbox[0]), float(bbox[1]), float(bbox[2]), float(bbox[3])]
    points = detection.get("points")
    if isinstance(points, (list, tuple)) and points:
        xs = [float(p[0]) for p in points]
        ys = [float(p[1]) for p in points]
        return [min(xs), min(ys), max(xs), max(ys)]
    return None


def _xy_cut_order(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Order blocks in column-aware reading order using recursive XY-cut splits."""
    if len(items) <= 1:
        return items

    # 1. Try horizontal splits (full-width whitespace bands between rows/sections).
    by_y = sorted(items, key=lambda d: (d["bbox"][1], d["bbox"][0]))
    h_bands: list[list[dict[str, Any]]] = [[by_y[0]]]
    band_y1 = by_y[0]["bbox"][3]
    for item in by_y[1:]:
        if item["bbox"][1] >= band_y1:
            h_bands.append([item])
            band_y1 = item["bbox"][3]
        else:
            h_bands[-1].append(item)
            band_y1 = max(band_y1, item["bbox"][3])
    if len(h_bands) > 1:
        ordered: list[dict[str, Any]] = []
        for band in h_bands:
            ordered.extend(_xy_cut_order(band))
        return ordered

    # 2. Try vertical splits (whitespace gutters between columns).
    by_x = sorted(items, key=lambda d: (d["bbox"][0], d["bbox"][1]))
    v_cols: list[list[dict[str, Any]]] = [[by_x[0]]]
    col_x1 = by_x[0]["bbox"][2]
    for item in by_x[1:]:
        if item["bbox"][0] >= col_x1:
            v_cols.append([item])
            col_x1 = item["bbox"][2]
        else:
            v_cols[-1].append(item)
            col_x1 = max(col_x1, item["bbox"][2])
    if len(v_cols) > 1:
        ordered = []
        for col in v_cols:
            ordered.extend(_xy_cut_order(col))
        return ordered

    # 3. Fallback for mutually overlapping blocks.
    return by_y


def merge_line_detections(detections: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Merge consecutive vertically adjacent OCR lines in the same column into paragraphs.

    Each returned item carries ``bbox`` (``[x0, y0, x1, y1]``), a 4-corner polygon
    ``points``, newline-joined ``text``, and a length-weighted mean ``score``.
    """
    if not detections:
        return []

    parsed: list[tuple[list[float], str, float]] = []
    for det in detections:
        box = _detection_bbox(det)
        if box is None:
            continue
        x0, y0, x1, y1 = box
        if x1 <= x0 or y1 <= y0:
            continue
        text = str(det.get("text") or "").strip()
        score = float(det.get("score") or 0.0)
        parsed.append(([x0, y0, x1, y1], text, score))

    if not parsed:
        return []

    heights = [box[3] - box[1] for box, _t, _s in parsed]
    median_h = max(1.0, float(statistics.median(heights)))
    left_tol = max(16.0, 0.8 * median_h)

    # Scan top-to-bottom so multi-column lines accumulate in their own open paragraph groups.
    parsed.sort(key=lambda item: (item[0][1], item[0][0]))

    groups: list[list[tuple[list[float], str, float]]] = []
    group_boxes: list[list[float]] = []

    for cur_box, cur_text, cur_score in parsed:
        cx0, cy0, cx1, cy1 = cur_box
        cur_h = cy1 - cy0
        cur_w = cx1 - cx0

        best_idx: int | None = None
        best_key: tuple[float, float] | None = None

        for idx, grp in enumerate(groups):
            prev_box = grp[-1][0]
            px0, py0, px1, py1 = prev_box
            prev_h = py1 - py0
            if prev_h <= 0:
                continue

            h_ratio = cur_h / prev_h
            if not (0.55 <= h_ratio <= 1.8):
                continue

            gap = cy0 - py1
            if gap > 0.75 * median_h or gap < -0.3 * min(cur_h, prev_h):
                continue

            gx0, _gy0, gx1, _gy1 = group_boxes[idx]
            overlap = min(cx1, gx1) - max(cx0, gx0)
            if overlap <= 0:
                continue

            min_w = min(cur_w, gx1 - gx0)
            overlap_ratio = overlap / min_w if min_w > 0 else 0.0
            left_aligned = abs(cx0 - gx0) <= left_tol

            if not (overlap_ratio >= 0.5 or (left_aligned and overlap_ratio >= 0.25)):
                continue

            key = (abs(gap), -overlap)
            if best_key is None or key < best_key:
                best_key = key
                best_idx = idx

        if best_idx is None:
            groups.append([(cur_box, cur_text, cur_score)])
            group_boxes.append([cx0, cy0, cx1, cy1])
        else:
            groups[best_idx].append((cur_box, cur_text, cur_score))
            gb = group_boxes[best_idx]
            gb[0] = min(gb[0], cx0)
            gb[1] = min(gb[1], cy0)
            gb[2] = max(gb[2], cx1)
            gb[3] = max(gb[3], cy1)

    merged: list[dict[str, Any]] = []
    for grp, (x0, y0, x1, y1) in zip(groups, group_boxes):
        # Ensure lines inside a paragraph are ordered top-to-bottom.
        grp_sorted = sorted(grp, key=lambda item: (item[0][1], item[0][0]))
        texts = [t for _b, t, _s in grp_sorted if t]
        weights = [max(1, len(t)) for _b, t, _s in grp_sorted]
        total_w = sum(weights)
        weighted_score = (
            sum(s * w for (_b, _t, s), w in zip(grp_sorted, weights)) / total_w if total_w else 0.0
        )
        merged.append(
            {
                "bbox": [x0, y0, x1, y1],
                "points": [[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
                "text": "\n".join(texts),
                "score": weighted_score,
            }
        )

    return _xy_cut_order(merged)


def available_engine() -> str | None:
    """Name of the installed OCR engine (or the one forced by config)."""
    forced = config.OCR_ENGINE.strip().lower()
    if forced in ("rapidocr", "paddleocr"):
        return forced
    for name, module in (
        ("rapidocr", "rapidocr"),
        ("rapidocr", "rapidocr_onnxruntime"),
        ("paddleocr", "paddleocr"),
    ):
        try:
            # Do not import the runtime here: this endpoint is queried when Annotation opens,
            # and PaddleOCR can initialise heavy plugins or hang on an incomplete installation.
            # The runtime is imported only by OcrEngine._ensure(), when the user really starts
            # the prefill.
            if importlib.util.find_spec(module) is None:
                continue
            return name
        except (ImportError, ModuleNotFoundError, ValueError):
            continue
    return None


def _rapid_rows(got: Any) -> list[tuple[Any, ...]]:
    """`(box, text, score)` rows from the output of RapidOCR, 1.x or 3.x."""
    if hasattr(got, "txts"):  # 3.x: an object with the three parallel lists.
        # On a page without text `boxes` is None, and the output can even be of another type
        # that has no boxes at all: look at the `txts` attribute, not at the value of `boxes`,
        # otherwise a blank page ends up in the old package's branch. `boxes` is a numpy array:
        # no `or` for the default, or you hit "truth value of an array is ambiguous" as soon as
        # there is text.
        boxes = getattr(got, "boxes", None)
        return list(zip(() if boxes is None else boxes, got.txts or (), got.scores or ()))
    result = got[0] if isinstance(got, tuple) else got  # 1.x: (rows, times)
    return list(result or [])


class OcrEngine:
    def __init__(self, engine: str | None = None) -> None:
        self.name = engine or available_engine() or ""
        self._impl: Any = None

    @property
    def available(self) -> bool:
        return bool(self.name)

    def _ensure(self) -> None:
        if self._impl is not None:
            return
        if self.name == "rapidocr":
            try:
                from rapidocr import RapidOCR

                self._impl = RapidOCR()
            except ImportError:
                from rapidocr_onnxruntime import RapidOCR as LegacyRapidOCR

                self._impl = LegacyRapidOCR()
            return

        import inspect

        from paddleocr import PaddleOCR

        # PaddleOCR changed its signature between 2.x and 3.x: `use_angle_cls` became
        # `use_textline_orientation` and `show_log` was removed altogether. 3.x raises
        # ValueError on parameters it does not know, so passing the 2.x set makes the whole
        # prefill fail. Only the parameters the installed version really declares are kept.
        preferred = {
            "lang": "en",
            "use_textline_orientation": True,  # 3.x
            "use_angle_cls": True,  # 2.x
            "show_log": False,  # 2.x
        }
        accepted = set(inspect.signature(PaddleOCR.__init__).parameters)
        self._impl = PaddleOCR(**{k: v for k, v in preferred.items() if k in accepted})

    def detect(self, image: Image.Image) -> list[dict[str, Any]]:
        """Return [{bbox:[x1,y1,x2,y2] px, text, score}], empty lists when clean."""
        self._ensure()
        import numpy as np

        arr = np.asarray(image.convert("RGB"))
        if self.name == "rapidocr":
            out: list[dict[str, Any]] = []
            # Explicit on every call: rapidocr 3.x keeps the `use_*` flags of the
            # last call on the engine, so reading one table cell (`use_det=False`,
            # see `recognize_line`) would leave every later page undetected.
            got = self._impl(arr, use_det=True, use_cls=True, use_rec=True)
            for box, text, score in _rapid_rows(got):
                xs = [float(p[0]) for p in box]
                ys = [float(p[1]) for p in box]
                out.append(
                    {
                        "bbox": [min(xs), min(ys), max(xs), max(ys)],
                        "text": text or "",
                        "score": float(score or 0),
                    }
                )
            return out

        # PaddleOCR 3.x: result is a list of pages with dt_polys/rec_texts/rec_scores
        res = self._impl.predict(arr)
        out = []
        for page in res or []:
            polys = page.get("dt_polys") or []
            texts = page.get("rec_texts") or []
            scores = page.get("rec_scores") or []
            for poly, text, score in zip(polys, texts, scores):
                p = np.asarray(poly, dtype=float)
                pxs, pys = p[:, 0], p[:, 1]
                out.append(
                    {
                        "bbox": [
                            float(pxs.min()),
                            float(pys.min()),
                            float(pxs.max()),
                            float(pys.max()),
                        ],
                        "text": text or "",
                        "score": float(score or 0),
                    }
                )
        return out

    def recognize_line(self, image: Image.Image) -> tuple[str, float]:
        """Read a crop that contains *a single* line of text already cut out.

        It serves the cell-by-cell filling of tables: there the box is already known from the
        grid, so running the detector too is both useless and harmful (on narrow crops it often
        finds nothing and the cell comes back empty). Where the engine allows it, detection is
        skipped.
        """
        self._ensure()
        import numpy as np

        arr = np.asarray(image.convert("RGB"))
        if self.name == "rapidocr":
            got = self._impl(arr, use_det=False, use_cls=False, use_rec=True)
            txts = getattr(got, "txts", None)
            if txts is not None:  # rapidocr 3.x: niente riquadri in sola lettura
                scores = getattr(got, "scores", None) or (0,)
                return (str(txts[0]).strip(), float(scores[0] or 0)) if txts else ("", 0.0)
            result = got[0] if isinstance(got, tuple) else got
            if not result:
                return "", 0.0
            first = result[0]
            # rapidocr 1.x stays on [box, text, score] even in recognition only.
            text = first[1] if len(first) > 2 else first[0]
            score = first[2] if len(first) > 2 else first[1]
            return str(text or "").strip(), float(score or 0)

        # PaddleOCR does not expose a recognition-only mode that is stable across versions: fall
        # back to the full path and concatenate the result.
        detections = self.detect(image)
        if not detections:
            return "", 0.0
        detections.sort(key=lambda d: d["bbox"][0])
        text = " ".join(d["text"].strip() for d in detections if d["text"].strip())
        score = sum(d["score"] for d in detections) / len(detections)
        return text.strip(), float(score)
