from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import pytest
from app import config, db
from app.adapters import exports as exportstore
from app.adapters import pages as pagestore
from app.services import benchmark, dataset_builder, evaluate, project_export
from PIL import Image


def _isolated_db(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "test.db")
    monkeypatch.setattr(config, "DATA_DIR", tmp_path / "data")
    db.init_db()


@contextmanager
def _trace_selects(monkeypatch: pytest.MonkeyPatch):
    """Count SELECT statements and db.connect() calls across db, exports, and pages adapters."""
    counts = {"selects": 0, "connects": 0}
    orig_connect = db.connect

    class _TracingConn:
        def __init__(self, conn: sqlite3.Connection) -> None:
            self._conn = conn

        def __enter__(self) -> sqlite3.Connection:
            def _trace(sql: str) -> None:
                if sql.lstrip().upper().startswith("SELECT"):
                    counts["selects"] += 1

            self._conn.set_trace_callback(_trace)
            return self._conn.__enter__()

        def __exit__(self, *args: Any) -> Any:
            self._conn.set_trace_callback(None)
            return self._conn.__exit__(*args)

    def _wrapped(*args: Any, **kwargs: Any) -> _TracingConn:
        counts["connects"] += 1
        return _TracingConn(orig_connect(*args, **kwargs))

    with monkeypatch.context() as mp:
        mp.setattr(db, "connect", _wrapped)
        mp.setattr(exportstore, "connect", _wrapped)
        mp.setattr(pagestore, "connect", _wrapped)
        yield counts


