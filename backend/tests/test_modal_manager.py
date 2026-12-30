from __future__ import annotations

import json

from app import db
from app.services import custom_models, modal_manager, model_settings


def test_teleocr_has_a_modal_template():
    template = modal_manager.TEMPLATES["teleocr"]
    assert template.label == "TeleOCR"
    assert template.app_name == "tabularium-teleocr"
    assert template.script.name == "modal_teleocr.py"


def test_modal_templates_leave_input_concurrency_at_platform_default_unless_tuned():
    # Modal assigns one input per container by default. A higher limit is an explicit per-model
    # setting, passed through TABULARIUM_SERVE_MAX_NUM_SEQS in the shared modal_common helper.
    common_source = (modal_manager.REPO_ROOT / "scripts" / "cloud" / "modal_common.py").read_text(
        encoding="utf-8"
    )
    assert 'os.environ.get("TABULARIUM_SERVE_MAX_NUM_SEQS", "1")' in common_source
    for template in modal_manager.TEMPLATES.values():
        source = template.script.read_text(encoding="utf-8")
        assert "from modal_common import" in source
        assert "MAX_INPUTS" in source
        assert "@modal.concurrent(max_inputs=MAX_INPUTS)" in source


def test_modal_deploy_receives_saved_model_serving_overrides(monkeypatch):
    template = modal_manager.TEMPLATES["teleocr"]
    captured = {}
    monkeypatch.setattr(modal_manager, "_template", lambda _template_id: template)
    monkeypatch.setattr(modal_manager, "_start", lambda *args, **kwargs: captured.update(kwargs))
    monkeypatch.setattr(modal_manager.os, "environ", {})
    monkeypatch.setattr(
        model_settings,
        "get_settings",
        lambda _adapter_id: {
            "overrides": {
                "serving": {
                    "dtype": "half",
                    "gpu_memory_utilization": 0.8,
                    "max_model_len": 8192,
                    "max_num_seqs": 2,
                    "max_num_batched_tokens": 4096,
                }
            },
            "effective": {"serving": {"max_model_len": 8192}},
        },
    )

    modal_manager.start_deploy("teleocr", api_key="k", keep_warm=False)

    assert captured["env"]["TABULARIUM_SERVE_GPU_MEMORY_UTILIZATION"] == "0.8"
    assert captured["env"]["TABULARIUM_SERVE_DTYPE"] == "half"
    assert captured["env"]["TABULARIUM_SERVE_MAX_MODEL_LEN"] == "8192"
    assert captured["env"]["TABULARIUM_SERVE_MAX_NUM_SEQS"] == "2"
    assert captured["env"]["TABULARIUM_SERVE_MAX_NUM_BATCHED_TOKENS"] == "4096"
    assert captured["env"]["TABULARIUM_MODAL_MAX_INPUTS"] == "2"
    assert captured["env"]["TABULARIUM_TELEOCR_SETTINGS"] == '{"serving": {"max_model_len": 8192}}'


def test_glm_modal_deploy_receives_the_configured_mtp_value(monkeypatch):
    template = modal_manager.TEMPLATES["glm-ocr"]
    captured = {}
    monkeypatch.setattr(modal_manager, "_template", lambda _template_id: template)
    monkeypatch.setattr(modal_manager, "_start", lambda *args, **kwargs: captured.update(kwargs))
    monkeypatch.setattr(modal_manager.os, "environ", {})
    monkeypatch.setattr(
        model_settings,
        "get_settings",
        lambda _adapter_id: {
            "overrides": {"workflow": {"speculative_tokens": 4}},
        },
    )

    modal_manager.start_deploy("glm-ocr", api_key="k", keep_warm=False)

    assert captured["env"]["TABULARIUM_GLM_SPECULATIVE_TOKENS"] == "4"
    script = template.script.read_text(encoding="utf-8")
    assert 'os.environ.get("TABULARIUM_GLM_SPECULATIVE_TOKENS", "3")' in script


