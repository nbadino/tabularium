"""Tests for the VllmClient <-> model adapter link (multi-model phase 2)."""

from __future__ import annotations

import contextlib
import json

import pytest
from app.domain import otsl
from app.services import inference as infmod
from app.services import model_adapters
from PIL import Image


def test_default_client_keeps_monkeyocrv2_prompts():
    client = infmod.VllmClient(url="http://127.0.0.1:8888/v1")
    assert client.adapter.adapter_id == "monkeyocrv2-parsing"
    assert infmod._prompt_for(client.adapter, "layout", None, "fallback") == infmod.LAYOUT_PROMPT
    assert infmod._prompt_for(client.adapter, "table", "Table", "fallback") == infmod.TABLE_PROMPT


def test_qwen_mlx_guard_overrides_official_repetition_penalty():
    """On the MLX path the guard must win over the official recipe's `repetition_penalty` 1.0
    (before, `setdefault` made it a no-op) and add the windows; on vLLM it touches nothing."""
    adapter = model_adapters.get_adapter("qwen3-vl-8b")

    local = infmod.VllmClient(url="http://127.0.0.1:8889/v1", adapter=adapter)
    local._uses_local_mlx = lambda: True  # type: ignore[method-assign]
    sampling = local._sampling_for("layout")
    assert sampling["repetition_penalty"] == 1.1
    assert sampling["repetition_context_size"] == 128
    assert sampling["presence_context_size"] == 256
    assert sampling["presence_penalty"] == 1.5  # ufficiale, invariata
    assert sampling["temperature"] == 0.7

    remote = infmod.VllmClient(url="https://example.invalid/v1", adapter=adapter)
    remote_sampling = remote._sampling_for("layout")
    assert remote_sampling["repetition_penalty"] == 1.0
    assert "repetition_context_size" not in remote_sampling
    assert "presence_context_size" not in remote_sampling


def test_prompt_for_propagates_not_implemented_instead_of_falling_back():
    # An adapter that cannot do a task must fail explicitly, not silently receive a different
    # model's prompt (see `_prompt_for` in inference.py): sending MonkeyOCRv2's end2end prompt
    # to a model that does not understand it is a silent degradation, not a safe fallback.
    adapter = model_adapters.get_adapter("mineru2.5")
    try:
        infmod._prompt_for(adapter, "end2end", None, "FALLBACK-PROMPT")
        raise AssertionError("doveva sollevare NotImplementedError")
    except NotImplementedError:
        pass


def test_prompt_for_still_falls_back_on_explicit_none_from_same_adapter():
    # Different from NotImplementedError: here it is the SAME adapter that explicitly chooses
    # not to prompt for that label (it returns None), a deliberate default — that `or fallback`
    # branch stays.
    adapter = model_adapters.get_adapter("monkeyocrv2-parsing")
    resolved = infmod._prompt_for(adapter, "text", "Picture", "FALLBACK-PROMPT")
    assert resolved == "FALLBACK-PROMPT"


def test_prompt_for_uses_verified_dots_ocr_end2end_prompt():
    adapter = model_adapters.get_adapter("dots-ocr")
    resolved = infmod._prompt_for(adapter, "end2end", None, "FALLBACK-PROMPT")
    assert resolved == adapter.prompt_for("end2end")
    assert resolved != "FALLBACK-PROMPT"


def test_dots_ocr_end2end_uses_category_pixel_boxes_without_monkey_retry():
    adapter = model_adapters.get_adapter("dots-ocr")
    client = infmod.VllmClient(url="http://127.0.0.1:8888/v1", adapter=adapter)
    calls = []
    raw = json.dumps(
        [
            {
                "bbox": [10, 20, 150, 90],
                "category": "Title",
                "text": "Historic Shipping Index",
            }
        ]
    )
    client._chat = lambda image, prompt, **kwargs: calls.append(kwargs) or raw

    items = client.end2end(Image.new("RGB", (200, 100), "white"), total_timeout=5)

    assert len(calls) == 1
    # The server resized 200x100 to 196x112 (smart_resize, factor 28): the model's
    # pixels are in that space (dots.mocr `post_process_cells`).
    assert items == [
        {
            "bbox": pytest.approx(
                [10 / 196 * 1000, 20 / 112 * 1000, 150 / 196 * 1000, 90 / 112 * 1000]
            ),
            "label": "Title",
            "content": "Historic Shipping Index",
        }
    ]


