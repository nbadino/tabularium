"""M6 tests: evaluation metrics and evaluation pipeline with a fake client."""

from __future__ import annotations

import json
import time
from pathlib import Path

from app.main import app
from app.services import evaluate as evmod
from app.services import inference as infmod
from fastapi.testclient import TestClient
from PIL import Image


# --- metriche -----------------------------------------------------------------
def test_cer_wer():
    assert evmod.cer("abc", "abc") == 0.0
    assert abs(evmod.cer("abc", "abd") - 1 / 3) < 1e-9
    assert abs(evmod.wer("hello world", "hello there world") - 0.5) < 1e-9
    assert evmod.cer("", "") == 0.0


def test_iou():
    assert abs(evmod.iou([0, 0, 100, 100], [50, 0, 150, 100]) - 1 / 3) < 1e-9
    assert evmod.iou([0, 0, 10, 10], [20, 20, 30, 30]) == 0.0


def test_order_metrics():
    o = evmod.order_metrics(["Text", "Table"], ["Text", "Table"])
    assert o["exact"] is True and o["levenshtein_norm"] == 0.0
    o2 = evmod.order_metrics(["Text", "Table"], ["Table", "Text"])
    assert o2["exact"] is False and o2["levenshtein_norm"] == 1.0


def test_layout_match():
    gt = [
        {"bbox": [0, 0, 100, 100], "label": "Text"},
        {"bbox": [200, 0, 300, 100], "label": "Text"},
    ]
    pred = [
        {"bbox": [5, 5, 95, 95], "label": "Text"},
        {"bbox": [210, 0, 300, 100], "label": "Text"},
    ]
    m = evmod.layout_match(gt, pred)
    assert m["matched"] == 2
    assert m["precision"] == 1.0 and m["recall"] == 1.0


def test_strict_layout_counts_loose_boxes_missed_and_invented_per_label():
    gt = [
        {"bbox": [0, 0, 1000, 100], "label": "Title"},
        {"bbox": [0, 150, 1000, 950], "label": "Table"},
    ]
    pred = [
        {"bbox": [0, 0, 1000, 100], "label": "Title"},
        # Only the left column: IoU 0.6, it passes at 0.5 but not at 0.75.
        {"bbox": [0, 150, 600, 950], "label": "Table"},
        {"bbox": [0, 960, 100, 990], "label": "Page-footer"},
    ]
    loose = evmod.layout_match(gt, pred)
    strict = evmod.layout_match(gt, pred, iou_thr=evmod.STRICT_IOU)
    assert loose["matched"] == 2 and strict["matched"] == 1
    assert abs(strict["f1"] - 2 * (1 / 3) * (1 / 2) / (1 / 3 + 1 / 2)) < 1e-9
    assert strict["per_label"] == {
        "Title": {"n_gt": 1, "n_pred": 1, "matched": 1},
        "Table": {"n_gt": 1, "n_pred": 1, "matched": 0},
        "Page-footer": {"n_gt": 0, "n_pred": 1, "matched": 0},
    }
    agg = evmod._agg_layout([{"layout_strict": strict}], key="layout_strict")
    assert agg["per_label"]["Title"]["f1"] == 1.0
    assert agg["per_label"]["Table"]["f1"] == 0.0


def test_end2end_model_is_scored_on_its_own_blocks_and_content(monkeypatch):
    """A model without a layout prompt (LightOnOCR-3) must not be queried per crop: layout and
    content come from its end2end generation."""
    from app.domain.otsl import html_to_otsl, otsl_to_grid

    class Adapter:
        native_prefill_mode = "end2end"

    class EndToEndClient:
        adapter = Adapter()

        def end2end(self, image):
            return [
                {
                    "bbox": [11.0, 8.0, 989.0, 69.0],
                    "label": "Title",
                    "content": "HISTORIC SHIPPING INDEX",
                },
                {
                    "bbox": [11.0, 77.0, 989.0, 692.0],
                    "label": "Table",
                    "content": "<table><tr><td>Abidjan</td><td>Br</td></tr></table>",
                },
            ]

        def layout(self, image):
            raise AssertionError("layout must not be called")

        def recognize(self, image, label):
            raise AssertionError("no crop for an end2end model")

    grid = otsl_to_grid(html_to_otsl("<table><tr><td>Abidjan</td><td>Br</td></tr></table>"))
    data = {
        "page": {"id": 1, "rel_path": "p.png", "pdf_page": None, "width": 900, "height": 1300},
        "blocks": [
            {
                "id": 1,
                "label": "Title",
                "points": json.dumps([[10, 10], [890, 90]]),
                "content": "HISTORIC SHIPPING INDEX",
            },
            {
                "id": 2,
                "label": "Table",
                "points": json.dumps([[10, 100], [890, 900]]),
                "content": "",
            },
        ],
        "tables": {2: grid},
    }
    warnings: list[str] = []
    monkeypatch.setattr(
        evmod.pagesvc, "load_source_image", lambda page: Image.new("RGB", (900, 1300))
    )
    res = evmod._evaluate_page(EndToEndClient(), data, True, warnings)
    assert warnings == []
    assert res["layout"]["matched"] == 2
    assert res["text"][0]["cer"] == 0.0
    assert res["tables"][0]["structure_ok"] is True and res["tables"][0]["cell_cer"] == 0.0


