"""Bulk sessions: the browser starts, the backend persists and continues."""

from __future__ import annotations

import time
from pathlib import Path

import pytest
from app.db import connect, init_db
from app.main import app
from fastapi import HTTPException
from fastapi.testclient import TestClient
from PIL import Image


class FakeOcr:
    available = True
    name = "fake-ocr"

    def detect(self, _image):
        return [
            {"bbox": [10, 20, 180, 50], "text": "Recognized text", "score": 0.99},
        ]


@pytest.fixture(autouse=True)
def _no_run_left_behind():
    # An unfinished run is resumed at the next start: here, in the test after this one.
    def end_runs():
        with connect() as conn:
            conn.execute(
                "UPDATE recognition_runs SET state='cancelled' WHERE state IN ('queued','running')"
            )

    init_db()
    end_runs()
    yield
    end_runs()


def _project(client: TestClient, root: Path, pages: int = 2) -> tuple[int, list[int]]:
    archive = root / "archive"
    archive.mkdir(parents=True)
    for index in range(pages):
        Image.new("RGB", (200, 300), (255, 255, 255 - index)).save(archive / f"p{index}.png")
    project_id = client.post(
        "/api/projects", json={"name": "Bulk", "archive_dir": str(archive)}
    ).json()["id"]
    client.post(f"/api/projects/{project_id}/scan")
    items = client.get(f"/api/projects/{project_id}/pages").json()["items"]
    return project_id, [page["id"] for page in items]


def test_bulk_run_persists_pages_and_exports_raw_and_reviewed(tmp_path, monkeypatch):
    from app.services import recognition

    monkeypatch.setattr(recognition.ocrmod, "OcrEngine", FakeOcr)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        created = client.post(
            f"/api/projects/{project_id}/recognition-runs",
            json={
                "page_ids": page_ids,
                "engine": "ocr",
                "mode": "replace_drafts",
                "stop_policy": "none",
            },
        )
        assert created.status_code == 202, created.text
        run_id = created.json()["id"]

        body = created.json()
        for _ in range(100):
            body = client.get(f"/api/projects/{project_id}/recognition-runs/{run_id}").json()
            if body["state"] not in {"queued", "running"}:
                break
            time.sleep(0.02)

        assert body["state"] == "finished"
        assert body["completed_pages"] == 2
        assert body["succeeded_pages"] == 2
        assert [item["state"] for item in body["items"]] == ["finished", "finished"]
        assert all(item["drafts"] == 1 for item in body["items"])

        # The list does not carry the raw output; the Studio asks for it for one page.
        assert all(item["result"] is None for item in body["items"])
        one = client.get(
            f"/api/projects/{project_id}/recognition-runs/{run_id}",
            params={"result_page": page_ids[0]},
        ).json()
        by_page = {item["page_id"]: item for item in one["items"]}
        assert by_page[page_ids[0]]["result"]["blocks"][0]["content"] == "Recognized text"
        assert by_page[page_ids[1]]["result"] is None

        # The recognised pages stay `new`, but the list says they have drafts.
        listed = client.get(f"/api/projects/{project_id}/pages").json()
        assert listed["total"] == 2
        assert all(page["status"] == "new" and page["drafts"] == 1 for page in listed["items"])

        raw = client.get(
            f"/api/projects/{project_id}/recognition-runs/{run_id}/export?scope=raw"
        ).json()
        assert raw["schema"] == "tabularium-recognition-export/v1"
        assert raw["pages"][0]["blocks"][0]["content"] == "Recognized text"

        reviewed = client.get(
            f"/api/projects/{project_id}/recognition-runs/{run_id}/export?scope=reviewed"
        ).json()
        assert reviewed["pages"][0]["blocks"][0]["confirmed"] == 0

        text_export = client.get(
            f"/api/projects/{project_id}/recognition-runs/{run_id}/export?scope=reviewed&format=text"
        )
        assert text_export.status_code == 200
        assert text_export.headers["content-type"].startswith("text/plain")
        assert "Recognized text" in text_export.text

        csv_export = client.get(
            f"/api/projects/{project_id}/recognition-runs/{run_id}/export?scope=reviewed&format=csv"
        )
        assert csv_export.status_code == 200
        assert csv_export.headers["content-type"].startswith("text/csv")
        assert "rel_path" in csv_export.text
        assert "Recognized text" in csv_export.text


def test_ocr_run_does_not_inherit_cloud_provider(tmp_path, monkeypatch):
    from app.db import connect
    from app.services import recognition

    monkeypatch.setattr(recognition, "_start_worker", lambda _run_id: None)
    monkeypatch.setattr(
        recognition.inference,
        "get_inference_config",
        lambda: {
            "enabled": True,
            "provider": "vast",
            "model": "MonkeyOCRv2",
            "adapter_id": "monkeyocrv2-parsing",
            "url": "http://127.0.0.1:9000/v1",
        },
    )
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        created = recognition.create_run(
            project_id,
            [page_ids[0]],
            engine="ocr",
            stop_policy="none",
        )

        with connect() as conn:
            run = conn.execute(
                "SELECT provider FROM recognition_runs WHERE id=?", (created["id"],)
            ).fetchone()
            job = conn.execute(
                "SELECT provider FROM jobs WHERE id=?", (created["job_id"],)
            ).fetchone()
        assert run["provider"] == "local"
        assert job["provider"] == "local"


