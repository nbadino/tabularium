"""M17 tests: multi-model benchmark on the gold pages.

Contract: metrics reused from `evaluate`, no write to the DB, cache per (adapter, model, page,
revision), ranking by F1@0.75.
"""

from __future__ import annotations

import json
from pathlib import Path

from app.main import app
from app.services import benchmark as benchmod
from app.services import inference as infmod
from fastapi.testclient import TestClient
from PIL import Image


def _gold_project(client: TestClient, root: Path) -> int:
    archive = root / "archive"
    archive.mkdir(parents=True)
    for i, name in enumerate(("p.png", "q.png")):
        Image.new("RGB", (900, 1300), (215, 215, 215 - i)).save(archive / name)
    pid = client.post("/api/projects", json={"name": "Bench", "archive_dir": str(archive)}).json()[
        "id"
    ]
    client.post(f"/api/projects/{pid}/scan")
    pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
    for pg in pages:
        client.put(
            f"/api/pages/{pg['id']}/annotations",
            json={
                "items": [
                    {
                        "label": "Title",
                        "kind": "rect",
                        "points": [[10, 10], [890, 90]],
                        "content": "HISTORIC SHIPPING INDEX",
                        "order_idx": 1,
                    },
                    {
                        "label": "Table",
                        "kind": "rect",
                        "points": [[10, 100], [890, 900]],
                        "content": "",
                        "order_idx": 2,
                    },
                ]
            },
        )
        blocks = client.get(f"/api/pages/{pg['id']}/annotations").json()["items"]
        table = next(b for b in blocks if b["label"] == "Table")
        client.put(
            f"/api/blocks/{table['id']}/table",
            json={
                "rows": 1,
                "cols": 1,
                "cells": [{"r": 0, "c": 0, "rowspan": 1, "colspan": 1, "text": "Abidjan"}],
            },
        )
    from app.db import connect

    with connect() as conn:
        conn.execute("UPDATE pages SET status='approved' WHERE project_id=?", (pid,))
    return pid


def _fake_client_factory(calls: list):
    """Fake client: the output depends on the model name, to test the ranking."""

    class Adapter:
        native_prefill_mode = "end2end"

    class FakeClient:
        def __init__(
            self, url=None, model=None, adapter=None, api_key=None, provider=None, **kwargs
        ):
            self.url = url or "http://fake/v1"
            self.model = model or "fake"
            self.adapter = Adapter()

        def ping(self):
            return True

        def end2end(self, image):
            calls.append(self.model)
            if self.model == "good":
                return [
                    {
                        "bbox": [11, 8, 989, 69],
                        "label": "Title",
                        "content": "HISTORIC SHIPPING INDEX",
                    },
                    {"bbox": [11, 77, 989, 692], "label": "Table", "content": "<fcel>Abidjan<nl>"},
                ]
            return [
                # wrong label and bbox outside: worse than the reference
                {
                    "bbox": [0, 0, 200, 100],
                    "label": "Page-footer",
                    "content": "HISTORIC SHIPPING INDEX",
                },
            ]

    return FakeClient


