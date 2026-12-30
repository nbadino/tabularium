"""Tests for the shared Modal serving helper (`scripts/cloud/modal_common.py`) and templates."""

from __future__ import annotations

import importlib
import importlib.util
import os
import sys
import types
from pathlib import Path

import pytest

SCRIPTS_CLOUD = Path(__file__).resolve().parents[2] / "scripts" / "cloud"
MODAL_SCRIPTS = (
    "modal_deepseek_ocr.py",
    "modal_dots_ocr.py",
    "modal_glm_ocr.py",
    "modal_mineru.py",
    "modal_paddleocr_vl.py",
    "modal_qwen3_vl.py",
    "modal_teleocr.py",
    "modal_vllm.py",
)


def _load_modal_common():
    path = SCRIPTS_CLOUD / "modal_common.py"
    spec = importlib.util.spec_from_file_location("modal_common_under_test", path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_modal_common_scaling_defaults_and_env_overrides(monkeypatch):
    for var in (
        "TABULARIUM_MODAL_MIN_CONTAINERS",
        "TABULARIUM_MODAL_MAX_CONTAINERS",
        "TABULARIUM_MODAL_MAX_INPUTS",
        "TABULARIUM_SERVE_MAX_NUM_SEQS",
    ):
        monkeypatch.delenv(var, raising=False)

    mod = _load_modal_common()
    assert mod.MIN_CONTAINERS == 0
    assert mod.MAX_CONTAINERS == 2
    assert mod.MAX_INPUTS == 1

    monkeypatch.setenv("TABULARIUM_SERVE_MAX_NUM_SEQS", "4")
    mod = _load_modal_common()
    assert mod.MAX_INPUTS == 4

    monkeypatch.setenv("TABULARIUM_MODAL_MIN_CONTAINERS", "1")
    monkeypatch.setenv("TABULARIUM_MODAL_MAX_CONTAINERS", "5")
    monkeypatch.setenv("TABULARIUM_MODAL_MAX_INPUTS", "3")
    mod = _load_modal_common()
    assert mod.MIN_CONTAINERS == 1
    assert mod.MAX_CONTAINERS == 5
    assert mod.MAX_INPUTS == 3


def test_apply_serving_overrides_replaces_existing_and_appends_missing(monkeypatch):
    monkeypatch.setenv("TABULARIUM_SERVE_DTYPE", "float16")
    monkeypatch.setenv("TABULARIUM_SERVE_MAX_MODEL_LEN", "8192")
    monkeypatch.delenv("TABULARIUM_SERVE_GPU_MEMORY_UTILIZATION", raising=False)
    monkeypatch.delenv("TABULARIUM_SERVE_MAX_NUM_SEQS", raising=False)
    monkeypatch.delenv("TABULARIUM_SERVE_MAX_NUM_BATCHED_TOKENS", raising=False)

    mod = _load_modal_common()
    original = ["vllm", "serve", "model", "--dtype", "bfloat16", "--port", "8888"]
    result = mod.apply_serving_overrides(original)

    assert original == ["vllm", "serve", "model", "--dtype", "bfloat16", "--port", "8888"]
    assert result == [
        "vllm",
        "serve",
        "model",
        "--dtype",
        "float16",
        "--port",
        "8888",
        "--max-model-len",
        "8192",
    ]


def test_apply_serving_overrides_inserts_before_double_dash_boundary(monkeypatch):
    monkeypatch.setenv("TABULARIUM_SERVE_GPU_MEMORY_UTILIZATION", "0.85")
    monkeypatch.setenv("TABULARIUM_SERVE_MAX_NUM_SEQS", "2")
    monkeypatch.delenv("TABULARIUM_SERVE_DTYPE", raising=False)
    monkeypatch.delenv("TABULARIUM_SERVE_MAX_MODEL_LEN", raising=False)
    monkeypatch.delenv("TABULARIUM_SERVE_MAX_NUM_BATCHED_TOKENS", raising=False)

    mod = _load_modal_common()
    argv = [
        "python",
        "/opt/MonkeyOCRv2/parsing/serve.py",
        "--port",
        "8888",
        "--",
        "--api-key",
        "secret",
    ]
    result = mod.apply_serving_overrides(argv)
    assert result == [
        "python",
        "/opt/MonkeyOCRv2/parsing/serve.py",
        "--port",
        "8888",
        "--gpu-memory-utilization",
        "0.85",
        "--max-num-seqs",
        "2",
        "--",
        "--api-key",
        "secret",
    ]


def test_start_and_wait_for_health_wires_api_key_and_polls_until_ready(monkeypatch, capsys):
    monkeypatch.setenv("TABULARIUM_VLLM_API_KEY", "  tok-123  ")
    monkeypatch.setenv("TABULARIUM_SERVE_MAX_NUM_SEQS", "3")
    monkeypatch.delenv("TABULARIUM_SERVE_GPU_MEMORY_UTILIZATION", raising=False)
    monkeypatch.delenv("TABULARIUM_SERVE_DTYPE", raising=False)
    monkeypatch.delenv("TABULARIUM_SERVE_MAX_MODEL_LEN", raising=False)
    monkeypatch.delenv("TABULARIUM_SERVE_MAX_NUM_BATCHED_TOKENS", raising=False)

    mod = _load_modal_common()
    launched: list[list[str]] = []
    urls: list[str] = []
    sleeps: list[float] = []

    class FakeProc:
        returncode = None

        def poll(self):
            return None

    def fake_popen(argv):
        launched.append(list(argv))
        return FakeProc()

    attempts = {"count": 0}

    def fake_urlopen(url, timeout=None):
        urls.append(url)
        attempts["count"] += 1
        if attempts["count"] == 1:
            raise OSError("not ready yet")
        return object()

    monkeypatch.setattr(mod.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(mod.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setattr(mod.time, "sleep", lambda s: sleeps.append(s))

    mod.start_and_wait_for_health(["vllm", "serve", "m", "--port", "8888"], 8888)

    assert launched == [
        ["vllm", "serve", "m", "--port", "8888", "--api-key", "tok-123", "--max-num-seqs", "3"]
    ]
    assert urls == ["http://127.0.0.1:8888/health", "http://127.0.0.1:8888/health"]
    assert sleeps == [2]
    out = capsys.readouterr().out
    assert ">> Starting: vllm serve m --port 8888" in out
    assert "tok-123" not in out
    assert ">> vLLM ready on /health" in out


def test_start_and_wait_for_health_supports_double_dash_api_key_separator(monkeypatch):
    monkeypatch.setenv("TABULARIUM_VLLM_API_KEY", "tok-456")
    monkeypatch.setenv("TABULARIUM_SERVE_DTYPE", "bfloat16")
    monkeypatch.delenv("TABULARIUM_SERVE_GPU_MEMORY_UTILIZATION", raising=False)
    monkeypatch.delenv("TABULARIUM_SERVE_MAX_MODEL_LEN", raising=False)
    monkeypatch.delenv("TABULARIUM_SERVE_MAX_NUM_SEQS", raising=False)
    monkeypatch.delenv("TABULARIUM_SERVE_MAX_NUM_BATCHED_TOKENS", raising=False)

    mod = _load_modal_common()
    launched: list[list[str]] = []

    class FakeProc:
        returncode = None

        def poll(self):
            return None

    monkeypatch.setattr(
        mod.subprocess, "Popen", lambda argv: (launched.append(list(argv)), FakeProc())[1]
    )
    monkeypatch.setattr(mod.urllib.request, "urlopen", lambda url, timeout=None: object())

    mod.start_and_wait_for_health(
        ["python", "/opt/MonkeyOCRv2/parsing/serve.py", "--port", "8888"],
        8888,
        api_key_separator=True,
        process_label="parsing/serve.py",
        startup_timeout_s=5 * 60,
    )

    assert launched == [
        [
            "python",
            "/opt/MonkeyOCRv2/parsing/serve.py",
            "--port",
            "8888",
            "--dtype",
            "bfloat16",
            "--",
            "--api-key",
            "tok-456",
        ]
    ]


def test_start_and_wait_for_health_raises_on_early_crash(monkeypatch):
    monkeypatch.delenv("TABULARIUM_VLLM_API_KEY", raising=False)
    mod = _load_modal_common()

    class CrashedProc:
        returncode = 137

        def poll(self):
            return 137

    monkeypatch.setattr(mod.subprocess, "Popen", lambda argv: CrashedProc())

    with pytest.raises(
        RuntimeError, match=r"parsing/serve\.py exited with code 137 during startup"
    ):
        mod.start_and_wait_for_health(
            ["python", "/opt/MonkeyOCRv2/parsing/serve.py"],
            8888,
            process_label="parsing/serve.py",
        )


def test_start_and_wait_for_health_post_loop_exit_check(monkeypatch):
    monkeypatch.delenv("TABULARIUM_VLLM_API_KEY", raising=False)
    mod = _load_modal_common()

    class LateCrashProc:
        returncode = 1

        def poll(self):
            return 1

    # Simulate deadline already elapsed so the while loop body never executes.
    ticks = iter([100.0, 701.0])
    monkeypatch.setattr(mod.time, "monotonic", lambda: next(ticks))
    monkeypatch.setattr(mod.subprocess, "Popen", lambda argv: LateCrashProc())

    # Without check_exit_after_deadline, returns without raising.
    mod.start_and_wait_for_health(["vllm", "serve", "m"], 8888, check_exit_after_deadline=False)

    # With check_exit_after_deadline=True (the page services), raises RuntimeError.
    ticks2 = iter([100.0, 701.0])
    monkeypatch.setattr(mod.time, "monotonic", lambda: next(ticks2))
    with pytest.raises(RuntimeError, match=r"vllm serve exited with code 1 during startup"):
        mod.start_and_wait_for_health(["vllm", "serve", "m"], 8888, check_exit_after_deadline=True)


def test_all_modal_scripts_import_cleanly_and_package_modal_common(monkeypatch):
    """Every scripts/cloud/modal_*.py script imports modal_common, attaches modal_common.py
    to its Modal image relative to __file__, and has no duplicated boilerplate."""

    class FakeImage:
        def __init__(self):
            self.local_files: list[tuple[Path, str]] = []

        def apt_install(self, *args, **kwargs):
            return self

        def pip_install(self, *args, **kwargs):
            return self

        def run_commands(self, *args, **kwargs):
            return self

        def env(self, *args, **kwargs):
            return self

        def add_local_file(self, local_path, remote_path, **kwargs):
            self.local_files.append((Path(local_path), remote_path))
            return self

        @classmethod
        def debian_slim(cls, **kwargs):
            return cls()

        @classmethod
        def from_registry(cls, *args, **kwargs):
            return cls()

    class FakeApp:
        def __init__(self, name):
            self.name = name

        def function(self, **kwargs):
            sent.append(kwargs["secrets"])
            return lambda fn: fn

    class FakeVolume:
        @staticmethod
        def from_name(*args, **kwargs):
            return object()

    class FakeSecret:
        from_dict = staticmethod(dict)

    # What the user chose must reach the container, and nothing else of this computer.
    sent: list[list[dict]] = []
    chosen = {
        "TABULARIUM_VLLM_API_KEY": "tok-789",
        "TABULARIUM_SERVE_MAX_MODEL_LEN": "4096",
        "TABULARIUM_MODAL_MODEL_PATH": "checkpoints/mine",
    }
    for name in [n for n in os.environ if n.startswith("TABULARIUM_")]:
        monkeypatch.delenv(name)
    for name, value in {**chosen, "TABULARIUM_VAULT_KEY": "private"}.items():
        monkeypatch.setenv(name, value)

    fake_modal = types.ModuleType("modal")
    fake_modal.Secret = FakeSecret
    fake_modal.Image = FakeImage
    fake_modal.App = FakeApp
    fake_modal.Volume = FakeVolume
    fake_modal.concurrent = lambda **kwargs: lambda fn: fn
    fake_modal.web_server = lambda *args, **kwargs: lambda fn: fn

    monkeypatch.setitem(sys.modules, "modal", fake_modal)
    monkeypatch.delitem(sys.modules, "modal_common", raising=False)

    expected_common = (SCRIPTS_CLOUD / "modal_common.py").resolve()
    for filename in MODAL_SCRIPTS:
        script_path = SCRIPTS_CLOUD / filename
        source = script_path.read_text(encoding="utf-8")

        assert "SERVING_OVERRIDES" not in source, f"{filename} still defines SERVING_OVERRIDES"
        assert "def apply_serving_overrides" not in source, (
            f"{filename} still defines apply_serving_overrides"
        )
        assert "/health" not in source, f"{filename} still contains inline /health polling"

        spec = importlib.util.spec_from_file_location(
            f"test_import_{script_path.stem}", script_path
        )
        assert spec is not None and spec.loader is not None
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        assert hasattr(mod, "image"), filename
        assert any(
            local.resolve() == expected_common and remote.endswith("modal_common.py")
            for local, remote in mod.image.local_files
        ), f"{filename} did not attach modal_common.py to its Modal image"

    assert sent == [[chosen]] * len(MODAL_SCRIPTS)


def test_modal_scripts_pass_expected_startup_parameters(monkeypatch, tmp_path):
    """modal_vllm keeps its `--` separator, parsing/serve.py label, and 300s timeout;
    the templates with a vendor page service publish it; other templates use defaults."""

    class FakeImage:
        def apt_install(self, *a, **k):
            return self

        def pip_install(self, *a, **k):
            return self

        def run_commands(self, *a, **k):
            return self

        def env(self, *a, **k):
            return self

        def add_local_file(self, *a, **k):
            return self

        @classmethod
        def debian_slim(cls, **k):
            return cls()

        @classmethod
        def from_registry(cls, *a, **k):
            return cls()

    class FakeApp:
        def __init__(self, name):
            self.name = name

        def function(self, **k):
            return lambda fn: fn

    class FakeVolume:
        @staticmethod
        def from_name(*a, **k):
            return object()

    fake_modal = types.ModuleType("modal")
    fake_modal.Secret = types.SimpleNamespace(from_dict=dict)
    fake_modal.Image = FakeImage
    fake_modal.App = FakeApp
    fake_modal.Volume = FakeVolume
    fake_modal.concurrent = lambda **k: lambda fn: fn
    fake_modal.web_server = lambda *a, **k: lambda fn: fn

    monkeypatch.setitem(sys.modules, "modal", fake_modal)
    monkeypatch.delitem(sys.modules, "modal_common", raising=False)

    def _import(filename):
        path = SCRIPTS_CLOUD / filename
        spec = importlib.util.spec_from_file_location(f"test_startup_{path.stem}", path)
        assert spec is not None and spec.loader is not None
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod

    # Standard template (modal_deepseek_ocr.py)
    captured: dict = {}
    deepseek = _import("modal_deepseek_ocr.py")
    monkeypatch.setattr(
        deepseek,
        "start_and_wait_for_health",
        lambda argv, port, **kw: captured.update(argv=argv, port=port, kw=kw),
    )
    deepseek.serve()
    assert captured["port"] == 8888
    assert captured["kw"] == {}

    # Models with a vendor page service: it owns the public port, vLLM stays inside.
    fake_hf = types.ModuleType("huggingface_hub")
    fake_hf.snapshot_download = lambda *a, **k: "/weights/teleocr"
    monkeypatch.setitem(sys.modules, "huggingface_hub", fake_hf)
    for name in ("GLMOCR_VLLM_PORT", "MINERU_VLLM_URL", "TELEOCR_MODEL", "TELEOCR_MODEL_PATH"):
        monkeypatch.setenv(f"TABULARIUM_{name}", "")
    for filename, gateway, vllm_port in (
        ("modal_glm_ocr.py", "glmocr_native_gateway", 8887),
        ("modal_mineru.py", "mineru_native_gateway", 8887),
        ("modal_teleocr.py", "teleocr_native_gateway", None),
    ):
        started = []
        mod = _import(filename)
        if vllm_port:
            monkeypatch.setattr(
                mod,
                "start_and_wait_for_health",
                lambda argv, port, _log=started, **kw: _log.append(
                    (argv[argv.index("--host") + 1], argv[argv.index("--port") + 1], port)
                ),
            )
        monkeypatch.setattr(
            mod,
            "start_page_service",
            lambda name, port, _log=started, **kw: _log.append((name, port, kw.get("vllm_port"))),
        )
        mod.serve()
        assert started[-1] == (gateway, 8888, vllm_port)
        assert started[:-1] == ([("127.0.0.1", "8887", 8887)] if vllm_port else [])
    assert os.environ["TABULARIUM_GLMOCR_VLLM_PORT"] == "8887"
    assert os.environ["TABULARIUM_MINERU_VLLM_URL"] == "http://127.0.0.1:8887"
    assert os.environ["TABULARIUM_TELEOCR_MODEL_PATH"] == "/weights/teleocr"

    # modal_vllm.py
    captured.clear()
    monkeypatch.setenv("TABULARIUM_MODAL_DFLASH", "0")
    vllm_mod = _import("modal_vllm.py")
    fake_hf = types.ModuleType("huggingface_hub")
    fake_hf.snapshot_download = lambda **k: None
    monkeypatch.setitem(sys.modules, "huggingface_hub", fake_hf)
    monkeypatch.setattr(vllm_mod.os.path, "isdir", lambda _p: True)
    monkeypatch.setattr(vllm_mod.os, "listdir", lambda _p: ["config.json"])
    monkeypatch.setattr(
        vllm_mod,
        "start_and_wait_for_health",
        lambda argv, port, **kw: captured.update(argv=argv, port=port, kw=kw),
    )
    vllm_mod.serve()
    assert captured["port"] == 8888
    assert captured["kw"] == {
        "api_key_separator": True,
        "process_label": "parsing/serve.py",
        "startup_timeout_s": 300,
    }


def test_modal_images_install_the_versions_of_the_vast_recipe():
    """A template that drifts from its recipe installs libraries nobody tried: GLM-OCR did not start."""
    from app.services import serve_recipes

    adapters = {
        "modal_deepseek_ocr.py": "deepseek-ocr",
        "modal_dots_ocr.py": "dots-ocr",
        "modal_glm_ocr.py": "glm-ocr",
        "modal_mineru.py": "mineru2.5",
        "modal_paddleocr_vl.py": "paddleocr-vl",
        "modal_qwen3_vl.py": "qwen3-vl-8b",
        "modal_teleocr.py": "teleocr",
        "modal_vllm.py": "monkeyocrv2-parsing",
    }
    assert set(adapters) == set(MODAL_SCRIPTS)
    for filename, adapter_id in adapters.items():
        recipe = serve_recipes.recipe_for(adapter_id)
        source = (SCRIPTS_CLOUD / filename).read_text(encoding="utf-8")
        assert f'"TABULARIUM_VLLM_VERSION", "{recipe.vllm_version}"' in source, filename
        if recipe.transformers_version:
            assert f"transformers=={recipe.transformers_version}" in source, filename
        for package in recipe.pip_extra:
            # vLLM brings FastAPI and Uvicorn, and its own version makes the `[vllm]` extra moot.
            if package not in ("fastapi", "uvicorn"):
                assert package.replace("[vllm]", "") in source, filename


def test_vast_setup_installs_transformers_after_vllm():
    """vLLM 0.19 refuses Transformers 5 in its metadata: one install of both has no solution."""
    source = (SCRIPTS_CLOUD / "setup_cloud_vllm.sh").read_text(encoding="utf-8")
    together = source.index('pip install --quiet "${PYTHON_PACKAGES[@]}"')
    alone = source.index('pip install --quiet "transformers==${TRANSFORMERS_VERSION}"')
    assert together < alone
    assert 'PYTHON_PACKAGES+=("transformers' not in source
