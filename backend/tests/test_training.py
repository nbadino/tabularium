"""M5 tests: training script generation, metrics parsing, split files, state."""

from __future__ import annotations

import json
import os
from pathlib import Path

from app.services import trainer


def test_generate_script_lora(tmp_path: Path):
    train_file = tmp_path / "train.jsonl"
    val_file = tmp_path / "val.jsonl"
    script = trainer.generate_script(
        {"model_path": "/mnt/model", "train_type": "lora", "gpus": "1", "nproc": 2},
        tmp_path / "run",
        train_file,
        val_file,
    )
    assert "--model /mnt/model" in script
    assert f'--dataset "{train_file}"' in script
    assert f'--val_dataset "{val_file}"' in script
    assert "--train_type lora" in script
    assert "--lora_rank 8" in script
    assert "--freeze_vit True" in script
    assert "CUDA_VISIBLE_DEVICES=1" in script
    # The weights cache is not inside the run: a checkpoint is immutable.
    assert "cache/modelscope" in script
    assert str(tmp_path / "run" / "cache") not in script
    assert "NPROC_PER_NODE=2" in script
    # DeepSpeed + DataLoader workers = pickle of the engine's hook.
    assert "--dataloader_num_workers 0" in script


def test_generate_script_full_omits_lora(tmp_path: Path):
    script = trainer.generate_script(
        {
            "model": "zenosai/MonkeyOCRv2-S-Parsing",
            "train_type": "full",
            "freeze_vit": False,
            "learning_rate": 2e-5,
        },
        tmp_path / "run",
        tmp_path / "train.jsonl",
        tmp_path / "val.jsonl",
    )
    assert "--train_type full" in script


def test_generate_script_qwen_uses_qwen_template(tmp_path: Path):
    script = trainer.generate_script(
        {
            "adapter_id": "qwen3-vl-8b",
            "model": "Qwen/Qwen3-VL-8B-Instruct",
            "train_type": "lora",
            "batch_size": 1,
            "gpus": "0",
        },
        tmp_path / "run",
        tmp_path / "train.jsonl",
        tmp_path / "val.jsonl",
    )
    assert "--model_type qwen3_vl" in script
    assert "--template qwen3_vl" in script
    assert "--tuner_type lora" in script
    assert "--model_type monkeyocrv2" not in script
    assert "--lora_rank 8" in script
    # The Qwen3-VL Best Practice freezes ViT and aligner (both true).
    assert "--freeze_vit True" in script
    assert "--freeze_aligner True" in script
    assert "IMAGE_MAX_TOKEN_NUM=1024" in script


def test_generate_script_remote_uses_recipe_paths_and_remote_runtime(tmp_path: Path):
    run_dir = tmp_path / "local-run"
    script = trainer.generate_script(
        {
            "executor": "vast",
            "model": "zenosai/MonkeyOCRv2-B-Parsing",
            "ssh_train_repo": "/opt/MonkeyOCRv2/parsing/train",
            "ssh_python": "/opt/venv/bin/python",
        },
        run_dir,
        run_dir / "dataset" / "train.jsonl",
        run_dir / "dataset" / "val.jsonl",
    )
    assert '--dataset "$RUN_DIR/dataset/train.jsonl"' in script
    assert '--val_dataset "$RUN_DIR/dataset/val.jsonl"' in script
    assert 'output_dir="$RUN_DIR/"checkpoints/monkeyocrv2-parsing_lora' in script
    assert "cd /opt/MonkeyOCRv2/parsing/train" in script
    assert "dirname /opt/venv/bin/python" in script
    assert f'MODELSCOPE_CACHE="{run_dir}' not in script
    assert 'MODELSCOPE_CACHE="${MODELSCOPE_CACHE:-$HOME/.cache/modelscope}"' in script
    assert str(run_dir) not in script


def test_parse_metrics_line():
    m = trainer.parse_metrics_line("{'loss': 1.2345, 'lr': 1e-05, 'step': 42}")
    assert m is not None
    assert abs(m["loss"] - 1.2345) < 1e-9
    assert abs(m["lr"] - 1e-5) < 1e-12
    assert m["step"] == 42
    assert trainer.parse_metrics_line("downloading model weights...") is None