def test_run_rejects_pages_from_another_project(tmp_path, monkeypatch):
    from app.services import recognition

    monkeypatch.setattr(recognition.ocrmod, "OcrEngine", FakeOcr)
    with TestClient(app) as client:
        first, _ = _project(client, tmp_path / "first")
        _second, other_pages = _project(client, tmp_path / "second")
        response = client.post(
            f"/api/projects/{first}/recognition-runs",
            json={"page_ids": [other_pages[0]], "engine": "ocr"},
        )
        assert response.status_code == 404


def test_release_inference_stops_managed_local_server(monkeypatch):
    from app.services import recognition

    calls: list[object] = []
    monkeypatch.setattr(
        recognition.inference,
        "save_inference_config",
        lambda payload: calls.append(payload),
    )
    from app.services import serve_manager

    monkeypatch.setattr(serve_manager, "stop", lambda: calls.append("stop"))

    recognition._release_inference("local")

    assert calls == [{"enabled": False}, "stop"]


def _vast_release_env(monkeypatch, instances, tunnel):
    from app.services import cloud_manager, recognition, vault

    calls: list[object] = []
    monkeypatch.setattr(recognition.inference, "save_inference_config", lambda p: calls.append(p))
    monkeypatch.setattr(vault, "get", lambda ref: "vast-key" if ref == "vault:vast_api_key" else "")
    monkeypatch.setattr(cloud_manager, "_fetch_vast_instances", lambda key, **k: instances)
    monkeypatch.setattr(cloud_manager, "get_tunnel_status", lambda: tunnel)
    monkeypatch.setattr(
        cloud_manager,
        "control_vast_instance",
        lambda key, instance_id, action: calls.append((key, instance_id, action)),
    )
    return calls


def test_release_stops_the_vast_instance_behind_the_tunnel(monkeypatch):
    """The panel's tunnel saves only the URL: the run did not know which instance
    to stop and left the GPU running. The tunnel's SSH endpoint names it."""
    from app.services import cloud_manager, recognition

    instances = [
        {"id": 1, "public_ipaddr": "10.0.0.1", "ports": {"22/tcp": [{"HostPort": "2222"}]}},
        {
            "id": 60792196,
            "public_ipaddr": "111.104.43.22",
            "ports": {"22/tcp": [{"HostPort": "11225"}]},
            "ssh_host": "ssh5.vast.ai",
            "ssh_port": 31000,
        },
    ]
    tunnel = cloud_manager.TunnelStatus(running=True, host="111.104.43.22", port=11225)
    calls = _vast_release_env(monkeypatch, instances, tunnel)

    recognition._release_inference("vast")

    assert calls == [{"enabled": False}, ("vast-key", 60792196, "stop")]


def test_release_matches_the_vast_proxy_endpoint_too(monkeypatch):
    from app.services import cloud_manager, recognition

    instances = [{"id": 7, "ssh_host": "ssh5.vast.ai", "ssh_port": 31000}]
    tunnel = cloud_manager.TunnelStatus(running=True, host="ssh5.vast.ai", port=31000)
    calls = _vast_release_env(monkeypatch, instances, tunnel)

    recognition._release_inference("vast")

    assert calls[-1] == ("vast-key", 7, "stop")


def test_release_says_so_when_the_vast_instance_is_unknown(monkeypatch):
    """No silent success: an instance that cannot be identified is an error the
    run reports, so the user knows the GPU is still billing."""
    from app.services import cloud_manager, recognition

    tunnel = cloud_manager.TunnelStatus(running=False)
    calls = _vast_release_env(monkeypatch, [{"id": 7, "ssh_host": "x", "ssh_port": 1}], tunnel)

    with pytest.raises(RuntimeError, match="GPU"):
        recognition._release_inference("vast")
    assert calls == [{"enabled": False}]


def test_second_model_run_is_rejected_while_first_is_active(tmp_path):
    from app.db import connect
    from app.services import recognition

    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        with connect() as conn:
            conn.execute(
                "INSERT INTO recognition_runs(project_id,state,engine,total_pages) "
                "VALUES (?,'running','model',1)",
                (project_id,),
            )
        with pytest.raises(HTTPException) as caught:
            recognition.create_run(
                project_id,
                [page_ids[0]],
                engine="model",
                stop_policy="none",
            )
        assert caught.value.status_code == 409
        assert "session #" in str(caught.value.detail)


def test_second_ocr_run_on_the_same_page_is_rejected(tmp_path, monkeypatch):
    """Two OCR runs 2 s apart on the same page left every draft doubled (page 4 of
    Calcutta_demo): each removes the drafts at the beginning and writes its own. On the other
    pages work can go on in parallel."""
    from app.services import recognition

    monkeypatch.setattr(recognition, "_start_worker", lambda _run_id: None)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        first = recognition.create_run(project_id, [page_ids[0]], engine="ocr", stop_policy="none")
        with pytest.raises(HTTPException) as caught:
            recognition.create_run(project_id, page_ids, engine="ocr", stop_policy="none")
        assert caught.value.status_code == 409
        assert f"#{first['id']}" in str(caught.value.detail)
        recognition.create_run(project_id, [page_ids[1]], engine="ocr", stop_policy="none")


def test_retry_creates_a_run_with_only_failed_pages(tmp_path, monkeypatch):
    from app.db import connect
    from app.services import recognition

    monkeypatch.setattr(recognition, "_start_worker", lambda _run_id: None)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        with connect() as conn:
            old = conn.execute(
                "INSERT INTO recognition_runs(project_id,state,engine,mode,model_mode,total_pages) "
                "VALUES (?,'finished_with_errors','ocr','replace_drafts','native',2)",
                (project_id,),
            )
            conn.executemany(
                "INSERT INTO recognition_run_items(run_id,page_id,state) VALUES (?,?,?)",
                [
                    (old.lastrowid, page_ids[0], "finished"),
                    (old.lastrowid, page_ids[1], "failed"),
                ],
            )

        retried = recognition.retry_failed_run(int(old.lastrowid))
        assert retried["total_pages"] == 1
        assert [item["page_id"] for item in retried["items"]] == [page_ids[1]]