def test_teds_grades_partial_structure():
    """TEDS is graded: identical structure = 1, one cell fewer < 1, empty = 1."""

    def grid(rows, cells):
        return {"rows": rows, "cols": 2, "cells": cells}

    a = grid(
        2,
        [
            {"r": 0, "c": 0, "rowspan": 1, "colspan": 1, "text": "Abidjan"},
            {"r": 1, "c": 0, "rowspan": 1, "colspan": 1, "text": "Accra"},
        ],
    )
    b = grid(2, [{"r": 0, "c": 0, "rowspan": 1, "colspan": 1, "text": "Abidjan"}])
    assert evmod.teds(a, a) == 1.0
    assert 0.0 < evmod.teds(a, b) < 1.0
    assert evmod.teds({"rows": 0, "cells": []}, {"rows": 0, "cells": []}) == 1.0
    m = evmod.table_metrics(a, "<fcel>Abidjan<nl><fcel>Accra<nl>")
    assert "teds" in m and m["teds"] == 1.0


def test_table_metrics():
    grid = {
        "rows": 2,
        "cols": 2,
        "cells": [
            {"r": 0, "c": 0, "rowspan": 1, "colspan": 1, "text": "A"},
            {"r": 0, "c": 1, "rowspan": 1, "colspan": 1, "text": "B"},
            {"r": 1, "c": 0, "rowspan": 1, "colspan": 1, "text": "C"},
            {"r": 1, "c": 1, "rowspan": 1, "colspan": 1, "text": "D"},
        ],
    }
    from app.domain.otsl import grid_to_otsl

    m = evmod.table_metrics(grid, grid_to_otsl(grid))
    assert m["structure_ok"] is True
    # struttura cambiata -> struttura fallisce
    bad = {
        "rows": 2,
        "cols": 2,
        "cells": [
            {"r": 0, "c": 0, "rowspan": 1, "colspan": 2, "text": "AB"},
            {"r": 1, "c": 0, "rowspan": 1, "colspan": 2, "text": "CD"},
        ],
    }
    m2 = evmod.table_metrics(grid, grid_to_otsl(bad))
    assert m2["structure_ok"] is False


def test_html_to_otsl_preserves_headers_and_spans():
    from app.domain.otsl import html_to_otsl, otsl_to_grid

    html = (
        "<table><tr><th colspan='2'>Vessel</th></tr>"
        "<tr><td rowspan='2'>Abidjan</td><td>18</td></tr>"
        "<tr><td>27</td></tr></table>"
    )
    grid = otsl_to_grid(html_to_otsl(html))
    assert grid["rows"] == 3 and grid["cols"] == 2
    assert grid["cells"][0]["colspan"] == 2
    assert any(c["text"] == "Abidjan" and c["rowspan"] == 2 for c in grid["cells"])


# --- pipeline with a fake client ---------------------------------------------
def _setup(tmp_path: Path) -> tuple[int, int]:
    archive = tmp_path / "archive"
    archive.mkdir(parents=True)
    Image.new("RGB", (900, 1300), (215, 215, 215)).save(archive / "p.png")
    with TestClient(app) as client:
        pid = client.post("/api/projects", json={"name": "E", "archive_dir": str(archive)}).json()[
            "id"
        ]
        client.post(f"/api/projects/{pid}/scan")
        page = client.get(f"/api/projects/{pid}/pages").json()["items"][0]
        client.put(
            f"/api/pages/{page['id']}/annotations",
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
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 100], [890, 900]],
                        "content": "Maritime intelligence.",
                        "order_idx": 2,
                    },
                ]
            },
        )
        client.post(f"/api/projects/{pid}/datasets/build", json={"split_ratio": 0.5})
        return pid, page["id"]


class FakeClient:
    def __init__(self, url=None, model=None, timeout=0, max_retries=0):
        self.url = url or "http://fake"
        self.model = model or "fake"

    def ping(self):
        return True

    def layout(self, image):
        return [
            {"bbox": [11.0, 8.0, 989.0, 69.0], "label": "Title"},
            {"bbox": [11.0, 77.0, 989.0, 692.0], "label": "Text"},
        ]

    def recognize(self, image, label):
        return "HISTORIC SHIPPING INDEX" if label == "Title" else "Maritime intelligence."


