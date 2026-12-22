"""Tests for the pluggable local serving (multi-model phase 2).

The real subprocess (`vllm serve`, `scripts/serve_model.sh`) does not run in CI: we replace
`subprocess.Popen` with a fake long-lived process (`sleep`), so `serve_manager` is exercised in
full (start, state, stop-before-start, stop) without depending on downloaded weights or a GPU.
"""
from __future__ import annotations

import shutil
import sys
import threading
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.db import init_db
from app.services import model_registry, serve_manager


@pytest.fixture(autouse=True)
def _stop_any_active_server():
    init_db()
    yield
    serve_manager.stop()


def _start_threads() -> list:
    return [t for t in threading.enumerate() if t.name.startswith("serve-start-")]


@pytest.fixture(autouse=True)
def _join_start_threads(monkeypatch):
    """Let `start_async` workers finish inside the test that spawned them.

    A worker that outlives its test runs `start()` against the next test's
    patches (or, once they are undone, the real vLLM provisioning). Requesting
    `monkeypatch` makes this teardown run while the test's patches still apply.
    """
    assert not _start_threads(), "a serve-start thread leaked from an earlier test"
    yield
    for thread in _start_threads():
        thread.join(timeout=30)
    assert not _start_threads(), "a serve-start thread did not finish"
    serve_manager._STARTING_INFO = {}


@pytest.fixture(autouse=True)
def _cuda_path():
    """Pin the local path to vLLM.

    The choice of the runtime depends on the machine (vLLM where there is CUDA, MLX on Apple
    Silicon): a test that describes the vLLM path must not change meaning depending on where the
    suite runs. The Apple path has its own dedicated tests, which verify the choice instead of
    undergoing it.

    The patch is applied by hand instead of through `monkeypatch`: that shared fixture would
    change the teardown order with respect to `_stop_any_active_server`, which at teardown must
    already have `subprocess` restored.
    """
    real = serve_manager.hardware.pick_serve_runtime
    serve_manager.hardware.pick_serve_runtime = (
        lambda capabilities, machine=None: serve_manager.hardware.RUNTIME_VLLM
    )
    yield
    serve_manager.hardware.pick_serve_runtime = real


def _wait_for(poll, done, timeout: float = 10.0) -> dict:
    """Wait until the state satisfies `done` (true key, or predicate)."""
    check = done if callable(done) else (lambda s: bool(s.get(done)))
    deadline = time.time() + timeout
    state: dict = {}
    while time.time() < deadline:
        state = poll()
        if check(state):
            return state
        time.sleep(0.2)
    raise AssertionError(f"state not reached within {timeout}s: {state}")


def _fake_serve_argv(adapter_id: str) -> list[str]:
    """A long command attributed to us as a real serve would be.

    `stop()` recognises its own processes from the command line (`_is_our_serving_process`), and
    every real `serve_command` contains the model's path: a bare `sleep` is not a server of ours
    and must not be terminated.
    """
    return [
        sys.executable,
        "-c",
        "import time; time.sleep(30)",
        str(model_registry.models_dir(adapter_id)),
    ]


def _fake_installed(adapter_id: str) -> None:
    """Create the minimal markers `model_registry.is_installed` requires."""
    d = model_registry.models_dir(adapter_id)
    d.mkdir(parents=True, exist_ok=True)
    (d / "config.json").write_text("{}", encoding="utf-8")
    (d / "model.safetensors").write_bytes(b"\x00")


def test_start_refuses_uninstalled_model():
    with pytest.raises(ValueError, match="is not installed"):
        serve_manager.start("mineru2.5", port=18888)


def test_start_refuses_adapter_without_serve_command(monkeypatch):
    # All 8 default adapters now have a `serve_command` (local through vLLM/Docker): the "no
    # serving command" case is still a real branch of `serve_manager.start` (e.g. a future
    # recipe-only adapter) and must be covered by forcing it through monkeypatch.
    _fake_installed("glm-ocr")
    monkeypatch.setattr(
        "app.services.model_adapters.GlmOcrAdapter.serve_command",
        lambda self, model_path, port: None,
    )
    with pytest.raises(ValueError, match="serving command"):
        serve_manager.start("glm-ocr", port=18888)


def test_start_stop_lifecycle(monkeypatch):
    _fake_installed("mineru2.5")

    long_lived = _fake_serve_argv("mineru2.5")
    monkeypatch.setattr(
        "app.services.model_adapters.MinerU2_5Adapter.serve_command",
        lambda self, model_path, port: long_lived,
    )

    status = serve_manager.start("mineru2.5", port=18888)
    assert status.running is True
    assert status.adapter_id == "mineru2.5"
    assert status.pid is not None

    live = serve_manager.get_status()
    assert live.running is True
    assert live.adapter_id == "mineru2.5"

    stopped = serve_manager.stop()
    assert stopped.running is False