def test_benchmark_ranks_and_reuses_metrics_without_writing_db(tmp_path, monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(infmod, "VllmClient", _fake_client_factory(calls))
    monkeypatch.setattr(
        "app.services.evaluate.pagesvc.load_source_image",
        lambda page: Image.new("RGB", (900, 1300)),
    )
    with TestClient(app) as client:
        pid = _gold_project(client, tmp_path)
        from app.db import connect

        with connect() as conn:
            before = conn.execute("SELECT COUNT(*) FROM blocks").fetchone()[0]

        report = benchmod.run_benchmark(
            pid,
            [
                {"adapter_id": "lightonocr-3", "model": "good"},
                {"adapter_id": "lightonocr-3", "model": "bad"},
            ],
            limit=2,
            with_text=True,
        )

        with connect() as conn:
            after = conn.execute("SELECT COUNT(*) FROM blocks").fetchone()[0]
        assert after == before, "the benchmark must not write blocks to the DB"

    assert report["gold_pages"] == 2
    assert [e["model"] for e in report["leaderboard"]] == ["good", "bad"]
    best = report["leaderboard"][0]
    assert best["aggregates"]["layout_strict"]["f1"] == 1.0
    assert best["aggregates"]["tables"]["structure_ok_pct"] == 100.0
    assert Path(report["bench_dir"], "report.json").exists()
    assert Path(report["bench_dir"], "report.html").exists()
    # The metrics are those of `evaluate`, not a reimplementation.
    assert best["aggregates"]["layout"]["n_gt"] == 4  # 2 pages × (Title + Table)


def test_benchmark_cache_avoids_repeat_model_calls(tmp_path, monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(infmod, "VllmClient", _fake_client_factory(calls))
    monkeypatch.setattr(
        "app.services.evaluate.pagesvc.load_source_image",
        lambda page: Image.new("RGB", (900, 1300)),
    )
    with TestClient(app) as client:
        pid = _gold_project(client, tmp_path)
        targets = [{"adapter_id": "lightonocr-3", "model": "good"}]
        benchmod.run_benchmark(pid, targets, limit=2, with_text=False, use_cache=True)
        first = len(calls)
        assert first == 2
        benchmod.run_benchmark(pid, targets, limit=2, with_text=False, use_cache=True)
        assert len(calls) == first, "the second run must read from the cache"


def test_benchmark_api_rejects_empty_targets(tmp_path):
    with TestClient(app) as client:
        pid = _gold_project(client, tmp_path)
        res = client.post(f"/api/projects/{pid}/benchmark", json={"targets": []})
        assert res.status_code == 400


def test_reconcile_marks_interrupted_benchmark_and_clears_serve_pid():
    """At startup a `running` benchmark has no live thread: it must be marked interrupted and
    the orphan local server (recorded pid) shut down."""
    benchmod._write_state(999999, state="running", serve_pid=999999)
    benchmod.reconcile_benchmarks()
    state = benchmod.benchmark_status(999999)
    assert state["state"] == "error"
    assert state["serve_pid"] is None


def test_benchmark_target_client_uses_opencode_store_key(monkeypatch):
    """The Argon gateway has no key in the vault: the target reads it from opencode."""
    monkeypatch.setenv("TABULARIUM_OPENCODE_KEY", "store-key")
    client = benchmod._target_client(
        {
            "adapter_id": "gemini-argon",
            "url": "https://opencode.ai/inference/go/google/v1beta",
            "model": "gemini-4-argon",
        }
    )
    assert client.api_key == "store-key"


def test_render_html_tolerates_missing_aggregates():
    """A target that evaluated no pages has `None` aggregates: the HTML report must not end in a
    500 by formatting None."""
    report = {
        "project_id": 1,
        "gold_pages": 0,
        "scope": "gold",
        "config": {"with_text": False, "limit": 1, "use_cache": True},
        "leaderboard": [
            {
                "adapter_id": "x",
                "model": "m",
                "url": "u",
                "reachable": False,
                "pages_evaluated": 0,
                "seconds": 0.0,
                "aggregates": {
                    "layout": {"f1": 0.0},
                    "layout_strict": {"f1": 0.0},
                    "order": {"mean_levenshtein_norm": None},
                    "tables": {"structure_ok_pct": None},
                    "text": {"mean_cer": None},
                },
            }
        ],
    }
    html = benchmod._render_html(report)
    assert "<table>" in html and "—" in html


def test_bulk_approve_skips_drafts_unless_confirmed(tmp_path):
    from app.db import connect

    with TestClient(app) as client:
        pid = _gold_project(client, tmp_path)
        with connect() as conn:
            conn.execute("UPDATE pages SET status='new' WHERE project_id=?", (pid,))
            conn.execute(
                "UPDATE blocks SET confirmed=0 WHERE page_id IN (SELECT id FROM pages WHERE project_id=?)",
                (pid,),
            )
        # Without confirming the drafts: nothing can be approved.
        first = client.post(f"/api/projects/{pid}/pages/approve", json={}).json()
        assert first["approved"] == 0 and first["skipped_count"] == 2
        # With `confirm_drafts`: confirm and approve everything in bulk.
        second = client.post(
            f"/api/projects/{pid}/pages/approve", json={"confirm_drafts": True}
        ).json()
        assert second["approved"] == 2 and second["confirmed_blocks"] >= 4
        with connect() as conn:
            approved = conn.execute(
                "SELECT COUNT(*) FROM pages WHERE project_id=? AND status='approved'", (pid,)
            ).fetchone()[0]
        assert approved == 2


def test_benchmark_state_is_replaced_never_rewritten_in_place(tmp_path, monkeypatch):
    """The page polls the state while the worker writes it: a half-written file
    read as "idle" and the UI stopped following a running benchmark."""
    import os

    monkeypatch.setattr(benchmod, "_state_path", lambda _pid: tmp_path / "bench_state.json")
    benchmod._write_state(1, state="running", index=0)
    replaced: list[str] = []
    real_replace = os.replace
    monkeypatch.setattr(
        benchmod.os, "replace", lambda a, b: (replaced.append(str(b)), real_replace(a, b))
    )
    benchmod._write_state(1, index=1)
    assert replaced == [str(tmp_path / "bench_state.json")]
    assert json.loads((tmp_path / "bench_state.json").read_text(encoding="utf-8"))["index"] == 1
    assert [p.name for p in tmp_path.iterdir()] == ["bench_state.json"]


def test_benchmark_cache_is_keyed_on_what_was_measured(tmp_path, monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(infmod, "VllmClient", _fake_client_factory(calls))
    monkeypatch.setattr(
        "app.services.evaluate.pagesvc.load_source_image",
        lambda page: Image.new("RGB", (900, 1300)),
    )
    with TestClient(app) as client:
        pid = _gold_project(client, tmp_path)
        targets = [{"adapter_id": "lightonocr-3", "model": "good"}]
        benchmod.run_benchmark(pid, targets, limit=2, with_text=False, use_cache=True)
        first = len(calls)
        report = benchmod.run_benchmark(pid, targets, limit=2, with_text=True, use_cache=True)
    assert len(calls) == 2 * first, "a run without text cannot answer for a run with text"
    assert report["targets"][0]["aggregates"]["text"]["n"] > 0


def test_reconcile_never_kills_a_recycled_pid(tmp_path, monkeypatch):
    """After a reboot the recorded PID can belong to any process of the user."""
    import os
    import signal

    from app import config

    monkeypatch.setattr(config, "ROOT_DIR", tmp_path)
    state = tmp_path / "projects" / "1" / "eval" / "bench_state.json"
    state.parent.mkdir(parents=True)
    state.write_text(json.dumps({"state": "running", "serve_pid": 4242}), encoding="utf-8")
    killed: list[int] = []
    monkeypatch.setattr(os, "kill", lambda pid, sig: killed.append(pid))
    monkeypatch.setattr(
        "app.services.process_probe.process_cmdline", lambda pid: "/usr/bin/vim notes.txt"
    )
    benchmod.reconcile_benchmarks()
    assert killed == []
    assert json.loads(state.read_text(encoding="utf-8"))["state"] == "error"

    monkeypatch.setattr(
        "app.services.process_probe.process_cmdline",
        lambda pid: "/x/.venv/bin/python -m mlx_vlm.server --model m --port 1",
    )
    state.write_text(json.dumps({"state": "running", "serve_pid": 4242}), encoding="utf-8")
    benchmod.reconcile_benchmarks()
    assert killed == [4242] and signal.SIGKILL


def test_benchmark_report_never_stores_the_api_key(tmp_path, monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(infmod, "VllmClient", _fake_client_factory(calls))
    monkeypatch.setattr(
        "app.services.evaluate.pagesvc.load_source_image",
        lambda page: Image.new("RGB", (900, 1300)),
    )
    with TestClient(app) as client:
        pid = _gold_project(client, tmp_path)
        report = benchmod.run_benchmark(
            pid,
            [{"adapter_id": "lightonocr-3", "model": "good", "api_key": "sk-secret-123"}],
            limit=1,
            with_text=False,
        )
    assert calls, "the key must still reach the client"
    assert "sk-secret-123" not in Path(report["bench_dir"], "report.json").read_text(
        encoding="utf-8"
    )
    assert "sk-secret-123" not in Path(report["bench_dir"], "report.html").read_text(
        encoding="utf-8"
    )


def test_unreachable_target_marked_failed_and_excluded_from_leaderboard(tmp_path, monkeypatch):
    class _DeadClient:
        def __init__(self, url="", model="", api_key="", **kw):
            self.url = url or "http://127.0.0.1:8888/v1"
            self.model = model or "offline-model"
            self.api_key = api_key

        def ping(self):
            return False

        def layout(self, *a, **kw):
            raise ConnectionError("connection refused")

        def predict(self, *a, **kw):
            raise ConnectionError("connection refused")

    monkeypatch.setattr(infmod, "VllmClient", _DeadClient)
    monkeypatch.setattr(
        "app.services.evaluate.pagesvc.load_source_image",
        lambda page: Image.new("RGB", (900, 1300)),
    )
    with TestClient(app) as client:
        pid = _gold_project(client, tmp_path)
        report = benchmod.run_benchmark(
            pid,
            [
                {
                    "adapter_id": "lightonocr-3",
                    "model": "offline-model",
                    "url": "http://127.0.0.1:8888/v1",
                }
            ],
            limit=1,
            with_text=False,
        )
    assert report["leaderboard"] == []
    assert len(report["targets"]) == 1
    entry = report["targets"][0]
    assert entry["failed"] is True
    assert entry["pages_evaluated"] == 0
    assert entry.get("error")