def test_evaluate_project(tmp_path: Path, monkeypatch):
    with TestClient(app) as client:
        archive = tmp_path / "archive2"
        archive.mkdir(parents=True)
        Image.new("RGB", (900, 1300), (215, 215, 215)).save(archive / "p.png")
        Image.new("RGB", (900, 1300), (215, 215, 214)).save(archive / "q.png")
        pid = client.post("/api/projects", json={"name": "E2", "archive_dir": str(archive)}).json()[
            "id"
        ]
        client.post(f"/api/projects/{pid}/scan")
        pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
        for i, pg in enumerate(pages):
            client.put(
                f"/api/pages/{pg['id']}/annotations",
                json={
                    "items": [
                        {
                            "label": "Text",
                            "kind": "rect",
                            "points": [[10, 100], [890, 900]],
                            "content": f"Maritime intelligence {i}.",
                            "order_idx": 1,
                        },
                    ]
                },
            )
        client.post(f"/api/projects/{pid}/datasets/build", json={"split_ratio": 0.5})

    monkeypatch.setattr(infmod, "VllmClient", FakeClient)
    # Without approved pages there is no truth: annotations not approved yet (and the model's
    # drafts) do not count as the right answer.
    try:
        evmod.evaluate_project(pid, with_text=True)
        raise AssertionError("expected ValueError without approved pages")
    except ValueError as exc:
        assert "approvata" in str(exc)

    from app.db import connect

    with connect() as conn:
        conn.execute("UPDATE pages SET status='approved' WHERE project_id=?", (pid,))
    report = evmod.evaluate_project(pid, with_text=True)
    # No finished training: no page has been seen, all are measured.
    assert report["scope"] == "all_approved"
    assert report["pages_evaluated"] == 2
    agg = report["aggregates"]
    assert "layout" in agg and "text" in agg and "tables" in agg
    assert agg["text"]["n"] >= 1
    assert Path(report["eval_dir"]).exists() and (Path(report["eval_dir"]) / "report.json").exists()
    first_gt = report["pages"][0]["gt_items"][0]
    assert first_gt["bbox"] == [11, 77, 989, 692]
    assert first_gt["source_bbox"] == [10.0, 100.0, 890.0, 900.0]

    # After a finished training the measurement goes back to the val split alone.
    from app.services import trainer

    run = trainer.runs_dir(pid) / "run_1"
    run.mkdir(parents=True)
    (run / "run.json").write_text(json.dumps({"state": "finished"}), encoding="utf-8")
    report = evmod.evaluate_project(pid, with_text=False)
    assert report["scope"] == "val"
    assert report["pages_evaluated"] == report["val_pages"] < 2

    # project without annotations -> clear error
    try:
        evmod.evaluate_project(pid + 999, with_text=False)
        raise AssertionError("expected ValueError")
    except ValueError:
        pass


# --- resolution of the image sent to the model --------------------------------
def test_min_pixels_upscales_and_never_shrinks():
    """`min_pixels` is a MINIMUM, as in the official repo's `load_image`.

    The official pipeline sets it to 1003520 for the layout call: it serves to enlarge small
    images, not to reduce large ones. Confusing it with the training hyperparameters'
    `max_pixels 1003520` is an easy mistake and leads to reducing images that should have been
    left alone.
    """
    from app.services.inference import LAYOUT_MIN_PIXELS, _fit_pixels
    from PIL import Image

    small = Image.new("RGB", (400, 300))
    grown = _fit_pixels(small, min_pixels=LAYOUT_MIN_PIXELS)
    # Truncating the sides to int (as in the official `load_image`) can leave a fraction of a
    # percent below the threshold: we check that it grew up to the target, not that it exceeds
    # it to the pixel.
    assert grown.width * grown.height >= 0.99 * LAYOUT_MIN_PIXELS
    assert abs(grown.width / grown.height - 4 / 3) < 0.01

    big = Image.new("RGB", (2864, 3952))
    assert _fit_pixels(big, min_pixels=LAYOUT_MIN_PIXELS) is big


def test_layout_caps_oversized_archive_scans():
    """The layout imposes a cap the official code does not have.

    A Historic Shipping Index page is 11.3 MP and at that size the model returns two overlapping
    boxes; at 2 MP it returns Title, number, date and body. The cap holds only for the layout:
    on text and table crops reducing would lose the characters.
    """
    from app.services.inference import LAYOUT_MAX_PIXELS, _fit_pixels
    from PIL import Image

    scan = Image.new("RGB", (2864, 3952))
    capped = _fit_pixels(scan, max_pixels=LAYOUT_MAX_PIXELS)
    assert capped.width * capped.height <= LAYOUT_MAX_PIXELS
    assert abs(capped.width / capped.height - scan.width / scan.height) < 0.01


def test_end2end_applies_the_official_pixel_cap_and_keeps_table_otsl_content():
    """End2end respects the official cap, like every other call.

    `parsing/parse.py` passes `--max-pixels` (default 1003520) to `configure_runtime()`, which
    exports it as `MOCR2_MAX_PIXELS`: from there it holds for every `batch_inference`, end2end
    included. Our equivalent is `config.VLLM_MAX_PIXELS`, which each client can override.
    """
    from app.services.inference import (
        END2END_MAX_TOKENS,
        END2END_PROMPT,
        VllmClient,
    )
    from PIL import Image

    seen: dict = {}

    class FakeClient(VllmClient):
        def _chat(self, image, prompt, max_tokens=4096, min_pixels=None, **kwargs):
            seen.update(pixels=image.width * image.height, prompt=prompt, max_tokens=max_tokens)
            return (
                "[{'bbox':[10,20,900,980],'label':'Table',"
                "'content':'<fcel>Abidjan<fcel>Li<nl><fcel>Accra<fcel>Br'}]"
            )

    items = FakeClient(url="http://127.0.0.1:9/v1").end2end(Image.new("RGB", (2864, 3952)))
    assert seen["pixels"] <= 1_003_520
    assert seen["pixels"] > 0.98 * 1_003_520  # scaled to the cap, not beyond
    assert seen["prompt"] == END2END_PROMPT
    assert seen["max_tokens"] == END2END_MAX_TOKENS
    assert items[0]["label"] == "Table"
    assert items[0]["content"].startswith("<fcel>Abidjan")