def test_playground_parses_with_local_ocr_without_an_endpoint(tmp_path, monkeypatch):
    """The playground tries a page even without a served model."""
    from app.services import ocr as ocrmod

    monkeypatch.setattr(ocrmod, "OcrEngine", FakeOcr)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        res = client.post(
            "/api/playground/parse",
            json={"project_id": project_id, "page_id": page_ids[0], "engine": "ocr"},
        )
        assert res.status_code == 200, res.text
        body = res.json()
        assert body["ok"] is True
        assert body["provider"] == "local"
        assert body["items"][0]["label"] == "Text"
        assert body["items"][0]["content"] == "Recognized text"
        assert body["items"][0]["bbox_px"] == [10, 20, 180, 50]


def _wait_run(client, project_id, run_id):
    body = {}
    for _ in range(200):
        body = client.get(f"/api/projects/{project_id}/recognition-runs/{run_id}").json()
        if body["state"] not in {"queued", "running"}:
            break
        time.sleep(0.02)
    return body


def _ocr_run(client, project_id, page_ids):
    created = client.post(
        f"/api/projects/{project_id}/recognition-runs",
        json={
            "page_ids": page_ids,
            "engine": "ocr",
            "mode": "replace_drafts",
            "stop_policy": "none",
        },
    )
    assert created.status_code == 202, created.text
    return created.json()["id"]


def test_a_page_lost_to_a_dead_local_server_is_retried_once(tmp_path, monkeypatch):
    """On a small Mac the MLX server can die halfway through a page (GPU timeout): the page does
    not fail, the server restarts and the page is retried."""
    from app.services import recognition

    monkeypatch.setattr(recognition.ocrmod, "OcrEngine", FakeOcr)
    calls: list[int] = []

    def flaky(run, item, opts, client, engine, cancel):
        calls.append(item["page_id"])
        if calls.count(item["page_id"]) == 1:
            return [], None, "Response ended prematurely"
        return [], {"detected": 0, "inserted": 0}, None

    monkeypatch.setattr(recognition, "_recognize_page", flaky)
    monkeypatch.setattr(recognition, "_recover_local_server", lambda run, cancel: True)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        body = _wait_run(client, project_id, _ocr_run(client, project_id, page_ids))

    assert body["state"] == "finished"
    assert calls == [page_ids[0], page_ids[0], page_ids[1], page_ids[1]]


def test_no_retry_when_the_server_cannot_be_recovered(tmp_path, monkeypatch):
    from app.services import recognition

    monkeypatch.setattr(recognition.ocrmod, "OcrEngine", FakeOcr)
    calls: list[int] = []

    def failing(run, item, opts, client, engine, cancel):
        calls.append(item["page_id"])
        return [], None, "Response ended prematurely"

    monkeypatch.setattr(recognition, "_recognize_page", failing)
    monkeypatch.setattr(recognition, "_recover_local_server", lambda run, cancel: False)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        body = _wait_run(client, project_id, _ocr_run(client, project_id, page_ids))

    assert body["state"] == "finished_with_errors"
    assert calls == page_ids  # only once per page
    assert all(item["error"] == "Response ended prematurely" for item in body["items"])


def test_recovery_restarts_only_a_dead_local_server(monkeypatch):
    import threading as _threading

    from app.services import recognition, serve_manager

    started: list[tuple] = []
    state = {"running": False, "phase": None}

    monkeypatch.setattr(
        serve_manager, "get_status", lambda: serve_manager.ServeStatus(running=state["running"])
    )
    monkeypatch.setattr(
        serve_manager, "progress", lambda status=None: {"phase": state["phase"], "error": None}
    )

    def fake_start(adapter_id, port=8888, owner_id=None):
        started.append((adapter_id, port))
        state.update(running=True, phase="ready")
        return serve_manager.ServeStatus(running=True)

    monkeypatch.setattr(serve_manager, "start_async", fake_start)
    cancel = _threading.Event()
    local = {
        "engine": "model",
        "provider": "local",
        "adapter_id": "unlimited-ocr-2",
        "endpoint": "http://127.0.0.1:8889/v1",
        "owner_id": 1,
    }

    # Remote: nothing is restarted from here.
    assert recognition._recover_local_server({**local, "provider": "vast"}, cancel) is False
    assert started == []
    # Local and dead: it is restarted on the same port and we wait for it to answer.
    assert recognition._recover_local_server(local, cancel) is True
    assert started == [("unlimited-ocr-2", 8889)]


