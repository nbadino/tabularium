"""OCRia-nano-1.5 as a reader of Tabularium's ONNX gateway.

    python indra_native_gateway.py --line-reader ocria_nano_reader.py \\
        --model-dir <snapshot of llamaindex/OCRia-nano@v1.5.2, in a folder named ocria-nano>

The models run only inside LiteParse (github.com/run-llama/liteparse, Apache-2.0), which
renders the page, reads it, rebuilds tables and orders the blocks. This module gives it
one page and returns its layout blocks in the reply shape of the gateway's readers:
`{"blocks": [{"label", "bbox" (pixels of the page received), "text"}]}`, tables as HTML.

It needs `liteparse`, `onnxruntime` >= 1.24 (LiteParse loads its shared library) and
Pillow. Nothing here is Tabularium code: the file runs in its own environment.
"""

from __future__ import annotations

import html
import io
import os
import time
from pathlib import Path

PACKAGE = "ocria-nano"


def _onnxruntime_library() -> str:
    import onnxruntime

    folder = Path(onnxruntime.__file__).parent / "capi"
    # libonnxruntime.so.1.32.0, libonnxruntime.1.32.0.dylib, onnxruntime.dll
    found = [
        *folder.glob("libonnxruntime.so.*"),
        *folder.glob("libonnxruntime.*.dylib"),
        *folder.glob("onnxruntime.dll"),
    ]
    if not found:
        raise RuntimeError(f"no ONNX Runtime library in {folder}")
    return str(found[0])


def load(model_dir: str, providers=None, threads: int = 4):
    import liteparse

    folder = Path(model_dir).resolve()
    if folder.name != PACKAGE:
        raise ValueError(f"LiteParse looks for a folder named '{PACKAGE}', not '{folder.name}'")
    # Read by LiteParse's worker process, which inherits this environment.
    os.environ["LITEPARSE_MODEL_DIR"] = str(folder.parent)
    os.environ["ORT_DYLIB_PATH"] = _onnxruntime_library()
    reader = Reader(
        liteparse.LiteParse(
            ocr_backend=PACKAGE,
            output_format="markdown",
            extract_blocks=True,
            keep_headers_footers=True,
            # The characters as read, not folded to ASCII quotes and dashes.
            normalize_punctuation=False,
            num_workers=threads,
            quiet=True,
            # A worker process per converter: in one process PDFium serializes the parses.
            pool_size=1,
        )
    )
    # The models load at the first page: an empty one, so a bad folder fails here.
    import numpy as np

    reader.read(np.full((200, 200), 255, dtype=np.uint8))
    return reader


class Reader:
    def __init__(self, parser) -> None:
        self.parser = parser

    def read(self, gray) -> dict:
        from PIL import Image

        started = time.perf_counter()
        buffer = io.BytesIO()
        Image.fromarray(gray).save(buffer, format="PNG", compress_level=1)
        page = self.parser.parse(buffer.getvalue()).pages[0]
        height, width = gray.shape[:2]
        return {
            "blocks": page_blocks(page, width, height),
            "seconds": {"parse": time.perf_counter() - started},
        }


def page_blocks(page, width: int, height: int) -> list[dict]:
    """LiteParse's `LayoutBlock`s, in its reading order, with boxes in pixels."""
    blocks = []
    for block in page.blocks or []:
        box = block.bbox
        if box is None or block.kind == "rule":
            continue
        sx, sy = width / page.width, height / page.height
        if block.rows is not None:
            text = table_html(block)
        elif block.lines is not None:
            text = "\n".join(block.lines)
        else:
            text = " ".join(part for part in (block.marker, block.text) if part)
        blocks.append(
            {
                "label": "table" if block.rows is not None else block.kind,
                "bbox": [
                    box.x * sx,
                    box.y * sy,
                    (box.x + box.width) * sx,
                    (box.y + box.height) * sy,
                ],
                "text": text,
            }
        )
    return blocks


def table_html(block) -> str:
    """A `table` or `merged_table` as HTML.

    The two kinds write merged cells differently: `merged_table` leaves the covered cells
    out, as HTML does; `table` keeps one cell per column and the covered ones are empty.
    """
    rows = ([block.header] if block.header else []) + list(block.rows)
    out = []
    covered: set[tuple[int, int]] = set()
    for r, row in enumerate(rows):
        cells = []
        for c, cell in enumerate(row):
            if block.kind == "table" and (r, c) in covered:
                continue
            colspan, rowspan = cell.colspan or 1, cell.rowspan or 1
            covered.update((r + i, c + j) for i in range(rowspan) for j in range(colspan))
            spans = (f' colspan="{colspan}"' if colspan > 1 else "") + (
                f' rowspan="{rowspan}"' if rowspan > 1 else ""
            )
            cells.append(f"<td{spans}>{html.escape(cell.text or '', quote=False)}</td>")
        out.append(f"<tr>{''.join(cells)}</tr>")
    return f"<table>{''.join(out)}</table>"
