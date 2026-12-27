"""Tests of the project classes: origin, classes known per model, validation."""

from __future__ import annotations

from pathlib import Path

import pytest
from app.main import app
from app.services import dataset_builder, labeling
from fastapi.testclient import TestClient
from PIL import Image


def _project(tmp_path: Path) -> int:
    archive = tmp_path / "archive"
    archive.mkdir(parents=True)
    Image.new("RGB", (1200, 1600), (200, 200, 200)).save(archive / "p01.png")
    with TestClient(app) as client:
        pid = client.post("/api/projects", json={"name": "L", "archive_dir": str(archive)}).json()[
            "id"
        ]
        client.post(f"/api/projects/{pid}/scan")
    return pid


def test_labels_have_origin_and_known_models(tmp_path: Path):
    with TestClient(app) as client:
        pid = _project(tmp_path / "labels")
        body = client.get(f"/api/projects/{pid}/labels").json()
        by_name = {item["name"]: item for item in body["labels"]}

        # `Title` is public: the base model knows it, so it has known models.
        assert by_name["Title"]["origin"] == "public"
        assert by_name["Title"]["known_models"]
        # `Issue-date` is custom: no general model emits it; the Lloyd's reader, built
        # for this genre, does.
        assert by_name["Issue-date"]["origin"] == "custom"
        assert by_name["Issue-date"]["known_models"] == ["indra-lloyds"]
        # The issue's number is custom but some models emit it natively (page_number / number →
        # Issue-number).
        assert by_name["Issue-number"]["origin"] == "custom"
        assert by_name["Issue-number"]["known_models"]


def test_project_labels_add_and_remove(tmp_path: Path):
    with TestClient(app) as client:
        pid = _project(tmp_path / "custom")
        custom = {
            "name": "Vessel-name",
            "color": "#3a5f7d",
            "short": "VSL",
            "prompt_kind": "text",
            "prompt": "Please output the text content from the image.",
        }
        out = client.put(f"/api/projects/{pid}/labels", json={"labels": [custom]}).json()
        names = {item["name"]: item for item in out["labels"]}
        assert "Vessel-name" in names
        assert names["Vessel-name"]["origin"] == "custom"

        # The class stays in the project: a later GET finds it again.
        again = client.get(f"/api/projects/{pid}/labels").json()
        assert "Vessel-name" in {item["name"] for item in again["labels"]}

        # Removing the custom ones does not touch the defaults.
        cleared = client.put(f"/api/projects/{pid}/labels", json={"labels": []}).json()
        cleared_names = {item["name"] for item in cleared["labels"]}
        assert "Vessel-name" not in cleared_names
        assert "Title" in cleared_names


def test_project_labels_validation(tmp_path: Path):
    with TestClient(app) as client:
        pid = _project(tmp_path / "invalid")

        def put(label: dict, lang: str | None = None):
            headers = {"Accept-Language": lang} if lang else {}
            return client.put(
                f"/api/projects/{pid}/labels", json={"labels": [label]}, headers=headers
            )

        base = {
            "name": "Ok",
            "color": "#3a5f7d",
            "short": "OK",
            "prompt_kind": "text",
            "prompt": "text",
        }

        # Name that collides with a default class: additive → refused.
        assert put({**base, "name": "Title"}).status_code == 400
        # Invalid colour.
        assert put({**base, "color": "rosso"}).status_code == 400
        # Unknown type.
        assert put({**base, "prompt_kind": "magic"}).status_code == 400
        # Text type without a prompt.
        assert put({**base, "prompt": ""}).status_code == 400

        # Messaggio localizzato: l'inglese arriva tradotto.
        res = put({**base, "color": "rosso"}, lang="en")
        assert "colour" in res.json()["detail"]


def test_create_single_custom_label(tmp_path: Path):
    with TestClient(app) as client:
        pid = _project(tmp_path / "create")
        label = {
            "name": "Vessel-name",
            "color": "#3a5f7d",
            "short": "VSL",
            "prompt_kind": "text",
            "prompt": "text",
            "aliases": ["ship_name"],
        }
        out = client.post(f"/api/projects/{pid}/labels", json=label)
        assert out.status_code == 200, out.text
        names = {item["name"]: item for item in out.json()["labels"]}
        assert names["Vessel-name"]["aliases"] == ["ship_name"]

        # A second class does not rewrite the first (POST ≠ replace).
        other = {**label, "name": "Port-of-call", "short": "PRT", "aliases": []}
        assert client.post(f"/api/projects/{pid}/labels", json=other).status_code == 200
        after = {
            item["name"] for item in client.get(f"/api/projects/{pid}/labels").json()["labels"]
        }
        assert {"Vessel-name", "Port-of-call"} <= after

        # Duplicate → 409, not silent.
        dup = client.post(
            f"/api/projects/{pid}/labels",
            json=label,
            headers={"Accept-Language": "en"},
        )
        assert dup.status_code == 409
        assert "duplicate" in dup.json()["detail"].lower()

        # Default name → 400 (the defaults are not redefined).
        assert (
            client.post(f"/api/projects/{pid}/labels", json={**label, "name": "Title"}).status_code
            == 400
        )


