from __future__ import annotations

from pathlib import Path

import pytest
from app import db
from app.schemas import TrainConfig
from app.services import trainer
from app.services.training_executor import (
    RemoteProcess,
    RunPodExecutor,
    SshExecutor,
    TrainingRecipe,
    VastExecutor,
    executor_from_config,
)


def _recipe(tmp_path: Path) -> TrainingRecipe:
    run = tmp_path / "run"
    run.mkdir()
    for name in ("train.sh", "train.jsonl", "val.jsonl"):
        (run / name).write_text(name, encoding="utf-8")
    return TrainingRecipe(
        "run_7", run, run / "train.sh", run / "train.jsonl", run / "val.jsonl", "v7"
    )


def test_ssh_executor_requires_known_hosts(tmp_path: Path):
    executor = SshExecutor("gpu.example", known_hosts=tmp_path / "missing")
    with pytest.raises(ValueError, match="known_hosts"):
        executor.launch_argv(_recipe(tmp_path))


def test_ssh_executor_uses_checksum_and_strict_host_key(tmp_path: Path):
    known = tmp_path / "known_hosts"
    known.write_text("gpu.example ssh-ed25519 AAAA\n", encoding="utf-8")
    executor = SshExecutor("gpu.example", user="runner", known_hosts=known)
    recipe = _recipe(tmp_path)
    sync = executor.sync_argv(recipe)
    launch = executor.launch_argv(recipe)
    assert "--checksum" in sync
    assert "StrictHostKeyChecking=yes" in sync[sync.index("-e") + 1]
    # rsync does not create parent directories: the launch must do a mkdir first.
    assert "mkdir -p" in executor.mkdir_argv(recipe)[-1]
    assert any("UserKnownHostsFile=" in item for item in launch)
    assert "bash train.sh" in launch[-1]
    # The background process's fds must be closed, otherwise ssh stays hanging and start_run
    # never returns.
    assert "> /dev/null 2>&1 < /dev/null" in launch[-1]


def test_executor_factory_rejects_unknown_provider(tmp_path: Path):
    with pytest.raises(ValueError, match="unsupported training executor"):
        executor_from_config({"executor": "unknown"}, known_hosts=tmp_path)


def test_cloud_executors_reuse_ssh_transport(tmp_path: Path):
    known = tmp_path / "known_hosts"
    known.write_text("gpu.example ssh-ed25519 AAAA\n", encoding="utf-8")
    vast = executor_from_config({"executor": "vast", "ssh_host": "gpu.example"}, known_hosts=known)
    runpod = executor_from_config(
        {"executor": "runpod", "ssh_host": "gpu.example"}, known_hosts=known
    )
    assert isinstance(vast, VastExecutor)
    assert isinstance(runpod, RunPodExecutor)
    assert vast.provider == "vast"
    assert runpod.provider == "runpod"


def test_remote_cleanup_uses_only_validated_run_directory(tmp_path: Path, monkeypatch):
    known = tmp_path / "known_hosts"
    known.write_text("gpu.example ssh-ed25519 AAAA\n", encoding="utf-8")
    executor = SshExecutor("gpu.example", known_hosts=known, remote_root="/srv/tabularium-runs")
    recipe = _recipe(tmp_path)
    commands: list[str] = []

    def fake_remote(command: str):
        commands.append(command)
        return __import__("subprocess").CompletedProcess([], 0, "", "")

    process = RemoteProcess(executor, recipe, tmp_path / "train.log", 4242)
    monkeypatch.setattr(process, "_remote", fake_remote)
    process.cleanup()

    assert commands == ["rm -rf -- /srv/tabularium-runs/run_7"]


def test_training_schema_keeps_remote_runtime_fields():
    cfg = TrainConfig(
        executor="vast",
        ssh_host="gpu.example",
        ssh_train_repo="/opt/MonkeyOCRv2/parsing/train",
        ssh_python="/opt/venv/bin/python",
    )
    assert cfg.model_dump(exclude_unset=True)["ssh_train_repo"] == "/opt/MonkeyOCRv2/parsing/train"
    assert cfg.model_dump(exclude_unset=True)["ssh_python"] == "/opt/venv/bin/python"