def test_end2end_sends_the_image_asis_when_the_cap_is_removed():
    """Cap disabled (`TABULARIUM_VLLM_MAX_PIXELS=0`) = no rescaling of ours, like
    `core_runner.py` without `MOCR2_MAX_PIXELS`."""
    from app.services.inference import VllmClient
    from PIL import Image

    seen: dict = {}

    class FakeClient(VllmClient):
        def _chat(self, image, prompt, max_tokens=4096, min_pixels=None, **kwargs):
            seen.update(pixels=image.width * image.height)
            return "[{'bbox':[10,20,900,980],'label':'Table','content':'<fcel>A'}]"

    FakeClient(url="http://127.0.0.1:9/v1", max_pixels=None).end2end(Image.new("RGB", (2864, 3952)))
    assert seen["pixels"] == 2864 * 3952


def test_table_grid_repeats_the_header_on_every_band():
    """Every band after the first receives the header on top, and the row read again is
    discarded.

    The model anchors the structure of the columns to the header: measured on the same table,
    the band that contains it comes out with 8 columns and the following ones with 10, 15 and
    17. Stitching the header on top of every band brings them all back to 8 — but then the
    header row returns in every result and must be removed, otherwise it appears halfway down
    the table.
    """
    from app.services.inference import VllmClient
    from PIL import Image

    heights: list[int] = []

    class FakeClient(VllmClient):
        def _chat(self, image, prompt, max_tokens=4096, min_pixels=None, **kwargs):
            heights.append(image.height)
            return "<fcel>Vessel<fcel>Flg<nl><fcel>Abagur<fcel>Ru<nl>"

    client = FakeClient(url="http://127.0.0.1:9/v1")
    image = Image.new("RGB", (600, 400), "white")
    # Boundaries: row 0 is 40 px high (header), then three rows of 120.
    grid = client.table_grid(
        image,
        row_bounds=[0, 40, 160, 280, 400],
        rows_per_band=2,
        header_rows=1,
    )

    assert len(heights) == 2, heights
    # The second band is taller than its slice: it carries the stitched header.
    assert heights[1] > heights[0] - 40

    # First band: header + 1 row. Second: header discarded, 1 row.
    assert grid["rows"] == 3
    assert grid["cols"] == 2
    texts = [c["text"] for c in grid["cells"] if c["r"] == 0]
    assert texts == ["Vessel", "Flg"]


def test_table_grid_normalises_to_the_modal_column_count():
    """A badly parsed band must not inflate the whole grid.

    Normalising to the maximum observed, a single band that returns 17 columns turns a table of
    9 into one of 17 full of empty cells (observed on the corpus). The mode is robust to that
    case; the text that overflows ends up in the last cell instead of being thrown away.
    """
    from app.domain import otsl
    from app.services.inference import VllmClient
    from PIL import Image

    calls = {"n": 0}

    class FakeClient(VllmClient):
        def _chat(self, image, prompt, max_tokens=4096, min_pixels=None, **kwargs):
            calls["n"] += 1
            body = (
                "<fcel>a<fcel>b<fcel>c<fcel>d<fcel>e<nl>"
                if calls["n"] == 2
                else "<fcel>a<fcel>b<nl>"
            )
            return "<fcel>H1<fcel>H2<nl>" + body

    client = FakeClient(url="http://127.0.0.1:9/v1")
    grid = client.table_grid(
        Image.new("RGB", (600, 400), "white"),
        row_bounds=[0, 40, 160, 280, 400],
        rows_per_band=1,
    )

    assert calls["n"] == 4, calls
    assert grid["cols"] == 2, grid["cols"]
    # No text lost: the excess flowed into the last column.
    joined = " ".join(c["text"] for c in grid["cells"])
    for letter in ("c", "d", "e"):
        assert letter in joined, joined
    assert otsl.grid_to_otsl(grid)


def test_table_grid_without_row_bounds_falls_back_to_fixed_bands():
    """Without known row boundaries it is cut anyway, at regular intervals."""
    from app.services.inference import VllmClient
    from PIL import Image

    class FakeClient(VllmClient):
        def _chat(self, image, prompt, max_tokens=4096, min_pixels=None, **kwargs):
            return "<fcel>a<fcel>b<nl>"

    client = FakeClient(url="http://127.0.0.1:9/v1")
    grid = client.table_grid(Image.new("RGB", (800, 3000), "white"))
    assert grid["rows"] >= 2
    assert grid["cols"] == 2


def test_ping_uses_the_client_timeout():
    """The availability ping must not hang on the default timeout.

    The annotator queries the available engines when the page opens, with a timeout of a few
    seconds: if `ping` used a fixed one of twenty, the page would stay blocked whenever the
    inference server is off.
    """
    import requests
    from app.services.inference import VllmClient

    seen: dict = {}

    def fake_get(url, timeout=None, **kwargs):
        seen["timeout"] = timeout
        seen["allow_redirects"] = kwargs.get("allow_redirects")
        raise requests.exceptions.ConnectTimeout("spento")

    original = requests.get
    requests.get = fake_get
    try:
        assert VllmClient(url="http://127.0.0.1:9/v1", timeout=2).ping() is False
    finally:
        requests.get = original
    assert seen["timeout"] == 2


