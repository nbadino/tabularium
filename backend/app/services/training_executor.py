"""Contracts for running a training recipe on different providers.

The recipe describes *what* to run and is identical for local and remote. The executors describe
*where*: the manifest and the script are synchronised unchanged, while the remote run is
executed from its own directory.
"""

from __future__ import annotations

import hashlib
import json
import os
import shlex
import subprocess
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol

from .artifacts import verify_manifest


def _has_forbidden_ssh_chars(value: str) -> bool:
    return any(ord(ch) < 32 or ord(ch) == 127 or ch.isspace() or ch in "'\"/\\" for ch in value)


def validate_ssh_host(value: str) -> str:
    """Validate an SSH hostname or IP address and block option injection."""
    from . import cloud_manager

    if not value or value.startswith("-") or _has_forbidden_ssh_chars(value):
        raise ValueError("invalid SSH host")
    if not cloud_manager._HOSTNAME.fullmatch(value):
        raise ValueError("invalid SSH host")
    return value


def validate_ssh_user(value: str) -> str:
    """Validate an SSH username and block option injection."""
    if not value or value.startswith("-") or _has_forbidden_ssh_chars(value):
        raise ValueError("invalid SSH user")
    return value


def validate_ssh_key_path(value: str) -> str:
    """Restrict SSH identity keys to resolved files inside the managed SSH key directory."""
    from . import cloud_manager

    if not value or any(ord(ch) < 32 or ord(ch) == 127 for ch in value):
        raise ValueError("invalid SSH key path")
    try:
        key_dir = cloud_manager.ssh_key_dir().resolve()
        candidate = Path(value).expanduser().resolve()
    except (OSError, RuntimeError) as exc:
        raise ValueError("invalid SSH key path") from exc
    try:
        candidate.relative_to(key_dir)
    except ValueError as exc:
        raise ValueError("SSH key path must be inside the managed SSH key directory") from exc
    if candidate == key_dir or not candidate.is_file():
        raise ValueError(
            "SSH key path must be an existing file inside the managed SSH key directory"
        )
    return str(candidate)


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


class RemoteTransportError(RuntimeError):
    """SSH could not reach the host; says nothing about the run's files."""


@dataclass(frozen=True)
class TrainingRecipe:
    """Immutable manifest of a single run."""

    run_id: str
    run_dir: Path
    script: Path
    train_dataset: Path
    val_dataset: Path
    dataset_snapshot_id: str | None
    config: dict = field(default_factory=dict)
    provider: str = "local"

    def manifest(self) -> dict:
        files = {}
        for path in (self.script, self.train_dataset, self.val_dataset):
            if path.is_file():
                files[str(path.relative_to(self.run_dir))] = {
                    "sha256": _sha256(path),
                    "bytes": path.stat().st_size,
                }
        return {
            "run_id": self.run_id,
            "provider": self.provider,
            "dataset_snapshot_id": self.dataset_snapshot_id,
            "config": self.config,
            "files": files,
        }

    def write_manifest(self) -> Path:
        target = self.run_dir / "recipe.json"
        target.write_text(
            json.dumps(self.manifest(), ensure_ascii=False, indent=2), encoding="utf-8"
        )
        return target


class TrainingExecutor(Protocol):
    provider: str

    def launch(self, recipe: TrainingRecipe, log_file: Path) -> object:
        """Start the recipe and return a handle the trainer can observe."""


class LocalProcessExecutor:
    provider = "local"

    def launch(self, recipe: TrainingRecipe, log_file: Path) -> subprocess.Popen:
        log_file.parent.mkdir(parents=True, exist_ok=True)
        return subprocess.Popen(
            ["bash", str(recipe.script)],
            stdout=log_file.open("wb"),
            stderr=subprocess.STDOUT,
            cwd=str(recipe.run_dir),
            start_new_session=True,
            env=os.environ.copy(),
        )


