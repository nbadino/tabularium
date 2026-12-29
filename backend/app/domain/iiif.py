"""Reading a IIIF manifest: JSON in, the pages to download out. Pure.

Libraries publish digitised volumes as IIIF Presentation manifests, version 2 (`sequences` /
`canvases` / `images` / `resource`) or 3 (`items` three levels deep / `body`). Both come down to
one image per canvas. The image is asked from its Image API service at full size, because the URL
in the manifest itself is often a reduced copy for the viewer (`/full/!800,800/`).
"""

from __future__ import annotations

import html
import re
from dataclasses import dataclass
from typing import Any
from urllib.parse import parse_qs, urlsplit, urlunsplit

_TAG = re.compile(r"<[^>]+>")
_IMAGE_API = re.compile(r"iiif\.io/api/image/(\d)|image-api/(\d)")
_SERVICE_TYPE = re.compile(r"ImageService(\d)")
# Longest canvas label taken as a page number: "f. 12r" is one, a caption is not.
PAGE_NO_MAX = 20


class NotAManifest(ValueError):
    """`code`: `iiif_collection` (a list of manifests), `iiif_not_manifest` or `iiif_empty`."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class Canvas:
    id: str
    label: str
    # Where to get the image, the best first.
    images: tuple[str, ...]
    # Declared width in pixels, to notice a server that sends less; 0 when unknown.
    width: int = 0

    @property
    def page_no(self) -> str | None:
        short = self.label.strip()
        return short if len(short) <= PAGE_NO_MAX and any(ch.isalnum() for ch in short) else None


@dataclass(frozen=True)
class Manifest:
    id: str
    label: str
    rights: str
    attribution: str
    canvases: tuple[Canvas, ...]
    # Canvases without an image (audio, video, 3D, missing pages).
    without_image: int = 0
    # Ordered (label, value) pairs from the manifest's `metadata` array.
    metadata: tuple[tuple[str, str], ...] = ()


def _list(value: Any) -> list:
    return value if isinstance(value, list) else [] if value is None else [value]


def _dict(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _id(obj: Any) -> str:
    if isinstance(obj, str):
        return obj
    value = _dict(obj).get("id") or _dict(obj).get("@id")
    return value if isinstance(value, str) else ""


def _type(obj: Any) -> str:
    value = _dict(obj).get("type") or _dict(obj).get("@type") or ""
    return str(value[0] if isinstance(value, list) and value else value).rsplit(":", 1)[-1]


def text(value: Any) -> str:
    """The first reading of a label: a string, `{"@value"}`, a list, or a language map."""
    if isinstance(value, dict):
        value = value["@value"] if "@value" in value else next((v for v in value.values() if v), "")
        return text(value)
    if isinstance(value, list):
        return next((found for item in value if (found := text(item))), "")
    if value is None:
        return ""
    return " ".join(html.unescape(_TAG.sub(" ", str(value))).split())


def https(url: str) -> str:
    """Old manifests still say http://; the libraries behind them answer on https://."""
    parts = urlsplit(url.strip())
    return urlunsplit(parts._replace(scheme="https")) if parts.scheme == "http" else url.strip()


def manifest_url(pasted: str) -> str:
    """The manifest address in what a person pasted: itself, or a viewer's `?manifest=` link."""
    query = parse_qs(urlsplit(pasted.strip()).query)
    for key in ("manifest", "manifestId", "iiif-content"):
        if (found := query.get(key, [""])[0]).startswith(("http://", "https://")):
            return https(found)
    return https(pasted)


def _service_version(service: dict) -> int:
    """Image API version of a service, 0 when it is something else (authentication, search)."""
    if match := _SERVICE_TYPE.fullmatch(_type(service)):
        return int(match.group(1))
    declared = " ".join(
        str(v) for key in ("@context", "profile", "protocol") for v in _list(service.get(key))
    )
    if match := _IMAGE_API.search(declared):
        return int(match.group(1) or match.group(2))
    # Version 1 manifests name the compliance document of the API's first home.
    return 1 if "iiif/image-api" in declared else 0


