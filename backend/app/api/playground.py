"""Playground API: analysis of a page with the model served through vLLM."""

from __future__ import annotations

import json
import logging
from io import BytesIO
from typing import Callable, Literal

from fastapi import APIRouter, Depends, File, Form, Request, UploadFile
from PIL import Image as PILImage
from PIL import ImageOps, UnidentifiedImageError
from pydantic import BaseModel

from ..adapters import pages as pagestore
from ..adapters import projects as projectstore
from ..errors import AppError, raise_mapped_error
from ..services import auth as authsvc
from ..services import inference as infmod
from ..services import labeling, paddle_official
from ..services import pages as pagesvc
from ..services import table_hint as table_hint_svc
from ..services.i18n import parse_lang

router = APIRouter(
    tags=["playground"],
    dependencies=[Depends(authsvc.get_current_user)],
)
logger = logging.getLogger(__name__)

_TEXT_LABELS = {label.name for label in labeling.DEFAULT_LABELS if label.prompt_kind == "text"}
_MAX_UPLOAD_BYTES = 40 * 1024 * 1024


class ParseRequest(BaseModel):
    project_id: int
    page_id: int
    server_url: str | None = None
    model: str | None = None
    # `ocr` = local OCR engine: lines of text, with no served model. It serves to try a page
    # even when no endpoint answers.
    engine: Literal["model", "ocr"] = "model"


@router.post("/api/playground/parse")
def playground_parse(
    payload: ParseRequest,
    request: Request,
    user: dict = Depends(authsvc.get_current_user),
) -> dict:
    page = pagestore.get(payload.page_id)
    project = projectstore.get(payload.project_id)
    if page is None or project is None or page["project_id"] != payload.project_id:
        raise AppError(404, "page_not_found_in_project")
    # project_id is in the body, not in the path: access is checked by hand.
    authsvc.require_project_access(payload.project_id, user, write=False)

    image = pagesvc.load_source_image(page)
    if image is None:
        raise AppError(404, "image_unavailable")
    if payload.server_url is not None or payload.model is not None:
        raise AppError(400, "use_approved_profile")
    w, h = page["width"], page["height"]
    if payload.engine == "ocr":
        return _parse_with_ocr_image(image, w, h, request)
    try:
        project_settings = json.loads(project["settings_json"] or "{}")
    except (TypeError, ValueError):
        project_settings = {}
    table_hint = table_hint_svc.get_table_hint(project_settings)
    return _parse_with_model_image(
        image,
        w,
        h,
        request,
        table_hint=table_hint,
        crop_jpeg=lambda bbox_px: pagesvc.crop_block_jpeg(page, bbox_px),
    )


@router.post("/api/playground/parse-upload")
def playground_parse_upload(
    request: Request,
    file: UploadFile = File(...),
    engine: Literal["model", "ocr"] = Form("model"),
    _user: dict = Depends(authsvc.get_current_user),
) -> dict:
    """Analyze a standalone uploaded image without registering it in a project."""
    raw = file.file.read(_MAX_UPLOAD_BYTES + 1)
    if not raw:
        raise AppError(422, "playground_empty_image")
    if len(raw) > _MAX_UPLOAD_BYTES:
        raise AppError(413, "playground_image_too_large")
    try:
        with PILImage.open(BytesIO(raw)) as opened:
            image = ImageOps.exif_transpose(opened).convert("RGB")
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise AppError(422, "playground_invalid_image") from exc

    w, h = image.size
    if engine == "ocr":
        return _parse_with_ocr_image(image, w, h, request)

    def _crop_upload(bbox_px: list[int]) -> bytes | None:
        x0, y0, x1, y1 = bbox_px
        if x1 <= x0 or y1 <= y0:
            return None
        buf = BytesIO()
        image.crop((x0, y0, x1, y1)).save(buf, format="JPEG", quality=92)
        return buf.getvalue()

    return _parse_with_model_image(
        image,
        w,
        h,
        request,
        table_hint="",
        crop_jpeg=_crop_upload,
    )