def test_playground_reads_headers_and_table_with_end2end_model(tmp_path, monkeypatch):
    """Gemini 4 Argon through END2END: the Playground draws masthead, date and table with the
    0–1000 bboxes returned in a single generation."""
    from app.api import playground as playground_mod
    from app.services import model_adapters

    otsl = "<fcel>Corbank<fcel>Br<nl><fcel>Corbeach<ecel><nl>"

    class FakeClient:
        adapter = model_adapters.get_adapter("gemini-argon")
        model = "gemini-4-argon"
        url = "https://opencode.ai/inference/go/google/v1beta"
        provider = "custom"

        def end2end(self, _image, **kwargs):
            return [
                {
                    "bbox": [332, 47, 626, 61],
                    "label": "Title",
                    "content": "HISTORIC SHIPPING INDEX",
                },
                {"bbox": [773, 47, 902, 62], "label": "Issue-date", "content": "Nov. 2, 1925"},
                {"bbox": [36, 75, 932, 978], "label": "Table", "content": otsl},
            ]

    monkeypatch.setattr(playground_mod.infmod, "get_vllm_client", lambda: FakeClient())
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        res = client.post(
            "/api/playground/parse",
            json={"project_id": project_id, "page_id": page_ids[0], "engine": "model"},
        )
        assert res.status_code == 200, res.text
        body = res.json()
        assert body["ok"] is True
        labels = [i["label"] for i in body["items"]]
        assert labels == ["Title", "Issue-date", "Table"]
        table = body["items"][-1]
        assert table["content"] == otsl


def test_a_run_interrupted_by_a_restart_counts_its_failed_pages(tmp_path):
    from app.adapters import runs as runstore

    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        run_id = runstore.create(
            project_id,
            page_ids,
            engine="ocr",
            mode="draft",
            model_mode="end2end",
            stop_policy="none",
            owner_id=None,
            model_name="",
            adapter_id="",
            provider="local",
            endpoint=None,
        )
    first, second = runstore.items_for_run(run_id)
    runstore.mark_item(first["id"], "finished", ended_at="t")
    runstore.mark_item(second["id"], "running", started_at="t")
    runstore.refresh_counts(run_id)
    runstore.reconcile(set(), message="interrupted", ended="t")
    from app.services import recognition

    run = recognition.get_run(run_id)
    assert (run["completed_pages"], run["succeeded_pages"], run["failed_pages"]) == (2, 1, 1)


def test_checking_which_project_a_run_belongs_to_does_not_decode_its_results(tmp_path, monkeypatch):
    """cancel/retry/export decoded every page's raw output only to compare project ids."""
    from app.adapters import runs as runstore
    from app.services import recognition

    # The test client starts the app at every request, and a start resumes the queued run.
    monkeypatch.setattr(recognition, "_start_worker", lambda run_id: None)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        run_id = runstore.create(
            project_id,
            page_ids,
            engine="ocr",
            mode="draft",
            model_mode="end2end",
            stop_policy="none",
            owner_id=None,
            model_name="",
            adapter_id="",
            provider="local",
            endpoint=None,
        )
        decoded: list = []
        real = recognition._run_out
        monkeypatch.setattr(
            recognition, "_run_out", lambda row, **k: decoded.append(k) or real(row, **k)
        )
        r = client.get(f"/api/projects/{project_id + 999}/recognition-runs/{run_id}/export")
        assert r.status_code in (403, 404)
        assert decoded == []
        client.get(f"/api/projects/{project_id}/recognition-runs/{run_id}/export")
    assert len(decoded) == 1, "export loads the run once"


def _model_run(client, tmp_path, **release):
    from app.adapters import runs as runstore

    project_id, page_ids = _project(client, tmp_path)
    return runstore.create(
        project_id,
        [page_ids[0]],
        engine="model",
        mode="draft",
        model_mode="end2end",
        stop_policy="disable_inference",
        owner_id=None,
        model_name="m",
        adapter_id="a",
        provider="vast",
        endpoint="http://127.0.0.1:9/v1",
        **release,
    )


def test_end_of_run_release_stops_the_runs_own_instance(tmp_path, monkeypatch):
    """The user may point the config at another instance mid-run: the release must
    stop the instance the run was started on, not the one configured now."""
    import threading

    from app.services import recognition

    with TestClient(app) as client:
        run_id = _model_run(
            client, tmp_path, release={"resource_id": "111", "credential_ref": "vault:vast"}
        )
    released: list[dict] = []
    monkeypatch.setattr(
        recognition.inference,
        "get_inference_config",
        lambda: {"resource_id": "222", "provider_credential_ref": "vault:other"},
    )
    monkeypatch.setattr(recognition.inference, "get_vllm_client", lambda: object())
    monkeypatch.setattr(
        recognition, "_recognize_page", lambda *a: ([], {"detected": 0, "inserted": 0}, None)
    )
    monkeypatch.setattr(recognition, "_release_inference", lambda provider, **k: released.append(k))
    recognition._worker(run_id, threading.Event())
    assert released == [{"resource_id": "111", "credential_ref": "vault:vast"}]


def test_a_worker_that_cannot_start_does_not_leave_the_model_busy(tmp_path, monkeypatch):
    import sqlite3
    import threading

    from app.services import recognition

    with TestClient(app) as client:
        run_id = _model_run(client, tmp_path, release=None)

    def locked(*_a):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(recognition.runstore, "start", locked)
    recognition._ACTIVE[run_id] = threading.Event()
    recognition._worker(run_id, recognition._ACTIVE[run_id])
    assert run_id not in recognition._ACTIVE
    assert recognition.get_run(run_id)["state"] == "failed"