def test_start_stops_previous_server_first(monkeypatch):
    _fake_installed("mineru2.5")
    _fake_installed("dots-ocr")
    long_lived = _fake_serve_argv("dots-ocr")
    monkeypatch.setattr(
        "app.services.model_adapters.MinerU2_5Adapter.serve_command",
        lambda self, model_path, port: long_lived,
    )
    monkeypatch.setattr(
        "app.services.model_adapters.DotsOcrAdapter.serve_command",
        lambda self, model_path, port: long_lived,
    )

    first = serve_manager.start("mineru2.5", port=18888)
    first_proc = serve_manager._ACTIVE_PROC
    assert first_proc is not None
    second = serve_manager.start("dots-ocr", port=18889)

    assert second.adapter_id == "dots-ocr"
    # Check directly the exit state of the process collected by Popen: checking the PID with
    # kill(0) is subject to PID reuse and varies between Linux and macOS.
    assert first_proc.poll() is not None


def test_status_and_stop_recover_persisted_server(monkeypatch):
    _fake_installed("mineru2.5")
    long_lived = _fake_serve_argv("mineru2.5")
    monkeypatch.setattr(
        "app.services.model_adapters.MinerU2_5Adapter.serve_command",
        lambda self, model_path, port: long_lived,
    )

    started = serve_manager.start("mineru2.5", port=18887)
    assert started.running is True
    # Simulate the backend's Python process being restarted: the server stays alive and is found
    # again from the row persisted in jobs.
    serve_manager._ACTIVE_PROC = None
    serve_manager._ACTIVE_INFO = {}
    recovered = serve_manager.get_status()
    assert recovered.running is True
    assert recovered.pid == started.pid
    assert recovered.port == 18887

    stopped = serve_manager.stop()
    assert stopped.running is False


def test_reconcile_marks_dead_persisted_server_failed():
    init_db()
    from app.db import connect

    with connect() as conn:
        cur = conn.execute(
            "INSERT INTO jobs(kind, provider, pid, process_group, state, command_json, "
            "recovery_strategy) VALUES('serve', 'local', 99999999, 99999999, 'running', ?, 'pid-process-group')",
            ('{"adapter_id":"mineru2.5","port":18886}',),
        )
        job_id = cur.lastrowid

    serve_manager.reconcile_jobs()

    with connect() as conn:
        row = conn.execute("SELECT state, error FROM jobs WHERE id=?", (job_id,)).fetchone()
    assert row["state"] == "failed"
    assert "no longer present" in row["error"]


def test_start_endpoint_activates_inference_config(monkeypatch):
    _fake_installed("mineru2.5")
    long_lived = _fake_serve_argv("mineru2.5")
    monkeypatch.setattr(
        "app.services.model_adapters.MinerU2_5Adapter.serve_command",
        lambda self, model_path, port: long_lived,
    )

    with TestClient(app) as client:
        # The start is asynchronous (202): preparing the environment can last minutes and does
        # not fit inside an HTTP request. The route answers "taken on" at once, and the state
        # tells the rest.
        res = client.post("/api/models/mineru2.5/serve/start", json={"port": 18890})
        assert res.status_code == 202
        data = res.json()
        assert data["starting"] is True
        assert data["adapter_id"] == "mineru2.5"

        from app.services import inference as infmod

        cfg = infmod.get_inference_config()
        assert cfg["adapter_id"] == "mineru2.5"
        assert cfg["url"] == "http://127.0.0.1:18890/v1"
        assert cfg["model"] == "mineru2.5"

        status = _wait_for(lambda: client.get("/api/models/serve/status").json(), "running")
        assert status["running"] is True
        # A live process does not mean an endpoint that answers: as long as the port is silent,
        # the phase stays "loading" and the UI does not promise a ready server.
        assert status["phase"] == "loading"
        assert status["ready"] is False

        stop_res = client.post("/api/models/serve/stop")
        assert stop_res.status_code == 200
        assert stop_res.json()["running"] is False


def test_start_reports_failure_through_status(monkeypatch):
    """A failed start must reach whoever is watching: the POST has already returned."""
    _fake_installed("mineru2.5")
    monkeypatch.setattr(
        "app.services.model_adapters.MinerU2_5Adapter.serve_command",
        lambda self, model_path, port: ["/non/esiste/affatto"],
    )

    with TestClient(app) as client:
        res = client.post("/api/models/mineru2.5/serve/start", json={"port": 18895})
        assert res.status_code == 202

        status = _wait_for(
            lambda: client.get("/api/models/serve/status").json(),
            lambda s: s["phase"] == "failed",
        )
        assert status["running"] is False
        assert status["error"]

        # The failed attempt does not block the next one.
        again = client.post("/api/models/mineru2.5/serve/start", json={"port": 18895})
        assert again.status_code == 202


