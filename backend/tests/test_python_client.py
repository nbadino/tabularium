"""The script client, against a real server: the only way to see its headers and its redirects."""

from __future__ import annotations

import importlib.util
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest
import uvicorn
from app.db import connect
from app.main import app
from test_api_tokens import _token
from test_auth import _auth_on_and_clean_db, _mkproject, _mkuser  # noqa: F401

_PATH = Path(__file__).parents[2] / "clients" / "python" / "tabularium_client.py"
_spec = importlib.util.spec_from_file_location("tabularium_client", _PATH)
client = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(client)


@pytest.fixture
def url():
    server = uvicorn.Server(uvicorn.Config(app, port=0, log_level="error", lifespan="off"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started:
        assert time.monotonic() < deadline, "the server did not start"
        time.sleep(0.02)
    yield f"http://127.0.0.1:{server.servers[0].sockets[0].getsockname()[1]}"
    server.should_exit = True
    thread.join(10)


def test_it_reads_a_project(url, tmp_path):
    alice = _mkuser("alice")
    pid = _mkproject(alice["id"], "ships")
    grid = {
        "rows": 2,
        "cols": 2,
        "cells": [
            {"r": r, "c": c, "text": t}
            for r, row in enumerate([["Port", "Tons"], ["Havre", "1,200\n½"]])
            for c, t in enumerate(row)
        ],
    }
    with connect() as conn:
        page = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path) VALUES (?, 'a.png', '/x/a.png')",
            (pid,),
        ).lastrowid
        block = conn.execute(
            "INSERT INTO blocks(page_id, label, confirmed) VALUES (?, 'Table', 1)", (page,)
        ).lastrowid
        conn.execute(
            "INSERT INTO tables(block_id, grid_json) VALUES (?, ?)", (block, json.dumps(grid))
        )
    tab = client.Tabularium(url + "/", _token("alice")["token"])
    assert [p["name"] for p in tab.projects()] == ["ships"]
    assert [p["rel_path"] for p in tab.pages(pid)] == ["a.png"]
    (table,) = tab.tables(pid, verified_only=True)
    (row,) = tab.rows(pid, table["id"])
    assert (row["Port"], row["Tons"], row["source_file"], row["verified"]) == (
        "Havre",
        "1,200 ½",
        "a.png",
        "true",
    )
    assert tab.download_table(pid, table["id"], tmp_path / "t.parquet").read_bytes()[:4] == b"PAR1"
    assert tab.search(pid, "havre")["items"]
    with pytest.raises(client.TabulariumError, match="author") as refused:
        tab.download_deposit(pid, tmp_path / "d.zip")
    assert refused.value.status == 409


def test_a_wrong_token_is_a_clear_error(url):
    with pytest.raises(client.TabulariumError) as refused:
        client.Tabularium(url, "tab_wrong").projects()
    assert refused.value.status == 401


def test_the_token_does_not_follow_a_redirect():
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            seen.append(self.headers.get("Authorization"))
            if len(seen) == 1:
                self.send_response(302)
                self.send_header(
                    "Location", f"http://localhost:{self.server.server_port}/elsewhere"
                )
                self.end_headers()
            else:
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"items": []}')

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        client.Tabularium(f"http://127.0.0.1:{server.server_port}", "tab_x").projects()
    finally:
        server.shutdown()
        server.server_close()
    assert seen == ["Bearer tab_x", None]
