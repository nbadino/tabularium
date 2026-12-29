"""Tests for local model archive import, security validation, and streaming export."""

from __future__ import annotations

import io
import json
import shutil
import stat
import tarfile
import zipfile
from pathlib import Path

import pytest
from app import config, db
from app.main import app
from app.services import custom_models, model_archive, model_registry
from fastapi.testclient import TestClient


@pytest.fixture
def isolated_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Isolate DB_PATH, DATA_DIR, and MODELS_DIR so tests never pollute shared state."""
    root = tmp_path / "tabularium"
    data_dir = root / "projects"
    models_dir = root / "models"
    db_path = root / "tabularium.db"
    data_dir.mkdir(parents=True, exist_ok=True)
    models_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(config, "ROOT_DIR", root)
    monkeypatch.setattr(config, "DATA_DIR", data_dir)
    monkeypatch.setattr(config, "MODELS_DIR", models_dir)
    monkeypatch.setattr(config, "DB_PATH", db_path)
    db.init_db()
    return {"root": root, "data_dir": data_dir, "models_dir": models_dir, "db_path": db_path}


def _make_full_dir(parent: Path, name: str = "ckpt", *, manifest: dict | None = None) -> Path:
    d = parent / name
    d.mkdir(parents=True, exist_ok=True)
    (d / "config.json").write_text('{"model_type": "qwen2_vl"}', encoding="utf-8")
    (d / "model.safetensors").write_bytes(b"FAKE_SAFETENSORS_WEIGHTS_123456")
    if manifest is not None:
        (d / model_archive.MANIFEST_FILENAME).write_text(json.dumps(manifest), encoding="utf-8")
    return d


def _make_lora_dir(parent: Path, name: str = "lora-ckpt", *, manifest: dict | None = None) -> Path:
    d = parent / name
    d.mkdir(parents=True, exist_ok=True)
    (d / "adapter_config.json").write_text('{"peft_type": "LORA"}', encoding="utf-8")
    (d / "adapter_model.safetensors").write_bytes(b"FAKE_LORA_WEIGHTS")
    if manifest is not None:
        (d / model_archive.MANIFEST_FILENAME).write_text(json.dumps(manifest), encoding="utf-8")
    return d


def _zip_bytes(entries: dict[str, bytes], *, symlink_name: str | None = None) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            zf.writestr(name, data)
        if symlink_name is not None:
            info = zipfile.ZipInfo(symlink_name)
            info.external_attr = (stat.S_IFLNK | 0o777) << 16
            zf.writestr(info, b"/etc/passwd")
    return buf.getvalue()


def _targz_bytes(
    entries: dict[str, bytes],
    *,
    symlink: tuple[str, str] | None = None,
    hardlink: tuple[str, str] | None = None,
) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for name, data in entries.items():
            info = tarfile.TarInfo(name=name)
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
        if symlink is not None:
            info = tarfile.TarInfo(name=symlink[0])
            info.type = tarfile.SYMTYPE
            info.linkname = symlink[1]
            tf.addfile(info)
        if hardlink is not None:
            info = tarfile.TarInfo(name=hardlink[0])
            info.type = tarfile.LNKTYPE
            info.linkname = hardlink[1]
            tf.addfile(info)
    return buf.getvalue()


def test_import_local_supports_custom_models(isolated_env, tmp_path: Path) -> None:
    row = custom_models.create_local(
        {"display_name": "Offline Custom", "base_adapter_id": "monkeyocrv2-parsing"}
    )
    src = _make_full_dir(tmp_path, "custom-src")
    state = model_registry.import_local(row["id"], src)
    assert state["installed"] is True
    assert (config.MODELS_DIR / row["id"] / "config.json").is_file()
    assert (config.MODELS_DIR / row["id"] / "model.safetensors").is_file()


def test_export_then_import_roundtrip_via_api(isolated_env, tmp_path: Path) -> None:
    # 1. Create and install a fine-tuned custom model
    src = _make_full_dir(tmp_path, "trained-ckpt")
    row = custom_models.create_local(
        {
            "display_name": "Qwen2.5-VL · Papal Charters",
            "base_adapter_id": "glm-ocr",
            "source_path": str(src),
            "source_train_type": "full",
        }
    )

    with TestClient(app) as client:
        # 2. Export as streaming .tar.gz
        res = client.get(f"/api/models/{row['id']}/export")
        assert res.status_code == 200
        assert res.headers["content-type"].startswith("application/gzip")
        assert ".tar.gz" in res.headers["content-disposition"]
        archive_bytes = res.content

        # Verify archive contents
        with tarfile.open(fileobj=io.BytesIO(archive_bytes), mode="r:gz") as tf:
            names = tf.getnames()
            assert model_archive.MANIFEST_FILENAME in names
            assert "config.json" in names
            assert "model.safetensors" in names
            manifest_raw = tf.extractfile(model_archive.MANIFEST_FILENAME)
            assert manifest_raw is not None
            manifest = json.loads(manifest_raw.read().decode("utf-8"))
            assert manifest["display_name"] == "Qwen2.5-VL · Papal Charters"
            assert manifest["base_adapter_id"] == "glm-ocr"

        # 3. Delete original model to simulate importing on a fresh offline workstation
        custom_models.delete(row["id"])
        shutil.rmtree(src)

        # 4. Upload exported archive via POST /api/models/import
        imp = client.post(
            "/api/models/import",
            files={"file": ("papal-charters.tar.gz", archive_bytes, "application/gzip")},
        )
        assert imp.status_code == 200, imp.text
        payload = imp.json()
        new_id = payload["adapter_id"]
        assert new_id.startswith("custom-")
        assert payload["state"]["installed"] is True
        assert payload["model"]["display_name"] == "Qwen2.5-VL · Papal Charters"
        assert payload["model"]["base_adapter_id"] == "glm-ocr"

        # 5. Confirm it appears as installed in GET /api/models
        listed = {m["adapter_id"]: m for m in client.get("/api/models").json()["items"]}
        assert new_id in listed
        assert listed[new_id]["installed"] is True


def test_import_zip_with_wrapper_dir_and_override_fields(isolated_env) -> None:
    archive = _zip_bytes(
        {
            "wrapped-model/config.json": b'{"architectures": ["Qwen2VL"]}',
            "wrapped-model/model.safetensors": b"weights-bytes",
        }
    )
    with TestClient(app) as client:
        res = client.post(
            "/api/models/import",
            files={"file": ("my-model.zip", archive, "application/zip")},
            data={
                "display_name": "Archive Override Name",
                "base_adapter_id": "monkeyocrv2-parsing",
            },
        )
        assert res.status_code == 200, res.text
        data = res.json()
        assert data["state"]["installed"] is True
        assert data["model"]["display_name"] == "Archive Override Name"
        assert data["model"]["base_adapter_id"] == "monkeyocrv2-parsing"


def test_manifest_cannot_enable_remote_code_or_server_arguments(
    isolated_env, tmp_path: Path
) -> None:
    src = _make_full_dir(
        tmp_path,
        "untrusted",
        manifest={"trust_remote_code": True, "extra_args": "--trust-remote-code"},
    )
    with TestClient(app) as client:
        body = {"source_path": str(src), "base_adapter_id": "glm-ocr"}
        model = client.post("/api/models/import", json=body).json()["model"]
        assert model["trust_remote_code"] is False
        assert model["extra_args"] == ""

        # The administrator can still ask for it.
        model = client.post("/api/models/import", json={**body, "trust_remote_code": True}).json()[
            "model"
        ]
        assert model["trust_remote_code"] is True


def test_import_local_server_directory_via_json_and_form(isolated_env, tmp_path: Path) -> None:
    src = _make_full_dir(tmp_path, "server-folder")
    with TestClient(app) as client:
        res = client.post(
            "/api/models/import",
            json={
                "source_path": str(src),
                "display_name": "From Server Folder",
                "base_adapter_id": "glm-ocr",
            },
        )
        assert res.status_code == 200, res.text
        assert res.json()["state"]["installed"] is True
        assert res.json()["model"]["display_name"] == "From Server Folder"


def test_import_lora_archive_requires_base_and_validates(isolated_env, tmp_path: Path) -> None:
    # Install base model so is_installed(custom-lora) becomes True
    base_src = _make_full_dir(tmp_path, "base-glm")
    model_registry.import_local("glm-ocr", base_src)

    archive = _targz_bytes(
        {
            "adapter_config.json": b'{"peft_type": "LORA"}',
            "adapter_model.safetensors": b"lora-bytes",
        }
    )
    with TestClient(app) as client:
        # Missing base_adapter_id -> rejected with 400
        bad = client.post(
            "/api/models/import",
            files={"file": ("lora.tar.gz", archive, "application/gzip")},
        )
        assert bad.status_code == 400

        # With base_adapter_id -> succeeds
        ok = client.post(
            "/api/models/import",
            files={"file": ("lora.tar.gz", archive, "application/gzip")},
            data={"display_name": "GLM LoRA", "base_adapter_id": "glm-ocr"},
        )
        assert ok.status_code == 200, ok.text
        assert ok.json()["model"]["source_train_type"] == "lora"
        assert ok.json()["state"]["installed"] is True


@pytest.mark.parametrize(
    "kind,archive_builder",
    [
        (
            "zip-slip",
            lambda: (
                "evil.zip",
                _zip_bytes(
                    {
                        "../escape.txt": b"pwned",
                        "config.json": b"{}",
                        "model.safetensors": b"w",
                    }
                ),
            ),
        ),
        (
            "zip-abs",
            lambda: (
                "abs.zip",
                _zip_bytes(
                    {
                        "/etc/passwd": b"pwned",
                        "config.json": b"{}",
                        "model.safetensors": b"w",
                    }
                ),
            ),
        ),
        (
            "zip-symlink",
            lambda: (
                "sym.zip",
                _zip_bytes(
                    {"config.json": b"{}", "model.safetensors": b"w"},
                    symlink_name="link",
                ),
            ),
        ),
        (
            "tar-slip",
            lambda: (
                "evil.tar.gz",
                _targz_bytes(
                    {
                        "../escape.txt": b"pwned",
                        "config.json": b"{}",
                        "model.safetensors": b"w",
                    }
                ),
            ),
        ),
        (
            "tar-symlink",
            lambda: (
                "sym.tar.gz",
                _targz_bytes(
                    {"config.json": b"{}", "model.safetensors": b"w"},
                    symlink=("link", "/etc/passwd"),
                ),
            ),
        ),
        (
            "tar-hardlink",
            lambda: (
                "hard.tar.gz",
                _targz_bytes(
                    {"config.json": b"{}", "model.safetensors": b"w"},
                    hardlink=("hlink", "config.json"),
                ),
            ),
        ),
        (
            "missing-weights",
            lambda: (
                "noweights.zip",
                _zip_bytes({"config.json": b"{}"}),
            ),
        ),
        (
            "missing-config",
            lambda: (
                "noconfig.zip",
                _zip_bytes({"model.safetensors": b"w"}),
            ),
        ),
        (
            "corrupted",
            lambda: ("broken.zip", b"not-a-valid-zip-at-all"),
        ),
    ],
)
def test_unsafe_or_invalid_archives_rejected_cleanly(
    isolated_env, kind: str, archive_builder
) -> None:
    filename, content = archive_builder()
    models_dir = isolated_env["models_dir"]
    before = list(models_dir.iterdir())
    with TestClient(app) as client:
        res = client.post(
            "/api/models/import",
            files={"file": (filename, content, "application/octet-stream")},
        )
        assert res.status_code == 400, f"{kind}: expected 400, got {res.status_code} ({res.text})"
        assert res.json().get("code") == "model_import_failed"
    # No partial files or staging directories left behind
    assert list(models_dir.iterdir()) == before


def test_oversized_archive_rejected_cleanly(isolated_env, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(config, "MODEL_IMPORT_MAX_BYTES", 32)
    archive = _zip_bytes(
        {
            "config.json": b"{}",
            "model.safetensors": b"x" * 100,
        }
    )
    with TestClient(app) as client:
        res = client.post(
            "/api/models/import",
            files={"file": ("big.zip", archive, "application/zip")},
        )
        assert res.status_code == 400
        assert res.json().get("code") == "model_import_failed"
    assert list(isolated_env["models_dir"].iterdir()) == []


def test_export_training_checkpoint_streams_valid_archive(isolated_env) -> None:
    with db.connect() as conn:
        cur = conn.execute(
            "INSERT INTO projects(name, root_dir, archive_dir) VALUES(?, ?, ?)",
            ("Archive", str(isolated_env["root"]), str(isolated_env["root"])),
        )
        project_id = int(cur.lastrowid)

    run_id = "20261229-run01"
    run_dir = isolated_env["data_dir"] / str(project_id) / "runs" / run_id
    ckpt_dir = run_dir / "checkpoints" / "checkpoint-100"
    ckpt_dir.mkdir(parents=True, exist_ok=True)
    (ckpt_dir / "config.json").write_text('{"model_type": "qwen2_vl"}', encoding="utf-8")
    (ckpt_dir / "model.safetensors").write_bytes(b"TRAINED_WEIGHTS")
    (run_dir / "run.json").write_text(
        json.dumps(
            {
                "run_id": run_id,
                "state": "finished",
                "config": {"adapter_id": "monkeyocrv2-parsing", "train_type": "full"},
            }
        ),
        encoding="utf-8",
    )

    with TestClient(app) as client:
        res = client.get(f"/api/projects/{project_id}/training/runs/{run_id}/checkpoint/export")
        assert res.status_code == 200
        assert res.headers["content-type"].startswith("application/gzip")
        with tarfile.open(fileobj=io.BytesIO(res.content), mode="r:gz") as tf:
            names = tf.getnames()
            assert model_archive.MANIFEST_FILENAME in names
            assert "config.json" in names
            assert "model.safetensors" in names
            manifest = json.loads(
                tf.extractfile(model_archive.MANIFEST_FILENAME).read().decode("utf-8")  # type: ignore[union-attr]
            )
            assert manifest["base_adapter_id"] == "monkeyocrv2-parsing"
            assert manifest["source_run_id"] == run_id


def test_import_and_export_require_admin_when_auth_on(
    isolated_env, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.services import auth as authsvc
    from app.services import users as usersvc

    monkeypatch.setattr(config, "AUTH_MODE", "on")
    with db.connect() as conn:
        usersvc.create_user(conn, "admin1", "AdminPass123!", role="admin")
        editor = usersvc.create_user(conn, "editor1", "EditorPass123!", role="editor")
        cur = conn.execute(
            "INSERT INTO projects(name, root_dir, archive_dir, owner_id) VALUES(?, ?, ?, ?)",
            ("P", str(isolated_env["root"]), str(isolated_env["root"]), editor["id"]),
        )
        project_id = int(cur.lastrowid)
    token, _ = authsvc.create_session(editor["id"])

    with TestClient(app) as client:
        client.cookies[config.SESSION_COOKIE] = token
        assert client.post("/api/models/import", json={"source_path": "/tmp"}).status_code == 403
        assert client.get("/api/models/glm-ocr/export").status_code == 403
        assert (
            client.get(
                f"/api/projects/{project_id}/training/runs/run1/checkpoint/export"
            ).status_code
            == 403
        )