def test_generic_vllm_adapter_auto_provisions_runtime_when_missing(monkeypatch):
    # No manual step: when vLLM is not on the PATH and there is no explicit override, `start()`
    # must prepare the shared environment by itself before launching the subprocess — never ask
    # the user to install it.
    _fake_installed("mineru2.5")
    monkeypatch.setattr(
        "app.services.model_adapters.MinerU2_5Adapter.serve_command",
        lambda self, model_path, port: ["vllm", "serve", model_path],
    )
    monkeypatch.setattr("app.services.serve_manager.shutil.which", lambda name: None)
    calls: list[str] = []
    monkeypatch.setattr(
        "app.services.serve_manager.local_runtime.ensure_ready",
        lambda: calls.append("ensure_ready"),
    )
    monkeypatch.setattr("app.services.serve_manager.local_runtime.is_ready", lambda: True)
    monkeypatch.setattr(
        "app.services.serve_manager.local_runtime.bin_dir",
        lambda: __import__("pathlib").Path("/fake/vllm-runtime/bin"),
    )
    captured: list[tuple[list[str], dict | None]] = []

    class FakeProc:
        def __init__(self, *args, **kwargs):
            captured.append((list(args[0]), kwargs.get("env")))
            self.pid = 4242

        def poll(self):
            return None

    monkeypatch.setattr("app.services.serve_manager.subprocess.Popen", FakeProc)

    serve_manager.start("mineru2.5", port=18891)

    assert calls == ["ensure_ready"]
    launch_env = next(env for argv, env in captured if argv[:2] == ["vllm", "serve"])
    assert launch_env["PATH"].startswith("/fake/vllm-runtime/bin")
    assert launch_env["NVCC_PREPEND_FLAGS"] == "-allow-unsupported-compiler"


def test_generic_vllm_adapter_skips_provisioning_when_already_on_path(monkeypatch):
    _fake_installed("mineru2.5")
    monkeypatch.setattr(
        "app.services.model_adapters.MinerU2_5Adapter.serve_command",
        lambda self, model_path, port: ["vllm", "serve", model_path],
    )
    monkeypatch.setattr("app.services.serve_manager.shutil.which", lambda name: "/usr/bin/vllm")
    calls: list[str] = []
    monkeypatch.setattr(
        "app.services.serve_manager.local_runtime.ensure_ready",
        lambda: calls.append("ensure_ready"),
    )

    class FakeProc:
        def __init__(self, *args, **kwargs):
            self.pid = 4243

        def poll(self):
            return None

    monkeypatch.setattr("app.services.serve_manager.subprocess.Popen", FakeProc)

    serve_manager.start("mineru2.5", port=18892)

    assert calls == []


def test_monkeyocrv2_auto_prepares_repo_and_runtime_when_unset(monkeypatch):
    _fake_installed("monkeyocrv2-parsing")
    monkeypatch.setattr("app.services.serve_manager.config.TRAIN_REPO", "")
    monkeypatch.setattr("app.services.serve_manager.config.TRAIN_PYTHON", "")
    monkeypatch.setattr("app.services.serve_manager.config.SERVE_PYTHON", "")
    calls: list[str] = []
    monkeypatch.setattr(
        "app.services.serve_manager.vendor_repos.ensure_monkeyocrv2_repo",
        lambda: (calls.append("repo"), __import__("pathlib").Path("/fake/vendor/MonkeyOCRv2"))[1],
    )
    monkeypatch.setattr(
        "app.services.serve_manager.local_runtime.ensure_ready",
        lambda: calls.append("runtime"),
    )
    monkeypatch.setattr(
        "app.services.serve_manager.local_runtime.python_bin",
        lambda: __import__("pathlib").Path("/fake/vllm-runtime/bin/python"),
    )
    monkeypatch.setattr(
        "app.services.serve_manager.ensure_draft",
        lambda adapter_id: (calls.append("draft"), __import__("pathlib").Path("/fake/models/draft"))[1],
    )
    captured: list[tuple[list[str], dict | None]] = []

    class FakeProc:
        def __init__(self, *args, **kwargs):
            captured.append((list(args[0]), kwargs.get("env")))
            self.pid = 4244

        def poll(self):
            return None

    monkeypatch.setattr("app.services.serve_manager.subprocess.Popen", FakeProc)

    serve_manager.start("monkeyocrv2-parsing", port=18893)

    assert "repo" in calls and "runtime" in calls and "draft" in calls
    launch_env = next(
        env for argv, env in captured if argv and argv[0].endswith("scripts/serve_model.sh")
    )
    assert launch_env["TABULARIUM_TRAIN_REPO"] == "/fake/vendor/MonkeyOCRv2"
    assert launch_env["TABULARIUM_TRAIN_PYTHON"] == "/fake/vllm-runtime/bin/python"
    # Official DFlash: the draft reaches `scripts/serve_model.sh` through env, which passes it
    # on to `serve.py -d` (README §vLLM Serving).
    assert launch_env["TABULARIUM_MONKEY_DFLASH_DRAFT"] == "/fake/models/draft"


def test_monkeyocrv2_respects_existing_manual_overrides(monkeypatch):
    # Whoever already has a checkout/environment of their own must not see it replaced.
    _fake_installed("monkeyocrv2-parsing")
    monkeypatch.setattr("app.services.serve_manager.config.TRAIN_REPO", "/my/own/MonkeyOCRv2")
    monkeypatch.setattr("app.services.serve_manager.config.TRAIN_PYTHON", "/my/own/env/bin/python")
    calls: list[str] = []
    monkeypatch.setattr(
        "app.services.serve_manager.vendor_repos.ensure_monkeyocrv2_repo",
        lambda: calls.append("repo"),
    )
    monkeypatch.setattr(
        "app.services.serve_manager.local_runtime.ensure_ready",
        lambda: calls.append("runtime"),
    )
    monkeypatch.setattr(
        "app.services.serve_manager.ensure_draft",
        lambda adapter_id: (calls.append("draft"), None)[1],
    )

    class FakeProc:
        def __init__(self, *args, **kwargs):
            self.pid = 4245

        def poll(self):
            return None

    monkeypatch.setattr("app.services.serve_manager.subprocess.Popen", FakeProc)

    serve_manager.start("monkeyocrv2-parsing", port=18894)

    # The DFlash draft is independent of the manual repo/environment overrides: whoever brings
    # their own checkout still wants the official acceleration.
    assert calls == ["draft"]


