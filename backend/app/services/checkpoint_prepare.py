"""Preparing the checkpoint after a run: merge and registration, without blocking HTTP.

The LoRA merge is the toolchain's official command and needs that environment and the base
model. If the run was on a remote GPU, those two pieces are *there*: running the merge on the
dashboard's machine (often a laptop without `swift`) is the easiest way to make a successful run
unusable. Here the merge runs on the remote host, the merged model is downloaded into the run
and only then registered. Locally, where there is no remote host, the same command is used in a
thread (not in the HTTP request) and the UI shows the log.

The state lives in `run.json` (`prepare_job`), so a backend restart does not lose the
information; the log in `prepare.log` is what the UI shows.
"""

from __future__ import annotations

import shlex
import shutil
import threading
import time
from pathlib import Path

from .. import config
from ..schemas import validate_train_shell_value
from . import custom_models, gold_eval, remote_eval, train_recipes, trainer
from .trainer import REMOTE_PROVIDERS
from .trainer_metrics import _log_tail
from .trainer_script import _now, remote_shell_path
from .training_executor import SshExecutor, executor_from_config

_LOCK = threading.RLock()
_THREADS: dict[tuple[int, str], threading.Thread] = {}


def _key(project_id: int, run_id: str) -> tuple[int, str]:
    return (int(project_id), str(run_id))


def _load(project_id: int, run_id: str) -> tuple[Path, dict]:
    return trainer._load_run(project_id, run_id)  # noqa: SLF001


def _save(run_dir: Path, meta: dict, job: dict) -> None:
    meta["prepare_job"] = job
    trainer.write_run_meta(run_dir, meta)


def _plan_for(project_id: int, run_id: str) -> dict:
    run_dir, meta = _load(project_id, run_id)
    if meta.get("state") != "finished":
        raise ValueError("a checkpoint is prepared only from a run that finished successfully")
    cfg = meta.get("config") or {}
    adapter_id = str(meta.get("adapter_id") or cfg.get("adapter_id") or "").strip()
    recipe = train_recipes.get_recipe(adapter_id)
    if recipe is None:
        raise ValueError("the run's adapter is not recognised")
    if recipe.toolchain == "paddlex":
        raise ValueError(
            "a PP-DocLayoutV3 checkpoint needs no preparation: pick the run as layout model "
            "in the Xiaomi-OCR-0 settings"
        )
    checkpoint = trainer.checkpoint_info(run_dir)
    if checkpoint is None:
        raise ValueError("the run does not contain a complete checkpoint")
    train_type = str(cfg.get("train_type") or "lora").lower()
    merged = checkpoint.get("merged_path")
    needs_merge = train_type == "lora" and not merged
    remote_possible = bool(
        str(cfg.get("executor") or "").lower() in REMOTE_PROVIDERS
        and cfg.get("ssh_host")
        and not meta.get("remote_cleaned_at")
    )
    local = custom_models.toolchain_status(recipe)
    blockers: list[str] = []
    if needs_merge and not remote_possible and not local["available"]:
        blockers.append(local["hint"])
    if needs_merge and remote_possible and not config.SSH_KNOWN_HOSTS.is_file():
        blockers.append(
            "the training's SSH known_hosts is missing: open the run from the same installation "
            "that launched it, or run the merge locally."
        )
    mode = "register"
    if needs_merge:
        mode = "remote" if remote_possible else "local"
    return {
        "run_id": str(run_id),
        "adapter_id": adapter_id,
        "toolchain": recipe.toolchain,
        "train_type": train_type,
        "checkpoint": checkpoint,
        "needs_merge": needs_merge,
        "mode": mode,
        "ready": not blockers,
        "blockers": [item for item in blockers if item],
        "remote": remote_possible,
        "local_toolchain": local,
        "base_model": train_recipes.run_base_model(cfg, recipe),
        "remote_cleaned": bool(meta.get("remote_cleaned_at")),
    }