def test_run_checks_and_insert_share_one_write_transaction(tmp_path, monkeypatch):
    """The busy checks are only a guard if no other start can slip in between the
    check and the insert: they must run inside a write (IMMEDIATE) transaction."""
    from app.adapters import runs as runstore
    from app.db import connect as real_connect

    seen: list[bool] = []

    class Spy:
        def __init__(self):
            self.conn = real_connect()

        def __enter__(self):
            self.conn.__enter__()
            return self

        def __exit__(self, *exc):
            try:
                return self.conn.__exit__(*exc)
            finally:
                self.conn.close()

        def execute(self, sql, *args):
            if "recognition_run_items" in sql and sql.lstrip().upper().startswith("SELECT"):
                seen.append(self.conn.in_transaction)
            return self.conn.execute(sql, *args)

        def __getattr__(self, name):
            return getattr(self.conn, name)

    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        monkeypatch.setattr(runstore, "connect", Spy)
        runstore.create(
            project_id,
            [page_ids[0]],
            engine="ocr",
            mode="draft",
            model_mode="end2end",
            stop_policy="none",
            owner_id=None,
            model_name="",
            adapter_id="",
            provider="local",
            endpoint=None,
        )
    assert seen == [True]


def test_a_paused_run_holds_its_queue_until_resumed_or_stopped(tmp_path, monkeypatch):
    """Pause stops calling the model after the page in hand; resume carries on,
    and a stop while paused ends the run without reading the rest."""
    import threading

    from app.services import recognition

    monkeypatch.setattr(recognition.ocrmod, "OcrEngine", FakeOcr)
    monkeypatch.setattr(recognition, "PAUSE_POLL_S", 0.01)
    first_page_started = threading.Event()
    release_first_page = threading.Event()
    calls: list[int] = []

    def slow(run, item, opts, client, engine, cancel):
        calls.append(item["page_id"])
        if len(calls) == 1:
            first_page_started.set()
            release_first_page.wait(5)
        return [], {"detected": 0, "inserted": 0}, None

    monkeypatch.setattr(recognition, "_recognize_page", slow)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        run_id = _ocr_run(client, project_id, page_ids)
        assert first_page_started.wait(5)

        paused = client.post(f"/api/projects/{project_id}/recognition-runs/{run_id}/pause")
        assert paused.status_code == 200, paused.text
        assert paused.json()["paused"] is True
        release_first_page.set()
        time.sleep(0.2)
        body = client.get(f"/api/projects/{project_id}/recognition-runs/{run_id}").json()
        assert body["state"] == "running" and body["paused"] is True
        assert calls == page_ids[:1]
        assert [item["state"] for item in body["items"]] == ["finished", "queued"]

        resumed = client.post(f"/api/projects/{project_id}/recognition-runs/{run_id}/resume")
        assert resumed.json()["paused"] is False
        body = _wait_run(client, project_id, run_id)
        assert body["state"] == "finished" and body["paused"] is False
        assert calls == page_ids

        # Nothing to pause once the run has ended.
        late = client.post(f"/api/projects/{project_id}/recognition-runs/{run_id}/pause")
        assert late.status_code == 409


def test_stopping_a_paused_run_cancels_the_pages_left(tmp_path, monkeypatch):
    import threading

    from app.services import recognition

    monkeypatch.setattr(recognition.ocrmod, "OcrEngine", FakeOcr)
    monkeypatch.setattr(recognition, "PAUSE_POLL_S", 0.01)
    started = threading.Event()
    release = threading.Event()
    calls: list[int] = []

    def slow(run, item, opts, client, engine, cancel):
        calls.append(item["page_id"])
        started.set()
        release.wait(5)
        return [], {"detected": 0, "inserted": 0}, None

    monkeypatch.setattr(recognition, "_recognize_page", slow)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        run_id = _ocr_run(client, project_id, page_ids)
        assert started.wait(5)
        client.post(f"/api/projects/{project_id}/recognition-runs/{run_id}/pause")
        release.set()
        time.sleep(0.1)
        client.post(f"/api/projects/{project_id}/recognition-runs/{run_id}/cancel")
        body = _wait_run(client, project_id, run_id)

    assert body["state"] == "cancelled"
    assert calls == page_ids[:1]
    assert [item["state"] for item in body["items"]] == ["finished", "cancelled"]


def test_bulk_model_run_processes_pages_concurrently_when_adapter_declares_concurrency(
    tmp_path, monkeypatch
):
    """Adapters backed by continuous batching (such as Xiaomi-OCR-0 on MLX/vLLM) process
    multiple pages in flight simultaneously to maximize pages parsed per minute."""
    import threading

    from app.services import model_adapters, recognition

    archive = tmp_path / "archive4"
    archive.mkdir(parents=True)
    for idx in range(4):
        Image.new("RGB", (200, 300), (255, 255, 255 - idx)).save(archive / f"p{idx}.png")

    barrier = threading.Barrier(4, timeout=3.0)

    class FakeConcurrentClient:
        adapter = model_adapters.get_adapter("xiaomi-ocr-0")
        url = "http://127.0.0.1:18999/v1"
        model = "xiaomi-research/Xiaomi-OCR-0"
        provider = "local"

        def test_connection(self, timeout=5.0):
            return {"ok": True}

    def concurrent_recognize(run, item, opts, client, engine, cancel):
        barrier.wait()
        return (
            [{"bbox": [0, 0, 100, 100], "label": "Text", "content": "ok"}],
            {"detected": 1, "inserted": 1},
            None,
        )

    monkeypatch.setattr(
        recognition.inference,
        "get_inference_config",
        lambda: {
            "enabled": True,
            "provider": "local",
            "model": "xiaomi-research/Xiaomi-OCR-0",
            "adapter_id": "xiaomi-ocr-0",
            "url": "http://127.0.0.1:18999/v1",
        },
    )
    monkeypatch.setattr(
        recognition.inference, "get_vllm_client", lambda **kw: FakeConcurrentClient()
    )
    monkeypatch.setattr(recognition, "_recognize_page", concurrent_recognize)
    monkeypatch.setattr(
        recognition.hardware,
        "summary",
        lambda: {"apple_silicon": True, "memory_gb": 24.0},
        raising=False,
    )

    with TestClient(app) as client:
        project_id = client.post(
            "/api/projects", json={"name": "ConcurrentBulk", "archive_dir": str(archive)}
        ).json()["id"]
        client.post(f"/api/projects/{project_id}/scan")
        pages = client.get(f"/api/projects/{project_id}/pages").json()["items"]
        pids = [p["id"] for p in pages]
        created = client.post(
            f"/api/projects/{project_id}/recognition-runs",
            json={
                "page_ids": pids,
                "engine": "model",
                "mode": "replace_drafts",
                "stop_policy": "none",
            },
        )
        assert created.status_code == 202, created.text
        body = _wait_run(client, project_id, created.json()["id"])

    assert body["state"] == "finished", body
    assert body["completed_pages"] == 4
    assert body["succeeded_pages"] == 4