def test_layout_lands_on_the_official_one_megapixel_working_point():
    """The official `get_layout()` asks for `min_pixels=1003520` and the global cap is 1003520:
    minimum and maximum coincide, so the layout always sees 1 MP, starting from an 11 MP scan as
    well as from a thumbnail."""
    from app.services.inference import VllmClient
    from PIL import Image

    seen: list[int] = []

    class FakeClient(VllmClient):
        def _chat(self, image, prompt, max_tokens=4096, min_pixels=None, **kwargs):
            seen.append(image.width * image.height)
            return "[]"

    client = FakeClient(url="http://127.0.0.1:9/v1")
    client.layout(Image.new("RGB", (3000, 3800)))  # 11.4 MP
    client.layout(Image.new("RGB", (400, 500)))  # 0.2 MP
    assert all(abs(px - 1_003_520) / 1_003_520 < 0.02 for px in seen), seen


def test_client_takes_the_pixel_cap_from_the_runtime_configuration(monkeypatch):
    """The settings' "max pixels" field is the equivalent of `--max-pixels`/`MOCR2_MAX_PIXELS`:
    it must reach the client, not stay written in the database without effect."""
    from app.services import inference

    monkeypatch.setattr(
        inference,
        "get_inference_config",
        lambda: {
            "url": "http://127.0.0.1:9/v1",
            "model": "MonkeyOCRv2",
            "adapter_id": "monkeyocrv2-parsing",
            "max_pixels": 4_000_000,
        },
    )
    assert inference.get_vllm_client().max_pixels == 4_000_000


def test_default_pixel_preprocessing_is_model_specific(monkeypatch):
    """Use each model's documented image cap when no override is configured."""
    from app.services import inference
    from app.services.model_adapters import get_adapter

    monkeypatch.delenv("TABULARIUM_VLLM_MAX_PIXELS", raising=False)
    dots = inference.VllmClient(
        url="http://127.0.0.1:9/v1",
        adapter=get_adapter("dots-ocr"),
    )
    monkey = inference.VllmClient(
        url="http://127.0.0.1:9/v1",
        adapter=get_adapter("monkeyocrv2-parsing"),
    )
    assert dots.max_pixels == 11_289_600
    assert monkey.max_pixels == 1_003_520


def test_qwen_pixel_controls_are_loaded_from_per_model_settings(monkeypatch):
    from app.services import inference, model_settings
    from app.services.model_adapters import get_adapter

    monkeypatch.delenv("TABULARIUM_VLLM_MAX_PIXELS", raising=False)
    monkeypatch.setattr(
        model_settings,
        "get_settings",
        lambda _adapter_id: {
            "recommended": {"image": {"min_pixels": None, "max_pixels": None}},
            "overrides": {"image": {"min_pixels": 150_000, "max_pixels": 2_500_000}},
            "effective": {"image": {"min_pixels": 150_000, "max_pixels": 2_500_000}},
        },
    )
    qwen = inference.VllmClient(
        url="http://127.0.0.1:9/v1",
        adapter=get_adapter("qwen3-vl-8b"),
    )
    assert qwen.min_pixels == 150_000
    assert qwen.max_pixels == 2_500_000


def test_a_zero_pixel_cap_means_no_cap():
    """0 = "do not set `MOCR2_MAX_PIXELS`", not "rescale to zero pixels"."""
    from app.services.inference import VllmClient

    assert VllmClient(url="http://127.0.0.1:9/v1", max_pixels=0).max_pixels is None


def test_the_table_budget_never_exceeds_the_context_the_adapter_serves():
    """vLLM refuses with 400 a request whose `max_tokens` exceeds the context — it does not
    truncate it. Asking for 8192 output tokens from DeepSeek-OCR-2, served with `--max-model-len
    8192`, made the call fail."""
    from app.services.inference import TABLE_MAX_TOKENS, VllmClient
    from app.services.model_adapters import get_adapter, list_adapters
    from PIL import Image

    seen: dict = {}

    class FakeClient(VllmClient):
        def _chat(self, image, prompt, max_tokens=4096, min_pixels=None, **kwargs):
            seen["max_tokens"] = max_tokens
            return ""

    checked = 0
    for cap in list_adapters():
        client = FakeClient(url="http://127.0.0.1:9/v1", adapter=get_adapter(cap["adapter_id"]))
        try:
            client.recognize(Image.new("RGB", (400, 600)), "Table")
        except NotImplementedError:
            continue  # adapter without a table path (e.g. end2end only)
        checked += 1
        assert seen["max_tokens"] <= cap["max_model_len"] - 2048, cap["adapter_id"]
        assert seen["max_tokens"] <= TABLE_MAX_TOKENS
    assert checked, "no adapter with a table path: the test verifies nothing"


def test_an_adapter_that_declares_no_context_keeps_the_full_budget():
    from app.services.inference import TABLE_MAX_TOKENS, VllmClient
    from app.services.model_adapters import MonkeyOCRv2ParsingAdapter

    adapter = MonkeyOCRv2ParsingAdapter()
    client = VllmClient(url="http://127.0.0.1:9/v1", adapter=adapter)
    object.__setattr__(adapter.capabilities, "max_model_len", 0)
    try:
        assert client._output_budget(TABLE_MAX_TOKENS) == TABLE_MAX_TOKENS
    finally:
        object.__setattr__(adapter.capabilities, "max_model_len", 24576)