@dataclass(frozen=True)
class SshExecutor:
    """SSH executor for an already provisioned remote GPU."""

    host: str
    user: str = "root"
    port: int = 22
    key_path: str | None = None
    remote_root: str = "/tmp/tabularium-runs"
    known_hosts: Path | None = None
    provider = "ssh"

    def _target(self) -> str:
        # A leading `-` makes ssh read the target as an option (`-oProxyCommand=...`).
        user = validate_ssh_user(self.user)
        host = validate_ssh_host(self.host)
        return f"{user}@{host}"

    def _options(self) -> list[str]:
        if self.port < 1 or self.port > 65535:
            raise ValueError("invalid SSH port")
        if self.known_hosts is None or not self.known_hosts.is_file():
            raise ValueError("SSH known_hosts required and not found")
        options = [
            "-F",
            "/dev/null",
            "-p",
            str(self.port),
            "-o",
            "StrictHostKeyChecking=yes",
            # In quotes: ssh reads the value as a space-separated list, and a data root with a
            # space broke the path (see `cloud_manager._known_hosts_option`).
            "-o",
            f'UserKnownHostsFile="{self.known_hosts}"',
        ]
        if self.key_path:
            options.extend(["-i", self.key_path])
        return options

    def _remote_dir(self, recipe: TrainingRecipe) -> str:
        root = self.remote_root.rstrip("/")
        if (
            not root
            or root == "/"
            or not root.startswith("/")
            or any(ch in root for ch in " \t\r\n;|&`$\\")
        ):
            raise ValueError("invalid SSH remote_root")
        return f"{root}/{recipe.run_id}"

    def remote_dir(self, run_id: str) -> str:
        """Remote directory of a run, with the same validation as `_remote_dir`."""
        root = self.remote_root.rstrip("/")
        name = str(run_id or "").strip()
        if (
            not root
            or root == "/"
            or not root.startswith("/")
            or any(ch in root for ch in " \t\r\n;|&`$\\")
            or not name
            or name in {".", ".."}
            or Path(name).name != name
        ):
            raise ValueError("invalid remote run path")
        return f"{root}/{name}"

    def run(
        self, command: str, *, timeout: float | None = None
    ) -> subprocess.CompletedProcess[str]:
        """Run a command on the remote host with the key and the host key already pinned."""
        return subprocess.run(
            ["ssh", *self._options(), "--", self._target(), command],
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )

    def stream(self, command: str, log_file: Path) -> subprocess.Popen:
        """Start a remote command leaving stdout/stderr in the run's log."""
        log_file.parent.mkdir(parents=True, exist_ok=True)
        stream = log_file.open("ab")
        try:
            process = subprocess.Popen(
                ["ssh", *self._options(), "--", self._target(), command],
                stdout=stream,
                stderr=subprocess.STDOUT,
            )
        finally:
            stream.close()
        return process

    def download(self, remote_path: str, local_dir: Path, *, log_file: Path | None = None) -> None:
        """Copy a remote directory locally, with the same SSH transport."""
        remote = f"{self._target()}:{remote_path.rstrip('/')}/"
        local_dir.mkdir(parents=True, exist_ok=True)
        command = [
            "rsync",
            "--archive",
            "--checksum",
            "--progress",
            "-e",
            "ssh " + " ".join(shlex.quote(x) for x in self._options()),
            remote,
            f"{local_dir}/",
        ]
        if log_file is None:
            subprocess.run(command, check=True)
            return
        log_file.parent.mkdir(parents=True, exist_ok=True)
        with log_file.open("ab") as stream:
            stream.write(f">> rsync {remote} -> {local_dir}\n".encode())
            stream.flush()
            subprocess.run(command, check=True, stdout=stream, stderr=subprocess.STDOUT)

    def upload(self, local_dir: Path, remote_path: str, *, log_file: Path | None = None) -> None:
        """Copy a local directory to the remote host (the mirror of `download`)."""
        remote_path = remote_path.rstrip("/")
        made = self.run(f"mkdir -p {shlex.quote(remote_path)}", timeout=60)
        if made.returncode != 0:
            raise RuntimeError(
                f"cannot create {remote_path} on the remote host: {(made.stderr or '')[-300:]}"
            )
        command = [
            "rsync",
            "--archive",
            "--checksum",
            "-e",
            "ssh " + " ".join(shlex.quote(x) for x in self._options()),
            f"{local_dir}/",
            f"{self._target()}:{remote_path}/",
        ]
        if log_file is None:
            subprocess.run(command, check=True)
            return
        log_file.parent.mkdir(parents=True, exist_ok=True)
        with log_file.open("ab") as stream:
            stream.write(f">> rsync {local_dir} -> {self._target()}:{remote_path}\n".encode())
            stream.flush()
            subprocess.run(command, check=True, stdout=stream, stderr=subprocess.STDOUT)

    def mkdir_argv(self, recipe: TrainingRecipe) -> list[str]:
        """Create the run's remote folder before the first rsync.

        `rsync` does not create parent directories: without this, a new `remote_root`
        (`/tmp/tabularium-runs` by default) made the sync fail with `mkdir ... failed: No such
        file or directory` (exit 11).
        """
        remote_dir = shlex.quote(self._remote_dir(recipe))
        return ["ssh", *self._options(), "--", self._target(), f"mkdir -p {remote_dir}"]

    def sync_argv(self, recipe: TrainingRecipe) -> list[str]:
        remote = f"{self._target()}:{self._remote_dir(recipe)}/"
        return [
            "rsync",
            "--archive",
            "--checksum",
            "--delete",
            "--out-format=TABULARIUM_FILE:%l:%b:%n",
            "--exclude=activity.json",
            "--exclude=activity.json.tmp",
            "--exclude=train.log",
            "--exclude=prepare.log",
            "--exclude=metrics.jsonl",
            "-e",
            "ssh " + " ".join(shlex.quote(x) for x in self._options()),
            f"{recipe.run_dir}/",
            remote,
        ]

    def launch_argv(self, recipe: TrainingRecipe) -> list[str]:
        remote_dir = shlex.quote(self._remote_dir(recipe))
        command = (
            f"mkdir -p {remote_dir} && cd {remote_dir} && "
            "nohup setsid sh -c 'bash train.sh > train.log 2>&1; code=$?; "
            "if [ -d checkpoints ]; then (cd checkpoints && find . -type f -exec sha256sum {} +) > artifacts.sha256; "
            "else : > artifacts.sha256; fi; "
            'printf "%s\\n" "$code" > .exit_code; exit "$code"\' '
            "> /dev/null 2>&1 < /dev/null & printf '%s\\n' \"$!\""
        )
        return ["ssh", *self._options(), "--", self._target(), command]

    def _stream(self, command: list[str], stream, on_line: Callable[[str], None]) -> int:
        """Run a command, tee its output to `stream`, report every line, return the code.

        Separate from `launch` for one reason: the progress of a sync is a stream (rsync
        reports one file at a time), and a test that only cares about what happens after
        the sync should not have to start a real one.
        """
        proc = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        assert proc.stdout is not None
        for raw in proc.stdout:
            stream.write(raw)
            stream.flush()
            on_line(raw.decode("utf-8", "replace").strip())
        return proc.wait()

    def recover(self, recipe: TrainingRecipe, log_file: Path, remote_pid: int) -> RemoteProcess:
        return RemoteProcess(self, recipe, log_file, int(remote_pid))

    def launch(self, recipe: TrainingRecipe, log_file: Path) -> RemoteProcess:
        log_file.parent.mkdir(parents=True, exist_ok=True)
        with log_file.open("ab") as stream:
            stream.write(f">> sync {self._target()}:{self._remote_dir(recipe)}\n".encode())
            stream.flush()
            subprocess.run(
                self.mkdir_argv(recipe), check=True, stdout=stream, stderr=subprocess.STDOUT
            )
            files = [
                item
                for item in recipe.run_dir.rglob("*")
                if item.is_file()
                and item.name
                not in {
                    "activity.json",
                    "activity.json.tmp",
                    "train.log",
                    "prepare.log",
                    "metrics.jsonl",
                }
            ]
            activity = {
                "stage": "sync",
                "started_at": time.time(),
                "files_done": 0,
                "files_total": len(files),
                "bytes_done": 0,
                "bytes_total": sum(item.stat().st_size for item in files),
            }

            def publish_activity() -> None:
                activity["updated_at"] = time.time()
                temporary = recipe.run_dir / "activity.json.tmp"
                temporary.write_text(json.dumps(activity), encoding="utf-8")
                temporary.replace(recipe.run_dir / "activity.json")

            publish_activity()
            command = self.sync_argv(recipe)

            def on_line(line: str) -> None:
                if line.startswith("TABULARIUM_FILE:"):
                    parts = line.split(":", 3)
                    if (
                        len(parts) == 4
                        and parts[1].isdigit()
                        and parts[2].isdigit()
                        and not parts[3].endswith("/")
                    ):
                        activity["files_done"] += 1
                        activity["bytes_done"] += int(parts[1])
                        publish_activity()

            code = self._stream(command, stream, on_line)
            activity["stage"] = "model_loading" if code == 0 else "sync_failed"
            publish_activity()
            if code:
                raise subprocess.CalledProcessError(code, command)
        try:
            result = subprocess.run(
                self.launch_argv(recipe), check=True, capture_output=True, text=True, timeout=60
            )
            stdout = result.stdout
        except subprocess.TimeoutExpired as exc:
            # On some images ssh stays attached to the channel even after the PID has been
            # printed; the training has already started though. We recover the PID from stdout
            # and let the monitor follow it.
            raw = exc.stdout or ""
            stdout = raw.decode("utf-8", "replace") if isinstance(raw, bytes) else raw
        try:
            remote_pid = int(stdout.strip().splitlines()[-1])
        except (IndexError, ValueError) as exc:
            raise RuntimeError("SSH did not return the training's remote PID") from exc
        return RemoteProcess(self, recipe, log_file, remote_pid)