def test_recognition_run_replace_all_requires_confirm_and_replaces_approved_page(
    tmp_path, monkeypatch
):
    """R9: bulk `replace_all` refuses without `confirm=True` (409) and, when confirmed,
    deletes human/confirmed blocks and invalidates the page's approval."""
    from app.db import connect
    from app.services import recognition

    monkeypatch.setattr(recognition.ocrmod, "OcrEngine", FakeOcr)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path)
        page_id = page_ids[0]
        with connect() as conn:
            conn.execute(
                "INSERT INTO blocks (page_id, label, kind, points, content, order_idx, "
                "prefill_source, confirmed) VALUES (?,?,?,?,?,?,NULL,1)",
                (page_id, "Text", "rect", "[[0,0],[50,50]]", "Manual approved block", 1),
            )
            conn.execute("UPDATE pages SET status='approved' WHERE id=?", (page_id,))

        refused = client.post(
            f"/api/projects/{project_id}/recognition-runs",
            json={
                "page_ids": [page_id],
                "engine": "ocr",
                "mode": "replace_all",
                "stop_policy": "none",
            },
        )
        assert refused.status_code == 409, refused.text

        accepted = client.post(
            f"/api/projects/{project_id}/recognition-runs",
            json={
                "page_ids": [page_id],
                "engine": "ocr",
                "mode": "replace_all",
                "confirm": True,
                "stop_policy": "none",
            },
        )
        assert accepted.status_code == 202, accepted.text
        body = _wait_run(client, project_id, accepted.json()["id"])
        assert body["state"] == "finished"

        blocks = client.get(f"/api/pages/{page_id}/annotations").json()["items"]
        assert [b["content"] for b in blocks] == ["Recognized text"]
        assert blocks[0]["confirmed"] is False

        listed = client.get(f"/api/projects/{project_id}/pages").json()["items"]
        page_row = next(p for p in listed if p["id"] == page_id)
        assert page_row["status"] == "review"


def test_effective_page_workers_caps_16gb_local_mac_and_allows_full_batch_on_24gb_plus(monkeypatch):
    """<=16 GB unified memory caps local Xiaomi concurrent pages to B=2; >=24 GB Macs
    and remote cloud providers run at full declared B=8 inside bounded wired/cache limits."""
    from app.services import model_adapters, recognition

    class DummyClient:
        adapter = model_adapters.get_adapter("xiaomi-ocr-0")

    client = DummyClient()
    for mem_gb, expected in ((12.0, 2), (16.0, 2), (24.0, 8), (36.0, 8), (64.0, 8)):
        monkeypatch.setattr(recognition.hardware, "summary", lambda g=mem_gb: {"memory_gb": g})
        assert recognition._effective_page_workers({"provider": "local"}, client) == expected

    monkeypatch.setattr(recognition.hardware, "summary", lambda: {"memory_gb": 24.0})
    assert recognition._effective_page_workers({"provider": "vast"}, client) == 8


@pytest.mark.parametrize("workers", [1, 2])
def test_a_run_stops_when_every_page_fails_the_same_way(tmp_path, monkeypatch, workers):
    """A dead endpoint must not cost the whole document; a retry sends the pages left again."""
    from app.services import recognition

    archive = tmp_path / "archive"
    archive.mkdir()
    for index in range(8):
        Image.new("RGB", (20, 30), (255, 255, 255 - index)).save(archive / f"p{index}.png")
    calls: list[int] = []

    def failing(run, item, opts, client, engine, cancel):
        calls.append(item["page_id"])
        return [], None, f"connection refused (request {len(calls)})"

    monkeypatch.setattr(recognition.ocrmod, "OcrEngine", FakeOcr)
    monkeypatch.setattr(recognition, "STOP_AFTER_SAME_ERRORS", 3)
    monkeypatch.setattr(recognition, "_effective_page_workers", lambda run, client: workers)
    monkeypatch.setattr(recognition, "_recover_local_server", lambda run, cancel: False)
    monkeypatch.setattr(recognition, "_recognize_page", failing)
    with TestClient(app) as client:
        project_id = client.post(
            "/api/projects", json={"name": "Stop", "archive_dir": str(archive)}
        ).json()["id"]
        client.post(f"/api/projects/{project_id}/scan")
        page_ids = [
            p["id"] for p in client.get(f"/api/projects/{project_id}/pages").json()["items"]
        ]
        body = _wait_run(client, project_id, _ocr_run(client, project_id, page_ids))

    assert body["state"] == "finished_with_errors"
    assert body["failed_pages"] == 8
    # A page already in flight when the limit is reached still ends.
    assert 3 <= len(calls) <= 3 + workers - 1
    assert "3" in body["items"][-1]["error"] and "connection refused" in body["items"][-1]["error"]


