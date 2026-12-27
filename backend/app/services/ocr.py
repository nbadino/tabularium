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

from PIL import Image

from .. import config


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


def _rapid_rows(got) -> list[tuple]:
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
        self._impl = None

    @property
    def available(self) -> bool:
        return bool(self.name)

    def _ensure(self) -> None:
        if self._impl is not None:
            return
        if self.name == "rapidocr":
            try:
                from rapidocr import RapidOCR
            except ImportError:
                from rapidocr_onnxruntime import RapidOCR

            self._impl = RapidOCR()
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

    def detect(self, image: Image.Image) -> list[dict]:
        """Return [{bbox:[x1,y1,x2,y2] px, text, score}], empty lists when clean."""
        self._ensure()
        import numpy as np

        arr = np.asarray(image.convert("RGB"))
        if self.name == "rapidocr":
            out = []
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
                xs, ys = p[:, 0], p[:, 1]
                out.append(
                    {
                        "bbox": [
                            float(xs.min()),
                            float(ys.min()),
                            float(xs.max()),
                            float(ys.max()),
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