def _seed_corpus(
    num_pages: int,
    *,
    blocks_per_page: int = 4,
    images_dir: Path | None = None,
) -> tuple[int, int]:
    """Insert a project with pages, collections, blocks, tables, tags, and comments."""
    with db.connect() as conn:
        cur = conn.execute(
            "INSERT INTO projects (name, root_dir) VALUES (?, ?)",
            (f"corpus-{num_pages}", str(images_dir or "/tmp")),
        )
        pid = int(cur.lastrowid)
        col_cur = conn.execute(
            "INSERT INTO collections (project_id, name) VALUES (?, ?)",
            (pid, "Series A"),
        )
        cid = int(col_cur.lastrowid)

        for i in range(num_pages):
            if i < num_pages // 5:
                status = "exported" if i % 2 == 0 else "approved"
            else:
                status = "annotated"
            col = cid if i % 2 == 0 else None
            rel_path = f"page_{i:04d}.png"
            abs_path = str((images_dir / rel_path) if images_dir else Path("/tmp") / rel_path)
            if images_dir is not None:
                img_path = Path(abs_path)
                img_path.parent.mkdir(parents=True, exist_ok=True)
                Image.new("RGB", (200, 300), color=(240, 240, 240)).save(img_path)

            pcur = conn.execute(
                "INSERT INTO pages (project_id, rel_path, abs_path, width, height, status, collection_id) "
                "VALUES (?, ?, ?, 200, 300, ?, ?)",
                (pid, rel_path, abs_path, status, col),
            )
            page_id = int(pcur.lastrowid)
            for j in range(blocks_per_page):
                label = "Table" if j == 0 else "Text"
                # Put NULL order_idx on one block to exercise COALESCE(order_idx, 2147483647)
                order_idx = None if j == blocks_per_page - 1 else (blocks_per_page - j)
                prefill = "ocr" if j == blocks_per_page - 1 else None
                confirmed = 0 if prefill is not None else 1
                bcur = conn.execute(
                    "INSERT INTO blocks (page_id, label, kind, points, content, order_idx, prefill_source, confirmed) "
                    "VALUES (?, ?, 'rect', '[[10,10],[100,80]]', ?, ?, ?, ?)",
                    (page_id, label, f"p{i}-b{j}", order_idx, prefill, confirmed),
                )
                bid = int(bcur.lastrowid)
                if label == "Table":
                    grid_json = (
                        "{bad-json"
                        if i == 0
                        else json.dumps(
                            {
                                "rows": 1,
                                "cols": 1,
                                "hlines": [0.0, 1.0],
                                "vlines": [0.0, 1.0],
                                "cells": [{"r": 0, "c": 0, "text": f"cell-{i}"}],
                            }
                        )
                    )
                    conn.execute(
                        "INSERT INTO tables (block_id, grid_json) VALUES (?, ?)",
                        (bid, grid_json),
                    )
                if j == 1:
                    attrs_json = "[1,2]" if i == 0 else ('{"note":"ok"}' if i % 2 == 0 else "{bad")
                    conn.execute(
                        "INSERT INTO block_tags (block_id, tag_type, start_offset, end_offset, attrs_json, author) "
                        "VALUES (?, 'unclear', 2, 5, ?, ?)",
                        (bid, attrs_json, "" if i == 0 else "editor"),
                    )
                    conn.execute(
                        "INSERT INTO block_tags (block_id, tag_type, start_offset, end_offset, attrs_json, author) "
                        "VALUES (?, 'gap', 0, 2, '{}', 'editor')",
                        (bid,),
                    )
                    conn.execute(
                        "INSERT INTO block_comments (block_id, author, body, resolved, created_at) "
                        "VALUES (?, ?, 'second', 1, '2026-01-02 00:00:00')",
                        (bid, "" if i == 0 else "alice"),
                    )
                    conn.execute(
                        "INSERT INTO block_comments (block_id, author, body, resolved, created_at) "
                        "VALUES (?, 'bob', 'first', 0, '2026-01-01 00:00:00')",
                        (bid,),
                    )

        # Edge-case pages that must be excluded: deleted, missing, empty, and approved-with-only-unconfirmed-draft.
        conn.execute(
            "INSERT INTO pages (project_id, rel_path, abs_path, width, height, status, deleted_at) "
            "VALUES (?, 'deleted.png', '/tmp/deleted.png', 200, 300, 'approved', datetime('now'))",
            (pid,),
        )
        conn.execute(
            "INSERT INTO pages (project_id, rel_path, abs_path, width, height, status) "
            "VALUES (?, 'missing.png', '/tmp/missing.png', 200, 300, 'missing')",
            (pid,),
        )
        conn.execute(
            "INSERT INTO pages (project_id, rel_path, abs_path, width, height, status) "
            "VALUES (?, 'empty.png', '/tmp/empty.png', 200, 300, 'approved')",
            (pid,),
        )
        draft_only_cur = conn.execute(
            "INSERT INTO pages (project_id, rel_path, abs_path, width, height, status) "
            "VALUES (?, 'draft_only.png', '/tmp/draft_only.png', 200, 300, 'approved')",
            (pid,),
        )
        conn.execute(
            "INSERT INTO blocks (page_id, label, kind, points, content, prefill_source, confirmed) "
            "VALUES (?, 'Text', 'rect', '[[0,0],[10,10]]', 'draft', 'ocr', 0)",
            (int(draft_only_cur.lastrowid),),
        )
    return pid, cid


