"""The RapidOCR adapter speaks to two different packages.

`rapidocr` 3.x (the only one installable on Python 3.13) returns an object with
`boxes`/`txts`/`scores`; `rapidocr_onnxruntime` 1.x returns `(rows, times)` with rows `[box,
text, score]`. Here the engine is replaced by two fakes of the right shape: the test downloads
no models and does not depend on which package is installed.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from app.services.ocr import OcrEngine
from PIL import Image

# As 3.x really delivers them: a numpy array, not a list. With a list the test would pass even
# with an `or` instead of the comparison with None, and in production "truth value of an array
# is ambiguous" would jump out.
BOX = np.array([[10.0, 25.0], [128.0, 25.0], [128.0, 43.0], [10.0, 43.0]])


@dataclass
class _NewOutput:
    boxes: np.ndarray | None
    txts: tuple
    scores: tuple


class _New:
    """rapidocr 3.x: object with parallel lists; in recognition only there are no boxes."""

    def __call__(self, _arr, use_det=None, use_cls=None, use_rec=None):
        if use_det is False:
            return _RecOutput(txts=("258,403",), scores=(0.93,))
        return _NewOutput(boxes=np.array([BOX]), txts=("139,545",), scores=(0.97,))


@dataclass
class _RecOutput:
    txts: tuple
    scores: tuple


class _Old:
    """rapidocr 1.x: `(rows, times)`, rows `[box, text, score]`."""

    def __call__(self, _arr, use_det=None, use_cls=None, use_rec=None):
        if use_det is False:
            return ([[BOX.tolist(), "258,403", 0.93]], 0.1)
        return ([[BOX.tolist(), "139,545", 0.97]], 0.1)


def _engine(impl) -> OcrEngine:
    engine = OcrEngine(engine="rapidocr")
    engine._impl = impl  # noqa: SLF001 — it replaces the engine, it does not initialise it
    return engine


def test_detect_reads_both_shapes():
    for impl in (_New(), _Old()):
        got = _engine(impl).detect(Image.new("RGB", (200, 60), "white"))
        assert got == [{"bbox": [10.0, 25.0, 128.0, 43.0], "text": "139,545", "score": 0.97}]


def test_recognize_line_reads_both_shapes():
    for impl in (_New(), _Old()):
        assert _engine(impl).recognize_line(Image.new("RGB", (120, 40), "white")) == (
            "258,403",
            0.93,
        )


def test_an_empty_read_is_empty_not_an_error():
    class _Nothing:
        """Without text 3.x returns `boxes=None` — and sometimes a recognition-only output,
        which has no boxes at all."""

        def __call__(self, _arr, use_det=None, use_cls=None, use_rec=None):
            return _RecOutput(txts=(), scores=())

    engine = _engine(_Nothing())
    assert engine.detect(Image.new("RGB", (40, 20), "white")) == []
    assert engine.recognize_line(Image.new("RGB", (40, 20), "white")) == ("", 0.0)


def test_reading_a_cell_does_not_switch_off_detection_for_the_next_page():
    """rapidocr 3.x keeps the `use_*` flags of the last call on the engine, so
    one table cell read with `use_det=False` left a whole bulk run finding
    nothing: 184 of 189 pages came back "finished" with no blocks."""

    class _Sticky:
        """Like rapidocr 3.10's `update_params`: an explicit flag persists."""

        def __init__(self):
            self.use_det, self.use_cls, self.use_rec = True, True, True

        def __call__(self, _arr, use_det=None, use_cls=None, use_rec=None):
            self.use_det = self.use_det if use_det is None else use_det
            self.use_cls = self.use_cls if use_cls is None else use_cls
            self.use_rec = self.use_rec if use_rec is None else use_rec
            if not self.use_det:
                return _RecOutput(txts=("258,403",), scores=(0.93,))
            return _NewOutput(boxes=np.array([BOX]), txts=("139,545",), scores=(0.97,))

    engine = _engine(_Sticky())
    page = Image.new("RGB", (200, 60), "white")
    assert len(engine.detect(page)) == 1
    assert engine.recognize_line(Image.new("RGB", (120, 40), "white")) == ("258,403", 0.93)
    assert engine.detect(page) == [
        {"bbox": [10.0, 25.0, 128.0, 43.0], "text": "139,545", "score": 0.97}
    ]