def test_reconcile_does_not_kill_remote_job_on_backend_restart():
    db.init_db()
    with db.connect() as conn:
        conn.execute(
            "INSERT INTO jobs(kind, provider, remote_job_id, state, command_json) VALUES(?,?,?,?,?)",
            ("training", "ssh", "4242", "running", "{}"),
        )
    trainer.reconcile_jobs()
    with db.connect() as conn:
        state = conn.execute("SELECT state FROM jobs WHERE remote_job_id='4242'").fetchone()[0]
    assert state == "running"


def test_launch_recovers_the_remote_pid_when_ssh_does_not_close(tmp_path: Path, monkeypatch):
    import subprocess

    known = tmp_path / "known_hosts"
    known.write_text("gpu.example ssh-ed25519 AAAA\n", encoding="utf-8")
    executor = SshExecutor("gpu.example", known_hosts=known)
    recipe = _recipe(tmp_path)
    synced: list[list[str]] = []

    # The sync is a stream of file progress; what this test is about is what happens
    # after it. Standing in for `_stream` keeps the test on one question.
    monkeypatch.setattr(
        SshExecutor,
        "_stream",
        lambda self, command, stream, on_line: synced.append(command) or 0,
    )

    def fake_run(argv, **kwargs):
        if "printf" not in " ".join(argv):
            return subprocess.CompletedProcess(argv, 0, "", "")
        # ssh stays attached after printing the PID; the training has started anyway.
        raise subprocess.TimeoutExpired(argv, 60, output="4242\n")

    monkeypatch.setattr(subprocess, "run", fake_run)
    proc = executor.launch(recipe, tmp_path / "train.log")

    assert proc.pid == 4242
    assert synced and synced[0][0] == "rsync"


def test_the_sync_stream_reports_each_file_to_the_activity_file(tmp_path: Path, monkeypatch):
    import json
    import subprocess

    known = tmp_path / "known_hosts"
    known.write_text("gpu.example ssh-ed25519 AAAA\n", encoding="utf-8")
    executor = SshExecutor("gpu.example", known_hosts=known)
    recipe = _recipe(tmp_path)

    def fake_stream(self, command, stream, on_line):
        on_line("TABULARIUM_FILE:120:12:epoch_1.jsonl")
        on_line("TABULARIUM_FILE:80:8:checkpoints/")
        return 0

    monkeypatch.setattr(SshExecutor, "_stream", fake_stream)
    monkeypatch.setattr(
        subprocess,
        "run",
        lambda argv, **kwargs: subprocess.CompletedProcess(argv, 0, "4242\n", ""),
    )
    executor.launch(recipe, tmp_path / "train.log")

    activity = json.loads((recipe.run_dir / "activity.json").read_text(encoding="utf-8"))
    # A directory announcement is not a finished file; only the file counts.
    assert activity["files_done"] == 1
    assert activity["bytes_done"] == 120
    assert activity["stage"] == "model_loading"


def _assert_hardened_ssh_argv(argv: list[str], known_hosts: Path, expected_target: str) -> None:
    assert argv[0] == "ssh"
    f_idx = argv.index("-F")
    assert argv[f_idx + 1] == "/dev/null"
    assert "StrictHostKeyChecking=yes" in argv
    assert "StrictHostKeyChecking=accept-new" not in argv
    assert f'UserKnownHostsFile="{known_hosts}"' in argv
    sep_idx = argv.index("--")
    assert argv[sep_idx + 1] == expected_target


@pytest.mark.parametrize(
    "bad_host",
    [
        "-oProxyCommand=id",
        "gpu example",
        "gpu.example\n",
        "gpu.example\x00",
        "gpu'example",
        'gpu"example',
        "gpu/example",
        "gpu\\example",
        "gpu.example;id",
    ],
)
def test_train_config_rejects_unsafe_ssh_host(bad_host: str):
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        TrainConfig(executor="ssh", ssh_host=bad_host)