def is_running(project_id: int, run_id: str) -> bool:
    key = _key(project_id, run_id)
    thread = _THREADS.get(key)
    return bool(thread and thread.is_alive())


def prepare_plan(project_id: int, run_id: str) -> dict:
    """What is needed to make the checkpoint servable, without touching anything."""
    return _plan_for(project_id, run_id)


def _job_status(project_id: int, run_id: str) -> dict:
    with _LOCK:  # not between `start_prepare` writing "running" and starting the thread
        # The thread before the file: one that ends in between has already written its outcome,
        # and reading the file first would overwrite it with "failed".
        alive = is_running(project_id, run_id)
        run_dir, meta = _load(project_id, run_id)
        job = dict(meta.get("prepare_job") or {})
        if job.get("state") == "running" and not alive:
            job["state"] = "failed"
            job["error"] = "preparation interrupted by the backend's restart"
            job["ended_at"] = _now()
            _save(run_dir, meta, job)
    model = None
    if job.get("model_id"):
        try:
            model = custom_models.get(str(job["model_id"]))
        except (ValueError, KeyError, TypeError):
            model = None
    plan = _plan_for(project_id, run_id)
    return {
        "run_id": str(run_id),
        "plan": plan,
        "job": job,
        "log_tail": _log_tail(run_dir / "prepare.log"),
        "model": model,
    }


def start_prepare(project_id: int, run_id: str) -> dict:
    """Start (or resume showing) the preparation of the checkpoint."""
    plan = _plan_for(project_id, run_id)
    if not plan["ready"]:
        raise ValueError("; ".join(plan["blockers"]) or "preparation not possible")
    key = _key(project_id, run_id)
    with _LOCK:
        run_dir, meta = _load(project_id, run_id)
        current = meta.get("prepare_job") or {}
        if current.get("state") == "running" and key in _THREADS and _THREADS[key].is_alive():
            return _job_status(project_id, run_id)
        log = run_dir / "prepare.log"
        log.write_text(
            f">> preparing {run_id} · mode {plan['mode']} · {_now()}\n",
            encoding="utf-8",
        )
        job = {
            "state": "running",
            "mode": plan["mode"],
            "phase": "merge" if plan["needs_merge"] else "register",
            "started_at": _now(),
            "ended_at": None,
            "error": None,
            "model_id": None,
        }
        _save(run_dir, meta, job)
        thread = threading.Thread(
            target=_run_job,
            args=(int(project_id), str(run_id), plan, run_dir),
            name=f"prepare-{run_id}",
            daemon=True,
        )
        _THREADS[key] = thread
        thread.start()
    return _job_status(project_id, run_id)


def _append(run_dir: Path, message: str) -> None:
    with (run_dir / "prepare.log").open("ab") as stream:
        stream.write((message.rstrip() + "\n").encode("utf-8"))


def _set_phase(run_dir: Path, meta: dict, job: dict, phase: str) -> None:
    job["phase"] = phase
    _save(run_dir, meta, job)


def _tree_bytes(path: Path) -> int:
    if not path.exists():
        return 0
    total = 0
    for item in path.rglob("*"):
        try:
            if item.is_file():
                total += item.stat().st_size
        except OSError:
            continue
    return total


def _remote_tree_bytes(executor: SshExecutor, path: str) -> int:
    try:
        result = executor.run(f"du -sb {shlex.quote(path)}", timeout=30)
        if result.returncode == 0:
            return int((result.stdout or "0").split()[0])
    except (OSError, ValueError, IndexError):
        pass
    return 0


