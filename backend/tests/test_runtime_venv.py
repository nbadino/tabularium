"""Unit tests for shared stateless venv and log helpers (`_runtime_venv`)."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest
from app.services import (
    _runtime_venv,
    indra_runtime,
    local_runtime,
    mlx_runtime,
    model_registry,
    ocria_runtime,
    serve_manager,
    sglang_runtime,
)


def test_bin_dir_and_python_bin_resolve_posix_and_windows(tmp_path):
    assert _runtime_venv.bin_dir(tmp_path, platform="linux") == tmp_path / "bin"
    assert _runtime_venv.python_bin(tmp_path, platform="linux") == tmp_path / "bin" / "python"
    assert _runtime_venv.bin_dir(tmp_path, platform="darwin") == tmp_path / "bin"
    assert _runtime_venv.python_bin(tmp_path, platform="darwin") == tmp_path / "bin" / "python"
    assert _runtime_venv.bin_dir(tmp_path, platform="win32") == tmp_path / "Scripts"
    assert (
        _runtime_venv.python_bin(tmp_path, platform="win32") == tmp_path / "Scripts" / "python.exe"
    )


def test_read_log_tail_handles_missing_zero_small_large_invalid_utf8_and_oserror(tmp_path):
    missing = tmp_path / "missing.log"
    assert _runtime_venv.read_log_tail(missing) == ""

    log = tmp_path / "install.log"
    log.write_bytes(b"hello world")
    assert _runtime_venv.read_log_tail(log, 0) == ""
    assert _runtime_venv.read_log_tail(log, -10) == ""
    assert _runtime_venv.read_log_tail(log, 4000) == "hello world"
    assert _runtime_venv.read_log_tail(log, 5) == "world"

    # Large file with invalid UTF-8 bytes at the tail.
    log.write_bytes(b"Z" * 50_000 + b"\xff\xfeTAIL")
    tail = _runtime_venv.read_log_tail(log, 6)
    assert tail.endswith("TAIL")
    assert "\ufffd" in tail
    assert "Z" not in tail

    # Directory path triggers OSError on open -> returns "".
    assert _runtime_venv.read_log_tail(tmp_path) == ""


def test_state_helpers_handle_missing_corrupt_merge_and_format(tmp_path):
    state_path = tmp_path / "nested" / ".install_state.json"

    assert _runtime_venv.read_state(state_path) == {}
    assert _runtime_venv.install_state(state_path, ready=False) == {
        "ready": False,
        "state": "absent",
        "error": None,
    }

    # Corrupt JSON and non-dict JSON fall back cleanly to {}.
    state_path.parent.mkdir(parents=True, exist_ok=True)
    state_path.write_text("{not valid json", encoding="utf-8")
    assert _runtime_venv.read_state(state_path) == {}
    state_path.write_text("[1, 2, 3]", encoding="utf-8")
    assert _runtime_venv.read_state(state_path) == {}

    # write_state recovers from corrupt JSON, merges fields, and stamps updated_at.
    _runtime_venv.write_state(state_path, state="failed", error="boom", gpu=True)
    _runtime_venv.write_state(state_path, extra="kept")
    stored = _runtime_venv.read_state(state_path)
    assert stored["state"] == "failed"
    assert stored["error"] == "boom"
    assert stored["gpu"] is True
    assert stored["extra"] == "kept"
    assert isinstance(stored["updated_at"], str) and stored["updated_at"]

    assert _runtime_venv.install_state(state_path, ready=False) == {
        "ready": False,
        "state": "failed",
        "error": "boom",
    }
    assert _runtime_venv.install_state(state_path, ready=True) == {
        "ready": True,
        "state": "ready",
        "error": None,
    }


def test_provision_venv_creates_before_writing_state_and_log_and_runs_steps(monkeypatch, tmp_path):
    target = tmp_path / "rt"
    target.mkdir()
    stale = target / "stale.txt"
    stale.write_text("old", encoding="utf-8")
    state_path = target / ".install_state.json"
    log_path = target / ".install.log"

    events: list[str] = []

    class ClearingBuilder:
        def __init__(self, *, with_pip: bool, clear: bool):
            assert with_pip is True and clear is True

        def create(self, path: str) -> None:
            events.append("venv_create")
            # Simulate EnvBuilder(clear=True) wiping pre-existing contents.
            shutil.rmtree(path)
            Path(path).mkdir(parents=True, exist_ok=True)

    commands: list[list[str]] = []

    def fake_run(argv, **kwargs):
        commands.append(argv)
        kwargs["stdout"].write(b"pip ok\n")
        return subprocess.CompletedProcess(argv, 0)

    monkeypatch.setattr(_runtime_venv.venv, "EnvBuilder", ClearingBuilder)
    monkeypatch.setattr(_runtime_venv.subprocess, "run", fake_run)

    def install_steps(python: str, fh) -> None:
        events.append("install_steps")
        # State and log must already exist inside target after clear=True.
        assert _runtime_venv.read_state(state_path)["state"] == "installing"
        assert log_path.exists()
        subprocess.run(
            [python, "-m", "pip", "install", "demo-pkg"],
            check=True,
            stdout=fh,
            stderr=subprocess.STDOUT,
        )

    _runtime_venv.provision_venv(
        target,
        install_steps,
        log_file=log_path,
        log_header="[{stamp}] header for {target}\n",
        write_state=lambda **f: _runtime_venv.write_state(state_path, **f),
    )

    assert not stale.exists()
    assert events == ["venv_create", "install_steps"]
    assert commands[0][-4:] == ["-m", "pip", "install", "--upgrade", "pip"][-4:]
    assert commands[1][-3:] == ["pip", "install", "demo-pkg"]
    log_text = _runtime_venv.read_log_tail(log_path)
    assert f"header for {target}" in log_text
    assert "pip ok" in log_text


def test_provision_venv_records_venv_creation_failure(monkeypatch, tmp_path):
    target = tmp_path / "rt"
    state_path = target / ".install_state.json"

    class FailingBuilder:
        def __init__(self, **_kwargs):
            pass

        def create(self, _path: str) -> None:
            raise OSError("disk full")

    monkeypatch.setattr(_runtime_venv.venv, "EnvBuilder", FailingBuilder)

    with pytest.raises(RuntimeError, match="creating custom env failed: disk full"):
        _runtime_venv.provision_venv(
            target,
            lambda _py, _fh: None,
            write_state=lambda **f: _runtime_venv.write_state(state_path, **f),
            state_extra={"gpu": False},
            venv_error_state="failed",
            venv_error_message="creating custom env failed: {exc}",
        )

    stored = _runtime_venv.read_state(state_path)
    assert stored["state"] == "failed"
    assert stored["error"] == "disk full"
    assert stored["gpu"] is False


def test_provision_venv_records_install_step_failure(monkeypatch, tmp_path):
    target = tmp_path / "rt"
    state_path = target / ".install_state.json"
    log_path = target / ".install.log"

    class OkBuilder:
        def __init__(self, **_kwargs):
            pass

        def create(self, _path: str) -> None:
            pass

    monkeypatch.setattr(_runtime_venv.venv, "EnvBuilder", OkBuilder)
    monkeypatch.setattr(
        _runtime_venv.subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a[0], 0)
    )

    def failing_step(_python: str, _fh) -> None:
        raise subprocess.CalledProcessError(1, ["pip", "install", "bad"])

    with pytest.raises(RuntimeError, match=f"see {log_path}"):
        _runtime_venv.provision_venv(
            target,
            failing_step,
            log_file=log_path,
            write_state=lambda **f: _runtime_venv.write_state(state_path, **f),
            state_extra={"gpu": True},
            install_error_state="error",
            install_error_message="install failed (see {log_file}): {exc}",
            install_exceptions=(OSError, subprocess.CalledProcessError),
        )

    stored = _runtime_venv.read_state(state_path)
    assert stored["state"] == "error"
    assert "bad" in stored["error"]
    assert stored["gpu"] is True


def test_ocria_runtime_log_tail_uses_shared_bounded_eof_reader(monkeypatch, tmp_path):
    monkeypatch.setattr(ocria_runtime, "_dir", lambda: tmp_path)
    log_file = tmp_path / ".install.log"
    log_file.write_bytes(b"X" * 10_000 + b"END_MARKER")

    called: list[tuple[Path, int]] = []
    real_reader = _runtime_venv.read_log_tail

    def spy(path: Path, n: int = 4000) -> str:
        called.append((path, n))
        return real_reader(path, n)

    monkeypatch.setattr(_runtime_venv, "read_log_tail", spy)
    assert ocria_runtime.log_tail(10) == "END_MARKER"
    assert called == [(log_file, 10)]


def test_serve_manager_and_model_registry_delegate_log_tail(monkeypatch, tmp_path):
    serve_log = tmp_path / ".serve.log"
    dl_log = tmp_path / ".download.log"
    serve_log.write_bytes(b"prefix-serve-tail")
    dl_log.write_bytes(b"prefix-dl-tail")

    monkeypatch.setattr(serve_manager, "_log_file", lambda _aid: serve_log)
    monkeypatch.setattr(model_registry, "_log_file", lambda _aid: dl_log)

    assert serve_manager.log_tail("demo", 10) == "serve-tail"
    assert model_registry.download_log_tail("demo", 7) == "dl-tail"


def test_runtime_error_states_preserved_per_module(monkeypatch, tmp_path):
    # local_runtime: venv failure -> "error"
    monkeypatch.setattr(local_runtime.config, "ROOT_DIR", tmp_path)
    monkeypatch.setattr(local_runtime, "is_ready", lambda: False)
    monkeypatch.setattr(
        _runtime_venv.venv,
        "EnvBuilder",
        lambda **_k: type(
            "B", (), {"create": lambda self, _t: (_ for _ in ()).throw(OSError("no venv"))}
        )(),
    )
    with pytest.raises(RuntimeError, match="creating the vLLM environment failed"):
        local_runtime.ensure_ready()
    assert local_runtime.install_state()["state"] == "error"

    # mlx_runtime: venv failure -> "error"
    monkeypatch.setattr(mlx_runtime, "is_ready", lambda: False)
    with pytest.raises(RuntimeError, match="creating the MLX environment failed"):
        mlx_runtime.ensure_ready()
    assert mlx_runtime.install_state()["state"] == "error"

    # indra_runtime: venv failure -> "failed" with gpu field
    monkeypatch.setattr(indra_runtime, "is_ready", lambda: False)
    monkeypatch.setattr(indra_runtime, "wants_gpu", lambda **_k: False)
    with pytest.raises(RuntimeError, match="creating the Indra OCR environment failed"):
        indra_runtime.ensure_ready()
    indra_stored = json.loads(
        (tmp_path / "indra-runtime" / ".install_state.json").read_text(encoding="utf-8")
    )
    assert indra_stored["state"] == "failed"
    assert indra_stored["gpu"] is False

    # sglang_runtime: python_bin delegates to shared helper
    assert sglang_runtime.python_bin("unlimited-ocr-2") == _runtime_venv.python_bin(
        tmp_path / "sglang-runtime" / "unlimited-ocr-2"
    )