@dataclass(frozen=True)
class VastExecutor(SshExecutor):
    """Training on a Vast instance already started and reachable over SSH."""

    provider = "vast"


@dataclass(frozen=True)
class RunPodExecutor(SshExecutor):
    """Training on a RunPod Pod already started and reachable over SSH."""

    provider = "runpod"


class RemoteProcess:
    """Process-like handle for a training detached over SSH."""

    def __init__(self, executor: SshExecutor, recipe: TrainingRecipe, log_file: Path, pid: int):
        self.executor = executor
        self.recipe = recipe
        self.log_file = log_file
        self.pid = int(pid)
        self._returncode: int | None = None
        self._missing_exit_since: float | None = None
        self._gpu_cache: tuple[float, list[dict]] = (0.0, [])

    # Post-training reads (the artifact manifest) happen once, after the GPU
    # has spent an hour on the run: a single 20 s SSH hiccup there used to
    # fail a finished training. They get a longer timeout and retries with
    # backoff; the poll loop keeps the short timeout because it retries anyway.
    MANIFEST_TIMEOUT_S = 60
    POST_TRAINING_ATTEMPTS = 4
    POST_TRAINING_BACKOFF_S = (5.0, 15.0, 45.0)
    _sleep = staticmethod(time.sleep)

    def _remote(self, command: str, *, timeout: float = 20) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["ssh", *self.executor._options(), "--", self.executor._target(), command],
            check=False,
            capture_output=True,
            text=True,
            timeout=timeout,
        )

    def _remote_with_retry(
        self, command: str, *, timeout: float
    ) -> subprocess.CompletedProcess[str]:
        """Run a remote command, retrying transport failures with backoff.

        A transport failure is a timeout, an OSError, or ssh's own exit code
        255. A non-zero exit of the remote command itself is an answer, not a
        transport failure, and is returned at once. When every attempt fails
        the last transport error is raised as `RemoteTransportError`.
        """
        last: BaseException | None = None
        for attempt in range(self.POST_TRAINING_ATTEMPTS):
            if attempt:
                backoff = self.POST_TRAINING_BACKOFF_S
                self._sleep(backoff[min(attempt - 1, len(backoff) - 1)])
            try:
                result = self._remote(command, timeout=timeout)
            except (OSError, subprocess.SubprocessError) as exc:
                last = exc
                continue
            if result.returncode != 255:
                return result
            last = RuntimeError((result.stderr or "ssh exit 255").strip()[:300])
        raise RemoteTransportError(
            f"SSH unreachable after {self.POST_TRAINING_ATTEMPTS} attempts: {last}"
        ) from last

    def gpu_snapshot(self) -> list[dict]:
        """Telemetry of the remote GPU, with a short cache so as not to hammer SSH."""
        if self._gpu_cache[0] and time.monotonic() - self._gpu_cache[0] < 5:
            return [dict(item) for item in self._gpu_cache[1]]
        try:
            result = self._remote(
                "nvidia-smi --query-gpu=index,name,memory.total,memory.used,"
                "utilization.gpu,temperature.gpu --format=csv,noheader,nounits"
            )
        except (OSError, subprocess.SubprocessError):
            return [dict(item) for item in self._gpu_cache[1]]
        gpus: list[dict] = []
        if result.returncode == 0:
            for line in result.stdout.strip().splitlines():
                parts = [part.strip() for part in line.split(",")]
                if len(parts) >= 6:
                    try:
                        gpus.append(
                            {
                                "index": parts[0],
                                "name": parts[1],
                                "memory_total": int(float(parts[2])),
                                "memory_used": int(float(parts[3])),
                                "utilization": int(float(parts[4])),
                                "temp": int(float(parts[5])),
                            }
                        )
                    except ValueError:
                        continue
        self._gpu_cache = (time.monotonic(), gpus)
        return [dict(item) for item in gpus]

    def _sync_log(self) -> None:
        try:
            result = self._remote(
                f"cat {shlex.quote(self.executor._remote_dir(self.recipe))}/train.log"
            )
        except (OSError, subprocess.SubprocessError):
            return
        if result.returncode == 0:
            self.log_file.write_text(result.stdout, encoding="utf-8")

    def download_artifacts(self, destination: Path) -> dict:
        """Copy the remote checkpoints here and verify them against the remote manifest.

        The result always says how far it got: `downloaded` is true once rsync
        finished, `manifest` is `verified`, `mismatch`, `missing`, `empty` or
        `unreachable`. `unreachable` means SSH failed on every retry *after*
        the files arrived: rsync's own checksums still vouch for the copy, so
        the trainer does not fail the run for it (see `trainer._monitor`).
        rsync is retried with the same backoff; if it never succeeds the
        error propagates and the run fails, because the copy is incomplete.
        """
        destination.mkdir(parents=True, exist_ok=True)
        remote = f"{self.executor._target()}:{self.executor._remote_dir(self.recipe)}/checkpoints/"
        command = [
            "rsync",
            "--archive",
            "--checksum",
            "-e",
            "ssh " + " ".join(shlex.quote(x) for x in self.executor._options()),
            remote,
            f"{destination}/",
        ]
        for attempt in range(self.POST_TRAINING_ATTEMPTS):
            if attempt:
                backoff = self.POST_TRAINING_BACKOFF_S
                self._sleep(backoff[min(attempt - 1, len(backoff) - 1)])
            try:
                subprocess.run(command, check=True)
                break
            except (OSError, subprocess.SubprocessError):
                if attempt == self.POST_TRAINING_ATTEMPTS - 1:
                    raise
        try:
            manifest_result = self._remote_with_retry(
                "printf '__TABULARIUM_MANIFEST_BEGIN__\\n'; "
                f"cat {shlex.quote(self.executor._remote_dir(self.recipe))}/artifacts.sha256; "
                + 'code=$?; printf "\\n__TABULARIUM_MANIFEST_END__\\n"; exit "$code"',
                timeout=self.MANIFEST_TIMEOUT_S,
            )
        except RemoteTransportError as exc:
            return {
                "ok": False,
                "checked": 0,
                "errors": [str(exc)],
                "downloaded": True,
                "manifest": "unreachable",
            }
        if manifest_result.returncode != 0:
            return {
                "ok": False,
                "checked": 0,
                "errors": ["remote manifest missing"],
                "downloaded": True,
                "manifest": "missing",
            }
        manifest = destination.parent / "remote-artifacts.sha256"
        import re

        framed = re.search(
            r"__TABULARIUM_MANIFEST_BEGIN__\n(.*?)\n__TABULARIUM_MANIFEST_END__",
            manifest_result.stdout,
            re.DOTALL,
        )
        if not framed or not framed.group(1).strip():
            return {
                "ok": False,
                "checked": 0,
                "errors": ["empty remote manifest: no checkpoint recovered"],
                "downloaded": True,
                "manifest": "empty",
            }
        # Preserve the entire framed manifest: malformed entries must fail
        # validation rather than silently disappear with the provider banner.
        manifest.write_text(framed.group(1), encoding="utf-8")
        result = verify_manifest(destination, manifest)
        return {
            **result,
            "downloaded": True,
            "manifest": "verified" if result.get("ok") else "mismatch",
        }

    def poll(self) -> int | None:
        if self._returncode is not None:
            return self._returncode
        self._sync_log()
        try:
            result = self._remote(
                f"code=$(cat {shlex.quote(self.executor._remote_dir(self.recipe))}/.exit_code) "
                + "&& printf 'TABULARIUM_EXIT=%s\\n' "
                + '"$code"'
            )
        except (OSError, subprocess.SubprocessError):
            result = None
        if result is not None and result.returncode == 0:
            # Provider login banners can be printed on stdout. Only our marked
            # protocol response is an exit code; malformed output is unknown.
            import re

            match = re.search(r"^TABULARIUM_EXIT=(-?\d+)\s*$", result.stdout, re.MULTILINE)
            if match:
                self._returncode = int(match.group(1))
                return self._returncode
            return None
        try:
            result = self._remote(f"kill -0 {self.pid}")
        except (OSError, subprocess.SubprocessError):
            return None  # network unavailable: do not declare the job ended
        if result.returncode == 0:
            return None
        if result.returncode == 255:
            return None
        # Give the detached wrapper time to flush its manifest and exit file.
        # A vanished PID alone does not prove the training command failed.
        if self._missing_exit_since is None:
            self._missing_exit_since = time.monotonic()
        if time.monotonic() - self._missing_exit_since < 60:
            return None
        self._returncode = 1
        return self._returncode

    def wait(self, timeout: float | None = None) -> int:
        started = time.monotonic()
        while self.poll() is None:
            if timeout is not None and time.monotonic() - started >= timeout:
                raise subprocess.TimeoutExpired("ssh training", timeout)
            time.sleep(1.0)
        self._sync_log()
        return int(self._returncode or 0)

    def terminate(self) -> None:
        self._remote(f"kill -TERM -- -{self.pid} 2>/dev/null || kill -TERM {self.pid}")

    def kill(self) -> None:
        self._remote(f"kill -KILL -- -{self.pid} 2>/dev/null || kill -KILL {self.pid}")

    def cleanup(self) -> None:
        """Explicitly remove the run's directory on the remote host.

        The path is composed of ``remote_root`` and ``run_id``, already validated by
        ``_remote_dir``; the cleanup is never run automatically.
        """
        result = self._remote(f"rm -rf -- {shlex.quote(self.executor._remote_dir(self.recipe))}")
        if result.returncode != 0:
            detail = (result.stderr or result.stdout or "remote error").strip()
            raise RuntimeError(f"remote cleanup failed: {detail[:300]}")


