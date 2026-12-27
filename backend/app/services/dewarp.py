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


def describe_levels() -> list[dict]:
    """`medium` and `high` are the same engine: the official preprocessor has no quality
    variants, so the two levels remain only for compatibility of the alignment API."""
    return [
        {"id": "basic", "label": "deskew.levelBasic", "desc": "Rotation only (the safest)"},
        {
            "id": "medium",
            "label": "deskew.levelMedium",
            "desc": "Preprocessore ufficiale MonkeyOCRv2",
        },
        {"id": "high", "label": "deskew.levelHigh", "desc": "Preprocessore ufficiale MonkeyOCRv2"},
    ]


_last_engine = "deskew"
_last_diagnostics: dict = {}
_transform_lock = threading.RLock()


def last_engine() -> str:
    """Engine used by the last request (useful as diagnostic feedback)."""
    return _last_engine


def last_diagnostics() -> dict:
    """Details of the last attempt, without hiding the fallback."""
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


def align_page(
    image: Image.Image, level: str = "medium", strength: float = 1.0
) -> tuple[Image.Image, float]:
    """Align the page: `basic` only rotates, `medium`/`high` apply the official preprocessor.

    Unlike the old engines, the preprocessor does not receive a page already rotated:
    `core_runner.py` gives it the original and the rectification includes the rotation, so a
    deskew before or after would be one deformation too many. The angle returned is therefore 0
    when the model works, and the deskew's only when falling back to it.
    """
    with _transform_lock:
        return _align_page_locked(image, level, strength)


def _align_page_locked(
    image: Image.Image, level: str, strength: float
) -> tuple[Image.Image, float]:
    global _last_engine, _last_diagnostics
    from .images import deskew

    _last_diagnostics = {"requested_level": level}
    strength = max(0.0, min(float(strength), 2.0))
    if level in LEVELS and level != "basic" and strength > 0:
        from . import monkey_preprocess

        rectified = monkey_preprocess.preprocess(image)
        if rectified is not None:
            _last_engine = "monkeyocr"
            _last_diagnostics["device"] = monkey_preprocess.DEVICE
            return rectified, 0.0
        _last_diagnostics["monkeyocr_error"] = (
            monkey_preprocess.last_error() or "monkeyocr_preprocessor_unavailable"
        )
        _last_diagnostics["fallback"] = "deskew"

    # Always safe fallback: rotation introduces no new geometry.
    aligned, angle = deskew(image)
    _last_engine = "deskew"
    _last_diagnostics["deskew_angle"] = angle
    return aligned, angle


def run_transform(
    image: Image.Image,
    engine: str,
    *,
    perspective_points: list[list[float]] | None = None,
    mesh_grid: list[list[list[float]]] | None = None,
) -> TransformResult:
    """Run an explicit engine and declare every fallback or failure."""
    with _transform_lock:
        return _run_transform_locked(
            image,
            engine,
            perspective_points=perspective_points,
            mesh_grid=mesh_grid,
        )


def _run_transform_locked(
    image: Image.Image,
    engine: str,
    *,
    perspective_points: list[list[float]] | None = None,
    mesh_grid: list[list[list[float]]] | None = None,
) -> TransformResult:
    """Serialised implementation: the diagnostics of the last attempt are global, and the
    official preprocessor is a single subprocess."""
    global _last_engine, _last_diagnostics
    from .images import deskew, mesh_rectify, perspective_rectify

    _last_engine = engine
    _last_diagnostics = {"requested_engine": engine}
    if engine == "deskew":
        out, angle = deskew(image)
        _last_engine = "deskew"
        _last_diagnostics["deskew_angle"] = angle
        return TransformResult(out, engine, "deskew", angle=angle, diagnostics=last_diagnostics())
    if engine == "perspective":
        try:
            out = perspective_rectify(image, perspective_points or [])
            return TransformResult(out, engine, "perspective", diagnostics=last_diagnostics())
        except ValueError as exc:
            _last_diagnostics["perspective_error"] = str(exc)
            return TransformResult(
                image, engine, "none", error=str(exc), diagnostics=last_diagnostics()
            )
    if engine == "mesh":
        try:
            out = mesh_rectify(image, mesh_grid or [])
            return TransformResult(out, engine, "mesh", diagnostics=last_diagnostics())
        except ValueError as exc:
            _last_diagnostics["mesh_error"] = str(exc)
            return TransformResult(
                image, engine, "none", error=str(exc), diagnostics=last_diagnostics()
            )
    if engine == "monkeyocr":
        # Official MonkeyOCRv2 path: `core_runner.py` passes the page to the `Preprocessor` as
        # it is, with no deskew before or after, and uses its output for all the later stages.
        # Here we do not even apply the anti-crop guard: the preprocessor returns a canvas of
        # the same size as the input, so there is no cropping to watch for.
        from . import monkey_preprocess

        candidate = monkey_preprocess.preprocess(image)
        if candidate is None:
            error = monkey_preprocess.last_error() or "monkeyocr_preprocessor_unavailable"
            _last_diagnostics["monkeyocr_error"] = error
            aligned, angle = deskew(image)
            _last_engine = "deskew"
            _last_diagnostics["fallback"] = "deskew"
            return TransformResult(
                aligned,
                engine,
                "deskew",
                angle=angle,
                warnings=["neural_fallback_deskew"],
                error=error,
                diagnostics=last_diagnostics(),
            )
        _last_engine = engine
        _last_diagnostics["device"] = monkey_preprocess.DEVICE
        return TransformResult(candidate, engine, engine, diagnostics=last_diagnostics())

    return TransformResult(
        image, engine, "none", error="transform_engine_invalid", diagnostics=last_diagnostics()
    )