def test_dots_ocr_settings_override_vendor_sampling_and_image_limit(tmp_path, monkeypatch):
    from app import config
    from app.db import init_db
    from app.services import model_settings

    monkeypatch.setattr(config, "DB_PATH", tmp_path / "dots-settings.db")
    init_db()
    model_settings.save_settings(
        "dots-ocr",
        {
            "generation": {"temperature": 0.4, "max_tokens": 4096},
            "image": {"max_pixels": 2_000_000},
        },
    )
    client = infmod.VllmClient(
        url="http://127.0.0.1:8888/v1",
        adapter=model_adapters.get_adapter("dots-ocr"),
    )

    assert client.max_pixels == 2_000_000
    assert client._sampling_for("end2end") == {
        "temperature": 0.4,
        "top_p": 1.0,
        "max_tokens": 4096,
    }


def test_teleocr_native_gateway_posts_binary_image_with_requests_data(monkeypatch):
    adapter = model_adapters.get_adapter("teleocr")
    client = infmod.VllmClient(
        url="http://127.0.0.1:18888/v1",
        adapter=adapter,
        native_url="http://127.0.0.1:18889",
        provider="vast",
    )
    captured = {}

    class Response:
        def raise_for_status(self):
            pass

        def json(self):
            return {"blocks": [{"type": "text", "bbox": [0.1, 0.2, 0.9, 0.8], "content": "native"}]}

    def post(url, **kwargs):
        captured.update({"url": url, **kwargs})
        return Response()

    monkeypatch.setattr(infmod.requests, "post", post)
    blocks = client.teleocr_native_page(Image.new("RGB", (32, 24), "white"))
    assert captured["url"] == "http://127.0.0.1:18889/parse"
    assert captured["data"].startswith(b"\x89PNG\r\n\x1a\n")
    assert "content" not in captured
    assert blocks == [{"bbox": [100, 200, 900, 800], "label": "Text", "content": "native"}]


def test_mineru_ngram_override_reaches_vllm_xargs(tmp_path, monkeypatch):
    from app import config
    from app.db import init_db
    from app.services import model_settings

    monkeypatch.setattr(config, "DB_PATH", tmp_path / "mineru-settings.db")
    init_db()
    model_settings.save_settings("mineru2.5", {"generation": {"no_repeat_ngram_size": 72}})
    captured = {}

    class Response:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def raise_for_status(self):
            return None

        def iter_lines(self, decode_unicode=True):
            del decode_unicode
            yield "data: " + json.dumps({"choices": [{"delta": {"content": "ok"}}]})
            yield "data: [DONE]"

    def post(_url, **kwargs):
        captured.update(kwargs["json"])
        return Response()

    monkeypatch.setattr(infmod.requests, "post", post)
    client = infmod.VllmClient(
        url="http://127.0.0.1:8888/v1",
        adapter=model_adapters.get_adapter("mineru2.5"),
    )
    result = client._chat(
        Image.new("RGB", (12, 12), "white"),
        "\nText Recognition:",
        sampling=client._sampling_for("text"),
        task="text",
    )
    assert result == "ok"
    assert captured["vllm_xargs"]["no_repeat_ngram_size"] == 72
    assert "extra_args" not in captured