def _images(resource: dict) -> tuple[tuple[str, ...], int]:
    """The addresses of a resource's image and its declared width."""
    urls: list[str] = []
    width = _int(resource.get("width"))
    services = [(v, s) for s in _list(resource.get("service")) if (v := _service_version(_dict(s)))]
    # Of two versions of the same service, the newer.
    for version, service in sorted(services, key=lambda item: -item[0]):
        base = https(_id(service)).rstrip("/")
        if not base.startswith("https://"):
            continue
        width = max(width, _int(service.get("width")))
        if version >= 3:
            urls.append(f"{base}/full/max/0/default.jpg")
        elif version == 2:
            # `full` is the size every version 2 server knows; one that caps its images wants `max`.
            urls += [f"{base}/full/full/0/default.jpg", f"{base}/full/max/0/default.jpg"]
        else:
            urls.append(f"{base}/full/full/0/native.jpg")
    direct = https(_id(resource))
    if direct.startswith("https://"):
        urls.append(direct)
    return tuple(dict.fromkeys(urls)), width


def _rights(value: Any) -> str:
    """The address of a licence, also out of the HTML link some libraries write instead."""
    found = re.search(r"https?://[^\s\"'<>]+", _id(value))
    return found.group(0) if found else ""


def _int(value: Any) -> int:
    try:
        return max(0, int(value))
    except (TypeError, ValueError):
        return 0


def _first_image(candidates: list) -> dict | None:
    """The image to take: the default one of a choice (natural light before X-ray)."""
    for item in candidates:
        item = _dict(item)
        if _type(item) == "Choice":
            options = [item["default"]] if item.get("default") else _list(item.get("items"))
            if found := _first_image(options):
                return found
        elif _type(item) == "SpecificResource":
            if found := _first_image(_list(item.get("source") or item.get("full"))):
                return found
        elif _type(item) == "Image" or (not _type(item) and _id(item)):
            return item
    return None


def _painted(canvas: dict) -> list:
    if "images" in canvas:
        return [r for a in _list(canvas["images"]) for r in _list(_dict(a).get("resource"))]
    return [
        body
        for page in _list(canvas.get("items"))
        for annotation in _list(_dict(page).get("items"))
        for body in _list(_dict(annotation).get("body"))
    ]


def _metadata_value(value: Any) -> str:
    """Plain text of a metadata value: string, list of values, `{"@value"}`, or language map."""
    if isinstance(value, dict):
        if "@value" in value:
            return text(value["@value"])
        first = next((v for v in value.values() if v), "")
        return _metadata_value(first)
    if isinstance(value, list):
        if any(isinstance(item, dict) and "@language" in item for item in value):
            return text(value)
        parts = [found for item in value if (found := _metadata_value(item))]
        return "; ".join(dict.fromkeys(parts))
    return text(value)


def _metadata_pairs(raw: Any) -> tuple[tuple[str, str], ...]:
    """Ordered `(label, value)` pairs from an IIIF v2 or v3 `metadata` array."""
    pairs: list[tuple[str, str]] = []
    for entry in _list(raw):
        item = _dict(entry)
        label = text(item.get("label"))
        value = _metadata_value(item.get("value"))
        if label and value:
            pairs.append((label, value))
    return tuple(pairs)


def parse(data: Any, url: str) -> Manifest:
    """The pages of a manifest. Raises `NotAManifest`."""
    data = _dict(data)
    if _type(data) == "Collection":
        raise NotAManifest("iiif_collection")
    if _type(data) != "Manifest":
        raise NotAManifest("iiif_not_manifest")
    raw = _list(data.get("items"))
    if not raw:
        # Version 2: the first sequence is the one given in full.
        raw = _list(_dict(next(iter(_list(data.get("sequences"))), None)).get("canvases"))
    canvases = []
    for canvas in map(_dict, raw):
        image = _first_image(_painted(canvas))
        urls, width = _images(image) if image else ((), 0)
        if urls and _id(canvas):
            canvases.append(Canvas(_id(canvas), text(canvas.get("label")), urls, width))
    if not canvases:
        raise NotAManifest("iiif_empty")
    rights = next(
        (r for r in map(_rights, _list(data.get("rights") or data.get("license"))) if r), ""
    )
    statement = data.get("attribution") or _dict(data.get("requiredStatement")).get("value")
    return Manifest(
        _id(data) or url,
        text(data.get("label")),
        rights,
        text(statement),
        tuple(canvases),
        without_image=len(raw) - len(canvases),
        metadata=_metadata_pairs(data.get("metadata")),
    )
