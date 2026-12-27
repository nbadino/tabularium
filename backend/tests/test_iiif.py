"""Import from a IIIF manifest: reading versions 2 and 3, downloading, coming back for the rest."""

from __future__ import annotations

import io
import json
import threading
import time

import httpx
import pytest
from app import db
from app.db import connect
from app.domain import iiif
from app.main import app
from app.services import iiif_import
from fastapi import HTTPException
from fastapi.testclient import TestClient
from PIL import Image

LIB = "https://library.example.org"
MANIFEST = f"{LIB}/book/manifest.json"


def _v2(n=3, **more) -> dict:
    """Shaped like the manifests of e-codices, Wellcome and the National Library of Wales."""
    return {
        "@context": "http://iiif.io/api/presentation/2/context.json",
        "@id": MANIFEST,
        "@type": "sc:Manifest",
        "label": "Shipping list 1912",
        "license": "https://creativecommons.org/publicdomain/mark/1.0/",
        "attribution": "<b>Library</b> of Example",
        "sequences": [
            {
                "canvases": [
                    {
                        "@id": f"{LIB}/canvas/{i}",
                        "@type": "sc:Canvas",
                        "label": f"p. {i}",
                        "width": 400,
                        "height": 300,
                        "images": [
                            {
                                "@type": "oa:Annotation",
                                "resource": {
                                    "@id": f"http://library.example.org/img/{i}/full/!80,80/0/default.jpg",
                                    "@type": "dctypes:Image",
                                    "service": {
                                        "@context": "http://iiif.io/api/image/2/context.json",
                                        "width": 400,
                                        "@id": f"http://library.example.org/img/{i}",
                                        "profile": "http://iiif.io/api/image/2/level1.json",
                                    },
                                },
                            }
                        ],
                    }
                    for i in range(1, n + 1)
                ]
            }
        ],
        **more,
    }


def _v3_canvas(body) -> dict:
    return {
        "id": "c1",
        "type": "Canvas",
        "label": {"none": ["f. 1r"]},
        "items": [{"type": "AnnotationPage", "items": [{"type": "Annotation", "body": body}]}],
    }


def _v3(*canvases, **more) -> dict:
    return {
        "@context": "http://iiif.io/api/presentation/3/context.json",
        "id": "m",
        "type": "Manifest",
        "label": {"fr": ["Registre"]},
        "items": list(canvases),
        **more,
    }


def _jpeg(i: int, width=400) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", (width, 300), (i * 7 % 256, i * 31 % 256, 90)).save(out, "JPEG")
    return out.getvalue()


# --- reading ---------------------------------------------------------------------------
def test_version_2_asks_the_service_for_the_full_image_not_the_viewers_copy():
    found = iiif.parse(_v2(1), MANIFEST)
    assert (found.label, found.attribution) == ("Shipping list 1912", "Library of Example")
    assert found.rights.endswith("/mark/1.0/")
    canvas = found.canvases[0]
    assert canvas.images == (
        f"{LIB}/img/1/full/full/0/default.jpg",
        f"{LIB}/img/1/full/max/0/default.jpg",
        f"{LIB}/img/1/full/!80,80/0/default.jpg",
    )
    assert (canvas.page_no, canvas.width) == ("p. 1", 400)


def test_version_3_choice_newer_service_and_language_maps():
    image = {
        "id": f"{LIB}/a.jpg",
        "type": "Image",
        "service": [
            {"@id": f"{LIB}/v2/a", "@type": "ImageService2", "profile": "level2"},
            {"id": f"{LIB}/v3/a", "type": "ImageService3", "profile": "level2"},
            {
                "id": f"{LIB}/login",
                "type": "AuthCookieService1",
                "profile": "http://iiif.io/api/auth/1/login",
            },
        ],
    }
    xray = {"id": f"{LIB}/x.jpg", "type": "Image"}
    found = iiif.parse(
        _v3(
            _v3_canvas({"type": "Choice", "items": [image, xray]}),
            requiredStatement={"label": {"en": ["Attribution"]}, "value": {"en": ["Example"]}},
            rights="http://creativecommons.org/licenses/by/4.0/",
        ),
        MANIFEST,
    )
    assert found.label == "Registre" and found.attribution == "Example"
    assert found.canvases[0].images[0] == f"{LIB}/v3/a/full/max/0/default.jpg"
    assert found.canvases[0].images[-1] == f"{LIB}/a.jpg"
    assert not any("login" in url for url in found.canvases[0].images)


def test_version_1_service_uses_its_own_quality_name():
    data = _v2(1)
    data["sequences"][0]["canvases"][0]["images"][0]["resource"]["service"] = {
        "@id": f"{LIB}/old/1",
        "profile": "http://library.stanford.edu/iiif/image-api/1.1/compliance.html#level1",
    }
    assert iiif.parse(data, MANIFEST).canvases[0].images[0] == f"{LIB}/old/1/full/full/0/native.jpg"