def test_monkeyocrv2_serves_without_dflash_when_draft_unavailable(monkeypatch):
    """The draft is an acceleration, not a requirement: when it is missing the model is served
    all the same.
    """
    _fake_installed("monkeyocrv2-parsing")
    monkeypatch.setattr("app.services.serve_manager.config.TRAIN_REPO", "/my/own/MonkeyOCRv2")
    monkeypatch.setattr("app.services.serve_manager.config.TRAIN_PYTHON", "/my/own/env/bin/python")
    monkeypatch.setattr("app.services.serve_manager.ensure_draft", lambda adapter_id: None)
    captured: list[tuple[list[str], dict | None]] = []

    class FakeProc:
        def __init__(self, *args, **kwargs):
            captured.append((list(args[0]), kwargs.get("env")))
            self.pid = 4246

        def poll(self):
            return None

    monkeypatch.setattr("app.services.serve_manager.subprocess.Popen", FakeProc)

    serve_manager.start("monkeyocrv2-parsing", port=18895)

    launch_env = next(
        env for argv, env in captured if argv and argv[0].endswith("scripts/serve_model.sh")
    )
    assert "TABULARIUM_MONKEY_DFLASH_DRAFT" not in launch_env


def test_monkeyocrv2_skips_draft_when_dflash_disabled(monkeypatch):
    _fake_installed("monkeyocrv2-parsing")
    monkeypatch.setattr("app.services.serve_manager.config.TRAIN_REPO", "/my/own/MonkeyOCRv2")
    monkeypatch.setattr("app.services.serve_manager.config.TRAIN_PYTHON", "/my/own/env/bin/python")
    monkeypatch.setattr("app.services.serve_manager.config.MONKEY_DFLASH", False)
    monkeypatch.setattr(
        "app.services.model_settings.get_settings",
        lambda _adapter_id: {
            "effective": {"workflow": {"dflash_enabled": False}},
            "overrides": {"workflow": {"dflash_enabled": False}},
        },
    )
    calls: list[str] = []
    monkeypatch.setattr(
        "app.services.serve_manager.ensure_draft",
        lambda adapter_id: calls.append("draft"),
    )

    class FakeProc:
        def __init__(self, *args, **kwargs):
            self.pid = 4247

        def poll(self):
            return None

    monkeypatch.setattr("app.services.serve_manager.subprocess.Popen", FakeProc)

    serve_manager.start("monkeyocrv2-parsing", port=18896)

    assert calls == []


def test_start_async_retries_without_dflash_when_the_draft_does_not_fit(monkeypatch):
    """The draft enters the `--gpu-memory-utilization` budget: on a tight GPU it leaves the KV
    cache less than `--max-model-len` needs and vLLM exits during the sizing, tens of seconds
    after the launch. DFlash is an acceleration: better to restart without it than to be left
    without a model.
    """
    import threading

    serve_manager._STARTING_INFO = {}
    serve_manager._ACTIVE_PROC = None
    attempts: list[bool | None] = []
    done = threading.Event()

    def fake_start(adapter_id, port=8888, owner_id=None, dflash=None):
        attempts.append(dflash)
        serve_manager._ACTIVE_INFO = {"dflash": dflash is not False}
        if len(attempts) == 2:
            done.set()
        return serve_manager.get_status()

    monkeypatch.setattr(serve_manager, "start", fake_start)
    monkeypatch.setattr(serve_manager, "is_installed", lambda adapter_id: True)
    # First attempt: dead before serving. Second: no draft, no watch.
    monkeypatch.setattr(serve_manager, "_died_before_serving", lambda port, **kw: True)
    marked: list[str] = []
    monkeypatch.setattr(
        serve_manager, "mark_draft_unusable", lambda adapter_id, reason: marked.append(reason)
    )

    serve_manager.start_async("monkeyocrv2-parsing", port=18897)
    assert done.wait(timeout=5.0), attempts
    assert attempts == [None, False]
    # The failure must be remembered: the next start must not pay again for the ~90 s of the
    # attempt with DFlash.
    assert len(marked) == 1 and "VRAM" in marked[0]


def test_start_async_leaves_a_working_dflash_server_alone(monkeypatch):
    serve_manager._STARTING_INFO = {}
    serve_manager._ACTIVE_PROC = None
    calls: list[bool | None] = []

    def fake_start(adapter_id, port=8888, owner_id=None, dflash=None):
        calls.append(dflash)
        serve_manager._ACTIVE_INFO = {"dflash": True}
        return serve_manager.get_status()

    monkeypatch.setattr(serve_manager, "start", fake_start)
    monkeypatch.setattr(serve_manager, "is_installed", lambda adapter_id: True)
    monkeypatch.setattr(serve_manager, "_died_before_serving", lambda port, **kw: False)

    serve_manager.start_async("monkeyocrv2-parsing", port=18898)
    time.sleep(0.3)
    assert calls == [None]


