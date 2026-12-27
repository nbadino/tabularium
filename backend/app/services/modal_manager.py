"""Managing Modal Serverless from the app (no CLI for the user).

Modal is the "pay-per-second" method: the GPU switches on at every request and off after the
warm period. The two gestures that normally need the terminal — authentication (`modal token
new`) and deploying the template (`modal deploy`) — are orchestrated here by the backend as
subprocesses, with state and log the UI can query:

- the token comes from `modal token new`: on a local machine the CLI opens the user's browser,
  they approve; the process ends by itself;
- the deploy builds the image and downloads the weights at the first run (minutes), then prints
  the endpoint URL the UI proposes for the inference card.

The task manager is deliberately simple (one task at a time, state in memory): it is occasional
infrastructure, not a queue system.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

from .. import config
from ..adapters import jobs as jobstore

REPO_ROOT = config.RESOURCE_DIR

# Pattern dell'endpoint stampato da `modal deploy`.
URL_PREFIX = "https://"
URL_SUFFIX = ".modal.run"


@dataclass(frozen=True)
class ModalTemplate:
    """A serverless deploy template: script + Modal app name (from which the endpoint URL is
    deterministic: workspace + app name)."""

    id: str
    label: str
    app_name: str
    script: Path


TEMPLATES: dict[str, ModalTemplate] = {
    t.id: t
    for t in (
        ModalTemplate(
            id="monkeyocrv2",
            label="MonkeyOCRv2-Parsing",
            app_name="tabularium-vllm",
            script=REPO_ROOT / "scripts" / "cloud" / "modal_vllm.py",
        ),
        ModalTemplate(
            id="paddleocr-vl",
            label="PaddleOCR-VL-1.8",
            app_name="tabularium-paddleocr-vl",
            script=REPO_ROOT / "scripts" / "cloud" / "modal_paddleocr_vl.py",
        ),
        ModalTemplate(
            id="mineru",
            label="MinerU2.5",
            app_name="tabularium-mineru",
            script=REPO_ROOT / "scripts" / "cloud" / "modal_mineru.py",
        ),
        ModalTemplate(
            id="dots-ocr",
            label="dots.mocr",
            app_name="tabularium-dots-ocr",
            script=REPO_ROOT / "scripts" / "cloud" / "modal_dots_ocr.py",
        ),
        ModalTemplate(
            id="glm-ocr",
            label="GLM-OCR",
            app_name="tabularium-glm-ocr",
            script=REPO_ROOT / "scripts" / "cloud" / "modal_glm_ocr.py",
        ),
        ModalTemplate(
            id="deepseek-ocr",
            label="DeepSeek-OCR-2",
            app_name="tabularium-deepseek-ocr",
            script=REPO_ROOT / "scripts" / "cloud" / "modal_deepseek_ocr.py",
        ),
        ModalTemplate(
            id="qwen3-vl",
            label="Qwen3-VL-8B",
            app_name="tabularium-qwen3-vl",
            script=REPO_ROOT / "scripts" / "cloud" / "modal_qwen3_vl.py",
        ),
        ModalTemplate(
            id="teleocr",
            label="TeleOCR",
            app_name="tabularium-teleocr",
            script=REPO_ROOT / "scripts" / "cloud" / "modal_teleocr.py",
        ),
    )
}
DEFAULT_TEMPLATE = "monkeyocrv2"
WEIGHTS_VOLUME_NAME = "monkeyocrv2-weights"


def list_templates() -> list[dict]:
    return [{"id": t.id, "label": t.label} for t in TEMPLATES.values()]


def _template(template_id: str | None) -> ModalTemplate:
    tid = template_id or DEFAULT_TEMPLATE
    try:
        return TEMPLATES[tid]
    except KeyError as exc:
        raise ValueError(f"unknown Modal template: {tid}") from exc


@dataclass
class ModalTask:
    """A running modal subprocess (setup or deploy)."""

    kind: str  # 'setup' | 'deploy'
    proc: subprocess.Popen
    # None for 'setup' (authentication is not tied to a template).
    template_id: str | None = None
    log: list[str] = field(default_factory=list)
    done: bool = False
    ok: bool | None = None
    log_path: Path | None = None
    job_id: int | None = None

    def drain(self) -> None:
        """Consume the available output without blocking (live log in the UI)."""
        if self.log_path is not None:
            try:
                self.log = self.log_path.read_text(encoding="utf-8", errors="replace").splitlines()[
                    -500:
                ]
            except OSError:
                pass


_task: ModalTask | None = None
_task_lock = threading.Lock()


def _find_modal() -> str | None:
    """The modal CLI, in order: next to the backend's Python, in the repo's base venv (run.sh
    can use the dedicated UVDoc venv, which does not contain the CLI — it is independent and
    lives in the base venv), then on the PATH.

    No ``resolve()``: the venv's python is a symlink to the system one and resolving it would
    send the search to ``/usr/bin``.
    """
    candidates = [
        Path(sys.executable).parent / "modal",
        REPO_ROOT / "backend" / ".venv" / "bin" / "modal",
    ]
    for candidate in candidates:
        if candidate.exists():
            return str(candidate)
    return shutil.which("modal")


def _watch(task: ModalTask) -> None:
    """Supervision thread: drains the log and closes the task at the end."""
    import time

    global _token_cache
    while task.proc.poll() is None:
        task.drain()
        time.sleep(0.3)
    task.drain()
    task.done = True
    task.ok = task.proc.returncode == 0
    if task.job_id is not None:
        try:
            jobstore.finish(task.job_id, "finished" if task.ok else "failed", task.proc.returncode)
        except sqlite3.OperationalError:
            pass
    _token_cache = None  # the setup/deploy may have changed the state of the token
    _invalidate_cache()  # same for the state of the app


def _persisted_running() -> dict | None:
    """Recover the minimum observable state of a task that survived the restart."""
    row = jobstore.running("modal")
    if row is None:
        return None
    pid = int(row["pid"] or 0)
    try:
        if pid <= 0:
            raise OSError("Modal PID missing")
        os.kill(pid, 0)
    except OSError:
        try:
            jobstore.fail(row["id"], "Modal process no longer present after the restart")
        except sqlite3.OperationalError:
            pass
        return None
    try:
        command = json.loads(row["command_json"] or "{}")
    except (TypeError, ValueError):
        command = {}
    return {
        "id": row["id"],
        "owner_id": row["owner_id"],
        "pid": pid,
        "kind": command.get("kind", "deploy"),
        "template_id": command.get("template_id"),
        "log_path": row["log_path"],
    }


def _start(
    kind: str,
    args: list[str],
    env: dict[str, str] | None = None,
    template_id: str | None = None,
    owner_id: int | None = None,
    executable: str | None = None,
) -> None:
    global _task
    with _task_lock:
        if _task is not None and not _task.done:
            raise RuntimeError("a Modal task is already in progress")
        if _persisted_running() is not None:
            raise RuntimeError("a Modal task is already in progress")
        exe = executable or _find_modal()
        if exe is None:
            raise RuntimeError(
                "modal CLI not found: install it with `backend/.venv/bin/pip install modal` and "
                "restart Tabularium"
            )
        log_path = config.ROOT_DIR / "modal" / f"{kind}-{int(time.time() * 1000)}.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        proc = subprocess.Popen(  # noqa: S603
            [exe, *args],
            cwd=str(REPO_ROOT),
            stdout=log_path.open("a", encoding="utf-8"),
            stderr=subprocess.STDOUT,
            text=True,
            env=env,
            # Its own group, so a cancel after a restart signals the deploy and never the backend.
            start_new_session=os.name == "posix",
        )
        try:
            job_id = jobstore.start_modal_job(
                owner_id=owner_id,
                pid=proc.pid,
                process_group=os.getpgid(proc.pid) if hasattr(os, "getpgid") else proc.pid,
                command={"kind": kind, "template_id": template_id, "args": args},
                log_path=str(log_path),
            )
        except sqlite3.OperationalError as exc:
            proc.terminate()
            raise RuntimeError("jobs table not available: run init_db()") from exc
        _task = ModalTask(
            kind=kind, proc=proc, template_id=template_id, log_path=log_path, job_id=job_id
        )
        threading.Thread(target=_watch, args=(_task,), daemon=True).start()


def is_deploying() -> bool:
    task = _current()
    if task is not None and task.kind == "deploy" and not task.done:
        return True
    persisted = _persisted_running()
    return bool(persisted and persisted.get("kind") == "deploy")


def current_kind() -> str | None:
    task = _current()
    if task is not None and not task.done:
        return task.kind
    persisted = _persisted_running()
    return persisted.get("kind") if persisted else None


def _current() -> ModalTask | None:
    return _task if _task is not None and not _task.done else None


_token_cache: tuple[bool, float] | None = None
_TOKEN_TTL = 30.0


def token_configured() -> bool:
    """True when a valid Modal token already exists on disk (cached check)."""
    global _token_cache
    import time  # noqa: PLC0415

    if _token_cache is not None and time.time() - _token_cache[1] < _TOKEN_TTL:
        return _token_cache[0]
    exe = _find_modal()
    if exe is None:
        return False
    try:
        res = subprocess.run(  # noqa: S603
            [exe, "token", "info"], capture_output=True, text=True, timeout=30
        )
        ok = res.returncode == 0
    except Exception:  # noqa: BLE001
        ok = False
    _token_cache = (ok, time.time())
    return ok


def start_setup(owner_id: int | None = None) -> None:
    """Authentication: opens the browser to approve the token."""
    _start("setup", ["token", "new"], owner_id=owner_id)


def _require_bearer_key(env: dict, api_key: str | None) -> None:
    """A Modal endpoint is a public URL billed to the owner: never deploy it open."""
    if api_key:
        env["TABULARIUM_VLLM_API_KEY"] = api_key
    if not env.get("TABULARIUM_VLLM_API_KEY", "").strip():
        raise ValueError("choose a Bearer key: without one the Modal endpoint is open to anyone")


def start_deploy(
    template_id: str | None = None,
    api_key: str | None = None,
    keep_warm: bool = False,
    owner_id: int | None = None,
) -> None:
    """Deploy of the serverless template (image build + endpoint).

    Scale-to-zero is the safe default: ``min_containers=1`` charges for the GPU even when nobody
    is using the app. The warm container must be chosen explicitly from the UI for an active
    work session.
    """
    template = _template(template_id)
    env = dict(os.environ)
    _require_bearer_key(env, api_key)
    env["TABULARIUM_MODAL_MIN_CONTAINERS"] = "1" if keep_warm else "0"
    # Keep Modal deployments in sync with the same per-model settings used by
    # Vast and local vLLM. Modal scripts consume these at deploy/import time so
    # both vLLM and the container's concurrency decorator receive the values.
    from . import model_settings

    adapter_id = {
        "monkeyocrv2": "monkeyocrv2-parsing",
        "mineru": "mineru2.5",
        "qwen3-vl": "qwen3-vl-8b",
    }.get(template.id, template.id)
    model_model_settings = model_settings.get_settings(adapter_id)
    overrides = model_model_settings["overrides"]
    serving = overrides.get("serving", {})
    for key in (
        "dtype",
        "gpu_memory_utilization",
        "max_model_len",
        "max_num_seqs",
        "max_num_batched_tokens",
    ):
        if key in serving:
            env[f"TABULARIUM_SERVE_{key.upper()}"] = str(serving[key])
    if "max_num_seqs" in serving:
        env["TABULARIUM_MODAL_MAX_INPUTS"] = str(serving["max_num_seqs"])
    if template.id == "glm-ocr":
        workflow = overrides.get("workflow", {})
        if "speculative_tokens" in workflow:
            env["TABULARIUM_GLM_SPECULATIVE_TOKENS"] = str(workflow["speculative_tokens"])
    if template.id == "monkeyocrv2":
        workflow = model_model_settings["effective"].get("workflow", {})
        env["TABULARIUM_MODAL_DFLASH"] = "1" if workflow.get("dflash_enabled", True) else "0"
        tokens = workflow.get("dflash_num_speculative_tokens")
        if tokens is None:
            env.pop("TABULARIUM_MODAL_DFLASH_TOKENS", None)
        else:
            env["TABULARIUM_MODAL_DFLASH_TOKENS"] = str(tokens)
    _start(
        "deploy",
        ["deploy", str(template.script)],
        env=env,
        template_id=template.id,
        owner_id=owner_id,
    )


def start_checkpoint_deploy(
    adapter_id: str,
    *,
    keep_warm: bool = False,
    owner_id: int | None = None,
    api_key: str | None = None,
) -> None:
    """Upload a complete Monkey checkpoint to the volume and update Modal.

    The checkpoint has already been validated/merged by the run's registration; Modal receives
    only complete weights and the official runner keeps handling prompts, preprocessor and
    serialisation.
    """
    from . import custom_models

    env = dict(os.environ)
    _require_bearer_key(env, api_key)
    template = _template("monkeyocrv2")
    row = custom_models.get(str(adapter_id or "").strip())
    source = Path(str((row or {}).get("source_path") or "")).resolve()
    data_root = config.DATA_DIR.resolve()
    if row is None or not source.is_dir() or not source.is_relative_to(data_root):
        raise ValueError("local fine-tuned model not found")
    if not (source / "config.json").exists() or not (
        list(source.glob("*.safetensors")) or list(source.glob("*.bin"))
    ):
        raise ValueError("the checkpoint is not a complete model")
    safe_id = re.sub(r"[^A-Za-z0-9_.-]", "-", str(adapter_id))
    modal_bin = _find_modal()
    if modal_bin is None:
        raise RuntimeError("Modal CLI not found")
    env["MODAL_BIN"] = modal_bin
    env["TABULARIUM_MODAL_MIN_CONTAINERS"] = "1" if keep_warm else "0"
    env["TABULARIUM_MODAL_MODEL_PATH"] = f"checkpoints/{safe_id}"
    env["TABULARIUM_MODAL_SERVED_MODEL"] = str(row.get("served_model_name") or adapter_id)
    env["TABULARIUM_MODAL_DFLASH"] = "0"
    worker = REPO_ROOT / "scripts" / "cloud" / "modal_publish_checkpoint.sh"
    if not worker.exists():
        raise RuntimeError(f"Modal upload script not found: {worker}")
    _start(
        "deploy",
        [
            str(worker),
            WEIGHTS_VOLUME_NAME,
            str(source),
            f"checkpoints/{safe_id}",
            str(template.script),
        ],
        env=env,
        template_id=template.id,
        owner_id=owner_id,
        executable="/bin/bash",
    )


def stop_app(template_id: str | None = None, owner_id: int | None = None) -> None:
    """Stop the Modal app and end its active containers."""
    template = _template(template_id)
    exe = _find_modal()
    if exe is None:
        raise RuntimeError("Modal CLI not found")
    _cancel_deploy_if_running(template.id)
    _start(
        "stop",
        ["app", "stop", "-y", template.app_name],
        env=dict(os.environ),
        template_id=template.id,
        owner_id=owner_id,
    )


def _cancel_deploy_if_running(template_id: str) -> None:
    """Interrupt a recovered deploy before sending `modal app stop`."""
    global _task
    task = _task
    if (
        task is not None
        and not task.done
        and task.kind == "deploy"
        and task.template_id == template_id
    ):
        task.proc.terminate()
        try:
            task.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            task.proc.kill()
            task.proc.wait(timeout=5)
        # Ended now, not when the watcher next polls: `app stop` follows at once.
        task.done, task.ok = True, False
        if task.job_id is not None:
            try:
                jobstore.stop(task.job_id, "deploy interrupted before stopping the app")
            except sqlite3.OperationalError:
                pass
        return
    persisted = _persisted_running()
    if (
        persisted is None
        or persisted.get("kind") != "deploy"
        or persisted.get("template_id") != template_id
    ):
        return
    pid = int(persisted["pid"])
    # The deploy leads its own group (start_new_session); one started before that
    # change is not a leader, so killpg fails and the PID alone is signalled.
    try:
        os.killpg(pid, 15)
    except (AttributeError, OSError):
        try:
            os.kill(pid, 15)
        except OSError:
            pass
    try:
        jobstore.stop(persisted["id"], "deploy interrupted before stopping the app")
    except sqlite3.OperationalError:
        pass


def extract_endpoint() -> str | None:
    """The endpoint URL in the deploy log, when present."""
    if _task is None:
        return None
    for line in reversed(_task.log):
        if URL_PREFIX in line and URL_SUFFIX in line:
            token = line[line.index(URL_PREFIX) :].split()[0].rstrip(",)")
            return token
    return None


# --- REAL state through the CLI (source of truth for the UI) --------------------
# The panel must not trust the internal memory (who did the deploy? the UI or a terminal?): it
# queries the CLI and derives the endpoint from the account. `--json` instead of scraping the
# Rich table: with text, two templates whose names both begin with "tabularium-" (e.g.
# "tabularium-vllm" and "tabularium-paddleocr-vl") become the same "tabularium-…" truncated on
# narrow terminals and cannot be told apart — reproduced. `--json` returns the full
# "description", an exact match.
_app_cache: dict[str, tuple[dict, float]] = {}
_APP_TTL = 60.0


def _invalidate_cache() -> None:
    global _app_cache
    _app_cache = {}


def _query_modal_cli(template_id: str | None = None) -> dict:
    """Workspace, state of the serverless app and endpoint for a template, with a short cache."""
    import json as jsonlib  # noqa: PLC0415
    import re  # noqa: PLC0415
    import time  # noqa: PLC0415

    template = _template(template_id)
    cached = _app_cache.get(template.id)
    if cached is not None and time.time() - cached[1] < _APP_TTL:
        return cached[0]

    out: dict = {"workspace": None, "app_state": None, "endpoint": None}
    exe = _find_modal()
    if exe is not None:
        try:
            res = subprocess.run(  # noqa: S603
                [exe, "token", "info"], capture_output=True, text=True, timeout=30
            )
            if res.returncode == 0:
                m = re.search(r"Workspace:\s*([^\s(]+)", res.stdout)
                if m:
                    out["workspace"] = m.group(1)
                    # The URL of the web functions is deterministic from the account.
                    out["endpoint"] = f"https://{m.group(1)}--{template.app_name}-serve.modal.run"
        except Exception:  # noqa: BLE001
            pass
        try:
            res = subprocess.run(  # noqa: S603
                [exe, "app", "list", "--json"], capture_output=True, text=True, timeout=60
            )
            if res.returncode == 0:
                apps = jsonlib.loads(res.stdout)
                # Several attempts stay in the list as "stopped": "deployed" is preferred as
                # soon as it is present for that exact app.
                states = [
                    str(a.get("state", "")).lower()
                    for a in apps
                    if a.get("description") == template.app_name
                ]
                out["app_state"] = (
                    "deployed"
                    if "deployed" in states
                    else ("stopped" if "stopped" in states else None)
                )
        except Exception:  # noqa: BLE001
            pass
    # The endpoint is served only when the app is really deployed.
    if out["app_state"] != "deployed":
        out["endpoint"] = None
    _app_cache[template.id] = (out, time.time())
    return out


def status(template_id: str | None = None) -> dict:
    template = _template(template_id)
    task = _task
    persisted = None if task is not None and not task.done else _persisted_running()
    cli_state = _query_modal_cli(template.id)
    task_matches = (
        task is not None and (task.kind == "setup" or task.template_id == template.id)
    ) or (
        persisted is not None
        and (persisted["kind"] == "setup" or persisted.get("template_id") == template.id)
    )
    if task_matches and task is not None:
        task_payload = {
            "kind": task.kind,
            "done": task.done,
            "ok": task.ok,
            "log": task.log[-80:],
        }
    elif task_matches and persisted is not None:
        log: list[str] = []
        if persisted.get("log_path"):
            try:
                log = (
                    Path(persisted["log_path"])
                    .read_text(encoding="utf-8", errors="replace")
                    .splitlines()[-80:]
                )
            except OSError:
                pass
        task_payload = {
            "kind": persisted["kind"],
            "done": False,
            "ok": None,
            "log": log,
        }
    else:
        task_payload = None
    return {
        "cli": _find_modal() is not None,
        "token": token_configured(),
        "templates": list_templates(),
        "template": template.id,
        "workspace": cli_state["workspace"],
        "app_state": cli_state["app_state"],
        "endpoint": cli_state["endpoint"],
        "task": task_payload,
    }