def _reference_pages_with_blocks(project_id: int) -> dict[int, dict[str, Any]]:
    """Baseline per-page query logic used to assert exact output equivalence."""
    out: dict[int, dict[str, Any]] = {}
    with db.connect() as conn:
        pages = conn.execute(
            "SELECT * FROM pages WHERE project_id=? AND deleted_at IS NULL AND status != 'missing' ORDER BY id",
            (project_id,),
        ).fetchall()
        for page in pages:
            gold = page["status"] in {"approved", "exported"}
            blocks = conn.execute(
                "SELECT * FROM blocks WHERE page_id=? "
                + ("AND NOT (prefill_source IS NOT NULL AND confirmed=0) " if gold else "")
                + "ORDER BY COALESCE(order_idx, 2147483647), id",
                (page["id"],),
            ).fetchall()
            if not blocks:
                continue
            block_ids = [b["id"] for b in blocks]
            marks = ",".join("?" for _ in block_ids)
            tables: dict[int, dict[str, Any]] = {}
            for row in conn.execute(
                f"SELECT * FROM tables WHERE block_id IN ({marks})", block_ids
            ).fetchall():
                try:
                    tables[row["block_id"]] = json.loads(row["grid_json"] or "{}")
                except (TypeError, ValueError):
                    tables[row["block_id"]] = {}
            tags: dict[int, list[dict[str, Any]]] = {}
            for row in conn.execute(
                f"SELECT * FROM block_tags WHERE block_id IN ({marks}) ORDER BY start_offset, end_offset, id",
                block_ids,
            ).fetchall():
                try:
                    attrs = json.loads(row["attrs_json"] or "{}")
                    if not isinstance(attrs, dict):
                        attrs = {}
                except (TypeError, ValueError):
                    attrs = {}
                tags.setdefault(int(row["block_id"]), []).append(
                    {
                        "id": int(row["id"]),
                        "tag_type": str(row["tag_type"]),
                        "start_offset": int(row["start_offset"]),
                        "end_offset": int(row["end_offset"]),
                        "attrs": attrs,
                        "author": str(row["author"] or "local"),
                        "created_at": str(row["created_at"]),
                    }
                )
            comments: dict[int, list[dict[str, Any]]] = {}
            for row in conn.execute(
                f"SELECT * FROM block_comments WHERE block_id IN ({marks}) ORDER BY created_at, id",
                block_ids,
            ).fetchall():
                comments.setdefault(int(row["block_id"]), []).append(
                    {
                        "id": int(row["id"]),
                        "author": str(row["author"] or "local"),
                        "body": str(row["body"]),
                        "resolved": bool(row["resolved"]),
                        "created_at": str(row["created_at"]),
                        "resolved_at": row["resolved_at"],
                    }
                )
            out[page["id"]] = {
                "page": dict(page),
                "blocks": [dict(b) for b in blocks],
                "tables": tables,
                "tags": tags,
                "comments": comments,
            }
    return out