def _download_with_progress(
    executor: SshExecutor,
    remote: str,
    local: Path,
    run_dir: Path,
    meta: dict,
    job: dict,
    log_file: Path,
) -> None:
    """Download showing bytes/percentage/speed, not just one log line."""
    total = _remote_tree_bytes(executor, remote)
    job["progress"] = {
        "phase": "download",
        "done": _tree_bytes(local),
        "total": total,
        "percent": 0.0 if total else None,
        "bytes_per_s": 0,
    }
    _save(run_dir, meta, job)
    stop = threading.Event()

    def sample() -> None:
        last_done = _tree_bytes(local)
        last_time = time.monotonic()
        while not stop.wait(1.0):
            done = _tree_bytes(local)
            now = time.monotonic()
            speed = int(max(0, done - last_done) / max(0.001, now - last_time))
            progress = dict(job.get("progress") or {})
            progress.update(
                {
                    "phase": "download",
                    "done": done,
                    "total": total or progress.get("total") or 0,
                    "percent": round(100.0 * done / total, 1) if total else None,
                    "bytes_per_s": speed,
                }
            )
            job["progress"] = progress
            _save(run_dir, meta, job)
            last_done, last_time = done, now

    sampler = threading.Thread(target=sample, daemon=True)
    sampler.start()
    try:
        executor.download(remote, local, log_file=log_file)
    finally:
        stop.set()
        sampler.join(timeout=3)
    done = _tree_bytes(local)
    job["progress"] = {
        "phase": "download",
        "done": done,
        "total": total or done,
        "percent": 100.0,
        "bytes_per_s": 0,
    }
    _save(run_dir, meta, job)


def _run_job(project_id: int, run_id: str, plan: dict, run_dir: Path) -> None:
    run_dir, meta = _load(project_id, run_id)
    job = dict(meta.get("prepare_job") or {})
    try:
        if plan["mode"] == "remote":
            try:
                model = _prepare_remote(project_id, run_id, plan, run_dir, meta, job)
            except Exception as exc:  # noqa: BLE001
                if not plan["local_toolchain"]["available"]:
                    raise
                _append(
                    run_dir,
                    f"!! remote merge failed ({exc}); trying the local merge",
                )
                gold = meta.get("gold_eval") or {}
                if (meta.get("config") or {}).get("gold_eval", {}).get("enabled") and gold.get(
                    "state"
                ) != "finished":
                    meta["gold_eval"] = {
                        **gold,
                        "state": "failed",
                        "ended_at": _now(),
                        "error": f"remote preparation failed before the gold set was read: {exc}"[
                            -2000:
                        ],
                    }
                _set_phase(run_dir, meta, job, "merge")
                model = custom_models.register_training_checkpoint(
                    project_id, run_id, log_file=run_dir / "prepare.log"
                )
        else:
            _set_phase(run_dir, meta, job, "merge" if plan["needs_merge"] else "register")
            _append(
                run_dir,
                ">> local merge: the toolchain command runs on this machine"
                if plan["needs_merge"]
                else ">> checkpoint already merged: registering it",
            )
            model = custom_models.register_training_checkpoint(
                project_id,
                run_id,
                log_file=run_dir / "prepare.log",
                merged_path=plan["checkpoint"].get("merged_path")
                if not plan["needs_merge"]
                else None,
            )
        job["state"] = "finished"
        job["phase"] = "done"
        job["progress"] = {
            "phase": "done",
            "done": 0,
            "total": 0,
            "percent": 100.0,
            "bytes_per_s": 0,
        }
        job["ended_at"] = _now()
        job["model_id"] = model.get("id")
        job["model_name"] = model.get("display_name")
        job["error"] = None
        meta["checkpoint"] = trainer.checkpoint_info(run_dir)
        # Log first: a reader that sees "finished" must also find the final line.
        _append(run_dir, f">> registered: {model.get('display_name')} ({model.get('id')})")
        _save(run_dir, meta, job)
    except Exception as exc:  # noqa: BLE001 - the job must report the error, not disappear
        job["state"] = "failed"
        job["ended_at"] = _now()
        job["error"] = str(exc)
        _save(run_dir, meta, job)
        _append(run_dir, f"!! {exc}")