def _parse_with_model_image(
    image,
    w: int,
    h: int,
    request: Request,
    *,
    table_hint: str,
    crop_jpeg: Callable[[list[int]], bytes | None],
) -> dict:
    client = infmod.get_vllm_client()
    # The playground draws the layout: not every model can do it. Three possible paths, from the
    # most specific:
    # 1. the native "official" path (PaddleOCR-VL: Paddle pipeline with PP-DocLayout +
    #    recognition) — the one prefill uses too;
    # 2. the layout asked of the model (`two_stage`);
    # 3. the end2end generation, which returns bboxes and content at once.
    # None of the three → it is said with a stable code, instead of blaming the endpoint for a
    # capability the model does not have.
    from ..services.model_adapters import supported_prefill_modes
    from ..services.prefill import native_mode

    modes = supported_prefill_modes(client.adapter)
    try:
        native = native_mode(client.adapter)
    except ValueError:
        native = None
    use_official = native == "official"
    use_end2end = (
        not use_official and not modes.get("supports_two_stage") and modes.get("supports_end2end")
    )
    if not use_official and not use_end2end and not modes.get("supports_two_stage"):
        parse_lang(request.headers.get("accept-language"))
        raise AppError(
            409,
            "playground_needs_layout",
            params={"model": client.model or client.adapter.adapter_id},
        )

    try:
        if use_official:
            # `parse_page` returns bboxes in image pixels: here they are normalised as prefill
            # does, so the rest of the code always sees the same 0–1000 scale.
            pred = paddle_official.parse_page(image, client.url, client.model, w, h)
            for it in pred:
                bbox = it.get("bbox") or []
                if len(bbox) == 4:
                    it["bbox"] = [
                        round(float(bbox[0]) / w * 1000),
                        round(float(bbox[1]) / h * 1000),
                        round(float(bbox[2]) / w * 1000),
                        round(float(bbox[3]) / h * 1000),
                    ]
        elif use_end2end:
            pred = client.end2end(image)
        else:
            pred = client.layout(image)
    except Exception as exc:  # noqa: BLE001
        raise_mapped_error(
            503, "vllm_endpoint_unreachable", exc, logger=logger, params={"url": client.url}
        )

    items = []
    for it in pred:
        bbox = it.get("bbox") or []
        if len(bbox) != 4:
            continue
        label = it.get("label", "")
        bbox_px = [
            int(round(max(0.0, bbox[0]) / 1000 * w)),
            int(round(max(0.0, bbox[1]) / 1000 * h)),
            int(round(min(1000.0, bbox[2]) / 1000 * w)),
            int(round(min(1000.0, bbox[3]) / 1000 * h)),
        ]
        content = str(it.get("content") or "")
        if not content and (label in _TEXT_LABELS or label == "Table"):
            # On the end2end path the content is already in the response: a new crop and a
            # second model call would be double work for the same text.
            try:
                crop = crop_jpeg(bbox_px)
                if crop:
                    extra = {"hint": table_hint} if (label == "Table" and table_hint) else {}
                    content = client.recognize(PILImage.open(BytesIO(crop)), label, **extra)
            except Exception:  # noqa: BLE001
                content = ""
        items.append(
            {
                "bbox_norm": [float(v) for v in bbox],
                "bbox_px": bbox_px,
                "label": label,
                "content": content,
            }
        )
    items = [i for i in items if i["bbox_norm"] != [0.0, 0.0, 0.0, 0.0]]
    return {
        "ok": bool(items),
        "server": client.url,
        "model": client.model,
        "provider": client.provider,
        "width": w,
        "height": h,
        "items": items,
    }


def _parse_with_ocr_image(image, w: int, h: int, request: Request) -> dict:
    """The same response as the model path, produced by the local OCR.

    OCR does not know the layout: every line is a `Text` block. It is less than a model gives,
    but it is what the machine can do without an endpoint, and it says at once whether a page is
    readable.
    """
    from ..services import ocr as ocrmod

    engine = ocrmod.OcrEngine()
    if not engine.available:
        parse_lang(request.headers.get("accept-language"))
        raise AppError(409, "playground_ocr_unavailable")
    sx = w / image.width if image.width else 1.0
    sy = h / image.height if image.height else 1.0
    items = []
    for row in engine.detect(image):
        x1, y1, x2, y2 = row["bbox"]
        bbox_px = [
            int(round(x1 * sx)),
            int(round(y1 * sy)),
            int(round(x2 * sx)),
            int(round(y2 * sy)),
        ]
        if bbox_px[2] <= bbox_px[0] or bbox_px[3] <= bbox_px[1]:
            continue
        items.append(
            {
                "bbox_norm": [
                    bbox_px[0] / w * 1000,
                    bbox_px[1] / h * 1000,
                    bbox_px[2] / w * 1000,
                    bbox_px[3] / h * 1000,
                ],
                "bbox_px": bbox_px,
                "label": "Text",
                "content": row.get("text") or "",
            }
        )
    return {
        "ok": bool(items),
        "server": None,
        "model": f"OCR · {engine.name}",
        "provider": "local",
        "width": w,
        "height": h,
        "items": items,
    }
