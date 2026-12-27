"""E2E of local inference: from the hardware verdict to the export.

The local path depends on the machine, so the test does not presuppose a runtime: it reads the
verdict from `/api/system/info`, chooses a model that *this* machine can serve and, when there
is none, exits saying so — on a machine without a GPU and without Apple Silicon there is nothing
to verify, and it is not a failure.

It requires the backend to be running. The first time it can download the local runtime's
weights (vLLM or MLX): minutes, not seconds.

Usage: TABULARIUM_E2E_URL=http://127.0.0.1:8787 python3 scripts/e2e_local_inference.py
"""

from __future__ import annotations

import os
import sys
import time

import requests

BASE = os.environ.get("TABULARIUM_E2E_URL", "http://127.0.0.1:8787").rstrip("/")
PORT = int(os.environ.get("TABULARIUM_E2E_PORT", "8897"))


def _fail(message: str) -> int:
    print(f"e2e local inference FAILED: {message}", file=sys.stderr)
    return 1


def main() -> int:
    health = requests.get(f"{BASE}/api/health", timeout=10)
    health.raise_for_status()

    info = requests.get(f"{BASE}/api/system/info", timeout=10).json()
    compute = info["capabilities"]["local_compute"]
    runtimes = compute["usable_runtimes"]
    print(
        f"macchina: {compute['platform']}/{compute['arch']} · "
        f"{compute['memory_gb']} GB · local runtimes: {runtimes or 'none'}"
    )
    if not runtimes:
        print("no local runtime on this machine: nothing to verify")
        return 0

    models = requests.get(f"{BASE}/api/models", timeout=30).json()["items"]
    local = [m for m in models if m.get("local", {}).get("runnable")]
    if not local:
        print("no model can run locally here: nothing to verify")
        return 0
    # The first one that does not need an official path of its own: the flow is the same, but
    # the test stays fast.
    model = next((m for m in local if m["adapter_id"] != "paddleocr-vl"), local[0])
    print(f"local model: {model['adapter_id']} via {model['local']['runtime']}")

    projects = requests.get(f"{BASE}/api/projects", timeout=10).json()["items"]
    if not projects:
        return _fail("no project: at least one registered page is needed")
    project_id = projects[0]["id"]
    pages = requests.get(f"{BASE}/api/projects/{project_id}/pages", timeout=10).json()["items"]
    if not pages:
        return _fail(f"project {project_id} has no pages")

    # --- serving the model ----------------------------------------------------
    started = requests.post(
        f"{BASE}/api/models/{model['adapter_id']}/serve/start",
        json={"port": PORT},
        timeout=60,
    )
    if started.status_code not in (200, 202):
        return _fail(f"starting the local server: {started.status_code} {started.text[:300]}")

    deadline = time.time() + float(os.environ.get("TABULARIUM_E2E_SERVE_TIMEOUT", "1800"))
    status: dict = {}
    while time.time() < deadline:
        status = requests.get(f"{BASE}/api/models/serve/status", timeout=10).json()
        if status.get("ready"):
            break
        if status.get("phase") == "failed":
            return _fail(f"local server failed: {status.get('error')}")
        time.sleep(5)
    if not status.get("ready"):
        return _fail(f"local server not ready in time: {status.get('phase')}")
    print(f"local server ready on :{PORT}")

    # --- recognising a page ---------------------------------------------------
    run = requests.post(
        f"{BASE}/api/projects/{project_id}/recognition-runs",
        json={
            "page_ids": [pages[0]["id"]],
            "engine": "model",
            "mode": "merge",
            "model_mode": "native",
            "stop_policy": "none",
        },
        timeout=60,
    )
    if run.status_code not in (200, 202):
        return _fail(f"starting the run: {run.status_code} {run.text[:300]}")
    run_id = run.json()["id"]

    deadline = time.time() + float(os.environ.get("TABULARIUM_E2E_RUN_TIMEOUT", "1800"))
    detail: dict = {}
    while time.time() < deadline:
        detail = requests.get(
            f"{BASE}/api/projects/{project_id}/recognition-runs/{run_id}", timeout=10
        ).json()
        if detail["state"] != "running":
            break
        time.sleep(5)
    if detail.get("state") == "running":
        return _fail("the run did not finish in time")

    items = detail.get("items", [])
    errors = [
        f"page {i['page_id']}: {(i['error'] or '')[:200]}" for i in items if i["state"] == "failed"
    ]
    print(
        f"run #{run_id}: {detail['state']} · {detail['succeeded_pages']}/{detail['total_pages']} pages"
    )
    if not detail["succeeded_pages"]:
        return _fail(f"no page recognised · {errors}")

    # --- esportare ------------------------------------------------------------
    exported = requests.get(
        f"{BASE}/api/projects/{project_id}/recognition-runs/{run_id}/export",
        params={"scope": "reviewed", "format": "text"},
        timeout=120,
    )
    if exported.status_code != 200 or not exported.content.strip():
        return _fail(
            f"export empty or failed: {exported.status_code}, {len(exported.content)} byte"
        )
    print(f"export: {len(exported.content)} byte")

    requests.post(f"{BASE}/api/models/serve/stop", timeout=60)
    print("e2e local inference OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
