"""Pause a rented Vast.ai instance when nobody uses it. Runs on the instance.

It lives there, not in Tabularium, because a GPU is forgotten when the computer is closed.
The instance is stopped, never destroyed: its disk is kept (and still billed).

Vast.ai puts an instance's id and a key of its own in its environment, for this purpose
(docs.vast.ai, "Using the CLI from Inside an Instance"; the call is `PUT /instances/{id}/`).

    python3 tabularium_idle_stop.py --minutes 30    # replaces the one running, if any
    python3 tabularium_idle_stop.py --minutes 0     # only turns it off
"""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

API = "https://console.vast.ai/api/v0/instances/{id}/"
PID_FILE = Path("/root/tabularium_idle_stop.pid")
LOG_FILE = "/var/log/tabularium_idle_stop.log"
SAMPLE_S = 10
# In use: the GPU computes, or data arrives (pages, but also packages, weights, a checkpoint).
# The tunnel's keep-alive and the reads of the setup log stay well below this.
BUSY_GPU_PERCENT = 5
BUSY_BYTES = 100_000


def credentials() -> tuple[str, str]:
    """Id and key of this instance: an SSH session does not always inherit them."""
    found: dict[str, str] = {}
    for path, separator in (("/proc/1/environ", "\0"), ("/etc/environment", "\n")):
        try:
            text = Path(path).read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for line in text.split(separator):
            name, _, value = line.partition("=")
            found[name.strip()] = value.strip().strip("\"'")
    found.update(os.environ)
    return found.get("CONTAINER_ID", ""), found.get("CONTAINER_API_KEY", "")


def gpu_percent() -> int:
    """The busiest GPU. Unreadable counts as busy: better a bill than work cut off."""
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"],
            capture_output=True,
            text=True,
            timeout=30,
            check=True,
        ).stdout
        return max(int(line) for line in out.split())
    except (OSError, subprocess.SubprocessError, ValueError):
        return 100


def received_bytes() -> int:
    """Bytes received since boot on every interface but the loopback."""
    lines = Path("/proc/net/dev").read_text(encoding="utf-8").splitlines()[2:]
    rows = (line.split(":", 1) for line in lines)
    return sum(int(counters.split()[0]) for name, counters in rows if name.strip() != "lo")


def pause(instance_id: str, key: str) -> None:
    request = urllib.request.Request(
        API.format(id=int(instance_id)),
        data=json.dumps({"state": "stopped"}).encode(),
        method="PUT",
        headers={
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json",
            "User-Agent": "tabularium",
        },
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        response.read()


def watch(minutes: int, stop) -> None:
    """Call `stop` after `minutes` without use, and again later if the instance is still up."""
    last_use, received = time.monotonic(), received_bytes()
    while True:
        time.sleep(SAMPLE_S)
        now = received_bytes()
        if now - received >= BUSY_BYTES or gpu_percent() >= BUSY_GPU_PERCENT:
            last_use = time.monotonic()
        received = now
        if time.monotonic() - last_use >= minutes * 60:
            print(
                time.strftime("%FT%TZ", time.gmtime()),
                f"idle for {minutes} min: pausing",
                flush=True,
            )
            try:
                stop()
            except Exception as exc:  # noqa: BLE001 - the next samples try again
                print(f"pause failed: {exc}", flush=True)
            time.sleep(60)


def turn_off_previous() -> None:
    try:
        pid = int(PID_FILE.read_text())
        # The number may belong to another process by now.
        if b"tabularium_idle_stop" in Path(f"/proc/{pid}/cmdline").read_bytes():
            os.kill(pid, signal.SIGTERM)
    except (OSError, ValueError):
        pass
    PID_FILE.unlink(missing_ok=True)


def main() -> None:
    minutes = int(sys.argv[sys.argv.index("--minutes") + 1])
    turn_off_previous()
    if minutes <= 0:
        print("idle-stop-off")
        return
    instance_id, key = credentials()
    if not instance_id.isdigit() or not key:
        print("idle-stop-unavailable")
        return
    pid = os.fork()
    if pid:
        PID_FILE.write_text(str(pid))
        print("idle-stop-on")
        return
    os.setsid()
    log = os.open(LOG_FILE, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    null = os.open(os.devnull, os.O_RDONLY)
    for target, source in ((0, null), (1, log), (2, log)):
        os.dup2(source, target)
    watch(minutes, lambda: pause(instance_id, key))


if __name__ == "__main__":
    main()