def _merge_script(plan: dict, cfg: dict, remote_run: str) -> tuple[str, str, str]:
    """Remote merge command and path of the output (relative to the run)."""
    checkpoint_rel = str(plan["checkpoint"]["relative_path"])
    kind = str(plan["toolchain"])
    output_rel = f"checkpoints/{plan['checkpoint']['name']}-merged"
    raw_python = cfg.get("ssh_python")
    raw_repo = cfg.get("ssh_train_repo")
    raw_cache = cfg.get("model_cache")
    validate_train_shell_value(raw_python, field_name="ssh_python", allow_home_prefix=True)
    validate_train_shell_value(raw_repo, field_name="ssh_train_repo", allow_home_prefix=True)
    validate_train_shell_value(raw_cache, field_name="model_cache", allow_home_prefix=True)
    python = str(raw_python or "").strip()
    repo = str(raw_repo or "").strip()
    base = str(plan["base_model"])
    lines = ["set -euo pipefail"]
    if python and "/" in python:
        lines.append(f'export PATH="$(dirname {remote_shell_path(python)}):$PATH"')
    if cfg.get("use_hf"):
        lines.append("export USE_HF=1")
    cache = str(raw_cache or "").strip()
    if cache:
        lines.append(f"export MODELSCOPE_CACHE={remote_shell_path(cache)}")
    if repo:
        lines.append(f"cd {remote_shell_path(repo)}")
    lines += [
        f"RUN_DIR={shlex.quote(remote_run)}",
        f'CKPT="$RUN_DIR/{checkpoint_rel}"',
        f'OUT="$RUN_DIR/{output_rel}"',
        'rm -rf "$OUT"',
        'mkdir -p "$(dirname "$OUT")"',
    ]
    if kind == "ms-swift":
        lines.append('swift export --adapters "$CKPT" --merge_lora true --output_dir "$OUT"')
        actual = output_rel
    elif kind == "llama-factory":
        template = (
            getattr(train_recipes.get_recipe(plan["adapter_id"]), "llamafactory_template", "")
            or "glm_ocr"
        )
        lines.append(
            "llamafactory-cli export "
            f"--model_name_or_path {shlex.quote(base)} "
            '--adapter_name_or_path "$CKPT" '
            f"--template {shlex.quote(template)} "
            '--export_dir "$OUT" --trust_remote_code true'
        )
        actual = output_rel
    elif kind == "paddleformers":
        recipe = train_recipes.get_recipe(plan["adapter_id"])
        export_config = getattr(recipe, "paddleformers_export", "") or ""
        if not export_config:
            raise ValueError("PaddleFormers recipe without an official export config")
        lines.append(
            "paddleformers-cli export "
            f"{shlex.quote(export_config)} "
            f"model_name_or_path={shlex.quote(base)} "
            'output_dir="$OUT"'
        )
        actual = f"{output_rel}/export"
    else:
        raise ValueError(f"remote merge not supported for {kind}")
    lines.append(f'test -f "$RUN_DIR/{actual}/config.json"')
    lines.append("echo __MERGE_OK__")
    return "\n".join(lines), actual, output_rel