def test_cpu_offload_is_computed_only_when_the_checkpoint_does_not_fit(monkeypatch):
    """`--cpu-offload-gb` is the difference between "does not start" and "starts more slowly":
    it must be added only when needed, so the models that fit do not pay PCIe bandwidth for
    nothing. Measured on an 8 GB GPU: DeepSeek-OCR-2 (weights 6.33 GiB) without offload gives
    a KV cache of -1.03 GiB; MonkeyOCRv2 (1.92 GiB) fits comfortably.
    """
    monkeypatch.setattr(
        "app.services.trainer_metrics.gpu_snapshot",
        lambda: [{"memory_total": 8188, "memory_used": 4986}],
    )
    gib = 1024 ** 3

    assert serve_manager.cpu_offload_gib(int(6.32 * gib)) > 0
    assert serve_manager.cpu_offload_gib(int(1.92 * gib)) == 0
    assert serve_manager.cpu_offload_gib(None) == 0
    # The memory occupied now does not count: `start()` stops the previous server before
    # launching the new one.
    monkeypatch.setattr(
        "app.services.trainer_metrics.gpu_snapshot",
        lambda: [{"memory_total": 8188, "memory_used": 0}],
    )
    assert serve_manager.cpu_offload_gib(int(1.92 * gib)) == 0


def test_cpu_offload_never_exceeds_the_weights_themselves(monkeypatch):
    """Beyond the weights there is nothing to move: when that is not enough, the model is not
    for this machine and the registry's VRAM warning already says so."""
    monkeypatch.setattr(
        "app.services.trainer_metrics.gpu_snapshot",
        lambda: [{"memory_total": 4096, "memory_used": 0}],
    )
    weights_gib = 20
    assert serve_manager.cpu_offload_gib(weights_gib * 1024 ** 3) == weights_gib


def test_no_gpu_detected_means_no_offload_guess(monkeypatch):
    monkeypatch.setattr("app.services.trainer_metrics.gpu_snapshot", lambda: [])
    assert serve_manager.cpu_offload_gib(10 * 1024 ** 3) == 0


def test_docker_backed_adapter_pulls_its_image_as_a_declared_phase(monkeypatch):
    """The dedicated vLLM image weighs about ten GB: without a phase of its own, `docker run`
    downloads it in silence and the start looks stuck."""
    _fake_installed("unlimited-ocr")
    monkeypatch.setattr(serve_manager, "docker_gpu_blocker", lambda: None)
    pulled: list[str] = []
    monkeypatch.setattr(serve_manager, "_docker_image_present", lambda image: False)
    monkeypatch.setattr(
        serve_manager, "_docker_pull", lambda image, adapter_id: pulled.append(image)
    )
    phases: list[str] = []
    real_set_phase = serve_manager._set_phase
    monkeypatch.setattr(
        serve_manager,
        "_set_phase",
        lambda adapter_id, phase, error=None: (phases.append(phase), real_set_phase(adapter_id, phase, error))[1],
    )

    class FakeProc:
        def __init__(self, *args, **kwargs):
            self.pid = 4248

        def poll(self):
            return None

    monkeypatch.setattr("app.services.serve_manager.subprocess.Popen", FakeProc)

    serve_manager.start("unlimited-ocr", port=18899)

    assert pulled == ["vllm/vllm-openai:unlimited-ocr"]
    assert "preparing_image" in phases
    assert "preparing_image" in serve_manager.PHASES


def test_an_already_present_image_is_not_pulled_again(monkeypatch):
    _fake_installed("unlimited-ocr")
    monkeypatch.setattr(serve_manager, "docker_gpu_blocker", lambda: None)
    pulled: list[str] = []
    monkeypatch.setattr(serve_manager, "_docker_image_present", lambda image: True)
    monkeypatch.setattr(
        serve_manager, "_docker_pull", lambda image, adapter_id: pulled.append(image)
    )

    class FakeProc:
        def __init__(self, *args, **kwargs):
            self.pid = 4249

        def poll(self):
            return None

    monkeypatch.setattr("app.services.serve_manager.subprocess.Popen", FakeProc)

    serve_manager.start("unlimited-ocr", port=18900)

    assert pulled == []


def test_docker_adapter_refuses_with_an_actionable_message_without_the_nvidia_toolkit(monkeypatch):
    """`docker run --gpus all` exits with code 125 and "could not select device driver":
    unreadable. The prerequisite is of the system and we cannot install it ourselves, but we can
    say so before spending the start."""
    _fake_installed("unlimited-ocr")
    monkeypatch.setattr(
        "app.services.serve_manager.shutil.which",
        lambda name: "/usr/bin/docker" if name == "docker" else None,
    )

    with pytest.raises(RuntimeError) as exc:
        serve_manager.start("unlimited-ocr", port=18901)

    message = str(exc.value)
    assert "nvidia-container-toolkit" in message
    assert "Cloud" in message  # the practicable alternative, not only the problem