def test_project_labels_aliases_roundtrip_and_validation(tmp_path: Path):
    with TestClient(app) as client:
        pid = _project(tmp_path / "aliases")
        payload = {
            "name": "Vessel-name",
            "color": "#3a5f7d",
            "short": "VSL",
            "prompt_kind": "text",
            "prompt": "text",
            "aliases": ["ship_name", "vessel"],
        }
        out = client.put(f"/api/projects/{pid}/labels", json={"labels": [payload]}).json()
        entry = next(item for item in out["labels"] if item["name"] == "Vessel-name")
        assert entry["aliases"] == ["ship_name", "vessel"]

        # A synonym with characters that are not allowed is refused, with a translated message.
        bad = {**payload, "aliases": ["bad/alias"]}
        res = client.put(
            f"/api/projects/{pid}/labels",
            json={"labels": [bad]},
            headers={"Accept-Language": "en"},
        )
        assert res.status_code == 400
        assert "alias" in res.json()["detail"].lower()


def test_default_labels_expose_native_aliases(tmp_path: Path):
    with TestClient(app) as client:
        pid = _project(tmp_path / "default-aliases")
        body = client.get(f"/api/projects/{pid}/labels").json()
        by_name = {item["name"]: item for item in body["labels"]}
        # The issue's date accepts the native synonym `document_date`.
        assert "document_date" in by_name["Issue-date"]["aliases"]
        assert "grid" in by_name["Table"]["aliases"]


def test_project_label_info_reads_settings(tmp_path: Path):
    with TestClient(app) as client:
        pid = _project(tmp_path / "builder")
        client.put(
            f"/api/projects/{pid}/labels",
            json={
                "labels": [
                    {
                        "name": "Vessel-name",
                        "color": "#3a5f7d",
                        "short": "VSL",
                        "prompt_kind": "text",
                        "prompt": "Please output the text content from the image.",
                    }
                ]
            },
        )
    info = dataset_builder._project_label_info(pid)
    assert "Vessel-name" in info
    assert info["Vessel-name"].prompt_kind == "text"
    # The defaults stay present together with the custom ones.
    assert "Title" in info


def test_known_models_are_model_relative():
    # `Title` is known to many; a custom class is known to none.
    assert labeling.label_origin("Title") == "public"
    assert labeling.label_origin("Vessel-name") == "custom"


def test_a_label_saved_during_another_settings_save_is_not_lost(tmp_path):
    """Every writer replaces the whole settings JSON: a label POST that read the
    settings before another save finished used to erase that save, or be erased."""
    import threading

    from app.adapters import projects as projectstore

    archive = tmp_path / "a"
    archive.mkdir()
    with TestClient(app) as client:
        pid = client.post("/api/projects", json={"name": "L", "archive_dir": str(archive)}).json()[
            "id"
        ]
        result: dict = {}
        with projectstore.editing_settings(pid) as settings:
            worker = threading.Thread(
                target=lambda: result.update(
                    r=client.post(
                        f"/api/projects/{pid}/labels",
                        json={
                            "name": "Ship",
                            "color": "#336699",
                            "short": "SH",
                            "prompt_kind": "text",
                            "prompt": "Read it.",
                        },
                    )
                )
            )
            worker.start()
            worker.join(0.5)
            assert worker.is_alive(), "the label POST must wait for the save in progress"
            settings["table_hint"] = "Port | Ship"
        worker.join(10)
        assert result["r"].status_code == 200, result["r"].text
        saved = projectstore.settings_json(pid)
    assert saved["table_hint"] == "Port | Ship"
    assert [label["name"] for label in saved["labels"]] == ["Ship"]


@pytest.mark.parametrize(
    "names, code",
    [
        (["text"], "label_name_conflict"),
        (["Text_"], "label_name_conflict"),
        (["Ship Name", "ship_name"], "label_name_duplicate"),
    ],
)
def test_custom_labels_are_compared_as_the_bridge_compares_them(names, code):
    """The bridge looks labels up by normalised name: "text" would take over the
    model's "Text" output, and "Ship Name"/"ship_name" would be one class."""
    from app.schemas import LabelDef
    from app.services import labeling

    items = [
        LabelDef(name=n, color="#336699", short="X", prompt_kind="text", prompt="Read it.")
        for n in names
    ]
    with pytest.raises(labeling.LabelValidationError) as caught:
        labeling.validate_labels(items)
    assert caught.value.code == code