def _gold_evaluate(
    project_id: int,
    plan: dict,
    cfg: dict,
    run_dir: Path,
    meta: dict,
    job: dict,
    executor: SshExecutor,
    remote_run: str,
    merged_remote: str,
) -> None:
    """Score the merged checkpoint on the gold set before it leaves the GPU.

    Never raises: the training artifacts are already verified and the merged model
    is still to be downloaded, so an evaluation error is recorded in
    `meta["gold_eval"]` and preparation goes on (`docs/guide/training.md`).
    """
    settings = cfg.get("gold_eval") or {}
    _set_phase(run_dir, meta, job, "gold_eval")
    job["progress"] = {
        "phase": "gold_eval",
        "done": 0,
        "total": 0,
        "percent": None,
        "bytes_per_s": 0,
    }
    record = {
        "state": "running",
        "started_at": _now(),
        "max_minutes": settings.get("max_minutes"),
        "completed": 0,
        "total": 0,
    }
    meta["gold_eval"] = record
    _save(run_dir, meta, job)
    _append(run_dir, f">> gold-set evaluation on the training GPU ({merged_remote})")

    def progress(*, phase: str, completed: int, total: int) -> None:
        record.update(phase=phase, completed=completed, total=total, updated_at=_now())
        job["progress"] = {
            "phase": "gold_eval",
            "done": completed,
            "total": total,
            "percent": round(100.0 * completed / total, 1) if total else None,
            "bytes_per_s": 0,
        }
        _save(run_dir, meta, job)

    try:
        report = gold_eval.evaluate_on_remote(
            executor=executor,
            project_id=project_id,
            adapter_id=plan["adapter_id"],
            run_dir=run_dir,
            remote_run=remote_run,
            model_remote=merged_remote,
            max_minutes=settings.get("max_minutes") or gold_eval.DEFAULT_MAX_MINUTES,
            log_file=run_dir / "gold_eval.log",
            on_progress=progress,
        )
        meta["gold_eval"] = {
            **record,
            **report,
            "state": "finished",
            "error": None,
            "completed": len([p for p in report["pages"] if p.get("failure") != "not_run"]),
            "total": len(report["pages"]),
        }
        aggregate = report["aggregate"]
        _append(
            run_dir,
            f">> gold set: {aggregate['tables']} tables, exact cells "
            f"{aggregate['cell_exact']}, CER {aggregate['cer']}, failures {aggregate['failed']}",
        )
    except Exception as exc:  # noqa: BLE001 - the trained model must survive any evaluation error
        meta["gold_eval"] = {
            **record,
            "state": "failed",
            "ended_at": _now(),
            "error": str(exc)[-2000:],
        }
        _append(run_dir, f"!! gold-set evaluation failed (the model is kept): {exc}")
    _save(run_dir, meta, job)