def test_docker_adapter_refuses_when_docker_itself_is_absent(monkeypatch):
    _fake_installed("unlimited-ocr")
    monkeypatch.setattr("app.services.serve_manager.shutil.which", lambda name: None)

    with pytest.raises(RuntimeError) as exc:
        serve_manager.start("unlimited-ocr", port=18902)

    assert "Docker is not installed" in str(exc.value)


def test_prerequisites_are_declared_in_the_registry_before_the_click(monkeypatch):
    monkeypatch.setattr(
        "app.services.serve_manager.shutil.which",
        lambda name: "/usr/bin/docker" if name == "docker" else None,
    )
    items = {m["adapter_id"]: m for m in model_registry.list_models()}
    assert items["unlimited-ocr"]["local_serve_blocker"] == "nvidia_container_toolkit_missing"
    # The adapters that do not go through Docker do not inherit the block.
    assert items["monkeyocrv2-parsing"]["local_serve_blocker"] is None


def test_a_leftover_server_of_ours_is_reclaimed_without_asking(monkeypatch):
    """A server of ours left orphan is not the user's problem: the job registry has lost track
    of it, but it is still up to stop-before-start to deal with it. It is terminated and we
    go on."""
    _fake_installed("monkeyocrv2-parsing")
    monkeypatch.setattr("app.services.serve_manager.config.TRAIN_REPO", "/my/own/MonkeyOCRv2")
    monkeypatch.setattr("app.services.serve_manager.config.TRAIN_PYTHON", "/my/own/env/bin/python")
    monkeypatch.setattr("app.services.serve_manager.ensure_draft", lambda adapter_id: None)
    freed: list[int] = []
    busy = {"value": True}
    monkeypatch.setattr(serve_manager, "_port_in_use", lambda port: busy["value"])
    monkeypatch.setattr(serve_manager, "_port_holder", lambda port: "4242")
    monkeypatch.setattr(serve_manager, "_is_our_serving_process", lambda pid: True)

    def fake_terminate(pid, process_group=None, timeout=20.0):
        freed.append(int(pid))
        busy["value"] = False
        return True

    monkeypatch.setattr(serve_manager, "_terminate", fake_terminate)

    class FakeProc:
        def __init__(self, *args, **kwargs):
            self.pid = 4251

        def poll(self):
            return None

    monkeypatch.setattr("app.services.serve_manager.subprocess.Popen", FakeProc)

    serve_manager.start("monkeyocrv2-parsing", port=18905)

    assert 4242 in freed


def test_a_foreign_process_on_the_port_is_never_killed(monkeypatch):
    """A Jupyter or a server of the user's on the same port is not touched: here one does have
    to say so instead of acting."""
    _fake_installed("monkeyocrv2-parsing")
    monkeypatch.setattr("app.services.serve_manager.config.TRAIN_REPO", "/my/own/MonkeyOCRv2")
    monkeypatch.setattr("app.services.serve_manager.config.TRAIN_PYTHON", "/my/own/env/bin/python")
    monkeypatch.setattr("app.services.serve_manager.ensure_draft", lambda adapter_id: None)
    monkeypatch.setattr(serve_manager, "_port_in_use", lambda port: True)
    monkeypatch.setattr(serve_manager, "_port_holder", lambda port: "4242")
    monkeypatch.setattr(serve_manager, "_is_our_serving_process", lambda pid: False)
    monkeypatch.setattr(
        serve_manager,
        "_terminate",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("someone else's process is not stopped")),
    )

    class FakeProc:
        def __init__(self, *args, **kwargs):
            raise AssertionError("must not even try to launch")

    monkeypatch.setattr("app.services.serve_manager.subprocess.Popen", FakeProc)

    with pytest.raises(RuntimeError) as exc:
        serve_manager.start("monkeyocrv2-parsing", port=18903)

    message = str(exc.value)
    assert "18903" in message
    assert "4242" in message


def test_a_free_port_does_not_block_the_start(monkeypatch):
    _fake_installed("monkeyocrv2-parsing")
    monkeypatch.setattr("app.services.serve_manager.config.TRAIN_REPO", "/my/own/MonkeyOCRv2")
    monkeypatch.setattr("app.services.serve_manager.config.TRAIN_PYTHON", "/my/own/env/bin/python")
    monkeypatch.setattr("app.services.serve_manager.ensure_draft", lambda adapter_id: None)
    monkeypatch.setattr(serve_manager, "_port_in_use", lambda port: False)
    launched: list[int] = []

    class FakeProc:
        def __init__(self, *args, **kwargs):
            launched.append(1)
            self.pid = 4250

        def poll(self):
            return None

    monkeypatch.setattr("app.services.serve_manager.subprocess.Popen", FakeProc)

    serve_manager.start("monkeyocrv2-parsing", port=18904)

    assert launched == [1]