@pytest.mark.parametrize(
    "bad_user",
    [
        "",
        "-oProxyCommand=id",
        "root user",
        "root\n",
        "root\x00",
        "root'a",
        'root"a',
        "root/a",
        "root\\a",
    ],
)
def test_train_config_rejects_unsafe_ssh_user(bad_user: str):
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        TrainConfig(executor="ssh", ssh_host="gpu.example", ssh_user=bad_user)


def test_train_config_and_executor_factory_restrict_ssh_key_path_to_managed_dir(
    tmp_path: Path, monkeypatch
):
    from app import config
    from pydantic import ValidationError

    monkeypatch.setattr(config, "ROOT_DIR", tmp_path)
    managed_dir = tmp_path / "ssh"
    managed_dir.mkdir()
    managed_key = managed_dir / "tabularium_vast_ed25519"
    managed_key.write_text("PRIVATE", encoding="utf-8")

    outside_key = tmp_path / "outside_key"
    outside_key.write_text("SECRET", encoding="utf-8")
    escape_link = managed_dir / "escape"
    escape_link.symlink_to(outside_key)

    known = tmp_path / "known_hosts"
    known.write_text("gpu.example ssh-ed25519 AAAA\n", encoding="utf-8")

    # Valid managed key and empty/None key are accepted.
    cfg = TrainConfig(executor="ssh", ssh_host="gpu.example", ssh_key_path=str(managed_key))
    assert cfg.ssh_key_path == str(managed_key.resolve())
    assert (
        TrainConfig(executor="vast", ssh_host="gpu.example", ssh_key_path="").ssh_key_path is None
    )

    # Out-of-directory, symlink escape, directory, and missing file are rejected by TrainConfig
    # and by executor_from_config directly.
    for bad_path in (
        str(outside_key),
        str(escape_link),
        str(managed_dir),
        str(managed_dir / "missing"),
    ):
        with pytest.raises(ValidationError):
            TrainConfig(executor="ssh", ssh_host="gpu.example", ssh_key_path=bad_path)
        with pytest.raises(ValueError, match="SSH key path"):
            executor_from_config(
                {"executor": "ssh", "ssh_host": "gpu.example", "ssh_key_path": bad_path},
                known_hosts=known,
            )

    # Default empty ssh_key_path fallback for vast and runpod continues to work.
    vast = executor_from_config({"executor": "vast", "ssh_host": "gpu.example"}, known_hosts=known)
    runpod = executor_from_config(
        {"executor": "runpod", "ssh_host": "gpu.example", "ssh_key_path": ""}, known_hosts=known
    )
    assert isinstance(vast, VastExecutor)
    assert isinstance(runpod, RunPodExecutor)
    assert vast.key_path == str(managed_key)
    assert runpod.key_path == str(managed_key)


def test_ssh_executor_commands_include_hardened_options_and_double_dash(
    tmp_path: Path, monkeypatch
):
    import subprocess

    known = tmp_path / "known_hosts"
    known.write_text("gpu.example ssh-ed25519 AAAA\n", encoding="utf-8")
    executor = SshExecutor("gpu.example", user="runner", known_hosts=known)
    recipe = _recipe(tmp_path)

    _assert_hardened_ssh_argv(executor.mkdir_argv(recipe), known, "runner@gpu.example")
    _assert_hardened_ssh_argv(executor.launch_argv(recipe), known, "runner@gpu.example")

    run_calls: list[list[str]] = []

    def fake_run(argv, **kwargs):
        run_calls.append(argv)
        return subprocess.CompletedProcess(argv, 0, "ok", "")

    popen_calls: list[list[str]] = []

    class _DummyProc:
        pass

    def fake_popen(argv, **kwargs):
        popen_calls.append(argv)
        return _DummyProc()

    monkeypatch.setattr(subprocess, "run", fake_run)
    monkeypatch.setattr(subprocess, "Popen", fake_popen)

    executor.run("echo hi", timeout=5)
    executor.stream("echo hi", tmp_path / "stream.log")
    RemoteProcess(executor, recipe, tmp_path / "train.log", 42)._remote("echo hi")

    assert len(run_calls) == 2
    _assert_hardened_ssh_argv(run_calls[0], known, "runner@gpu.example")
    _assert_hardened_ssh_argv(run_calls[1], known, "runner@gpu.example")
    assert len(popen_calls) == 1
    _assert_hardened_ssh_argv(popen_calls[0], known, "runner@gpu.example")