def test_paddle_direct_path_sends_the_official_greedy_temperature(monkeypatch, tmp_path):
    from app import config
    from app.db import init_db

    monkeypatch.setattr(config, "DB_PATH", tmp_path / "native-sampling.db")
    init_db()
    captured = {}

    class Response:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def raise_for_status(self):
            return None

        def iter_lines(self, decode_unicode=True):
            del decode_unicode
            yield "data: " + json.dumps({"choices": [{"delta": {"content": "ok"}}]})
            yield "data: [DONE]"

    def post(_url, **kwargs):
        captured.update(kwargs["json"])
        return Response()

    monkeypatch.setattr(infmod.requests, "post", post)
    adapter = model_adapters.get_adapter("paddleocr-vl")
    client = infmod.VllmClient(url="http://127.0.0.1:8888/v1", adapter=adapter)
    assert (
        client._chat(
            Image.new("RGB", (12, 12), "white"),
            adapter.prompt_for("text"),
            sampling=client._sampling_for("text"),
            task="text",
        )
        == "ok"
    )
    # PaddleX vllm-server client: temperature 0. Without it vLLM samples at 1.0.
    assert captured["temperature"] == 0.0


def test_trace_reports_effective_adapter_max_tokens(monkeypatch):
    captured = {}

    class Response:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def raise_for_status(self):
            return None

        def json(self):
            return {"choices": [{"finish_reason": "stop", "message": {"content": "ok"}}]}

        def iter_lines(self, decode_unicode=True):
            del decode_unicode
            yield "data: " + json.dumps({"choices": [{"delta": {"content": "ok"}}]})
            yield "data: [DONE]"

    def post(_url, **kwargs):
        captured.update(kwargs["json"])
        return Response()

    monkeypatch.setattr(infmod.requests, "post", post)
    adapter = model_adapters.get_adapter("dots-ocr")
    client = infmod.VllmClient(url="http://127.0.0.1:8888/v1", adapter=adapter)

    assert (
        client._chat(
            Image.new("RGB", (12, 12), "white"),
            adapter.prompt_for("end2end"),
            max_tokens=20480,
            sampling=client._sampling_for("end2end"),
            task="end2end",
        )
        == "ok"
    )
    assert captured["max_tokens"] == 32768
    assert client.last_trace["max_tokens"] == 32768
    assert captured["stream"] is False
    assert captured["messages"][0]["content"][1]["text"].startswith("<|img|><|imgpad|><|endofimg|>")
    assert client.last_trace["ttft_s"] is None
    assert client.last_trace["tokens_per_s"] is None


def test_dots_serve_uses_required_chat_template_content_format():
    # Verified on the official README: the flag is mandatory and does not interfere with sending
    # multimodal content in OpenAI style (image_url + text) — it only controls how vLLM
    # serialises the text for the chat template, not the extraction of the image data (see the
    # docstring of DotsOcrAdapter).
    command = model_adapters.get_adapter("dots-ocr").serve_command("/weights/dots", 8888)
    assert command is not None
    assert "--chat-template-content-format" in command
    assert command[command.index("--chat-template-content-format") + 1] == "string"


def test_paddle_vl_exposes_gpu_recognition_with_explicit_layout_fallback():
    adapter = model_adapters.get_adapter("paddleocr-vl")
    modes = model_adapters.supported_prefill_modes(adapter)
    assert modes == {
        "supports_two_stage": False,
        "supports_end2end": False,
        "supports_native": True,
    }
    assert adapter.prompt_for("table") == "Table Recognition:"
    assert getattr(adapter, "page_layout_fallback") == "official-pipeline"
    assert adapter.capabilities.table_format == "html"


def test_qwen_native_page_uses_official_qwenvl_html_prompt_and_parser():
    adapter = model_adapters.get_adapter("qwen3-vl-8b")
    client = infmod.VllmClient(url="http://127.0.0.1:8888/v1", adapter=adapter)
    calls = []
    client._chat = lambda image, prompt, **kwargs: (
        calls.append((prompt, kwargs))
        or ('<p data-bbox="10 20 300 80">Historic Shipping Index</p>')
    )

    items = client.qwen_native_page(Image.new("RGB", (400, 200), "white"))

    assert calls[0][0] == "qwenvl html"
    assert calls[0][1]["task"] == "layout"
    assert calls[0][1]["max_tokens"] == 16384
    assert items == [
        {
            "bbox": [10, 20, 300, 80],
            "label": "Text",
            "content": "Historic Shipping Index",
        }
    ]