def executor_from_config(cfg: dict, *, known_hosts: Path | None = None) -> TrainingExecutor:
    provider = str(cfg.get("executor", "local")).strip().lower()
    if provider == "local":
        return LocalProcessExecutor()
    if provider in {"ssh", "vast", "runpod"}:
        executor_type = {"ssh": SshExecutor, "vast": VastExecutor, "runpod": RunPodExecutor}[
            provider
        ]
        raw_key_path = cfg.get("ssh_key_path")
        key_path = validate_ssh_key_path(str(raw_key_path)) if raw_key_path else None
        if key_path is None and provider in {"vast", "runpod"}:
            # The key Tabularium registers on the provider's account is the one the instances
            # accept: asking for its path by hand was a step the app already knew how to do by
            # itself.
            from . import cloud_manager

            default_key = cloud_manager.ssh_key_path()
            if default_key.exists():
                key_path = str(default_key)
        raw_port = cfg.get("ssh_port")
        port = 22 if raw_port is None else int(raw_port)
        return executor_type(
            host=str(cfg.get("ssh_host") or ""),
            user=str(cfg.get("ssh_user") or "root"),
            port=port,
            key_path=key_path,
            remote_root=str(cfg.get("ssh_root") or "/tmp/tabularium-runs"),
            known_hosts=known_hosts,
        )
    raise ValueError(f"unsupported training executor: {provider}")