def test_model_drafts_on_an_approved_page_are_not_gold(tmp_path: Path):
    """A recognition launched again on an approved page adds unconfirmed drafts to it: they are
    not truth, neither for the evaluation nor for the dataset."""
    from app.db import connect
    from app.services import dataset_builder as builder

    with TestClient(app) as client:
        archive = tmp_path / "archive_gold"
        archive.mkdir(parents=True)
        Image.new("RGB", (900, 1300), (215, 215, 215)).save(archive / "p.png")
        pid = client.post("/api/projects", json={"name": "G", "archive_dir": str(archive)}).json()[
            "id"
        ]
        client.post(f"/api/projects/{pid}/scan")
        page_id = client.get(f"/api/projects/{pid}/pages").json()["items"][0]["id"]
        client.put(
            f"/api/pages/{page_id}/annotations",
            json={
                "items": [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 100], [890, 900]],
                        "content": "Approved by a person.",
                        "order_idx": 1,
                        "confirmed": True,
                    }
                ]
            },
        )

    with connect() as conn:
        conn.execute(
            "INSERT INTO blocks(page_id, label, kind, points, content, order_idx, prefill_source, confirmed) "
            "VALUES(?, 'Text', 'rect', '[[10,950],[890,1200]]', 'Model draft.', 2, 'model:x:end2end', 0)",
            (page_id,),
        )
        conn.execute("UPDATE pages SET status='approved' WHERE id=?", (page_id,))
    contents = [b["content"] for b in builder.collect_pages_with_blocks(pid)[page_id]["blocks"]]
    assert contents == ["Approved by a person."]

    # On a page still being worked on the draft stays: the report counts it as unverified
    # prefill.
    with connect() as conn:
        conn.execute("UPDATE pages SET status='annotated' WHERE id=?", (page_id,))
    contents = [b["content"] for b in builder.collect_pages_with_blocks(pid)[page_id]["blocks"]]
    assert contents == ["Approved by a person.", "Model draft."]


def test_evaluate_api_runs_in_background(tmp_path: Path, monkeypatch):
    """TEDS on large tables takes seconds per table: the request must not hold the
    HTTP connection for the whole evaluation. It starts a job; status returns the report."""
    import threading

    release = threading.Event()

    def slow_evaluate(project_id, **_kwargs):
        release.wait(5)
        return {"aggregates": {}, "pages": [], "project_id": project_id}

    monkeypatch.setattr(evmod, "evaluate_project", slow_evaluate)
    archive = tmp_path / "archive-bg"
    archive.mkdir(parents=True)
    Image.new("RGB", (900, 1300), (215, 215, 215)).save(archive / "p.png")
    with TestClient(app) as client:
        pid = client.post("/api/projects", json={"name": "BG", "archive_dir": str(archive)}).json()[
            "id"
        ]
        started = client.post(f"/api/projects/{pid}/evaluate", json={"with_text": False})
        assert started.status_code == 200, started.text
        assert started.json()["state"] == "running"
        assert client.get(f"/api/projects/{pid}/evaluate/status").json()["state"] == "running"
        # A second start while running does not launch a parallel evaluation.
        assert client.post(f"/api/projects/{pid}/evaluate", json={}).json()["started"] is False

        release.set()
        for _ in range(100):
            status = client.get(f"/api/projects/{pid}/evaluate/status").json()
            if status["state"] != "running":
                break
            time.sleep(0.05)
        assert status["state"] == "done"
        assert status["report"]["project_id"] == pid


def test_evaluate_api_reports_errors_through_status(tmp_path: Path, monkeypatch):
    def failing(*_args, **_kwargs):
        raise ValueError("nessuna pagina approvata")

    monkeypatch.setattr(evmod, "evaluate_project", failing)
    archive = tmp_path / "archive-err"
    archive.mkdir(parents=True)
    Image.new("RGB", (900, 1300), (215, 215, 215)).save(archive / "p.png")
    with TestClient(app) as client:
        pid = client.post(
            "/api/projects", json={"name": "ERR", "archive_dir": str(archive)}
        ).json()["id"]
        client.post(f"/api/projects/{pid}/evaluate", json={})
        for _ in range(100):
            status = client.get(f"/api/projects/{pid}/evaluate/status").json()
            if status["state"] != "running":
                break
            time.sleep(0.05)
        assert status == {"state": "error", "error": "nessuna pagina approvata", "report": None}


def test_evaluate_status_survives_backend_restart(tmp_path: Path, monkeypatch):
    """The status is on disk: after a restart the last report is still there, and a
    run that was in progress is reported as interrupted instead of running forever."""
    monkeypatch.setattr(
        evmod, "evaluate_project", lambda project_id, **_kw: {"pages": [], "project_id": project_id}
    )
    archive = tmp_path / "archive-restart"
    archive.mkdir(parents=True)
    Image.new("RGB", (900, 1300), (215, 215, 215)).save(archive / "p.png")
    with TestClient(app) as client:
        pid = client.post("/api/projects", json={"name": "RS", "archive_dir": str(archive)}).json()[
            "id"
        ]
        client.post(f"/api/projects/{pid}/evaluate", json={})
        for _ in range(100):
            if client.get(f"/api/projects/{pid}/evaluate/status").json()["state"] != "running":
                break
            time.sleep(0.05)

        evmod._JOBS.clear()  # what a restart does to the in-memory status
        status = client.get(f"/api/projects/{pid}/evaluate/status").json()
        assert status["state"] == "done" and status["report"]["project_id"] == pid

        evmod._save_state(pid, {"state": "running", "error": None, "report": None, "lang": "en"})
        status = client.get(f"/api/projects/{pid}/evaluate/status").json()
        assert status["state"] == "error"
        assert "interrupted" in status["error"]