def test_qwen_native_page_reports_html_without_layout_coordinates():
    adapter = model_adapters.get_adapter("qwen3-vl-8b")
    client = infmod.VllmClient(url="http://127.0.0.1:8888/v1", adapter=adapter)
    client._chat = lambda image, prompt, **kwargs: (
        "<html><body><p>```html</p><table><tr><td>Ship</td></tr></table></body></html>"
    )

    with pytest.raises(RuntimeError, match="without layout coordinates"):
        client.qwen_native_page(Image.new("RGB", (400, 200), "white"))


def test_glm_native_gateway_forwards_official_page_and_sampling(monkeypatch):

    adapter = model_adapters.get_adapter("glm-ocr")
    client = infmod.VllmClient(
        url="http://127.0.0.1:8888/v1",
        adapter=adapter,
        native_url="http://127.0.0.1:18890",
        provider="vast",
    )
    captured = {}

    class Response:
        def raise_for_status(self):
            pass

        def json(self):
            return {
                "json_result": [
                    [
                        {
                            "label": "table",
                            "content": "record",
                            "bbox_2d": [0, 0, 1000, 1000],
                        }
                    ]
                ]
            }

    def post(url, **kwargs):
        captured.update({"url": url, **kwargs})
        return Response()

    monkeypatch.setattr(infmod.requests, "post", post)
    blocks = client.glmocr_native_page(Image.new("RGB", (32, 24), "white"))
    assert captured["url"] == "http://127.0.0.1:18890/parse"
    assert captured["headers"]["x-glmocr-generation"] == json.dumps(
        model_adapters.get_adapter("glm-ocr").recommended_generation, separators=(",", ":")
    )
    assert captured["headers"]["x-glmocr-max-pixels"] == "71372800"
    assert blocks == [{"bbox": [0, 0, 1000, 1000], "label": "Table", "content": "record"}]


def test_mineru_native_gateway_forwards_official_page_and_sampling(monkeypatch):
    from app.services import model_settings

    adapter = model_adapters.get_adapter("mineru2.5")
    client = infmod.VllmClient(
        url="http://127.0.0.1:8888/v1",
        adapter=adapter,
        native_url="http://127.0.0.1:18891",
        provider="vast",
    )
    captured = {}

    class Response:
        def raise_for_status(self):
            pass

        def json(self):
            return {
                "blocks": [
                    {
                        "type": "table",
                        "content": "<table><tr><td>record</td></tr></table>",
                        "bbox": [0.0, 0.0, 1.0, 1.0],
                    }
                ]
            }

    def post(url, **kwargs):
        captured.update({"url": url, **kwargs})
        return Response()

    monkeypatch.setattr(infmod.requests, "post", post)
    blocks = client.mineru_native_page(Image.new("RGB", (32, 24), "white"))
    assert captured["url"] == "http://127.0.0.1:18891/parse"
    assert captured["timeout"] == 600
    assert "Content-Type" not in captured["headers"]
    assert "x-mineru-max-pixels" not in captured["headers"]
    expected_gen = model_settings.get_settings("mineru2.5")["effective"].get("generation", {})
    if expected_gen:
        assert captured["headers"]["x-mineru-generation"] == json.dumps(
            expected_gen, separators=(",", ":")
        )
    assert blocks == [
        {
            "bbox": [0, 0, 1000, 1000],
            "label": "Table",
            "content": "<table><tr><td>record</td></tr></table>",
        }
    ]


@pytest.mark.parametrize(
    ("adapter_id", "method_name", "vendor_label"),
    [
        ("glm-ocr", "glmocr_native_page", "GLM-OCR"),
        ("mineru2.5", "mineru_native_page", "MinerU"),
    ],
)
def test_native_gateway_wraps_request_and_non_json_errors(
    monkeypatch, adapter_id, method_name, vendor_label
):
    adapter = model_adapters.get_adapter(adapter_id)
    client = infmod.VllmClient(
        url="http://127.0.0.1:8888/v1",
        adapter=adapter,
        native_url="http://127.0.0.1:18890",
        provider="vast",
    )
    page = Image.new("RGB", (32, 24), "white")

    def failing_post(url, **kwargs):
        raise infmod.requests.ConnectionError("connection refused")

    monkeypatch.setattr(infmod.requests, "post", failing_post)
    with pytest.raises(
        RuntimeError, match=f"official {vendor_label} pipeline not available: connection refused"
    ):
        getattr(client, method_name)(page)

    class BadJsonResponse:
        def raise_for_status(self):
            pass

        def json(self):
            raise ValueError("Expecting value")

    monkeypatch.setattr(infmod.requests, "post", lambda url, **kwargs: BadJsonResponse())
    with pytest.raises(
        RuntimeError, match=f"non-JSON response from the official {vendor_label} pipeline"
    ):
        getattr(client, method_name)(page)


