"""Official preprocessor of MonkeyOCRv2-Parsing.

The official repo's `parsing/core_runner.py` never sends the raw page to the VLM: it builds a
`Preprocessor(model_path)` and passes every page through `preprocess_images()` before layout and
recognition. It is the stage the official CLI disables with `--skip-preprocess`, documented as
*"this may lead to worse accuracy but faster speed"*: two networks (U2NET for the page mask + a
grid rectifier with `grid_sample`) whose weights already come in the checkpoint,
`preprocessor1.pth` and `preprocessor2.pth`.

Why it is a *page transformation engine* and not a hidden stage before inference: the
preprocessor changes the geometry of the image, and the bboxes the model returns (normalised
0–1000) hold on the image it received. Applying it in secret inside `inference.py` would land
the blocks on pixels different from those shown on the canvas. Going through the page master
instead (see `pages.maybe_auto_deskew`), the existing contract holds — "prefill, crops and
export see the same pixels as the canvas" — and it is exactly what the official pipeline does:
it saves the preprocessed pages and from there on works only on those.

Execution: in a subprocess in the vLLM runtime (`data/vllm-runtime`), the same environment that
runs `parsing/serve.py`. It is the only one already aligned with the official
`parsing/requirements.txt` (it needs `timm`, which the backend's environment does not have) and
it avoids installing torch/timm next to the application.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import threading
from dataclasses import dataclass
from pathlib import Path

from PIL import Image

from .. import config
from . import local_runtime, vendor_repos

# The preprocessor runs on CPU by default: when the model is in service, vLLM holds 90% of the
# VRAM (see `scripts/serve_model.sh`) and there would be no room. The two networks work on a
# fixed 512x512 input, so the cost on CPU is contained and independent of the scan's resolution.
DEVICE = os.environ.get("TABULARIUM_MONKEY_PREPROCESS_DEVICE", "cpu").strip() or "cpu"

ADAPTER_ID = "monkeyocrv2-parsing"


def _parse_concurrency(raw: str | None) -> int:
    if raw is None or not raw.strip():
        return 1
    try:
        value = int(raw.strip())
    except ValueError:
        return 1
    return max(1, value)


MAX_CONCURRENCY = _parse_concurrency(os.environ.get("TABULARIUM_MONKEY_PREPROCESS_CONCURRENCY"))
_preprocess_semaphore = threading.BoundedSemaphore(MAX_CONCURRENCY)
_state_lock = threading.Lock()
_last_error: str | None = None


@dataclass(frozen=True)
class PreprocessResult:
    image: Image.Image | None
    error: str | None = None


_SCRIPT = """
import sys
sys.path.insert(0, sys.argv[1])
from PIL import Image
from modeling.modeling_preprocessor import Preprocessor

pre = Preprocessor(sys.argv[2], device=sys.argv[3], batch_size=1)
out = pre.preprocess_image(Image.open(sys.argv[4]))
out.convert("RGB").save(sys.argv[5], format="PNG", compress_level=4)
print("__PREPROCESS_DONE__")
"""


def _record_result(result: PreprocessResult) -> PreprocessResult:
    global _last_error
    with _state_lock:
        _last_error = result.error
    return result


def last_error() -> str | None:
    """Reason of the last failure, for the transformation's diagnostics."""
    with _state_lock:
        return _last_error


def _repo_dir() -> Path:
    configured = config.TRAIN_REPO
    return Path(configured).expanduser() if configured else vendor_repos.monkeyocrv2_repo_dir()


def parsing_dir() -> Path:
    return _repo_dir() / "parsing"


def weights_dir() -> Path:
    """MonkeyOCRv2-Parsing checkpoint: it also contains the preprocessor's two weights."""
    return config.MODELS_DIR / ADAPTER_ID


def python_bin() -> Path | None:
    """Interpreter that runs the preprocessor, with the same precedence as serving."""
    for configured in (config.SERVE_PYTHON, config.TRAIN_PYTHON):
        if configured:
            candidate = Path(configured).expanduser()
            if candidate.exists():
                return candidate
    candidate = local_runtime.python_bin()
    return candidate if candidate.exists() else None


def available() -> bool:
    """True only when there are the official code, the weights and an interpreter that supports
    them.
    """
    weights = weights_dir()
    return (
        (parsing_dir() / "modeling" / "modeling_preprocessor.py").is_file()
        and (weights / "preprocessor1.pth").is_file()
        and (weights / "preprocessor2.pth").is_file()
        and python_bin() is not None
    )


def _preprocess_impl(image: Image.Image, timeout: float = 600.0) -> PreprocessResult:
    if not available():
        return _record_result(
            PreprocessResult(image=None, error="monkeyocr_preprocessor_unavailable")
        )

    interpreter = python_bin()
    tmp = Path(tempfile.mkdtemp(prefix="monkeypre_"))
    try:
        src = tmp / "in.png"
        dst = tmp / "out.png"
        image.convert("RGB").save(src, format="PNG", compress_level=1)
        with _preprocess_semaphore:
            proc = subprocess.run(
                [
                    str(interpreter),
                    "-u",
                    "-c",
                    _SCRIPT,
                    str(parsing_dir()),
                    str(weights_dir()),
                    DEVICE,
                    str(src),
                    str(dst),
                ],
                capture_output=True,
                text=True,
                timeout=timeout,
            )
        if proc.returncode != 0 or not dst.exists():
            # The last lines are enough to tell OOM, missing weight and absent dependency apart;
            # the whole traceback is not needed in the UI.
            tail = (proc.stderr or proc.stdout or "").strip().splitlines()[-3:]
            error = " / ".join(tail) or f"exit {proc.returncode}"
            return _record_result(PreprocessResult(image=None, error=error))
        with Image.open(dst) as out:
            return _record_result(PreprocessResult(image=out.convert("RGB").copy(), error=None))
    except subprocess.TimeoutExpired:
        return _record_result(PreprocessResult(image=None, error="monkeyocr_preprocessor_timeout"))
    except Exception as exc:  # noqa: BLE001
        return _record_result(PreprocessResult(image=None, error=f"{type(exc).__name__}: {exc}"))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def preprocess(image: Image.Image, timeout: float = 600.0) -> Image.Image | None:
    """Apply the official preprocessor to a page.

    Returns ``None`` (and updates :func:`last_error`) when the environment is not ready or the
    subprocess fails: the caller falls back, it does not stop.
    """
    return _preprocess_impl(image, timeout=timeout).image


_DEFAULT_PREPROCESS = preprocess


def preprocess_with_result(image: Image.Image, timeout: float = 600.0) -> PreprocessResult:
    """Apply the official preprocessor and return a per-request ``PreprocessResult``.

    Callers receive the output image and error string directly without reading module-level
    ``_last_error``.
    """
    if preprocess is not _DEFAULT_PREPROCESS:
        out = preprocess(image) if timeout == 600.0 else preprocess(image, timeout=timeout)
        if isinstance(out, PreprocessResult):
            return out
        if out is not None:
            return PreprocessResult(image=out, error=None)
        return PreprocessResult(image=None, error=last_error())
    return _preprocess_impl(image, timeout=timeout)
