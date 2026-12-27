"""Regressions of the cloud provisioning of training.

They are tests on the setup *file*, not on the backend: their purpose is to keep two errors
already seen on a GPU host from silently coming back.

1. MonkeyOCRv2's ms-swift fork does not version `swift/llm/dataset/data/dataset_info.json`, but
   imports it at runtime: without it, `swift sft` dies with `JSONDecodeError` before reading the
   dataset.
2. Torch must not be downloaded again at every provisioning when the venv already has the CUDA
   the driver's index requires.
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "cloud" / "setup_cloud_train.sh"


def _script() -> str:
    return SCRIPT.read_text(encoding="utf-8")


def test_missing_dataset_info_is_created_for_the_monkey_fork():
    text = _script()
    assert "swift/llm/dataset/data/dataset_info.json" in text
    assert "printf '[]\\n'" in text
    assert "register_dataset_info" in text


def test_deepspeed_is_installed_because_the_official_script_uses_it():
    assert "deepspeed==0.17.1" in _script()


def test_torch_install_is_skipped_when_cuda_already_matches():
    text = _script()
    assert 'HAVE_CUDA="$(python -c' in text
    assert 'HAVE_VISION="$(python -c' in text
    assert (
        'if [ -n "$HAVE_CUDA" ] && [ "$HAVE_CUDA" = "$WANT_CUDA" ] && [ -n "$HAVE_VISION" ]' in text
    )
    # The model imports Torchvision: checking torch is not enough.
    assert 'python -m pip install torch torchvision --index-url "$TORCH_INDEX"' in text
    # The installation must be in the else branch, not unconditional.
    install = 'python -m pip install torch torchvision --index-url "$TORCH_INDEX"'
    before = text[: text.index(install)][-1500:]
    assert "else" in before


def test_want_cuda_maps_each_torch_index_correctly():
    text = _script()
    match = re.search(r"WANT_CUDA=.*?sed -nE '([^']+)'", text)
    assert match, "WANT_CUDA expression not found"
    expression = match.group(1)
    expected = {
        "https://download.pytorch.org/whl/cu128": "12.8",
        "https://download.pytorch.org/whl/cu126": "12.6",
        "https://download.pytorch.org/whl/cu124": "12.4",
        "https://download.pytorch.org/whl/cu121": "12.1",
    }
    for url, cuda in expected.items():
        result = subprocess.run(
            ["sed", "-nE", expression],
            input=url,
            capture_output=True,
            text=True,
            check=True,
        )
        assert result.stdout.strip() == cuda, (url, result.stdout)