def test_a_page_whose_image_is_missing_is_excluded_not_scored_as_empty(tmp_path, monkeypatch):
    """Scoring an unreadable page as "the model found nothing" lowered the totals
    with no warning and blamed the model for a moved file."""
    with TestClient(app) as client:
        archive = tmp_path / "archive3"
        archive.mkdir(parents=True)
        Image.new("RGB", (900, 1300), (215, 215, 215)).save(archive / "p.png")
        pid = client.post("/api/projects", json={"name": "E3", "archive_dir": str(archive)}).json()[
            "id"
        ]
        client.post(f"/api/projects/{pid}/scan")
        page = client.get(f"/api/projects/{pid}/pages").json()["items"][0]
        client.put(
            f"/api/pages/{page['id']}/annotations",
            json={
                "items": [
                    {
                        "label": "Text",
                        "kind": "rect",
                        "points": [[10, 100], [890, 900]],
                        "content": "x",
                        "order_idx": 1,
                    }
                ]
            },
        )
    from app.db import connect

    with connect() as conn:
        conn.execute("UPDATE pages SET status='approved' WHERE project_id=?", (pid,))
    monkeypatch.setattr(infmod, "VllmClient", FakeClient)
    monkeypatch.setattr(evmod.pagesvc, "load_source_image", lambda _page: None)
    report = evmod.evaluate_project(pid, with_text=True)
    assert report["pages_evaluated"] == 0
    assert any(str(page["id"]) in w and "p.png" in w for w in report["warnings"])


def test_baseline_without_any_page_still_returns_the_comparison(tmp_path, monkeypatch):
    pid, _page = _setup(tmp_path)

    def fake(_pid, *, server_url=None, **_k):
        mean = None if server_url == "http://127.0.0.1:9/v1" else 0.2
        return {
            "aggregates": {
                "layout": {"recall": 1.0, "precision": 1.0},
                "text": {"mean_cer": None},
                "order": {"mean_levenshtein_norm": mean},
            }
        }

    monkeypatch.setattr(evmod, "evaluate_project", fake)
    with TestClient(app) as client:
        r = client.post(
            f"/api/projects/{pid}/evaluate",
            json={
                "server_url": "http://127.0.0.1:8/v1",
                "baseline_server_url": "http://127.0.0.1:9/v1",
            },
        )
        assert r.status_code == 200, r.text
        for _ in range(100):
            status = client.get(f"/api/projects/{pid}/evaluate/status").json()
            if status["state"] != "running":
                break
            time.sleep(0.05)
    assert status["report"]["comparison"]["order_delta"] is None


def test_evaluate_rejects_endpoints_on_private_networks(tmp_path, monkeypatch):
    pid, _page = _setup(tmp_path)
    called: list = []
    monkeypatch.setattr(evmod, "evaluate_project", lambda *a, **k: called.append(k) or {})
    with TestClient(app) as client:
        for field in ("server_url", "baseline_server_url"):
            r = client.post(
                f"/api/projects/{pid}/evaluate",
                json={field: "https://169.254.169.254/latest/meta-data"},
            )
            assert r.status_code == 400, (field, r.text)
    assert called == [], "no request may leave before the endpoint is validated"


def test_an_evaluation_is_on_disk_before_it_is_announced_as_ended(monkeypatch):
    """Whoever sees it ended may restart the backend at once: the report must already be saved."""
    monkeypatch.setattr(evmod, "evaluate_with_baseline", lambda project_id, **_kw: {"pages": []})
    seen: list[tuple[str, str]] = []
    monkeypatch.setattr(
        evmod,
        "_save_state",
        lambda project_id, job: seen.append((job["state"], evmod._JOBS[project_id]["state"])),
    )
    try:
        evmod.start_evaluation(990001)
        for _ in range(200):
            if evmod._JOBS[990001]["state"] != "running":
                break
            time.sleep(0.01)
        assert evmod._JOBS[990001]["state"] == "done"
        assert seen == [("running", "running"), ("done", "running")]
    finally:
        evmod._JOBS.pop(990001, None)