def test_prepare_training_files(tmp_path: Path):
    # build a fake dataset folder: project 999 under the test TABULARIUM_ROOT
    from app.services.dataset_builder import _project_dir

    base = _project_dir(999) / "dataset"
    base.mkdir(parents=True, exist_ok=True)
    (base / "layout_train.jsonl").write_text('{"a":1}\n', encoding="utf-8")
    (base / "layout_val.jsonl").write_text('{"a":2}\n', encoding="utf-8")
    (base / "table_train.jsonl").write_text('{"b":3}\n', encoding="utf-8")

    train_f, val_f = trainer.prepare_training_files(999)
    assert train_f == base / "train.jsonl"
    assert val_f == base / "val.jsonl"
    assert len(train_f.read_text(encoding="utf-8").splitlines()) == 2  # layout+table
    assert len(val_f.read_text(encoding="utf-8").splitlines()) == 1


def test_prepare_training_files_uses_immutable_snapshot(tmp_path: Path):
    from app.services.dataset_builder import _project_dir

    base = _project_dir(997) / "dataset"
    snapshot = base / "snapshots" / "v1"
    snapshot.mkdir(parents=True)
    (snapshot / "layout_train.jsonl").write_text('{"snapshot":1}\n', encoding="utf-8")
    (snapshot / "layout_val.jsonl").write_text('{"snapshot":2}\n', encoding="utf-8")
    (base / "layout_train.jsonl").write_text('{"mutable":1}\n', encoding="utf-8")
    (base / "report.json").write_text(
        json.dumps({"snapshot_id": "v1", "snapshot_dir": str(snapshot)}),
        encoding="utf-8",
    )

    run_dataset = tmp_path / "run" / "dataset"
    train_f, val_f = trainer.prepare_training_files(997, run_dataset)
    assert train_f.parent == run_dataset
    assert json.loads(train_f.read_text(encoding="utf-8")) == {"snapshot": 1}
    assert json.loads(val_f.read_text(encoding="utf-8")) == {"snapshot": 2}


def test_preflight_counts_families_and_blocks_busy_gpu(monkeypatch):
    from app.services.dataset_builder import _project_dir

    base = _project_dir(996) / "dataset"
    base.mkdir(parents=True)
    (base / "layout_train.jsonl").write_text('{"a":1}\n', encoding="utf-8")
    (base / "text_rec_train.jsonl").write_text('{"b":1}\n', encoding="utf-8")
    (base / "layout_val.jsonl").write_text('{"c":1}\n', encoding="utf-8")
    monkeypatch.setattr(trainer.config, "TRAIN_REPO", str(Path(__file__).parents[2]))
    monkeypatch.setattr(trainer.config, "TRAIN_PYTHON", os.sys.executable)
    monkeypatch.setattr(
        trainer,
        "gpu_snapshot",
        lambda: [
            {
                "index": "0",
                "name": "RTX 4060",
                "memory_total": 8188,
                "memory_used": 7600,
                "utilization": 0,
                "temp": 50,
            }
        ],
    )

    result = trainer.preflight(996, {"gpus": "0"})
    assert result["dataset"]["counts"] == {"train.jsonl": 2, "val.jsonl": 1}
    assert result["dataset"]["families"]["table"]["train"] == 0
    assert result["gpus"][0]["memory_free"] == 588
    assert result["ready"] is False
    assert any("GPU 0" in error for error in result["errors"])


def test_status_empty_and_gpu(tmp_path: Path):
    # no active run -> stable structure
    st = trainer._status(999)  # noqa: SLF001
    assert st["active"] is False
    assert isinstance(st["metrics"], list)
    assert isinstance(st["gpu"], list)
    assert "log_tail" in st


def test_start_requires_dataset():
    # project without a dataset -> FileNotFoundError propagated
    import pytest

    with pytest.raises((FileNotFoundError, ValueError)):
        trainer.start_run(9980, {})


# --------------------------------------------------------------------------
# VRAM estimate: the preflight must know whether the configuration fits the GPU
# --------------------------------------------------------------------------

from app.domain import vram  # noqa: E402


