"""Alignment and geometric rectification of the pages.

There is **only one** neural rectification: the official MonkeyOCRv2 preprocessor (see
``monkey_preprocess.py``), that is, the same stage that the repo's ``core_runner.py`` runs on
every page before parsing. The alternative engines that were integrated here (UVDoc through
PaddleOCR, DocScanner-L) are gone: they were substitutes chosen before the model's own was
reachable, and keeping them in parallel meant pages could be prepared in a way different from
what the model expects. The old cubic ``page-dewarp`` model had already been removed: on
multi-column pages it read the text as the geometry of the sheet and generated waves, crops or
bands at the edges.

What remains are the tools that are not alternative automatic rectifications: ``deskew``
(rotation only, the always safe fallback) and the manual ``perspective``/``mesh`` corrections,
which apply a geometry drawn by the user.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass, field

from PIL import Image

LEVELS = ("basic", "medium", "high")

_state_lock = threading.Lock()
_last_engine = "deskew"
_last_diagnostics: dict = {}


def last_engine() -> str:
    """Engine used by the last request (useful as diagnostic feedback)."""
    with _state_lock:
        return _last_engine


def last_diagnostics() -> dict:
    """Details of the last attempt, without hiding the fallback."""
    with _state_lock:
        return dict(_last_diagnostics)


@dataclass
class TransformResult:
    image: Image.Image
    requested_engine: str
    actual_engine: str
    angle: float = 0.0
    warnings: list[str] = field(default_factory=list)
    error: str | None = None
    diagnostics: dict = field(default_factory=dict)


def _record_snapshot(result: TransformResult) -> TransformResult:
    """Update backward-compatible module snapshots after compute finishes."""
    global _last_engine, _last_diagnostics
    engine = result.actual_engine if result.actual_engine != "none" else result.requested_engine
    with _state_lock:
        _last_engine = engine
        _last_diagnostics = dict(result.diagnostics)
    return result


def align_page_result(
    image: Image.Image, level: str = "medium", strength: float = 1.0
) -> TransformResult:
    """Align the page and return a per-request ``TransformResult`` with diagnostics.

    `basic` only rotates; `medium`/`high` apply the official preprocessor. Unlike the old
    engines, the preprocessor does not receive a page already rotated: `core_runner.py` gives it
    the original and the rectification includes the rotation, so a deskew before or after would
    be one deformation too many. The angle returned is therefore 0 when the model works, and the
    deskew's only when falling back to it.
    """
    from .images import deskew

    diagnostics: dict = {"requested_level": level}
    strength = max(0.0, min(float(strength), 2.0))
    if level in LEVELS and level != "basic" and strength > 0:
        from . import monkey_preprocess

        pre = monkey_preprocess.preprocess_with_result(image)
        if pre.image is not None:
            diagnostics["device"] = monkey_preprocess.DEVICE
            return _record_snapshot(
                TransformResult(
                    image=pre.image,
                    requested_engine=level,
                    actual_engine="monkeyocr",
                    angle=0.0,
                    diagnostics=diagnostics,
                )
            )
        error = pre.error or "monkeyocr_preprocessor_unavailable"
        diagnostics["monkeyocr_error"] = error
        diagnostics["fallback"] = "deskew"
        aligned, angle = deskew(image)
        diagnostics["deskew_angle"] = angle
        return _record_snapshot(
            TransformResult(
                image=aligned,
                requested_engine=level,
                actual_engine="deskew",
                angle=angle,
                warnings=["neural_fallback_deskew"],
                error=error,
                diagnostics=diagnostics,
            )
        )

    # Always safe fallback: rotation introduces no new geometry.
    aligned, angle = deskew(image)
    diagnostics["deskew_angle"] = angle
    return _record_snapshot(
        TransformResult(
            image=aligned,
            requested_engine=level,
            actual_engine="deskew",
            angle=angle,
            diagnostics=diagnostics,
        )
    )


def align_page(
    image: Image.Image, level: str = "medium", strength: float = 1.0
) -> tuple[Image.Image, float]:
    """Align the page: `basic` only rotates, `medium`/`high` apply the official preprocessor.

    Backward-compatible wrapper returning ``(image, angle)``; new callers should prefer
    :func:`align_page_result` to read per-request engine and diagnostics directly.
    """
    result = align_page_result(image, level=level, strength=strength)
    return result.image, result.angle


def run_transform(
    image: Image.Image,
    engine: str,
    *,
    perspective_points: list[list[float]] | None = None,
    mesh_grid: list[list[list[float]]] | None = None,
) -> TransformResult:
    """Run an explicit engine and declare every fallback or failure."""
    from .images import deskew, mesh_rectify, perspective_rectify

    diagnostics: dict = {"requested_engine": engine}
    if engine == "deskew":
        out, angle = deskew(image)
        diagnostics["deskew_angle"] = angle
        return _record_snapshot(
            TransformResult(out, engine, "deskew", angle=angle, diagnostics=diagnostics)
        )
    if engine == "perspective":
        try:
            out = perspective_rectify(image, perspective_points or [])
            return _record_snapshot(
                TransformResult(out, engine, "perspective", diagnostics=diagnostics)
            )
        except ValueError as exc:
            diagnostics["perspective_error"] = str(exc)
            return _record_snapshot(
                TransformResult(image, engine, "none", error=str(exc), diagnostics=diagnostics)
            )
    if engine == "mesh":
        try:
            out = mesh_rectify(image, mesh_grid or [])
            return _record_snapshot(TransformResult(out, engine, "mesh", diagnostics=diagnostics))
        except ValueError as exc:
            diagnostics["mesh_error"] = str(exc)
            return _record_snapshot(
                TransformResult(image, engine, "none", error=str(exc), diagnostics=diagnostics)
            )
    if engine == "monkeyocr":
        # Official MonkeyOCRv2 path: `core_runner.py` passes the page to the `Preprocessor` as
        # it is, with no deskew before or after, and uses its output for all the later stages.
        # Here we do not even apply the anti-crop guard: the preprocessor returns a canvas of
        # the same size as the input, so there is no cropping to watch for.
        from . import monkey_preprocess

        pre = monkey_preprocess.preprocess_with_result(image)
        if pre.image is None:
            error = pre.error or "monkeyocr_preprocessor_unavailable"
            diagnostics["monkeyocr_error"] = error
            aligned, angle = deskew(image)
            diagnostics["fallback"] = "deskew"
            return _record_snapshot(
                TransformResult(
                    aligned,
                    engine,
                    "deskew",
                    angle=angle,
                    warnings=["neural_fallback_deskew"],
                    error=error,
                    diagnostics=diagnostics,
                )
            )
        diagnostics["device"] = monkey_preprocess.DEVICE
        return _record_snapshot(TransformResult(pre.image, engine, engine, diagnostics=diagnostics))

    return _record_snapshot(
        TransformResult(
            image, engine, "none", error="transform_engine_invalid", diagnostics=diagnostics
        )
    )