def test_glm_native_gateway_applies_and_restores_vendor_sdk_settings():
    import importlib.util
    from pathlib import Path
    from types import SimpleNamespace

    gateway_path = Path(__file__).resolve().parents[2] / "scripts/cloud/glmocr_native_gateway.py"
    spec = importlib.util.spec_from_file_location("glmocr_native_gateway_test", gateway_path)
    assert spec is not None and spec.loader is not None
    gateway = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(gateway)
    page_loader = SimpleNamespace(
        max_tokens=8192,
        temperature=0.0,
        top_p=0.00001,
        top_k=1,
        repetition_penalty=1.1,
        max_pixels=1_003_520,
    )
    seen = {}

    class Parser:
        config_model = SimpleNamespace(pipeline=SimpleNamespace(page_loader=page_loader))

        def parse(self, body, *, save_layout_visualization):
            seen.update(
                {
                    "body": body,
                    "settings": {
                        key: getattr(page_loader, key)
                        for key in (
                            "max_tokens",
                            "temperature",
                            "top_p",
                            "top_k",
                            "repetition_penalty",
                            "max_pixels",
                        )
                    },
                    "save_layout_visualization": save_layout_visualization,
                }
            )
            return SimpleNamespace(
                json_result=[
                    [{"label": "text"}],
                ],
                markdown_result="text",
            )

    gateway._parser = Parser()
    result = gateway._parse(b"page", {"max_tokens": 4096, "temperature": 0.2}, 2_000_000)

    assert seen == {
        "body": b"page",
        "settings": {
            "max_tokens": 4096,
            "temperature": 0.2,
            "top_p": 0.00001,
            "top_k": 1,
            "repetition_penalty": 1.1,
            "max_pixels": 2_000_000,
        },
        "save_layout_visualization": False,
    }
    assert result == {"json_result": [[{"label": "text"}]], "markdown_result": "text"}
    assert page_loader.max_tokens == 8192 and page_loader.temperature == 0.0
    assert page_loader.max_pixels == 1_003_520


def test_glm_native_gateway_configures_the_official_selfhosted_sdk(monkeypatch):
    import asyncio
    import importlib.util
    import sys
    from pathlib import Path
    from types import SimpleNamespace

    gateway_path = Path(__file__).resolve().parents[2] / "scripts/cloud/glmocr_native_gateway.py"
    spec = importlib.util.spec_from_file_location("glmocr_native_gateway_start_test", gateway_path)
    assert spec is not None and spec.loader is not None
    gateway = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(gateway)
    captured = {}
    client = SimpleNamespace(process=lambda _request: ({"error": "image too large"}, 400))

    def out_of_memory(_images):
        raise RuntimeError("CUDA out of memory")

    detector = SimpleNamespace(process=out_of_memory)

    class Parser:
        config_model = SimpleNamespace(
            pipeline=SimpleNamespace(page_loader=SimpleNamespace(max_pixels=1))
        )
        _pipeline = SimpleNamespace(ocr_client=client, layout_detector=detector)

        def parse(self, body, **_kwargs):
            if body == b"layout":
                with contextlib.suppress(RuntimeError):  # as the SDK does
                    detector.process([])
            else:
                client.process({})
            return SimpleNamespace(json_result=[[]], markdown_result="")

    parser = Parser()
    monkeypatch.setitem(
        sys.modules,
        "glmocr",
        SimpleNamespace(GlmOcr=lambda **kwargs: captured.update(kwargs) or parser),
    )
    monkeypatch.setenv("TABULARIUM_SERVER_API_KEY", "test-key")
    monkeypatch.setenv("TABULARIUM_GLMOCR_VLLM_PORT", "8123")

    asyncio.run(gateway._startup())

    assert captured == {
        "mode": "selfhosted",
        "ocr_api_host": "127.0.0.1",
        "ocr_api_port": 8123,
        "layout_device": None,
        # `api_key=` would reach the vendor's cloud settings and leave vLLM answering 401.
        "_dotted": {
            "pipeline.ocr_api.api_key": "test-key",
            "pipeline.ocr_api.connect_timeout": 1800,
        },
    }
    assert gateway._parser is parser
    # The SDK returns an empty page here: the reader must learn that it was not read.
    with pytest.raises(RuntimeError, match="1 parts of the page not read: image too large"):
        gateway._parse(b"page", {}, None)
    with pytest.raises(RuntimeError, match="not read: page layout: CUDA out of memory"):
        gateway._parse(b"layout", {}, None)


