"""Native folder picker (tkinter) on the backend's machine.

The project browses the server's filesystem from a web window (`api/system.py::browse_folders`),
which is the right choice when the browser is on another machine. Here the opposite convenience
is added: when the backend runs on the user's computer, the folder is chosen from the system
window the user already knows.

The dialog must be created in the main thread of the process that owns the GUI's messages:
inside a uvicorn worker it is not reliable. So a child interpreter is launched that shows the
window and returns the path on stdout, without touching the server process. `tkinter` is in the
standard library, so no dependency is added.
"""
from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

# Safety cap: the window stays open as long as needed, but an orphan process must not hang
# forever.
_TIMEOUT_S = 1800

_PICKER_SCRIPT = r"""
import sys


def _fail(message):
    sys.stderr.write(message)
    raise SystemExit(3)


try:
    import tkinter as tk
    from tkinter import filedialog
except Exception as exc:  # tkinter absent (build without Tk): no GUI available
    _fail("tkinter non disponibile: " + str(exc))

start = sys.argv[1] if len(sys.argv) > 1 else ""
try:
    root = tk.Tk()
    root.withdraw()
    try:
        root.attributes("-topmost", True)
    except Exception:
        pass
    kwargs = {"initialdir": start} if start else {}
    try:
        path = filedialog.askdirectory(title="Choose the archive folder", **kwargs)
    finally:
        root.destroy()
except Exception as exc:  # no display / non-interactive session
    _fail(str(exc))

sys.stdout.write(path or "")
"""


class PickerUnavailable(RuntimeError):
    """GUI not available: headless server, tkinter missing, no display."""


def _initial_dir(start: str | None) -> str | None:
    """The dialog's starting folder: the requested one when it is a folder, its parent when it
    is a file, otherwise nothing (the system default is used)."""
    if not start:
        return None
    try:
        path = Path(start).expanduser()
    except (OSError, ValueError):
        return None
    if path.is_dir():
        return str(path)
    if path.exists():
        return str(path.parent)
    return None


def pick_folder(start: str | None = None) -> str | None:
    """Show the system window and return the chosen path.

    `None` when the user cancels. Raises `PickerUnavailable` when the window cannot appear at
    all, so the API answers 501 and the UI can fall back to web browsing.
    """
    cmd = [sys.executable, "-X", "utf8", "-c", _PICKER_SCRIPT]
    initial = _initial_dir(start)
    if initial:
        cmd.append(initial)
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=_TIMEOUT_S,
            env=env,
        )
    except FileNotFoundError as exc:
        raise PickerUnavailable("interprete Python non trovato") from exc
    except subprocess.TimeoutExpired as exc:
        raise PickerUnavailable("la finestra di scelta è rimasta aperta troppo a lungo") from exc
    if proc.returncode != 0:
        detail = (proc.stderr or "").strip() or "GUI non disponibile"
        raise PickerUnavailable(detail)
    return (proc.stdout or "").strip() or None