def test_only_the_same_error_in_a_row_stops_a_run(monkeypatch):
    from app.services import recognition

    monkeypatch.setattr(recognition, "STOP_AFTER_SAME_ERRORS", 2)
    stop = recognition._SameErrorStop()
    for failure in (
        "bad page",
        None,
        "bad page",
        "other",
        "429 too many requests",
        "429 too many requests",
    ):
        stop.note(failure)
    assert stop.message is None
    stop.note("other")
    assert stop.message is not None


def test_a_run_interrupted_by_a_restart_reads_the_pages_left(tmp_path, monkeypatch):
    from app.adapters import runs as runstore
    from app.services import recognition

    monkeypatch.setattr(recognition.ocrmod, "OcrEngine", FakeOcr)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path, pages=3)
        run_id = runstore.create(
            project_id,
            page_ids,
            engine="ocr",
            mode="replace_drafts",
            model_mode="end2end",
            stop_policy="none",
            owner_id=None,
            model_name="",
            adapter_id="",
            provider="local",
            endpoint=None,
        )
        runstore.start(run_id, "2026-01-01T00:00:00+00:00")
        # The page in hand may be what killed the backend: it is not read again by itself.
        done, in_hand, _left = runstore.items_for_run(run_id)
        runstore.mark_item(done["id"], "finished", ended_at="before")
        runstore.mark_item(in_hand["id"], "running", started_at="t")
        runstore.set_paused(recognition.get_run(run_id)["job_id"], True)
        recognition.reconcile_runs()
        url = f"/api/projects/{project_id}/recognition-runs/{run_id}"
        assert client.get(url).json()["paused"] is True
        client.post(f"{url}/resume")
        body = _wait_run(client, project_id, run_id)
    assert [item["state"] for item in body["items"]] == ["finished", "failed", "finished"]
    # Finished pages are not read again: that would replace their drafts.
    assert body["items"][0]["ended_at"] == "before"
    assert body["state"] == "finished_with_errors"
    assert body["started_at"] == "2026-01-01T00:00:00+00:00"


def _spy_items_for_run_sql(monkeypatch):
    """Record every SELECT statement executed against recognition_run_items via runstore."""
    from app.adapters import runs as runstore

    real_connect = runstore.connect
    queries: list[tuple[str, tuple]] = []

    class Spy:
        def __init__(self):
            self.conn = real_connect()

        def __enter__(self):
            self.conn.__enter__()
            return self

        def __exit__(self, *exc):
            try:
                return self.conn.__exit__(*exc)
            finally:
                self.conn.close()

        def execute(self, sql, *args):
            if "recognition_run_items" in sql and sql.lstrip().upper().startswith("SELECT"):
                params = args[0] if args else ()
                queries.append(
                    (sql, tuple(params) if isinstance(params, (list, tuple)) else (params,))
                )
            return self.conn.execute(sql, *args)

        def __getattr__(self, name):
            return getattr(self.conn, name)

    monkeypatch.setattr(runstore, "connect", Spy)
    return queries


def test_items_for_run_projects_result_json_only_when_requested(tmp_path, monkeypatch):
    """items_for_run must never use SELECT i.* and must omit result_json for results='none'."""
    import json

    from app.adapters import runs as runstore
    from app.services import recognition

    monkeypatch.setattr(recognition, "_start_worker", lambda run_id: None)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path, pages=3)
        run_id = runstore.create(
            project_id,
            page_ids,
            engine="ocr",
            mode="replace_drafts",
            model_mode="native",
            stop_policy="none",
            owner_id=None,
            model_name="fake-ocr",
            adapter_id="local-ocr",
            provider="local",
            endpoint=None,
        )
        raw_items = runstore.items_for_run(run_id)
        for idx, item in enumerate(raw_items):
            payload = {"blocks": [{"id": idx + 1, "content": f"page-{idx}"}]}
            runstore.mark_item(
                item["id"],
                "finished",
                result_json=json.dumps(payload),
                ended_at="2026-01-01T00:00:00Z",
            )
        runstore.finish(
            run_id, None, state="finished", job_state="finished", ended="2026-01-01T00:00:01Z"
        )

        queries = _spy_items_for_run_sql(monkeypatch)

        # 1. results="none" omits result_json and never uses i.*
        none_items = runstore.items_for_run(run_id, results="none")
        assert len(none_items) == 3
        assert all("result_json" not in item for item in none_items)
        none_sql = queries[-1][0]
        assert "i.*" not in none_sql
        assert "result_json" not in none_sql

        # 2. results=<page_id> uses conditional CASE projection for that page only
        target_page = page_ids[1]
        one_items = runstore.items_for_run(run_id, results=target_page)
        by_page = {item["page_id"]: item for item in one_items}
        assert by_page[page_ids[0]]["result_json"] is None
        assert json.loads(by_page[target_page]["result_json"])["blocks"][0]["content"] == "page-1"
        assert by_page[page_ids[2]]["result_json"] is None
        one_sql, one_params = queries[-1]
        assert "i.*" not in one_sql
        assert "CASE WHEN i.page_id = ? THEN i.result_json ELSE NULL END" in one_sql
        assert one_params == (target_page, run_id)

        # 3. results="all" selects i.result_json explicitly (without i.*) for all rows
        all_items = runstore.items_for_run(run_id, results="all")
        assert all(item["result_json"] for item in all_items)
        all_sql = queries[-1][0]
        assert "i.*" not in all_sql
        assert "i.result_json" in all_sql

        # 4. API polling without result_page never selects result_json and preserves item keys
        queries.clear()
        poll_none = client.get(f"/api/projects/{project_id}/recognition-runs/{run_id}").json()
        assert len(queries) == 1
        assert "i.*" not in queries[0][0]
        assert "result_json" not in queries[0][0]
        assert all(item["result"] is None for item in poll_none["items"])
        assert all("result_json" not in item for item in poll_none["items"])
        expected_keys = {
            "id",
            "run_id",
            "page_id",
            "state",
            "detected",
            "inserted",
            "error",
            "started_at",
            "ended_at",
            "rel_path",
            "pdf_page",
            "page_status",
            "collection_id",
            "blocks",
            "drafts",
            "result",
        }
        assert all(set(item.keys()) == expected_keys for item in poll_none["items"])

        # 5. API polling with result_page uses conditional CASE projection
        queries.clear()
        poll_one = client.get(
            f"/api/projects/{project_id}/recognition-runs/{run_id}",
            params={"result_page": target_page},
        ).json()
        assert len(queries) == 1
        assert "CASE WHEN i.page_id = ? THEN i.result_json ELSE NULL END" in queries[0][0]
        poll_by_page = {item["page_id"]: item for item in poll_one["items"]}
        assert poll_by_page[page_ids[0]]["result"] is None
        assert poll_by_page[target_page]["result"]["blocks"][0]["content"] == "page-1"
        assert poll_by_page[page_ids[2]]["result"] is None