def test_modal_status_recovers_persisted_task_after_backend_restart(tmp_path, monkeypatch):
    db.init_db()
    log = tmp_path / "modal.log"
    log.write_text("deploying\nloading weights\n", encoding="utf-8")
    with db.connect() as conn:
        conn.execute("DELETE FROM jobs WHERE kind='modal'")
        owner = conn.execute(
            "INSERT INTO users(username, password_hash, salt, role) VALUES(?, ?, ?, 'admin')",
            ("modal-owner", "hash", "salt"),
        )
        owner_id = owner.lastrowid
        cur = conn.execute(
            "INSERT INTO jobs(kind, owner_id, provider, pid, process_group, state, command_json, log_path) "
            "VALUES('modal', ?, 'modal', 4242, 4242, 'running', ?, ?)",
            (
                owner_id,
                json.dumps({"kind": "deploy", "template_id": "monkeyocrv2", "args": []}),
                str(log),
            ),
        )
        job_id = cur.lastrowid

    monkeypatch.setattr(modal_manager.os, "kill", lambda pid, sig: None)
    monkeypatch.setattr(modal_manager, "_task", None)
    monkeypatch.setattr(
        modal_manager,
        "_query_modal_cli",
        lambda template_id: {
            "workspace": None,
            "app_state": None,
            "endpoint": None,
        },
    )
    monkeypatch.setattr(modal_manager, "token_configured", lambda: False)
    monkeypatch.setattr(modal_manager, "_find_modal", lambda: None)

    status = modal_manager.status("monkeyocrv2")

    assert status["task"] == {
        "kind": "deploy",
        "done": False,
        "ok": None,
        "log": ["deploying", "loading weights"],
    }
    assert modal_manager._persisted_running()["owner_id"] == owner_id
    with db.connect() as conn:
        conn.execute("DELETE FROM jobs WHERE id=?", (job_id,))


def test_modal_stop_cancels_recovered_deploy(monkeypatch):
    db.init_db()
    with db.connect() as conn:
        owner = conn.execute(
            "INSERT INTO users(username, password_hash, salt, role) VALUES(?, ?, ?, 'admin')",
            ("modal-stop-owner", "hash", "salt"),
        )
        cur = conn.execute(
            "INSERT INTO jobs(kind, owner_id, provider, pid, process_group, state, command_json) "
            "VALUES('modal', ?, 'modal', 5151, 5151, 'running', ?)",
            (owner.lastrowid, json.dumps({"kind": "deploy", "template_id": "monkeyocrv2"})),
        )
        job_id = cur.lastrowid

    killed = []
    monkeypatch.setattr(modal_manager.os, "kill", lambda pid, sig: None)
    monkeypatch.setattr(modal_manager.os, "killpg", lambda group, sig: killed.append((group, sig)))

    modal_manager._cancel_deploy_if_running("monkeyocrv2")

    assert killed == [(5151, 15)]
    with db.connect() as conn:
        assert (
            conn.execute("SELECT state FROM jobs WHERE id=?", (job_id,)).fetchone()[0] == "stopped"
        )
        conn.execute("DELETE FROM jobs WHERE id=?", (job_id,))


