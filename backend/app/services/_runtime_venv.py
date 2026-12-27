"""Stateless helpers shared by Tabularium's managed-venv runtimes and log readers.

One owner (AGENTS.md R4) for platform-aware venv paths, JSON install-state
persistence, bounded EOF binary log tailing, and `venv.EnvBuilder` setup.
Runtime-specific package lists, readiness probes, preflight checks, and error
state names stay in each runtime module.
"""

from __future__ import annotations

import json
import subprocess
import sys
import venv
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, BinaryIO


def bin_dir(root: Path, *, platform: str | None = None) -> Path:
    """Return the platform-specific executable directory (`Scripts` or `bin`)."""
    plat = sys.platform if platform is None else platform
    return root / ("Scripts" if plat == "win32" else "bin")


def python_bin(root: Path, *, platform: str | None = None) -> Path:
    """Return the platform-specific Python interpreter path inside `root`."""
    plat = sys.platform if platform is None else platform
    return bin_dir(root, platform=plat) / ("python.exe" if plat == "win32" else "python")


def read_log_tail(path: Path, n: int = 4000) -> str:
    """Read at most the last `n` bytes of `path` by seeking from EOF."""
    if n <= 0 or not path.exists():
        return ""
    try:
        with path.open("rb") as fh:
            fh.seek(0, 2)
            size = fh.tell()
            fh.seek(max(0, size - n))
            return fh.read().decode("utf-8", errors="replace")
    except OSError:
        return ""


def read_state(path: Path) -> dict[str, Any]:
    """Read a JSON object state file, returning `{}` if missing or corrupt."""
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def write_state(path: Path, **fields: Any) -> None:
    """Merge `fields` and a UTC `updated_at` timestamp into `path`."""
    path.parent.mkdir(parents=True, exist_ok=True)
    state = read_state(path)
    state.update(fields, updated_at=datetime.now(timezone.utc).isoformat())
    path.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")


def format_status(stored: dict[str, Any], *, ready: bool) -> dict[str, Any]:
    """Format the standard runtime status dictionary."""
    return {
        "ready": ready,
        "state": "ready" if ready else stored.get("state", "absent"),
        "error": None if ready else stored.get("error"),
    }


def install_state(state_path: Path, *, ready: bool) -> dict[str, Any]:
    """Read `state_path` and return the formatted runtime status dictionary."""
    return format_status(read_state(state_path), ready=ready)


def provision_venv(
    target: Path,
    install_steps: Callable[[str, BinaryIO], None],
    *,
    log_file: Path | None = None,
    log_header: str | None = None,
    write_state: Callable[..., None] | None = None,
    state_extra: dict[str, Any] | None = None,
    venv_error_state: str = "error",
    install_error_state: str = "error",
    venv_error_message: str = "creating the virtual environment failed: {exc}",
    install_error_message: str = "installing the virtual environment failed: {exc}",
    install_exceptions: tuple[type[BaseException], ...] = (Exception,),
) -> None:
    """Create a fresh venv, upgrade `pip`, and run caller-supplied install steps.

    `clear=True` wipes `target`, so the venv is created **before** writing state
    and log files inside `target`; otherwise those files disappear and the UI
    reads "absent" with an empty log during installation.
    """
    target.mkdir(parents=True, exist_ok=True)
    extra = dict(state_extra or {})
    log_path = log_file if log_file is not None else target / ".install.log"
    try:
        venv.EnvBuilder(with_pip=True, clear=True).create(str(target))
    except Exception as exc:  # noqa: BLE001
        if write_state is not None:
            write_state(state=venv_error_state, error=str(exc), **extra)
        raise RuntimeError(
            venv_error_message.format(exc=exc, target=target, log_file=log_path)
        ) from exc

    if write_state is not None:
        write_state(state="installing", error=None, **extra)

    log_path.parent.mkdir(parents=True, exist_ok=True)
    python = str(python_bin(target))
    with log_path.open("ab") as fh:
        if log_header is not None:
            stamp = datetime.now(timezone.utc).isoformat()
            fh.write(log_header.format(stamp=stamp, target=target).encode("utf-8"))
            fh.flush()
        try:
            subprocess.run(
                [python, "-m", "pip", "install", "--upgrade", "pip"],
                check=True,
                stdout=fh,
                stderr=subprocess.STDOUT,
            )
            install_steps(python, fh)
        except install_exceptions as exc:
            if write_state is not None:
                write_state(state=install_error_state, error=str(exc), **extra)
            raise RuntimeError(
                install_error_message.format(exc=exc, target=target, log_file=log_path)
            ) from exc