def test_mineru_keeps_official_layout_and_full_table_context():
    adapter = model_adapters.get_adapter("mineru2.5")
    assert adapter.official_layout_size == (1036, 1036)
    assert adapter.table_recognition_strategy == "full_crop"


def test_tolerant_items_accepts_category_and_label():
    # Literal path (ast.literal_eval on the whole response): it does not filter by key, any dict
    # passes.
    literal = "[{'bbox': [1, 2, 3, 4], 'category': 'Table', 'text': 'ciao'}]"
    items = infmod._tolerant_items(literal)
    assert items == [{"bbox": [1, 2, 3, 4], "category": "Table", "text": "ciao"}]

    # Block recovery path (used when the whole response is not a valid list): it requires "bbox"
    # plus "label" OR "category".
    truncated = (
        "testo introduttivo {'bbox': [1, 2, 3, 4], 'category': 'Table', 'text': 'ciao'} coda"
    )
    items = infmod._tolerant_items(truncated)
    assert len(items) == 1
    assert items[0]["category"] == "Table"


def test_client_table_text_to_grid_dispatches_on_table_format(monkeypatch):
    otsl_client = infmod.VllmClient(url="http://127.0.0.1:8888/v1")
    assert otsl_client.adapter.capabilities.table_format == "otsl"

    html_client = infmod.VllmClient(
        url="http://127.0.0.1:8888/v1", adapter=model_adapters.get_adapter("dots-ocr")
    )
    assert html_client.adapter.capabilities.table_format == "html"

    calls: list[str] = []
    original = otsl.html_to_otsl

    def spy(source: str) -> str:
        calls.append(source)
        return original(source)

    monkeypatch.setattr(otsl, "html_to_otsl", spy)
    html_client._table_text_to_grid("<table><tr><td>a</td><td>b</td></tr></table>")
    assert calls, "html_to_otsl had to be called for a table_format='html' adapter"


def test_html_adapter_keeps_native_otsl_from_paddle():
    client = infmod.VllmClient(
        url="http://127.0.0.1:8888/v1", adapter=model_adapters.get_adapter("paddleocr-vl")
    )
    grid = client._table_text_to_grid("<fcel>VESSEL<lcel><fcel>Fig<nl><fcel>A.E.S.<fcel>Da")
    assert grid["rows"] == 2
    assert grid["cols"] == 3
    assert grid["cells"][0]["text"] == "VESSEL"


def test_modal_streaming_drains_after_complete_list(monkeypatch):
    consumed: list[str] = []

    class Response:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def raise_for_status(self):
            return None

        def iter_lines(self, decode_unicode=True):
            del decode_unicode
            events = [
                {"choices": [{"delta": {"content": "[{'bbox': [1, 2, 3, 4], 'label': 'Text'}]"}}]},
                {"choices": [{"delta": {"content": " trailing output that must be drained"}}]},
            ]
            for event in events:
                consumed.append("event")
                yield "data: " + json.dumps(event)
            consumed.append("done")
            yield "data: [DONE]"

    monkeypatch.setattr(infmod.requests, "post", lambda *args, **kwargs: Response())
    client = infmod.VllmClient(url="https://workspace--app.modal.run/v1")
    raw = client._chat(
        Image.new("RGB", (16, 16), "white"),
        "prompt",
        stop_when_complete_list=True,
    )

    assert raw == "[{'bbox': [1, 2, 3, 4], 'label': 'Text'}]"
    assert consumed == ["event", "event", "done"]


