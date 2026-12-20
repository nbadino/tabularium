"""`GET /api/projects/{id}/workflow`: the counts the fine-tuning pages are built on."""
from __future__ import annotations

import json

from fastapi.testclient import TestClient

from app import config
from app.db import connect, init_db
from app.main import app


def test_a_page_sent_back_for_review_is_not_approved(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "auth_enabled", lambda: False)
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    init_db()
    with connect() as conn:
        pid = conn.execute(
            "INSERT INTO projects (name, root_dir, archive_dir, settings_json) VALUES ('w', '/tmp', '/tmp', '{}')"
        ).lastrowid
        for i, status in enumerate(("approved", "exported", "review", "qa", "new")):
            conn.execute(
                "INSERT INTO pages (project_id, rel_path, abs_path, source_kind, status) VALUES (?, ?, ?, 'image', ?)",
                (pid, f"{i}.png", f"/tmp/{i}.png", status),
            )
    with TestClient(app) as client:
        out = client.get(f"/api/projects/{pid}/workflow").json()
        assert (out["total_pages"], out["approved_pages"]) == (5, 2)
        assert out["has_finished_training"] is False
        # One finished run counts, also when a later one was stopped.
        for run, state in (("run_1", "finished"), ("run_2", "stopped")):
            folder = tmp_path / str(pid) / "runs" / run
            folder.mkdir(parents=True)
            (folder / "run.json").write_text(json.dumps({"run_id": run, "state": state}))
        assert client.get(f"/api/projects/{pid}/workflow").json()["has_finished_training"] is True