def test_the_dominant_term_is_the_vocabulary_not_the_weights():
    """The model is 0.7B, but it is not the weights that fill the card.

    `MonkeyOCRv2-B-Parsing` has `vocab_size` 151936 over `hidden_size` 1024: the logits matrix
    is 148 times wider than the hidden state, so at full length it is what dominates. It is the
    reason why "it is a small model, it fits comfortably" is a wrong intuition.
    """
    estimate = vram.estimate({"batch_size": 1, "max_length": 16384})
    assert estimate.terms["logits"] > estimate.terms["weights"]
    assert estimate.terms["logits"] > estimate.terms["activations_saved"]


def test_the_official_preset_does_not_fit_an_eight_gigabyte_card():
    """`batch_size 4` + `max_length 16384` asks for over 20 GB: it is not an 8 GB preset."""
    official = {"batch_size": 4, "max_length": 16384, "train_type": "lora"}
    estimate = vram.estimate(official)
    assert estimate.total_mib > 20 * 1024
    assert not vram.fits(estimate.total_mib, 8188)


def test_batch_one_at_half_length_fits_an_eight_gigabyte_card():
    """The configuration that fits exists, and it is the one to recommend."""
    estimate = vram.estimate({"batch_size": 1, "max_length": 8192})
    assert vram.fits(estimate.total_mib, 8188)


def test_the_estimate_uses_the_selected_model_geometry():
    """Before, every model was estimated with MonkeyOCRv2's geometry."""
    monkey = {
        "hidden_size": 1024,
        "intermediate_size": 3072,
        "num_hidden_layers": 28,
        "vocab_size": 151936,
        "weights_mib": 2048,
    }
    qwen = {
        "hidden_size": 4096,
        "intermediate_size": 12288,
        "num_hidden_layers": 36,
        "vocab_size": 151936,
        "weights_mib": 16300,
    }
    cfg = {"batch_size": 1, "max_length": 4096}
    small = vram.estimate(cfg, architecture=monkey)
    large = vram.estimate(cfg, architecture=qwen)
    assert large.terms["weights"] > small.terms["weights"]
    assert large.assumptions["hidden_size"] == 4096
    assert small.assumptions["hidden_size"] == 1024


def test_full_sft_does_not_fit_an_eight_gigabyte_card_even_short():
    """Full-SFT is not a way on 8 GB, and shortening does not make it one."""
    estimate = vram.estimate({"batch_size": 1, "max_length": 2048, "train_type": "full"})
    assert not vram.fits(estimate.total_mib, 8188)


def test_the_suggested_length_is_the_largest_that_actually_fits():
    """The advice cannot contradict the estimate that produced it."""
    free = 8188
    suggested = vram.largest_fitting_length({"batch_size": 4, "max_length": 16384}, free)
    assert suggested > 0
    fitting = vram.estimate({"batch_size": 1, "max_length": suggested})
    assert vram.fits(fitting.total_mib, free)
    # And the next step up must not fit, otherwise it is timid advice.
    larger = vram.estimate({"batch_size": 1, "max_length": suggested + 512})
    assert not vram.fits(larger.total_mib, free)


def test_estimate_scales_linearly_with_the_tokens_of_a_step():
    """Doubling the tokens of a step, the terms that count double."""
    one = vram.estimate({"batch_size": 1, "max_length": 4096})
    two = vram.estimate({"batch_size": 2, "max_length": 4096})
    assert two.terms["logits"] == 2 * one.terms["logits"]
    assert two.terms["activations_saved"] == 2 * one.terms["activations_saved"]
    # The weights do not: they are the same.
    assert two.terms["weights"] == one.terms["weights"]


def _free_gpu(monkeypatch, used_mib: int = 0) -> None:
    """Pretend an 8 GB 4060 with `used_mib` occupied."""
    monkeypatch.setattr(
        trainer,
        "gpu_snapshot",
        lambda: [
            {
                "index": "0",
                "name": "NVIDIA GeForce RTX 4060 Laptop GPU",
                "memory_total": 8188,
                "memory_used": used_mib,
                "utilization": 0,
                "temp": 45,
            }
        ],
    )


def test_preflight_blocks_the_official_preset_on_an_eight_gigabyte_card(monkeypatch):
    """The cost of the error is half an hour of download: it must be told before, not as an OOM."""
    _free_gpu(monkeypatch)
    out = trainer.preflight(
        1, {"batch_size": 4, "max_length": 16384, "train_type": "lora", "gpus": "0"}, "it"
    )
    blocking = [e for e in out["errors"] if "VRAM" in e]
    assert blocking, out["errors"]
    # It must say *what to do*, not only that it does not fit.
    assert "batch_size 1" in blocking[0]
    assert "max_length" in blocking[0]