def test_chat_forwards_each_accepted_delta_to_live_output(monkeypatch):
    class Response:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def raise_for_status(self):
            return None

        def iter_lines(self, decode_unicode=True):
            del decode_unicode
            for text in ("hello", " world"):
                yield "data: " + json.dumps({"choices": [{"delta": {"content": text}}]})
            yield "data: [DONE]"

    monkeypatch.setattr(infmod.requests, "post", lambda *args, **kwargs: Response())
    output: list[str] = []
    client = infmod.VllmClient(url="http://127.0.0.1:8888/v1")
    assert (
        client._chat(Image.new("RGB", (16, 16), "white"), "prompt", on_delta=output.append)
        == "hello world"
    )
    assert output == ["hello", " world"]


def test_unlimited2_end2end_accepts_the_block_protocol_until_server_finish(monkeypatch):
    class Response:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def raise_for_status(self):
            return None

        def iter_lines(self, decode_unicode=True):
            del decode_unicode
            yield "data: " + json.dumps(
                {
                    "choices": [
                        {"delta": {"content": "<PAGE><BLOCK>text[1,2,300,400]<FORK>Hello"}}
                    ],
                }
            )
            yield "data: [DONE]"

    requests_seen: list[dict] = []

    def post(*_args, **kwargs):
        requests_seen.append(kwargs["json"])
        return Response()

    monkeypatch.setattr(infmod.requests, "post", post)
    client = infmod.VllmClient(
        url="https://workspace--unlimited.modal.run/v1",
        adapter=model_adapters.get_adapter("unlimited-ocr-2"),
    )
    items = client.end2end(Image.new("RGB", (16, 16), "white"), total_timeout=5)

    assert items[0]["content"] == "Hello"
    assert requests_seen[0]["skip_special_tokens"] is False
    assert requests_seen[0]["images_config"] == {"crop_mode": True}
    assert requests_seen[0]["max_tokens"] == 8000
    assert requests_seen[0]["messages"][0]["content"][0]["type"] == "image_url"
    assert requests_seen[0]["messages"][0]["content"][1]["type"] == "text"


def test_deepseek_end2end_uses_official_grounded_prompt_and_vllm_sampling(monkeypatch, tmp_path):
    from app import config
    from app.db import init_db

    monkeypatch.setattr(config, "DB_PATH", tmp_path / "deepseek-inference.db")
    init_db()

    class Response:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def raise_for_status(self):
            return None

        def iter_lines(self, decode_unicode=True):
            del decode_unicode
            text = "<|ref|>title<|/ref|><|det|>[[330, 198, 558, 230]]<|/det|>\n# Register"
            yield "data: " + json.dumps({"choices": [{"delta": {"content": text}}]})
            yield "data: [DONE]"

    requests_seen = []

    def post(*_args, **kwargs):
        requests_seen.append(kwargs["json"])
        return Response()

    monkeypatch.setattr(infmod.requests, "post", post)

    client = infmod.VllmClient(
        url="http://127.0.0.1:8888/v1", adapter=model_adapters.get_adapter("deepseek-ocr")
    )
    items = client.end2end(Image.new("RGB", (16, 16), "white"), total_timeout=5)
    payload = requests_seen[0]
    # Vendor grid is 0-999 (`x / 999 * W`), rescaled to the pipeline's 0-1000.
    assert items == [
        {
            "bbox": pytest.approx([v * 1000 / 999 for v in (330, 198, 558, 230)]),
            "label": "Title",
            "content": "# Register",
        }
    ]
    assert payload["temperature"] == 0.0
    assert payload["skip_special_tokens"] is False
    assert payload["vllm_xargs"] == {
        "ngram_size": 30,
        "window_size": 90,
        "whitelist_token_ids": [128821, 128822],
    }
    # Official 8192, clamped to the 8192-token context minus room for the image.
    assert payload["max_tokens"] == 6144
    assert (
        payload["messages"][0]["content"][1]["text"]
        == "<|grounding|>Convert the document to markdown."
    )