def test_stop_waits_for_the_process_to_actually_exit(monkeypatch):
    """Returning at the SIGTERM instead of at the process's death made the new model start on a
    port still open: `Address already in use`."""
    alive = {"value": True}
    signals: list[int] = []

    def fake_kill(pid, sig):
        if sig == 0:
            if alive["value"]:
                return
            raise ProcessLookupError
        signals.append(sig)
        alive["value"] = False

    monkeypatch.setattr(serve_manager.os, "kill", fake_kill)
    monkeypatch.setattr(serve_manager.os, "killpg", fake_kill)
    monkeypatch.setattr(serve_manager.os, "getpgid", lambda pid: pid)

    assert serve_manager._terminate(4242, 4242, timeout=5.0) is True
    assert signals and signals[0] == serve_manager.signal.SIGTERM


def test_stop_escalates_to_sigkill_when_sigterm_is_ignored(monkeypatch):
    """One model at a time is a VRAM constraint, not a preference."""
    monkeypatch.setattr(serve_manager, "_pid_alive", lambda pid: True)
    signals: list[int] = []

    def fake_kill(pid, sig):
        if sig == 0:
            return  # always alive
        signals.append(sig)

    monkeypatch.setattr(serve_manager.os, "kill", fake_kill)
    monkeypatch.setattr(serve_manager.os, "killpg", fake_kill)
    monkeypatch.setattr(serve_manager.os, "getpgid", lambda pid: pid)

    assert serve_manager._terminate(4242, 4242, timeout=0.5) is False
    assert serve_manager.signal.SIGKILL in signals


def test_stop_never_signals_a_process_it_cannot_attribute(monkeypatch):
    """PID numbers are recycled: a row in `jobs` written before the machine restarted can point
    today to any process of the user. The job is marked stopped, the process is not touched."""
    import subprocess as sp

    stranger = sp.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    try:
        serve_manager._ACTIVE_PROC = None
        serve_manager._ACTIVE_INFO = {}
        monkeypatch.setattr(
            serve_manager,
            "_persisted_running",
            lambda: {"id": 1, "pid": stranger.pid, "process_group": stranger.pid,
                     "adapter_id": "mineru2.5", "port": 18906, "log_path": ""},
        )

        serve_manager.stop()

        assert stranger.poll() is None, "a process that is not ours was terminated"
    finally:
        stranger.kill()
        stranger.wait(timeout=5)