def test_a_rights_statement_written_as_html_gives_its_address():
    data = _v2(1, license='<a href="http://creativecommons.org/about/pdm">Public domain</a>')
    assert iiif.parse(data, MANIFEST).rights == "http://creativecommons.org/about/pdm"


@pytest.mark.parametrize(
    "data, code",
    [
        ({"type": "Collection", "items": []}, "iiif_collection"),
        ({"@type": "sc:Collection"}, "iiif_collection"),
        ({"hello": 1}, "iiif_not_manifest"),
        ([], "iiif_not_manifest"),
        (_v3(_v3_canvas({"type": "Sound", "id": f"{LIB}/a.mp3"})), "iiif_empty"),
    ],
)
def test_what_is_not_a_manifest_with_images_says_so(data, code):
    with pytest.raises(iiif.NotAManifest) as failed:
        iiif.parse(data, MANIFEST)
    assert failed.value.code == code


def test_a_viewer_link_gives_its_manifest():
    assert (
        iiif.manifest_url("https://viewer.example.org/#?x=1") == "https://viewer.example.org/#?x=1"
    )
    assert (
        iiif.manifest_url(
            "https://viewer.example.org/?manifest=http%3A%2F%2Flibrary.example.org%2Fm"
        )
        == f"{LIB}/m"
    )


# --- importing -------------------------------------------------------------------------
class Library:
    """A fake library server."""

    def __init__(self):
        self.manifest: dict = _v2()
        self.asked: list[str] = []
        self.override = {}

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        self.asked.append(path)
        if path in self.override:
            answer = self.override[path]
            return answer.pop(0) if isinstance(answer, list) else answer
        if path.endswith("manifest.json"):
            return httpx.Response(200, content=json.dumps(self.manifest))
        if path.startswith("/img/"):
            i = int(path.split("/")[2])
            return httpx.Response(200, content=_jpeg(i), headers={"content-type": "image/jpeg"})
        return httpx.Response(404)


@pytest.fixture
def library(monkeypatch):
    server = Library()
    monkeypatch.setattr(
        iiif_import, "_client", lambda: httpx.Client(transport=httpx.MockTransport(server))
    )
    monkeypatch.setattr(iiif_import, "validate_endpoint", lambda url, allow_local: url)
    monkeypatch.setattr(iiif_import, "RETRY_DELAYS", (0.0, 0.0))
    return server


@pytest.fixture
def project():
    db.init_db()
    with connect() as conn:
        return conn.execute("INSERT INTO projects(name, root_dir) VALUES ('I', '/i')").lastrowid


def _run(project, **options):
    return iiif_import.run_import(
        project, iiif_import.read_manifest(MANIFEST), lang="en", **options
    )


def _pages(project):
    with connect() as conn:
        return [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM pages WHERE project_id=? ORDER BY rel_path", (project,)
            )
        ]


def test_the_pages_arrive_in_order_with_their_origin(library, project):
    report = _run(project, collection_name="1912")
    assert (report["registered"], report["failed"], report["errors"]) == (3, 0, [])
    pages = _pages(project)
    assert [p["rel_path"] for p in pages] == [f"Shipping_list_1912/{i:05d}.jpg" for i in (1, 2, 3)]
    assert [p["page_no"] for p in pages] == ["p. 1", "p. 2", "p. 3"]
    assert (pages[0]["width"], pages[0]["height"]) == (400, 300)
    origin = json.loads(pages[0]["meta_json"])["iiif"]
    assert origin["manifest"] == MANIFEST and origin["canvas"] == f"{LIB}/canvas/1"
    assert (
        origin["rights"].startswith("https://creativecommons.org")
        and origin["attribution"] == "Library of Example"
    )
    assert all(p["collection_id"] for p in pages)


def test_importing_again_downloads_only_what_is_missing(library, project):
    _run(project, first=1, last=2)
    library.asked.clear()
    report = _run(project)
    assert (report["registered"], report["already_present"]) == (1, 2)
    assert [p for p in library.asked if p.startswith("/img/")] == ["/img/3/full/full/0/default.jpg"]


def test_a_busy_server_is_asked_again_and_a_refusal_falls_back_and_is_reported(library, project):
    ok = httpx.Response(200, content=_jpeg(1), headers={"content-type": "image/jpeg"})
    library.override = {
        "/img/1/full/full/0/default.jpg": [httpx.Response(503, headers={"retry-after": "0"}), ok],
        "/img/2/full/full/0/default.jpg": httpx.Response(400),
        "/img/2/full/max/0/default.jpg": httpx.Response(
            200, content=_jpeg(2, width=200), headers={"content-type": "image/jpeg"}
        ),
        **{
            f"/img/3/full/{size}/0/default.jpg": httpx.Response(403)
            for size in ("full", "max", "!80,80")
        },
    }
    report = _run(project)
    assert (report["registered"], report["failed"], report["reduced"]) == (2, 1, 1)
    assert report["errors"] == ["page 3: library.example.org answered 403"]


