"""Pages imported from a library's IIIF manifest.

`domain/iiif.py` reads the manifest; here it is fetched and its images are downloaded, one at a
time (a library's server is shared) and each registered as soon as it arrives. Every page keeps
where it comes from in `meta_json.iiif`: manifest, canvas, image, rights, attribution. That is
what makes a second import of the same manifest fetch only the pages still missing.
"""

from __future__ import annotations

import json
import re
import shutil
import threading
import uuid
from contextlib import nullcontext
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlsplit

import httpx
import requests
from fastapi import HTTPException

from .. import config
from ..adapters import collections as collectionstore
from ..adapters import pages as pagestore
from ..db import connect
from ..domain import iiif
from ..errors import AppError
from . import bibliographic_metadata, content_identity
from . import images as imgmod
from . import scan as scanmod
from .i18n import msg
from .url_security import safe_request, validate_endpoint

MANIFEST_MAX_BYTES = 64 << 20
IMAGE_MAX_BYTES = 256 << 20
MAX_REDIRECTS = 5
# Pauses before asking again a server that is busy; `Retry-After` wins, within reason.
RETRY_DELAYS = (2.0, 10.0, 30.0)
RETRY_AFTER_MAX = 120.0
BUSY = {429, 502, 503, 504}
# Failures in a row after which the library is taken to refuse the rest too.
GIVE_UP_AFTER = 8
REPORTED_ERRORS = 200
_EXTENSIONS = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/tiff": ".tif",
    "image/bmp": ".bmp",
}


class FetchError(Exception):
    """`code` and `params` name the message; `retry` (a status) and `retry_after` decide whether to ask again."""

    def __init__(self, code: str, *, retry: int = 0, retry_after: str | None = None, **params: Any):
        super().__init__(code)
        self.code, self.params = code, params
        self.retry, self.retry_after = retry, retry_after


_TIMEOUT = (20.0, 60.0)


def _client() -> Any:
    """Context manager for an HTTP client; tests may override this with a MockTransport client."""
    return nullcontext(None)


def _open_hop(client: httpx.Client | None, url: str, host: str, accept: str):
    if client is not None:
        try:
            validate_endpoint(url, allow_local=False)
        except HTTPException as exc:
            raise FetchError("iiif_unreachable", host=host) from exc
        return client.stream("GET", url, headers={"Accept": accept})
    try:
        return safe_request(
            "GET",
            url,
            allow_local=False,
            reject_redirects=False,
            stream=True,
            timeout=_TIMEOUT,
            headers={
                "User-Agent": f"Tabularium/{config.VERSION}",
                "Accept": accept,
            },
        )
    except HTTPException as exc:
        raise FetchError("iiif_unreachable", host=host) from exc


def _fetch(client: httpx.Client | None, url: str, target: Path, limit: int, accept: str) -> str:
    """Download `url` into `target`; returns its media type.

    The address comes from a user or from a remote file, so every hop is checked: https only,
    and never a private network, with the connection pinned to the validated IP address.
    """
    for _ in range(MAX_REDIRECTS + 1):
        host = urlsplit(url).hostname or url
        try:
            with _open_hop(client, url, host, accept) as response:
                if response.is_redirect:
                    location = response.headers.get("location")
                    if not location:
                        raise FetchError("iiif_unreachable", host=host)
                    url = iiif.https(urljoin(url, location))
                    continue
                if response.status_code != 200:
                    raise FetchError(
                        "iiif_http",
                        host=host,
                        status=response.status_code,
                        retry=response.status_code,
                        retry_after=response.headers.get("retry-after"),
                    )
                chunks = (
                    response.iter_bytes(1 << 16)
                    if client is not None
                    else response.iter_content(1 << 16)
                )
                size = 0
                with target.open("wb") as out:
                    for chunk in chunks:
                        size += len(chunk)
                        if size > limit:
                            raise FetchError("iiif_too_large", host=host, mb=limit >> 20)
                        out.write(chunk)
                return response.headers.get("content-type", "").split(";")[0].strip().lower()
        except (httpx.HTTPError, httpx.InvalidURL, requests.RequestException) as exc:
            raise FetchError("iiif_unreachable", host=host, retry=503) from exc
    raise FetchError("iiif_unreachable", host=host)


def _fetch_patiently(client, url, target, limit, accept, cancel: threading.Event) -> str:
    for delay in (*RETRY_DELAYS, None):
        try:
            return _fetch(client, url, target, limit, accept)
        except FetchError as exc:
            if delay is None or exc.retry not in BUSY or cancel.is_set():
                raise
            asked = exc.retry_after or ""
            cancel.wait(min(float(asked), RETRY_AFTER_MAX) if asked.isdigit() else delay)
    raise AssertionError("unreachable")


def read_manifest(url: str) -> iiif.Manifest:
    """The manifest at the address a person pasted; a 400 says what is wrong with it."""
    url = iiif.manifest_url(url)
    config.DATA_DIR.mkdir(parents=True, exist_ok=True)
    target = config.DATA_DIR / f".iiif-{uuid.uuid4().hex}.json"
    try:
        with _client() as client:
            _fetch(
                client,
                url,
                target,
                MANIFEST_MAX_BYTES,
                "application/ld+json, application/json;q=0.9, */*;q=0.1",
            )
        return iiif.parse(json.loads(target.read_bytes()), url)
    except FetchError as exc:
        raise AppError(400, exc.code, params=exc.params) from exc
    except iiif.NotAManifest as exc:
        raise AppError(400, exc.code) from exc
    except (ValueError, RecursionError) as exc:
        raise AppError(400, "iiif_not_manifest") from exc
    finally:
        target.unlink(missing_ok=True)