def test_apple_silicon_serves_through_mlx_and_does_not_need_the_registry_download(monkeypatch):
    """On Apple Silicon the local path is MLX: `mlx-vlm` downloads the weights from the Hugging
    Face cache, so serving a model does not require the download in the registry. Blocking the
    start with "download it first" would make the only local path that exists on a Mac unusable."""
    from app.services import mlx_runtime

    monkeypatch.setattr(
        serve_manager.hardware,
        "pick_serve_runtime",
        lambda capabilities, machine=None: serve_manager.hardware.RUNTIME_MLX,
    )
    ensured: list[bool] = []
    monkeypatch.setattr(mlx_runtime, "ensure_ready", lambda: ensured.append(True))
    monkeypatch.setattr(mlx_runtime, "python_bin", lambda: Path("/tmp/mlx-python"))

    captured: dict = {}

    class FakeProc:
        pid = 4321

        def poll(self):
            return None

    def fake_popen(argv, **kwargs):
        captured["argv"] = argv
        return FakeProc()

    monkeypatch.setattr(serve_manager.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(serve_manager, "_reclaim_port", lambda port, settle=10.0: None)
    monkeypatch.setattr(serve_manager, "_set_phase", lambda *a, **k: None)
    monkeypatch.setattr(serve_manager, "is_installed", lambda adapter_id: False)
    monkeypatch.setattr(serve_manager, "_pid_alive", lambda pid: True)

    serve_manager.start("paddleocr-vl", port=18907)

    argv = captured["argv"]
    assert ensured == [True], "the MLX environment must be prepared, not assumed ready"
    assert argv[1:] == [
        "-m",
        "mlx_vlm.server",
        "--model",
        "mlx-community/PaddleOCR-VL-1.8-8bit",
        "--host",
        "127.0.0.1",
        "--port",
        "18907",
    ], argv


def test_apple_silicon_serves_unlimited_ocr_through_the_dedicated_server(monkeypatch):
    """The standard MLX server does not inject the image for the `unlimited_ocr` architecture
    (measured: `prompt_tokens` stays equal to the text alone). So Unlimited-OCR uses a dedicated
    server, which exposes the same OpenAI interface but rests on the `mlx_vlm.generate` API; the
    default is the bf16 variant."""
    from app.services import mlx_runtime

    monkeypatch.setattr(
        serve_manager.hardware,
        "pick_serve_runtime",
        lambda capabilities, machine=None: serve_manager.hardware.RUNTIME_MLX,
    )
    monkeypatch.setattr(mlx_runtime, "ensure_ready", lambda: None)
    monkeypatch.setattr(mlx_runtime, "python_bin", lambda: Path("/tmp/mlx-python"))
    # The variant depends on the memory: bf16 fits on a 24 GB Mac.
    monkeypatch.setattr(
        serve_manager.hardware,
        "summary",
        lambda: {
            "apple_silicon": True, "cuda": {"devices": []}, "memory_gb": 24.0,
            "runtimes": {"vllm": {"supported": False}, "mlx-vlm": {"supported": True}},
            "usable_runtimes": ["mlx-vlm"],
        },
    )

    captured: dict = {}

    class FakeProc:
        pid = 4322

        def poll(self):
            return None

    def fake_popen(argv, **kwargs):
        captured["argv"] = argv
        return FakeProc()

    monkeypatch.setattr(serve_manager.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(serve_manager, "_reclaim_port", lambda port, settle=10.0: None)
    monkeypatch.setattr(serve_manager, "_set_phase", lambda *a, **k: None)
    monkeypatch.setattr(serve_manager, "is_installed", lambda adapter_id: False)
    monkeypatch.setattr(serve_manager, "_pid_alive", lambda pid: True)

    serve_manager.start("unlimited-ocr", port=18908)

    argv = captured["argv"]
    assert argv[1].endswith("unlimited_ocr_mlx_server.py"), argv
    assert argv[argv.index("--model") + 1] == "mlx-community/Unlimited-OCR-bf16"
    # On a large Mac the MLX cache stays as it is.
    assert "--cache-limit-gb" not in argv
    assert argv[argv.index("--port") + 1] == "18908"


def test_serve_start_names_the_mlx_variant_the_server_loads(monkeypatch):
    """The name asked of the server must be the variant the server loads: without a saved
    choice, on an 8 GB Mac it is the 8-bit one, not the default bf16 (otherwise every request
    is a 404)."""
    from app.services import hardware, inference as infmod

    small_mac = {
        "apple_silicon": True, "cuda": {"devices": []}, "memory_gb": 8.0,
        "runtimes": {"vllm": {"supported": False}, "mlx-vlm": {"supported": True}},
        "usable_runtimes": ["mlx-vlm"],
    }
    monkeypatch.setattr(hardware, "summary", lambda: small_mac)
    monkeypatch.setattr(hardware, "pick_serve_runtime", lambda capabilities, machine=None: hardware.RUNTIME_MLX)
    monkeypatch.setattr(
        serve_manager, "start_async",
        lambda adapter_id, port, owner_id=None: serve_manager.ServeStatus(
            running=False, starting=True, adapter_id=adapter_id, port=port,
        ),
    )
    with TestClient(app) as client:
        res = client.post("/api/models/unlimited-ocr/serve/start", json={"port": 18911})
        assert res.status_code == 202
        assert infmod.get_inference_config()["model"] == "mlx-community/Unlimited-OCR-8bit"


def test_small_mac_serves_unlimited_ocr_without_the_mlx_buffer_cache(monkeypatch):
    """On 8 GB MLX's buffer cache takes the GPU into a timeout: the dedicated server starts with
    the cache off, and with the 8-bit variant."""
    from app.services import mlx_runtime

    monkeypatch.setattr(
        serve_manager.hardware, "pick_serve_runtime",
        lambda capabilities, machine=None: serve_manager.hardware.RUNTIME_MLX,
    )
    monkeypatch.setattr(
        serve_manager.hardware, "summary",
        lambda: {
            "apple_silicon": True, "cuda": {"devices": []}, "memory_gb": 8.0,
            "runtimes": {"vllm": {"supported": False}, "mlx-vlm": {"supported": True}},
            "usable_runtimes": ["mlx-vlm"],
        },
    )
    monkeypatch.setattr(mlx_runtime, "ensure_ready", lambda: None)
    monkeypatch.setattr(mlx_runtime, "python_bin", lambda: Path("/tmp/mlx-python"))
    captured: dict = {}

    class FakeProc:
        pid = 4323

        def poll(self):
            return None

    def fake_popen(argv, **kwargs):
        captured["argv"] = argv
        return FakeProc()

    monkeypatch.setattr(serve_manager.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(serve_manager, "_reclaim_port", lambda port, settle=10.0: None)
    monkeypatch.setattr(serve_manager, "_set_phase", lambda *a, **k: None)
    monkeypatch.setattr(serve_manager, "is_installed", lambda adapter_id: False)
    monkeypatch.setattr(serve_manager, "_pid_alive", lambda pid: True)

    serve_manager.start("unlimited-ocr", port=18912)

    argv = captured["argv"]
    assert argv[argv.index("--model") + 1] == "mlx-community/Unlimited-OCR-8bit"
    assert argv[argv.index("--cache-limit-gb") + 1] == "0"


def test_a_crash_is_still_reported_at_the_next_poll(monkeypatch):
    class Dead:
        pid = 1

        def poll(self):
            return 7

    monkeypatch.setattr(serve_manager, "_STARTING_INFO", {})
    monkeypatch.setattr(serve_manager, "_ACTIVE_PROC", Dead())
    monkeypatch.setattr(serve_manager, "_ACTIVE_INFO", {"adapter_id": "monkeyocrv2-parsing", "port": 8888})
    first = serve_manager.get_status()
    again = serve_manager.get_status()
    assert first.error and again.error == first.error
    assert not again.running and not again.starting
    assert serve_manager.progress(again)["phase"] == "failed"
    serve_manager.stop()
    assert serve_manager.get_status().error is None