def test_pages_with_blocks_uses_constant_batched_queries_and_matches_baseline(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    _isolated_db(monkeypatch, tmp_path)
    pid_50, _ = _seed_corpus(50)
    pid_200, _ = _seed_corpus(200)

    expected_50 = _reference_pages_with_blocks(pid_50)

    with _trace_selects(monkeypatch) as counts_50:
        actual_50 = exportstore.pages_with_blocks(pid_50)
    assert counts_50["selects"] <= 5
    assert list(actual_50.keys()) == list(expected_50.keys())
    assert actual_50 == expected_50

    with _trace_selects(monkeypatch) as counts_200:
        actual_200 = exportstore.pages_with_blocks(pid_200)
    assert len(actual_200) == 200
    assert counts_200["selects"] <= 5
    assert counts_200["selects"] == counts_50["selects"]


def test_filtered_project_export_pushes_filters_into_sql(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    _isolated_db(monkeypatch, tmp_path)
    pid, cid = _seed_corpus(200)

    with _trace_selects(monkeypatch) as counts:
        approved_data = exportstore.pages_with_blocks(pid, approved_only=True)
    assert len(approved_data) == 40
    assert counts["selects"] <= 5
    assert all(
        item["page"]["status"] in {"approved", "exported"} for item in approved_data.values()
    )

    with _trace_selects(monkeypatch) as counts_col:
        col_data = exportstore.pages_with_blocks(pid, collection_id=cid)
    assert len(col_data) == 100
    assert counts_col["selects"] <= 5
    assert all(item["page"]["collection_id"] == cid for item in col_data.values())

    with _trace_selects(monkeypatch) as counts_none:
        unassigned_data = exportstore.pages_with_blocks(pid, collection_id="none")
    assert len(unassigned_data) == 100
    assert counts_none["selects"] <= 5
    assert all(item["page"]["collection_id"] is None for item in unassigned_data.values())

    # End-to-end project_export with approved_only=True: 1 project lookup + <=5 batched reads.
    with _trace_selects(monkeypatch) as counts_export:
        payload, _ = project_export.export_project(pid, fmt="json", approved_only=True)
    assert len(payload["pages"]) == 40
    assert counts_export["selects"] <= 6

    # Collection filter via project_export should not call collectionstore.page_collections.
    def _fail_page_collections(_pid: int):
        raise AssertionError("page_collections should not be called when filtering in SQL")

    monkeypatch.setattr(project_export.collectionstore, "page_collections", _fail_page_collections)
    payload_none, _ = project_export.export_project(pid, fmt="json", collection="none")
    assert len(payload_none["pages"]) == 100
    payload_cid, _ = project_export.export_project(pid, fmt="json", collection=str(cid))
    assert len(payload_cid["pages"]) == 100


def test_project_pdf_export_opens_zero_extra_page_connections(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    _isolated_db(monkeypatch, tmp_path)
    pid, _ = _seed_corpus(10, blocks_per_page=2, images_dir=tmp_path / "imgs")

    def _fail_pagestore_get(*_args: Any, **_kwargs: Any):
        raise AssertionError("pagestore.get should not be called during _project_pdf")

    monkeypatch.setattr(pagestore, "get", _fail_pagestore_get)

    stream, filename = project_export.export_project(pid, fmt="pdf")
    assert filename.endswith(".pdf")

    with _trace_selects(monkeypatch) as counts:
        pdf_bytes = b"".join(stream)
    assert pdf_bytes.startswith(b"%PDF-")
    assert counts["connects"] == 0
    assert counts["selects"] == 0


def test_dataset_benchmark_and_evaluate_load_pages_with_blocks_once(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    _isolated_db(monkeypatch, tmp_path)
    pid, _ = _seed_corpus(10, blocks_per_page=2, images_dir=tmp_path / "imgs")

    calls = 0
    orig_pages_with_blocks = exportstore.pages_with_blocks

    def _counting_pages_with_blocks(*args: Any, **kwargs: Any):
        nonlocal calls
        calls += 1
        return orig_pages_with_blocks(*args, **kwargs)

    monkeypatch.setattr(exportstore, "pages_with_blocks", _counting_pages_with_blocks)

    # 1. dataset_builder.build_datasets
    calls = 0
    report = dataset_builder.build_datasets(pid, split_ratio=0.8, seed=42)
    assert report["pages"]["with_blocks"] == 10
    assert calls == 1

    # 2. benchmark._selected_pages
    calls = 0
    selected, _revisions = benchmark._selected_pages(pid, None, 10, "en")
    assert len(selected) >= 1
    assert calls == 1

    # 3. evaluate.evaluate_project with scope == "val"
    # Ensure at least one approved page lands in the val split for the saved report.
    expected_train, expected_val = dataset_builder.compute_split(
        pid, 0.8, 42, "page", approved_only=False
    )
    with db.connect() as conn:
        for val_pid in expected_val:
            conn.execute("UPDATE pages SET status='approved' WHERE id=?", (val_pid,))

    class _StubClient:
        url = "http://stub.local"
        model = "stub-model"

        def ping(self) -> bool:
            return True

    monkeypatch.setattr(evaluate, "has_finished_training", lambda _pid: True)
    monkeypatch.setattr(evaluate.infmod, "get_vllm_client", lambda **_kw: _StubClient())
    monkeypatch.setattr(
        evaluate,
        "_evaluate_page",
        lambda _client, data, *_a, **_kw: {
            "page_id": data["page"]["id"],
            "rel_path": data["page"]["rel_path"],
            "n_gt": len(data["blocks"]),
            "n_pred": len(data["blocks"]),
            "layout": {
                "n_gt": len(data["blocks"]),
                "n_pred": len(data["blocks"]),
                "matched": len(data["blocks"]),
                "mean_iou": 1.0,
                "per_label": {},
            },
            "order": {"levenshtein_norm": 0.0, "exact": True},
            "text": [],
            "tables": [],
            "elapsed_s": 0.01,
        },
    )

    calls = 0
    eval_report = evaluate.evaluate_project(pid, lang="en")
    assert eval_report["scope"] == "val"
    assert calls == 1
    evaluated_ids = {p["page_id"] for p in eval_report["pages"]}
    assert evaluated_ids == expected_val