def inspect(project_id: int, url: str) -> dict[str, Any]:
    """What the manifest holds, before anything is downloaded."""
    manifest = read_manifest(url)
    present = pagestore.iiif_canvases(project_id)
    return {
        "url": iiif.manifest_url(url),
        "label": manifest.label,
        "rights": manifest.rights,
        "attribution": manifest.attribution,
        "pages": len(manifest.canvases),
        "without_image": manifest.without_image,
        "already_present": sum(canvas.id in present for canvas in manifest.canvases),
    }


def _folder_name(label: str) -> str:
    return re.sub(r"[^\w.-]+", "_", label).strip("._")[:60] or "iiif"


def _download(client, canvas: iiif.Canvas, folder: Path, stem: str, cancel) -> tuple[Path, str]:
    """The first address that gives a readable picture; its file and that address."""
    failure: FetchError | None = None
    partial = folder / f"{stem}.part"
    try:
        for url in canvas.images:
            try:
                kind = _fetch_patiently(
                    client, url, partial, IMAGE_MAX_BYTES, "image/jpeg, image/*;q=0.9", cancel
                )
            except FetchError as exc:
                # The first refusal is the telling one: it is about the full-size image.
                failure = failure or exc
                if cancel.is_set():
                    break
                continue
            suffix = _EXTENSIONS.get(kind) or Path(urlsplit(url).path).suffix.lower()
            if suffix not in imgmod.SUPPORTED_IMAGE_EXTS:
                suffix = ".jpg"
            target = folder / f"{stem}{suffix}"
            partial.replace(target)
            return target, url
    finally:
        partial.unlink(missing_ok=True)
    raise failure or FetchError("iiif_unreachable", host="")


def run_import(
    project_id: int,
    manifest: iiif.Manifest,
    *,
    first: int = 1,
    last: int | None = None,
    collection_id: int | None = None,
    collection_name: str | None = None,
    lang: str | None = None,
    cancel: threading.Event | None = None,
    on_progress=None,
) -> dict[str, Any]:
    """Download and register pages `first`…`last` (from 1) of the manifest."""
    bibliographic_metadata.merge_from_iiif(project_id, manifest)
    cancel = cancel or threading.Event()
    chosen = list(enumerate(manifest.canvases, 1))[first - 1 : last]
    present = pagestore.iiif_canvases(project_id)
    wanted = [(n, canvas) for n, canvas in chosen if canvas.id not in present]
    session = config.DATA_DIR / str(project_id) / "uploads" / uuid.uuid4().hex
    folder = session / _folder_name(manifest.label)
    folder.mkdir(parents=True)
    report = scanmod.ScanReport(found_files=len(chosen))
    failed = reduced = in_a_row = 0
    stopped = None
    with connect() as conn:
        if collection_name:
            collection_id = collectionstore.ensure(conn, project_id, collection_name)[0]
            conn.commit()
        contents = content_identity.ProjectIndex(conn, project_id)
        conn.commit()
        with _client() as client:
            for done, (n, canvas) in enumerate(wanted):
                if cancel.is_set():
                    break
                if on_progress is not None:
                    on_progress(done, len(wanted))
                try:
                    path, url = _download(client, canvas, folder, f"{n:05d}", cancel)
                except FetchError as exc:
                    if cancel.is_set():
                        break
                    reason = msg(exc.code, lang, **exc.params)
                    report.errors.append(msg("iiif_page_failed", lang, n=n, reason=reason))
                    failed, in_a_row = failed + 1, in_a_row + 1
                    if in_a_row >= GIVE_UP_AFTER:
                        stopped = msg("iiif_gave_up", lang, n=in_a_row, reason=reason)
                        break
                    continue
                in_a_row = 0
                before, errors = report.registered, len(report.errors)
                scanmod.register_candidate(
                    conn,
                    project_id,
                    scanmod.Candidate(path, "image"),
                    session,
                    report,
                    lang=lang or "en",
                    collection_id=collection_id,
                    index=contents,
                    on_duplicate=lambda p: p.unlink(missing_ok=True),
                    page_no=canvas.page_no,
                    extra_meta={
                        "iiif": {
                            "manifest": manifest.id,
                            "canvas": canvas.id,
                            "image": url,
                            "label": canvas.label,
                            "rights": manifest.rights,
                            "attribution": manifest.attribution,
                        }
                    },
                )
                conn.commit()
                if report.registered > before:
                    reduced += canvas.width > 0 and imgmod.image_size(path)[0] < 0.9 * canvas.width
                elif len(report.errors) > errors:
                    # Not a picture after all (an error page served as 200): keep no copy.
                    failed += 1
                    path.unlink(missing_ok=True)
        if on_progress is not None and not cancel.is_set() and not stopped:
            on_progress(len(wanted), len(wanted))
    if not any(folder.iterdir()):
        shutil.rmtree(session)
    return {
        "registered": report.registered,
        "duplicates": report.duplicates,
        "already_present": len(chosen) - len(wanted),
        "failed": failed,
        # Pages the library sent smaller than it declares: worth knowing before recognising them.
        "reduced": reduced,
        "cancelled": cancel.is_set(),
        "stopped": stopped,
        "errors": report.errors[:REPORTED_ERRORS],
    }