def test_preflight_lets_the_eight_gigabyte_preset_through(monkeypatch):
    """And it must not block the configuration that does fit."""
    _free_gpu(monkeypatch)
    out = trainer.preflight(
        1,
        {"batch_size": 1, "max_length": 8192, "grad_accum": 4, "train_type": "lora", "gpus": "0"},
        "it",
    )
    assert not [e for e in out["errors"] if "VRAM" in e]


def test_preflight_says_free_the_gpu_when_something_else_holds_it(monkeypatch):
    """With vLLM on, the advice is not "shorten", it is "free the card"."""
    _free_gpu(monkeypatch, used_mib=7266)
    out = trainer.preflight(
        1, {"batch_size": 1, "max_length": 8192, "train_type": "lora", "gpus": "0"}, "it"
    )
    assert [w for w in out["warnings"] if "vLLM" in w]


def test_preflight_for_a_remote_gpu_does_not_ask_for_a_local_one(monkeypatch):
    """A training on Vast/SSH must not fail because *this* machine has no CUDA."""
    monkeypatch.setattr(trainer.config, "TRAIN_REPO", "")
    monkeypatch.setattr(trainer.config, "TRAIN_PYTHON", "")
    monkeypatch.setattr(trainer, "gpu_snapshot", lambda: [])
    monkeypatch.setattr(trainer.shutil, "which", lambda _name: None)

    local = trainer.preflight(1, {"gpus": "0"}, "it")
    assert any("CUDA" in e for e in local["errors"])

    remote = trainer.preflight(1, {"executor": "vast"}, "it")
    assert not any(
        "CUDA" in e or "TABULARIUM_TRAIN_REPO" in e or "conda" in e for e in remote["errors"]
    )
    assert any("host SSH" in e for e in remote["errors"])
    assert any("repo di training" in e for e in remote["errors"])
    assert remote["remote"] is True

    ready = trainer.preflight(
        1,
        {
            "executor": "vast",
            "ssh_host": "1.2.3.4",
            "ssh_train_repo": "/opt/MonkeyOCRv2/parsing/train",
            "ssh_python": "/opt/venv/bin/python",
        },
        "it",
    )
    assert not any("host SSH" in e or "repo di training" in e for e in ready["errors"])


def test_generate_script_can_force_hf_and_explicit_cache(tmp_path: Path):
    script = trainer.generate_script(
        {
            "executor": "vast",
            "adapter_id": "qwen3-vl-8b",
            "ssh_host": "gpu.example",
            "ssh_python": "/opt/venv/bin/python",
            "model_cache": "/data/models",
            "use_hf": True,
        },
        tmp_path / "run",
        tmp_path / "train.jsonl",
        tmp_path / "val.jsonl",
    )
    assert "export MODELSCOPE_CACHE=/data/models" in script
    assert "--use_hf true" in script


def test_remote_paths_expand_home_from_the_rent_flow(tmp_path: Path):
    """The Vast rental returns `$HOME/...`: it must not become literal."""
    script = trainer.generate_script(
        {
            "executor": "vast",
            "ssh_python": "$HOME/tabularium-train/venv/bin/python",
            "ssh_train_repo": "$HOME/tabularium-train/MonkeyOCRv2/parsing/train",
        },
        tmp_path / "run",
        tmp_path / "train.jsonl",
        tmp_path / "val.jsonl",
    )
    assert 'export PATH="$(dirname "$HOME/"tabularium-train/venv/bin/python):$PATH"' in script
    assert 'cd "$HOME/"tabularium-train/MonkeyOCRv2/parsing/train' in script


def test_single_gpu_auto_run_can_disable_deepspeed(tmp_path: Path):
    script = trainer.generate_script(
        {"adapter_id": "monkeyocrv2-parsing", "disable_deepspeed": True},
        tmp_path / "run",
        tmp_path / "train.jsonl",
        tmp_path / "val.jsonl",
    )
    assert "--deepspeed zero1" not in script
    assert "--dataloader_num_workers 4" in script