def test_an_error_page_served_as_an_image_is_not_kept(library, project):
    library.override = {
        f"/img/2/full/{size}/0/default.jpg": httpx.Response(200, content=b"<html>")
        for size in ("full",)
    }
    report = _run(project)
    assert (report["registered"], report["failed"]) == (2, 1)
    assert not list(iiif_import.config.DATA_DIR.joinpath(str(project)).rglob("00002*"))


def test_a_library_that_refuses_everything_is_left_alone(library, project):
    library.manifest = _v2(40)
    library.override = {
        f"/img/{i}/full/{s}/0/default.jpg": httpx.Response(403)
        for i in range(1, 41)
        for s in ("full", "max", "!80,80")
    }
    report = _run(project)
    assert report["registered"] == 0 and report["failed"] == iiif_import.GIVE_UP_AFTER
    assert "403" in report["stopped"]
    folder = iiif_import.config.DATA_DIR / str(project) / "uploads"
    assert not folder.exists() or not any(folder.iterdir())


def test_cancelling_keeps_the_pages_already_imported(library, project):
    cancel = threading.Event()
    report = _run(
        project, cancel=cancel, on_progress=lambda done, _total: done == 1 and cancel.set()
    )
    assert report["cancelled"] and report["registered"] == len(_pages(project)) == 2


def test_an_oversized_answer_is_cut(library, project, monkeypatch):
    monkeypatch.setattr(iiif_import, "MANIFEST_MAX_BYTES", 100)
    with pytest.raises(HTTPException) as failed:
        iiif_import.read_manifest(MANIFEST, "en")
    assert failed.value.status_code == 400


@pytest.mark.parametrize(
    "target",
    [
        "https://127.0.0.1/m.json",
        "https://169.254.169.254/latest/meta-data",
        "https://10.0.0.7/m.json",
        "ftp://x.org/m",
    ],
)
def test_private_addresses_are_never_fetched(project, monkeypatch, target):
    def refuse(_request):
        raise AssertionError("the request was sent")

    monkeypatch.setattr(
        iiif_import, "_client", lambda: httpx.Client(transport=httpx.MockTransport(refuse))
    )
    with pytest.raises(HTTPException):
        iiif_import.read_manifest(target, "en")


def test_a_redirect_to_a_private_address_is_not_followed(project, monkeypatch):
    sent = []

    def answer(request):
        sent.append(str(request.url))
        return httpx.Response(302, headers={"location": "https://10.0.0.7/secret"})

    monkeypatch.setattr(
        iiif_import, "_client", lambda: httpx.Client(transport=httpx.MockTransport(answer))
    )
    with pytest.raises(HTTPException):
        iiif_import.read_manifest("https://1.1.1.1/m.json", "en")
    assert sent == ["https://1.1.1.1/m.json"]


def test_the_routes(library, project):
    with TestClient(app) as client:
        base = f"/api/projects/{project}/iiif"
        plan = client.post(f"{base}/inspect", json={"url": MANIFEST}).json()
        assert (plan["pages"], plan["already_present"], plan["label"]) == (
            3,
            0,
            "Shipping list 1912",
        )
        assert (
            client.post(f"{base}/import", json={"url": MANIFEST, "first": 2, "last": 9}).status_code
            == 422
        )
        assert (
            client.post(
                f"{base}/import", json={"url": MANIFEST, "collection_id": 999999}
            ).status_code
            == 404
        )
        job = client.post(f"{base}/import", json={"url": MANIFEST, "last": 2}).json()["job_id"]
        for _ in range(100):
            state = client.get(f"{base}/jobs/{job}").json()
            if state["status"] != "running":
                break
            time.sleep(0.05)
        assert state["status"] == "done" and state["report"]["registered"] == 2, state
        assert client.get(f"/api/projects/{project + 1}/iiif/jobs/{job}").status_code == 404

        listed = client.get(f"{base}/jobs")
        assert listed.status_code == 200
        items = listed.json()["items"]
        assert len(items) == 1
        assert items[0]["id"] == job
        assert items[0]["label"] == "Shipping list 1912"
        assert items[0]["status"] == "done"
        assert items[0]["report"]["registered"] == 2
        assert items[0]["error"] is None
        assert client.get(f"/api/projects/{project + 999}/iiif/jobs").status_code == 404