def test_evaluate_cancel_mid_run_exits_cleanly(tmp_path: Path, monkeypatch):
    """Cancelling an active evaluation stops before the next page and settles to cancelled."""
    import threading

    from app.db import connect

    archive = tmp_path / "archive_cancel"
    archive.mkdir(parents=True)
    Image.new("RGB", (900, 1300), (215, 215, 215)).save(archive / "p1.png")
    Image.new("RGB", (900, 1300), (215, 215, 214)).save(archive / "p2.png")

    first_started = threading.Event()
    release_first = threading.Event()
    evaluated_pages: list[int] = []

    class SlowFakeClient(FakeClient):
        def layout(self, image):
            evaluated_pages.append(len(evaluated_pages) + 1)
            if len(evaluated_pages) == 1:
                first_started.set()
                release_first.wait(timeout=5)
            return super().layout(image)

    monkeypatch.setattr(infmod, "VllmClient", SlowFakeClient)

    with TestClient(app) as client:
        pid = client.post(
            "/api/projects", json={"name": "CancelEval", "archive_dir": str(archive)}
        ).json()["id"]
        client.post(f"/api/projects/{pid}/scan")
        pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
        for pg in pages:
            client.put(
                f"/api/pages/{pg['id']}/annotations",
                json={
                    "items": [
                        {
                            "label": "Text",
                            "kind": "rect",
                            "points": [[10, 100], [890, 900]],
                            "content": "Maritime intelligence.",
                            "order_idx": 1,
                        }
                    ]
                },
            )
        with connect() as conn:
            conn.execute("UPDATE pages SET status='approved' WHERE project_id=?", (pid,))

        start_res = client.post(
            f"/api/projects/{pid}/evaluate",
            json={"server_url": "http://127.0.0.1:8888/v1", "with_text": False},
        )
        assert start_res.status_code == 200
        assert first_started.wait(timeout=5), "worker did not start first page"

        cancel_res = client.post(f"/api/projects/{pid}/evaluate/cancel")
        assert cancel_res.status_code == 200
        cancel_body = cancel_res.json()
        assert cancel_body["state"] == "cancelling"
        assert "cancel_event" not in cancel_body

        release_first.set()
        status = {}
        for _ in range(100):
            status = client.get(f"/api/projects/{pid}/evaluate/status").json()
            if status["state"] not in {"running", "cancelling"}:
                break
            time.sleep(0.05)

    assert status["state"] == "cancelled"
    assert status.get("report") is None
    assert len(evaluated_pages) == 1, "second page must not run after cancel"


def test_evaluate_cancel_idempotent_when_idle(tmp_path: Path):
    pid, _page = _setup(tmp_path)
    evmod._JOBS.pop(pid, None)
    with TestClient(app) as client:
        res = client.post(f"/api/projects/{pid}/evaluate/cancel")
        assert res.status_code == 200
        assert res.json()["state"] == "idle"


def test_evaluate_orphaned_cancelling_reconciles_to_error(tmp_path: Path, monkeypatch):
    state_file = tmp_path / "eval_state.json"
    state_file.write_text(json.dumps({"state": "cancelling", "lang": "en"}), encoding="utf-8")
    monkeypatch.setattr(evmod, "_state_path", lambda _pid: state_file)
    evmod._JOBS.pop(990002, None)
    status = evmod.evaluation_status(990002)
    assert status["state"] == "error"
    assert status.get("error")


def test_evaluate_replays_persisted_manual_val_ids_and_falls_back(tmp_path: Path, monkeypatch):
    from app.db import connect
    from app.services import dataset_builder as builder

    archive = tmp_path / "archive"
    archive.mkdir(parents=True)
    for i in range(4):
        Image.new("RGB", (600, 400), (240, 240, 240 - i)).save(archive / f"p{i:02}.png")

    with TestClient(app) as client:
        pid = client.post(
            "/api/projects", json={"name": "EvalManual", "archive_dir": str(archive)}
        ).json()["id"]
        client.post(f"/api/projects/{pid}/scan")
        pages = client.get(f"/api/projects/{pid}/pages").json()["items"]
        page_ids = [p["id"] for p in pages]
        for idx, page_id in enumerate(page_ids):
            client.put(
                f"/api/pages/{page_id}/annotations",
                json={
                    "items": [
                        {
                            "label": "Text",
                            "kind": "rect",
                            "points": [[10, 10], [300, 150]],
                            "content": f"eval-page-{idx}",
                            "order_idx": 1,
                        }
                    ]
                },
            )
        with connect() as conn:
            conn.execute(
                f"UPDATE pages SET status='approved' WHERE id IN ({','.join('?' for _ in page_ids)})",
                page_ids,
            )

        # Build manual dataset holding out pages[1] and pages[3]
        manual_val = sorted([page_ids[1], page_ids[3]])
        res = client.post(
            f"/api/projects/{pid}/datasets/build",
            json={
                "split_mode": "manual",
                "approved_only": True,
                "validation_page_ids": manual_val,
            },
        )
        assert res.status_code == 200, res.text

    # Fake finished training so evaluate_project evaluates on scope="val"
    monkeypatch.setattr(evmod, "has_finished_training", lambda _pid: True)

    class _FakeClient:
        url = "http://127.0.0.1:9999/v1"
        model = "fake-model"

        def ping(self) -> bool:
            return True

        def layout(self, _img):
            return [{"bbox": [16, 25, 500, 375], "label": "Text"}]

        def recognize(self, _img, _label):
            return "eval-page-ok"

    monkeypatch.setattr(infmod, "get_vllm_client", lambda **_kw: _FakeClient())

    eval_report = evmod.evaluate_project(pid, with_text=False)
    evaluated_ids = sorted(p["page_id"] for p in eval_report["pages"])
    assert evaluated_ids == manual_val

    # Legacy report without train_ids/val_ids falls back to compute_split
    report_path = builder._project_dir(pid) / "dataset" / "report.json"
    legacy = json.loads(report_path.read_text(encoding="utf-8"))
    legacy["pages"].pop("train_ids", None)
    legacy["pages"].pop("val_ids", None)
    legacy["split"] = {"ratio": 0.5, "seed": 42, "strategy": "page"}
    report_path.write_text(json.dumps(legacy), encoding="utf-8")

    expected_train, expected_val = builder.compute_split(pid, 0.5, 42, "page", approved_only=True)
    assert expected_train and expected_val
    fallback_report = evmod.evaluate_project(pid, with_text=False)
    assert sorted(p["page_id"] for p in fallback_report["pages"]) == sorted(expected_val)
