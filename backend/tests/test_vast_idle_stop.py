"""A rented GPU pauses itself when nobody uses it: the script on the instance, and its route."""

from __future__ import annotations

import http.server
import importlib.util
import json
import subprocess
import threading
from pathlib import Path

import pytest
from app.main import app
from app.services import cloud_manager
from fastapi.testclient import TestClient

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "cloud" / "idle_stop.py"


@pytest.fixture
def idle_stop(monkeypatch, tmp_path):
    spec = importlib.util.spec_from_file_location("idle_stop", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.setattr(module, "PID_FILE", tmp_path / "pid")
    monkeypatch.setattr(module, "credentials", lambda: ("", ""))
    return module


class _Paused(BaseException):
    pass


def _minutes_until_pause(monkeypatch, module, gpu=lambda _s: 0, received=lambda _s: 0):
    """Run the watch on a simulated clock; `gpu` and `received` are read at a second."""
    clock = [0.0]
    monkeypatch.setattr(module.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(module.time, "sleep", lambda s: clock.__setitem__(0, clock[0] + s))
    monkeypatch.setattr(module, "gpu_percent", lambda: gpu(clock[0]))
    monkeypatch.setattr(module, "received_bytes", lambda: received(clock[0]))

    def stop():
        raise _Paused

    with pytest.raises(_Paused):
        module.watch(30, stop)
    return clock[0] / 60


def test_an_unused_gpu_is_paused_after_the_minutes_chosen(monkeypatch, idle_stop):
    # A few kB/s are the tunnel and the reads of the log, not work.
    waited = _minutes_until_pause(monkeypatch, idle_stop, received=lambda s: int(s * 3000))
    assert waited == 30


def test_work_and_incoming_pages_put_the_pause_off(monkeypatch, idle_stop):
    busy_gpu = _minutes_until_pause(monkeypatch, idle_stop, gpu=lambda s: 90 if s <= 3600 else 0)
    assert busy_gpu == 90
    # A model that reads on the CPU: only the pages that arrive tell it is in use.
    pages = _minutes_until_pause(
        monkeypatch, idle_stop, received=lambda s: 300_000 * int(min(s, 3600) // 60)
    )
    assert pages == 90


def test_a_failed_pause_is_tried_again(monkeypatch, idle_stop):
    clock, calls = [0.0], []
    monkeypatch.setattr(idle_stop.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(idle_stop.time, "sleep", lambda s: clock.__setitem__(0, clock[0] + s))
    monkeypatch.setattr(idle_stop, "gpu_percent", lambda: 0)
    monkeypatch.setattr(idle_stop, "received_bytes", lambda: 0)

    def stop():
        calls.append(clock[0])
        if len(calls) == 2:
            raise _Paused
        raise OSError("network down")

    with pytest.raises(_Paused):
        idle_stop.watch(30, stop)
    assert calls[1] - calls[0] < 120


def test_an_unreadable_gpu_counts_as_busy(monkeypatch, idle_stop):
    def missing(*_a, **_k):
        raise FileNotFoundError("nvidia-smi")

    monkeypatch.setattr(idle_stop.subprocess, "run", missing)
    assert idle_stop.gpu_percent() == 100


def test_the_instance_is_stopped_and_not_destroyed(monkeypatch, idle_stop):
    seen = {}

    class Vast(http.server.BaseHTTPRequestHandler):
        def do_PUT(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            seen.update(path=self.path, key=self.headers["Authorization"], body=json.loads(body))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"success": true}')

        def log_message(self, *_args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Vast)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setattr(
        idle_stop, "API", f"http://127.0.0.1:{server.server_port}/api/v0/instances/{{id}}/"
    )
    try:
        idle_stop.pause("42", "instance-key")
    finally:
        server.shutdown()
        server.server_close()
    assert seen == {
        "path": "/api/v0/instances/42/",
        "key": "Bearer instance-key",
        "body": {"state": "stopped"},
    }


def test_without_the_instance_key_it_says_so(monkeypatch, capsys, idle_stop):
    monkeypatch.setattr(idle_stop.sys, "argv", ["idle_stop.py", "--minutes", "30"])
    idle_stop.main()
    assert capsys.readouterr().out.strip() == "idle-stop-unavailable"


@pytest.mark.parametrize(
    ("minutes", "answer", "expected"),
    [(30, "idle-stop-on", 30), (30, "idle-stop-unavailable", None), (0, "idle-stop-off", None)],
)
def test_the_route_reports_what_holds_on_the_instance(monkeypatch, minutes, answer, expected):
    sent = {}

    def fake_run(cmd, **kwargs):
        sent.update(remote=cmd[-1], script=kwargs["input"])
        return subprocess.CompletedProcess(cmd, 0, answer + "\n", "")

    monkeypatch.setattr(cloud_manager, "ensure_ssh_access", lambda *_a, **_k: None)
    monkeypatch.setattr(cloud_manager.subprocess, "run", fake_run)
    with TestClient(app) as client:
        res = client.post(
            "/api/system/cloud/vast/idle-stop",
            json={"host": "ssh5.vast.ai", "port": 22, "minutes": minutes},
        )
        refused = client.post(
            "/api/system/cloud/vast/idle-stop",
            json={"host": "ssh5.vast.ai", "port": 22, "minutes": -5},
        )
    assert res.json() == {"idle_stop_minutes": expected}
    assert sent["remote"].endswith(f"--minutes {minutes}")
    assert sent["script"] == SCRIPT.read_text(encoding="utf-8")
    assert refused.status_code == 400


def test_the_log_tells_the_pause_in_force(monkeypatch):
    process = "812 python3 /root/tabularium_idle_stop.py --minutes 60\n"
    out = {"text": process}
    monkeypatch.setattr(cloud_manager, "_host_key_known", lambda *_a: True)
    monkeypatch.setattr(
        cloud_manager.subprocess,
        "run",
        lambda cmd, **_k: subprocess.CompletedProcess(
            cmd, 0, "tabularium-alive\n" + out["text"] + "tabularium-log-missing\n", ""
        ),
    )
    assert cloud_manager.provision_log("ssh5.vast.ai", 22)["idle_stop_minutes"] == 60
    out["text"] = ""
    assert cloud_manager.provision_log("ssh5.vast.ai", 22)["idle_stop_minutes"] is None