def test_remote_train_ready_rejects_unsafe_inputs_and_unpinned_hosts(tmp_path: Path, monkeypatch):
    import subprocess

    from app import config

    monkeypatch.setattr(config, "ROOT_DIR", tmp_path)
    managed_dir = tmp_path / "ssh"
    managed_dir.mkdir()
    outside_key = tmp_path / "outside_key"
    outside_key.write_text("SECRET", encoding="utf-8")

    invoked: list[list[str]] = []

    def fail_if_called(argv, **kwargs):
        invoked.append(argv)
        raise AssertionError(f"subprocess.run should not be called: {argv}")

    monkeypatch.setattr(subprocess, "run", fail_if_called)

    # Unpinned (missing known_hosts) returns None without running ssh.
    missing_known = tmp_path / "missing_known_hosts"
    monkeypatch.setattr(config, "SSH_KNOWN_HOSTS", missing_known)
    assert trainer._remote_train_ready({"executor": "ssh", "ssh_host": "gpu.example"}) is None

    # Even with known_hosts present, unsafe inputs return None without running ssh.
    known = tmp_path / "known_hosts"
    known.write_text("gpu.example ssh-ed25519 AAAA\n", encoding="utf-8")
    monkeypatch.setattr(config, "SSH_KNOWN_HOSTS", known)

    assert trainer._remote_train_ready({"executor": "ssh", "ssh_host": "-oProxyCommand=id"}) is None
    assert (
        trainer._remote_train_ready(
            {"executor": "ssh", "ssh_host": "gpu.example", "ssh_user": "-oProxyCommand=id"}
        )
        is None
    )
    assert (
        trainer._remote_train_ready(
            {"executor": "ssh", "ssh_host": "gpu.example", "ssh_key_path": str(outside_key)}
        )
        is None
    )
    assert invoked == []


def test_remote_train_ready_reuses_hardened_ssh_executor(tmp_path: Path, monkeypatch):
    import subprocess

    from app import config

    monkeypatch.setattr(config, "ROOT_DIR", tmp_path)
    managed_dir = tmp_path / "ssh"
    managed_dir.mkdir()
    managed_key = managed_dir / "tabularium_vast_ed25519"
    managed_key.write_text("PRIVATE", encoding="utf-8")
    known = tmp_path / "known_hosts"
    known.write_text("gpu.example ssh-ed25519 AAAA\n", encoding="utf-8")
    monkeypatch.setattr(config, "SSH_KNOWN_HOSTS", known)

    captured: list[list[str]] = []

    def fake_run(argv, **kwargs):
        captured.append(argv)
        return subprocess.CompletedProcess(argv, 0, "READY\nTrue\n", "")

    monkeypatch.setattr(subprocess, "run", fake_run)
    res = trainer._remote_train_ready(
        {"executor": "vast", "ssh_host": "gpu.example", "ssh_user": "runner", "ssh_port": 2222}
    )
    assert res == {"ready": True, "cuda": True}
    assert len(captured) == 1
    _assert_hardened_ssh_argv(captured[0], known, "runner@gpu.example")
    assert "-i" in captured[0]
    assert captured[0][captured[0].index("-i") + 1] == str(managed_key)

    # SSH transport/unpinned host key failure (exit 255) returns None so preflight does not block.
    monkeypatch.setattr(
        subprocess,
        "run",
        lambda argv, **kwargs: subprocess.CompletedProcess(
            argv, 255, "", "Host key verification failed"
        ),
    )
    assert trainer._remote_train_ready({"executor": "ssh", "ssh_host": "new-host.example"}) is None