def test_modal_checkpoint_deploy_uploads_complete_model_to_named_volume(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    checkpoint = data_dir / "1" / "runs" / "run-1" / "checkpoints" / "checkpoint-500"
    checkpoint.mkdir(parents=True)
    (checkpoint / "config.json").write_text("{}", encoding="utf-8")
    (checkpoint / "model.safetensors").write_bytes(b"weights")

    monkeypatch.setattr(modal_manager.config, "DATA_DIR", data_dir)
    monkeypatch.setattr(
        custom_models,
        "get",
        lambda adapter_id: {
            "id": adapter_id,
            "source_path": str(checkpoint),
            "served_model_name": "tabularium-hsi-tuned",
        },
    )
    monkeypatch.setattr(modal_manager, "_find_modal", lambda: "/venv/bin/modal")
    captured = {}

    def fake_start(kind, args, **kwargs):
        captured.update(kind=kind, args=args, kwargs=kwargs)

    monkeypatch.setattr(modal_manager, "_start", fake_start)

    modal_manager.start_checkpoint_deploy(
        "custom-hsi-tuned", api_key="k", keep_warm=True, owner_id=7
    )

    assert captured["kind"] == "deploy"
    assert captured["args"][0].endswith("modal_publish_checkpoint.sh")
    assert captured["args"][1:] == [
        "monkeyocrv2-weights",
        str(checkpoint),
        "checkpoints/custom-hsi-tuned",
        str(modal_manager.REPO_ROOT / "scripts" / "cloud" / "modal_vllm.py"),
    ]
    assert captured["kwargs"]["executable"] == "/bin/bash"
    assert captured["kwargs"]["owner_id"] == 7


class _EndedProc:
    returncode = -15

    def terminate(self):
        pass

    def wait(self, timeout=None):
        return -15

    def kill(self):
        pass

    def poll(self):
        return -15


def test_stopping_the_app_right_after_cancelling_a_deploy_is_accepted(monkeypatch):
    """`done` was only set by the watcher thread (0.3 s later), so the `app stop`
    that follows the cancel was refused as "a Modal task is already running"."""
    task = modal_manager.ModalTask(kind="deploy", proc=_EndedProc(), template_id="t")
    monkeypatch.setattr(modal_manager, "_task", task)
    monkeypatch.setattr(modal_manager, "_persisted_running", lambda: None)
    modal_manager._cancel_deploy_if_running("t")
    assert modal_manager._current() is None


def test_a_cancelled_job_is_not_rewritten_as_failed():
    from app.adapters import jobs as jobstore

    db.init_db()
    with db.connect() as conn:
        job_id = conn.execute(
            "INSERT INTO jobs(kind, provider, pid, state, command_json) VALUES('modal','modal',1,'running','{}')"
        ).lastrowid
    jobstore.stop(job_id, "cancelled")
    jobstore.finish(job_id, "failed", -15)
    with db.connect() as conn:
        assert (
            conn.execute("SELECT state FROM jobs WHERE id=?", (job_id,)).fetchone()[0] == "stopped"
        )
        conn.execute("DELETE FROM jobs WHERE id=?", (job_id,))


def test_modal_deploy_runs_in_its_own_process_group(monkeypatch, tmp_path):
    """Cancelling after a restart signals the group the deploy leads; without its
    own session that group would be the backend's."""
    db.init_db()
    seen: dict = {}

    class FakeProc:
        pid = 7272

        def poll(self):
            return 0

        def wait(self, timeout=None):
            return 0

    def fake_popen(argv, **kwargs):
        seen.update(kwargs)
        return FakeProc()

    monkeypatch.setattr(modal_manager.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(modal_manager.os, "getpgid", lambda pid: pid, raising=False)
    monkeypatch.setattr(modal_manager, "_persisted_running", lambda: None)
    monkeypatch.setattr(modal_manager, "_watch", lambda task: None)
    monkeypatch.setattr(modal_manager, "_task", None)
    monkeypatch.setattr(modal_manager.config, "ROOT_DIR", tmp_path)
    modal_manager._start("deploy", ["deploy", "x.py"], executable="/bin/modal")
    assert seen.get("start_new_session") is True
    with db.connect() as conn:
        conn.execute("DELETE FROM jobs WHERE pid=7272")


def test_modal_cancel_falls_back_to_the_pid_when_the_group_is_gone(monkeypatch):
    monkeypatch.setattr(modal_manager, "_task", None)
    monkeypatch.setattr(
        modal_manager,
        "_persisted_running",
        lambda: {"id": -1, "pid": 6161, "kind": "deploy", "template_id": "t"},
    )
    killed = []

    def no_group(group, sig):
        raise ProcessLookupError

    monkeypatch.setattr(modal_manager.os, "killpg", no_group)
    monkeypatch.setattr(modal_manager.os, "kill", lambda pid, sig: killed.append((pid, sig)))
    monkeypatch.setattr(modal_manager.jobstore, "stop", lambda *a, **k: None)
    modal_manager._cancel_deploy_if_running("t")
    assert killed == [(6161, 15)]