def test_control_worker_and_import_paths_skip_result_json(tmp_path, monkeypatch):
    """cancel_run, _set_paused, retry_failed_run, _worker, and _run_import must not read result_json."""
    import json
    import threading

    from app.adapters import runs as runstore
    from app.services import recognition

    monkeypatch.setattr(recognition.ocrmod, "OcrEngine", FakeOcr)
    monkeypatch.setattr(recognition, "_start_worker", lambda run_id: None)
    with TestClient(app) as client:
        project_id, page_ids = _project(client, tmp_path, pages=2)
        run_id = runstore.create(
            project_id,
            page_ids,
            engine="ocr",
            mode="replace_drafts",
            model_mode="native",
            stop_policy="none",
            owner_id=None,
            model_name="fake-ocr",
            adapter_id="local-ocr",
            provider="local",
            endpoint=None,
        )
        items = runstore.items_for_run(run_id, results="none")
        runstore.mark_item(
            items[0]["id"],
            "finished",
            result_json=json.dumps({"blocks": [{"id": 1, "content": "done"}]}),
            ended_at="2026-01-01T00:00:00Z",
        )
        runstore.mark_item(items[1]["id"], "failed", error="boom", ended_at="2026-01-01T00:00:00Z")

        queries = _spy_items_for_run_sql(monkeypatch)

        # _set_paused (pause_run / resume_run) on an active run
        cancel_ev = threading.Event()
        with recognition._LOCK:
            recognition._ACTIVE[run_id] = cancel_ev
        try:
            queries.clear()
            recognition.pause_run(run_id)
            recognition.resume_run(run_id)
            assert queries
            assert all("result_json" not in sql and "i.*" not in sql for sql, _ in queries)

            # cancel_run
            queries.clear()
            recognition.cancel_run(run_id)
            assert queries
            assert all("result_json" not in sql and "i.*" not in sql for sql, _ in queries)
        finally:
            with recognition._LOCK:
                recognition._ACTIVE.pop(run_id, None)
                recognition._PAUSED.discard(run_id)

        # Finish the run so retry_failed_run can run
        runstore.finish(
            run_id,
            None,
            state="finished_with_errors",
            job_state="finished",
            ended="2026-01-01T00:00:01Z",
        )

        # retry_failed_run
        queries.clear()
        retried = recognition.retry_failed_run(run_id)
        assert queries
        assert all("result_json" not in sql and "i.*" not in sql for sql, _ in queries)

        # _worker on the retried run
        queries.clear()
        recognition._worker(int(retried["id"]), threading.Event())
        assert queries
        assert all("result_json" not in sql and "i.*" not in sql for sql, _ in queries)

        # _run_import loop
        import_run_id = runstore.create(
            project_id,
            [page_ids[0]],
            engine="ocr",
            mode="replace_drafts",
            model_mode="native",
            stop_policy="none",
            owner_id=None,
            model_name="fake-ocr",
            adapter_id="local-ocr",
            provider="import",
            endpoint=None,
        )
        monkeypatch.setattr(recognition, "_imported_payload", lambda *_a, **_k: {})
        monkeypatch.setattr(recognition, "_ImportedPage", lambda *_a, **_k: object())
        monkeypatch.setattr(
            recognition,
            "_recognize_page",
            lambda *_a, **_k: ([], {"detected": 0, "inserted": 0}, None),
        )
        queries.clear()
        recognition._run_import(
            import_run_id,
            adapter=object(),
            model="m",
            files={page_ids[0]: tmp_path / "f.json"},
            pages={page_ids[0]: {}},
            progress=None,
        )
        assert queries
        assert all("result_json" not in sql and "i.*" not in sql for sql, _ in queries)

        # export_run still reads result_json and returns full output
        queries.clear()
        raw_export = recognition.export_run(run_id, "raw")
        assert any("i.result_json" in sql for sql, _ in queries)
        assert raw_export["pages"][0]["blocks"][0]["content"] == "done"
