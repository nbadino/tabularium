"""OCRia-nano-1.5 (llamaindex/OCRia-nano): adapter, reader and runtime.

LiteParse is never imported here: its blocks are stand-ins with the fields of
`liteparse/types.py` (2.26.0).
"""

from __future__ import annotations

import importlib.util
import json
import subprocess
from pathlib import Path
from types import SimpleNamespace as NS

import pytest
from app.services import model_adapters, ocria_runtime, serve_manager

REPO = Path(__file__).resolve().parents[2]
CLOUD = REPO / "scripts" / "cloud"


def _module(name: str):
    spec = importlib.util.spec_from_file_location(f"{name}_under_test", CLOUD / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _cell(text, colspan=None, rowspan=None):
    return NS(text=text, colspan=colspan, rowspan=rowspan)


def _block(kind, box=(10, 20, 30, 40), **fields):
    base = dict(text=None, marker=None, lines=None, header=None, rows=None)
    return NS(
        kind=kind, bbox=NS(x=box[0], y=box[1], width=box[2], height=box[3]), **{**base, **fields}
    )


def test_reader_blocks_become_tabularium_blocks():
    reader = _module("ocria_nano_reader")
    page = NS(
        width=100.0,
        height=200.0,
        blocks=[
            _block("page_header", text="LLOYD'S DAILY INDEX"),
            _block(
                "merged_table", rows=[[_cell("Tons", colspan=2)], [_cell("193"), _cell("<155")]]
            ),
            _block("list_item", marker="1.", text="one"),
            _block("rule"),
            _block("figure"),
        ],
    )
    payload = _module("indra_native_gateway").lines_payload(
        {"blocks": reader.page_blocks(page, 200, 400)}, 200, 400
    )
    items = model_adapters.get_adapter("ocria-nano").parse_native_result(payload)
    assert [item["label"] for item in items] == ["Page-header", "Table", "List-item", "Picture"]
    # 72-DPI points -> pixels -> 0-1000.
    assert items[0] == {
        "bbox": [100, 100, 400, 300],
        "label": "Page-header",
        "content": "LLOYD'S DAILY INDEX",
    }
    assert items[1]["content"] == (
        '<table><tr><td colspan="2">Tons</td></tr><tr><td>193</td><td>&lt;155</td></tr></table>'
    )
    assert items[2]["content"] == "1. one"


def test_a_plain_table_drops_the_cells_a_span_covers():
    # `table` keeps covered cells as empty ones, `merged_table` leaves them out.
    reader = _module("ocria_nano_reader")
    plain = _block(
        "table",
        header=[_cell("a", colspan=2), _cell(""), _cell("b", rowspan=2)],
        rows=[[_cell("1"), _cell("2"), _cell("")]],
    )
    assert reader.table_html(plain) == (
        '<table><tr><td colspan="2">a</td><td rowspan="2">b</td></tr><tr><td>1</td><td>2</td></tr></table>'
    )


def test_the_gateway_runs_the_shipped_reader_in_its_own_environment():
    argv = model_adapters.get_adapter("ocria-nano").serve_command("/models/ocria-nano", 8890)
    assert argv[0] == str(ocria_runtime.python_bin())
    args = _module("indra_native_gateway").parse_args(argv[2:])
    assert args.line_reader == "ocria_nano_reader.py" and args.device == "cpu"
    # Found next to the gateway although the model folder has no such file.
    module = _module("indra_native_gateway").load_line_reader("/nonexistent", args.line_reader)
    assert callable(module.load)
    with pytest.raises(FileNotFoundError):
        _module("indra_native_gateway").load_line_reader("/nonexistent", "missing.py")


def test_serve_manager_prepares_only_the_ocria_runtime(monkeypatch, tmp_path):
    from app.db import init_db
    from app.services import indra_runtime

    calls = []
    for name, runtime in (("ocria", ocria_runtime), ("indra", indra_runtime)):
        monkeypatch.setattr(runtime, "is_ready", lambda: False)
        monkeypatch.setattr(runtime, "ensure_ready", lambda name=name: calls.append(name))
    monkeypatch.setattr(serve_manager, "is_installed", lambda _id: True)
    monkeypatch.setattr(serve_manager, "model_weights_path", lambda _id: tmp_path)

    def stop_here(*_args, **_kwargs):
        raise RuntimeError("stop before launching")

    monkeypatch.setattr(serve_manager, "stop", stop_here)
    init_db()
    with pytest.raises(RuntimeError, match="stop before launching"):
        serve_manager.start("ocria-nano", port=8892)
    assert calls == ["ocria"]


def test_runtime_is_ready_only_after_a_complete_install(monkeypatch, tmp_path):
    from app.models.ocria_nano import RUNTIME_PACKAGES

    monkeypatch.setattr(ocria_runtime, "_dir", lambda: tmp_path)
    ocria_runtime.python_bin().parent.mkdir(parents=True)
    ocria_runtime.python_bin().touch()
    assert ocria_runtime.is_ready() is False
    (tmp_path / ".install_state.json").write_text(json.dumps({"packages": ["liteparse==1.0"]}))
    assert ocria_runtime.is_ready() is False

    monkeypatch.setattr(ocria_runtime.venv.EnvBuilder, "create", lambda self, path: None)
    commands = []

    def run(command, **_kwargs):
        commands.append(command)
        if RUNTIME_PACKAGES[0] in command:
            raise subprocess.CalledProcessError(1, command)

    monkeypatch.setattr(ocria_runtime.subprocess, "run", run)
    with pytest.raises(RuntimeError, match="OCRia-nano"):
        ocria_runtime.ensure_ready()
    assert ocria_runtime.is_ready() is False
    monkeypatch.setattr(ocria_runtime.subprocess, "run", lambda command, **_kwargs: None)
    ocria_runtime.ensure_ready()
    assert ocria_runtime.is_ready() is True