def _prepare_remote(
    project_id: int,
    run_id: str,
    plan: dict,
    run_dir: Path,
    meta: dict,
    job: dict,
) -> dict:
    cfg = meta.get("config") or {}
    executor = executor_from_config(cfg, known_hosts=config.SSH_KNOWN_HOSTS)
    if not isinstance(executor, SshExecutor):
        raise ValueError("remote executor not available")
    remote_run = executor.remote_dir(run_id)
    probe = executor.run(f"test -d {shlex.quote(remote_run)}", timeout=30)
    if probe.returncode != 0:
        raise ValueError(
            "the remote run is no longer reachable: use the local merge or train again"
        )
    _set_phase(run_dir, meta, job, "merge")
    job["progress"] = {"phase": "merge", "done": 0, "total": 0, "percent": None, "bytes_per_s": 0}
    _save(run_dir, meta, job)
    script, actual_rel, _output_rel = _merge_script(plan, cfg, remote_run)
    _append(run_dir, f">> remote merge on {executor.host} ({plan['toolchain']})")
    process = executor.stream(script, run_dir / "prepare.log")
    code = process.wait()
    if code != 0:
        raise RuntimeError(f"remote merge failed (exit {code})")

    if cfg.get("auto_evaluate") and plan.get("adapter_id") == "monkeyocrv2-parsing":
        _set_phase(run_dir, meta, job, "evaluate")
        job["progress"] = {
            "phase": "evaluate",
            "done": 0,
            "total": 0,
            "percent": None,
            "bytes_per_s": 0,
        }
        _save(run_dir, meta, job)
        _append(
            run_dir,
            f">> Compare base and trained weights on the training GPU before download ({remote_run}/{actual_rel})",
        )
        try:
            from . import training_comparison

            sample_count = len(training_comparison.validation_samples(run_dir))
            meta["comparison_job"] = {
                "state": "running",
                "phase": "environment",
                "started_at": _now(),
                "completed": 0,
                "total": sample_count * 2,
            }

            def comparison_progress(**values):
                target = values.pop("target")
                done = values.pop("completed")
                per_target = values.pop("total")
                if values.get("phase") and values["phase"] != meta["comparison_job"].get("phase"):
                    meta["comparison_job"]["phase_started_at"] = _now()
                meta["comparison_job"]["updated_at"] = _now()
                meta["comparison_job"].update(
                    values,
                    target=target,
                    phase=values.get("phase", "scoring"),
                    completed=(sample_count if target == "fine_tuned" else 0) + done,
                    target_completed=done,
                    target_total=per_target,
                )
                _save(run_dir, meta, job)

            meta["evaluation"] = remote_eval.evaluate_on_remote(
                executor=executor,
                cfg=cfg,
                project_id=project_id,
                merged_remote=f"{remote_run}/{actual_rel}",
                lang=str(cfg.get("lang") or "it"),
                log_file=run_dir / "prepare.log",
                on_progress=comparison_progress,
            )
            meta["comparison_job"].update(
                state="finished",
                phase="done",
                ended_at=_now(),
                completed=sample_count * 2,
                verdict=meta["evaluation"]["comparison"]["verdict"],
            )
            _append(run_dir, ">> Automatic paired comparison completed")
        except Exception as exc:  # noqa: BLE001
            meta["evaluation"] = {"error": str(exc)[-1000:]}
            meta["comparison_job"] = {
                **meta.get("comparison_job", {}),
                "state": "failed",
                "phase": "failed",
                "ended_at": _now(),
                "error": str(exc)[-1000:],
            }
            _append(run_dir, f"!! Automatic paired comparison failed: {exc}")
        _save(run_dir, meta, job)

    if (cfg.get("gold_eval") or {}).get("enabled"):
        _gold_evaluate(
            project_id,
            plan,
            cfg,
            run_dir,
            meta,
            job,
            executor,
            remote_run,
            f"{remote_run}/{actual_rel}",
        )

    local_merged = run_dir / "checkpoints" / f"{plan['checkpoint']['name']}-merged"
    if local_merged.exists() and not custom_models._has_weights(local_merged):  # noqa: SLF001
        shutil.rmtree(local_merged, ignore_errors=True)
    if not custom_models._has_weights(local_merged):  # noqa: SLF001
        _set_phase(run_dir, meta, job, "download")
        _append(run_dir, f">> downloading the merged model to {local_merged}")
        try:
            _download_with_progress(
                executor,
                f"{remote_run}/{actual_rel}",
                local_merged,
                run_dir,
                meta,
                job,
                run_dir / "prepare.log",
            )
        except Exception as exc:  # noqa: BLE001
            # The first rsync can fail when the host has just closed the session (255). A second
            # attempt avoids throwing away a run already trained.
            _append(run_dir, f"!! download interrupted ({exc}); trying once more")
            time.sleep(2)
            _download_with_progress(
                executor,
                f"{remote_run}/{actual_rel}",
                local_merged,
                run_dir,
                meta,
                job,
                run_dir / "prepare.log",
            )
    if not custom_models._has_weights(local_merged):  # noqa: SLF001
        raise ValueError("the downloaded merged model is incomplete")
    _set_phase(run_dir, meta, job, "register")
    job["progress"] = {
        "phase": "register",
        "done": 0,
        "total": 0,
        "percent": 100.0,
        "bytes_per_s": 0,
    }
    _save(run_dir, meta, job)
    model = custom_models.register_training_checkpoint(
        project_id,
        run_id,
        merged_path=local_merged,
        registered_type="full",
    )
    # The remote merged model is only a passage: the adapter stays for another try.
    executor.run(f"rm -rf {shlex.quote(remote_run + '/' + actual_rel)}", timeout=60)
    return model