def test_streaming_complete_list_drains_until_done_for_non_modal(monkeypatch):
    consumed: list[str] = []

    class Response:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def raise_for_status(self):
            return None

        def iter_lines(self, decode_unicode=True):
            del decode_unicode
            events = [
                {"choices": [{"delta": {"content": "[{'bbox': [1, 2, 3, 4], 'label': 'Text'}]"}}]},
                {"choices": [{"delta": {"content": " trailing output that must be drained"}}]},
            ]
            for event in events:
                consumed.append("event")
                yield "data: " + json.dumps(event)
            consumed.append("done")
            yield "data: [DONE]"

    monkeypatch.setattr(infmod.requests, "post", lambda *args, **kwargs: Response())
    client = infmod.VllmClient(url="http://127.0.0.1:8888/v1")
    raw = client._chat(
        Image.new("RGB", (16, 16), "white"),
        "prompt",
        stop_when_complete_list=True,
    )

    assert raw == "[{'bbox': [1, 2, 3, 4], 'label': 'Text'}]"
    assert consumed == ["event", "event", "done"]


def test_chat_errors_name_the_real_cause(monkeypatch):
    """ "Unreachable" only for network faults: a 400 comes from a server that answered."""
    import pytest
    import requests
    from app.services.inference import VllmClient

    client = VllmClient(url="http://127.0.0.1:9/v1", max_retries=0)

    def refuse(*args, **kwargs):
        raise requests.exceptions.ConnectionError("refused")

    monkeypatch.setattr(requests, "post", refuse)
    with pytest.raises(RuntimeError, match="non raggiungibile"):
        client._chat(Image.new("RGB", (10, 10)), "x")

    def bad_request(*args, **kwargs):
        raise requests.exceptions.HTTPError("400 Client Error: max_tokens too large")

    monkeypatch.setattr(requests, "post", bad_request)
    with pytest.raises(RuntimeError) as info:
        client._chat(Image.new("RGB", (10, 10)), "x")
    assert "non raggiungibile" not in str(info.value)
    assert "max_tokens too large" in str(info.value)


def test_teleocr_ping_uses_native_sidecar_on_vast(monkeypatch):
    adapter = model_adapters.get_adapter("teleocr")
    client = infmod.VllmClient(
        url="http://127.0.0.1:18888/v1",
        adapter=adapter,
        native_url="http://127.0.0.1:18889",
        provider="vast",
    )
    called: list[str] = []

    monkeypatch.setattr(
        infmod,
        "safe_request",
        lambda *_a, **_kw: pytest.fail("TeleOCR on Vast has no /v1/models"),
    )
    monkeypatch.setattr(
        client,
        "_test_native_sidecar",
        lambda timeout=10.0: called.append(f"native:{timeout}") or {"ok": True},
    )

    assert client.ping(timeout=7.5) is True
    assert called == ["native:7.5"]


def test_save_inference_config_normalizes_provider_for_legacy_active_profile(tmp_path, monkeypatch):
    from app import config
    from app.adapters import compute_profiles as profilestore
    from app.adapters import inference_config as configstore
    from app.db import init_db

    monkeypatch.setattr(config, "DB_PATH", tmp_path / "legacy-profile.db")
    init_db()
    pid = profilestore.insert(
        {
            "name": "legacy-active",
            "provider": "local",
            "purpose": "inference",
            "model_adapter_id": "monkeyocrv2-parsing",
            "served_model_name": "MonkeyOCRv2",
            "endpoint": "http://127.0.0.1:8888/v1",
            "runtime_recipe_id": "default",
            "generation_profile_id": "default",
            "image_profile_id": "default",
        }
    )
    profilestore.activate_only(pid)

    infmod.save_inference_config(
        {"url": "https://opencode.ai/v1", "model": "gemini-carbon", "provider": "opencode"}
    )
    active = configstore.active_profile()
    assert active is not None
    assert active["provider"] == "custom"
