"""Inspection of processes independent of the operating system.

Linux exposes `/proc`; macOS does not. The functions that read `/proc/<pid>/stat` and
`/proc/<pid>/cmdline` directly therefore degraded in silence on macOS: the `except OSError`
always returned the fallback value, and with it a process that could not be attributed, or a
zombie taken for alive.

Here the Linux path stays identical to before; on macOS `ps` is queried, which is in the base
system and adds no dependencies.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

_PS_TIMEOUT = 5.0


def _ps_field(pid: int, field: str) -> str | None:
    """A `ps` field for the PID, without a header. None when not readable.

    `-ww` disables truncation at the terminal's width: without it, a long command line (real
    serves are long) would arrive cut and the attribution would fail on the very processes it
    must recognise.
    """
    try:
        done = subprocess.run(
            ["ps", "-ww", "-o", f"{field}=", "-p", str(pid)],
            capture_output=True,
            text=True,
            timeout=_PS_TIMEOUT,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if done.returncode != 0:
        return None
    value = done.stdout.strip()
    return value or None


def process_state(pid: int) -> str | None:
    """State code of the process (`Z` = zombie). None when it cannot be inspected.

    On Linux the field is the third of `/proc/<pid>/stat`, but it must be looked for **after**
    the last `)`: the second field is the command's name in parentheses and can itself contain
    spaces and parentheses.
    """
    if sys.platform.startswith("linux"):
        try:
            stat = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
            return stat.rsplit(")", 1)[-1].split()[0]
        except (OSError, IndexError):
            return None
    if sys.platform == "darwin":
        state = _ps_field(pid, "state")
        # `ps` adds positional flags to the state (`S+`, `Ss`): the first letter counts, which
        # is the actual code.
        return state[0] if state else None
    return None


def is_zombie(pid: int) -> bool:
    """True only when it could be established that the process is a zombie."""
    return process_state(pid) == "Z"


def process_cmdline(pid: int) -> str | None:
    """The process's command line, arguments separated by spaces.

    None when not readable: the caller decides whether that means "not ours" (attribution) or
    "cannot be verified".
    """
    if sys.platform.startswith("linux"):
        try:
            return (
                Path(f"/proc/{pid}/cmdline")
                .read_bytes()
                .replace(b"\0", b" ")
                .decode("utf-8", errors="replace")
            )
        except OSError:
            return None
    if sys.platform == "darwin":
        return _ps_field(pid, "command")
    return None
