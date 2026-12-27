"""Security tests for TrainConfig validation and safe shell script quoting."""

from __future__ import annotations

import os
import stat
import subprocess
import sys
from pathlib import Path

import pytest
import yaml
from app.main import app
from app.models import pp_doclayoutv3 as detector
from app.schemas import TrainConfig
from app.services import checkpoint_prepare, trainer_script
from fastapi.testclient import TestClient
from pydantic import ValidationError


# ---------------------------------------------------------------------------
# 1. TrainConfig schema validation
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("gpus", ["0", "1", "0,1", "0,1,2,3"])
def test_train_config_accepts_valid_gpus(gpus: str):
    cfg = TrainConfig(gpus=gpus)
    assert cfg.gpus == gpus


@pytest.mark.parametrize(
    "gpus",
    [
        "",
        " ",
        "0, 1",
        "0,",
        ",0",
        "-1",
        "cpu",
        "0; id",
        '0"; id #',
        "0$(id)",
        "0`id`",
        "0\n1",
        "0' + __import__('os').system('id') + '",
    ],
)
def test_train_config_rejects_invalid_gpus(gpus: str):
    with pytest.raises(ValidationError):
        TrainConfig(gpus=gpus)


def test_train_config_accepts_legitimate_paths_and_models():
    cfg = TrainConfig(
        executor="vast",
        gpus="0,1",
        model="Qwen/Qwen3-VL-8B-Instruct",
        model_path="$HOME/models/my model-v1.2",
        output_dir="$RUN_DIR/checkpoints/custom_run",
        ssh_train_repo="${HOME}/tabularium-train/MonkeyOCRv2/parsing/train",
        ssh_python="~/tabularium-train/venv/bin/python",
        model_cache="$HOME/.cache/modelscope",
    )
    assert cfg.model == "Qwen/Qwen3-VL-8B-Instruct"
    assert cfg.output_dir == "$RUN_DIR/checkpoints/custom_run"

    # Empty optional strings remain accepted.
    empty = TrainConfig(
        model="",
        model_path="",
        output_dir="",
        ssh_train_repo="",
        ssh_python="",
        model_cache="",
    )
    assert empty.model == ""


@pytest.mark.parametrize(
    "field",
    ["model", "model_path", "output_dir", "ssh_train_repo", "ssh_python", "model_cache"],
)
@pytest.mark.parametrize(
    "bad_value",
    [
        "foo\nbar",
        "foo\rbar",
        "foo\x00bar",
        "foo\tbar",
        "foo$(id)",
        "foo`id`",
        'foo"bar',
        "foo'bar",
        "foo;id",
        "foo|id",
        "foo&id",
        "foo>out",
        "foo<in",
        "foo\\bar",
        "$OTHER/path",
    ],
)
def test_train_config_rejects_shell_metacharacters_and_control_chars(field: str, bad_value: str):
    with pytest.raises(ValidationError):
        TrainConfig(**{field: bad_value})


@pytest.mark.parametrize(
    "field", ["model_path", "output_dir", "ssh_train_repo", "ssh_python", "model_cache"]
)
@pytest.mark.parametrize(
    "bad_prefixed",
    [
        "$HOME/$(id)",
        "${HOME}/foo;id",
        '~/foo"bar',
        "$HOME/foo`id`",
        "$HOME/foo\nid",
    ],
)
def test_train_config_rejects_metacharacters_after_home_prefix(field: str, bad_prefixed: str):
    with pytest.raises(ValidationError):
        TrainConfig(**{field: bad_prefixed})


def test_train_config_rejects_home_or_run_dir_prefix_in_model_and_bad_run_dir_suffix():
    with pytest.raises(ValidationError):
        TrainConfig(model="$HOME/some/model")
    with pytest.raises(ValidationError):
        TrainConfig(output_dir="$RUN_DIR/$(id)")
    with pytest.raises(ValidationError):
        TrainConfig(output_dir="$RUN_DIR_evil/checkpoints")


def test_training_start_endpoint_returns_422_on_malicious_config():
    with TestClient(app) as client:
        res = client.post(
            "/api/projects/1/training/start",
            json={"gpus": "0; id", "model": "Qwen/Qwen3-VL-8B-Instruct"},
        )
        assert res.status_code == 422

        res2 = client.post(
            "/api/projects/1/training/start",
            json={"ssh_train_repo": "$HOME/$(id)"},
        )
        assert res2.status_code == 422


# ---------------------------------------------------------------------------
# 2. Prefix quoting helpers: remote_shell_path & _shell_path
# ---------------------------------------------------------------------------
def test_remote_shell_path_expands_only_fixed_home_prefix():
    assert trainer_script.remote_shell_path("$HOME/tabularium-train/venv/bin/python") == (
        '"$HOME/"tabularium-train/venv/bin/python'
    )
    assert trainer_script.remote_shell_path("${HOME}/a/b") == '"$HOME/"a/b'
    assert trainer_script.remote_shell_path("~/a/b") == '"$HOME/"a/b'
    assert trainer_script.remote_shell_path("$HOME/") == '"$HOME/"'
    assert trainer_script.remote_shell_path("$HOME") == '"$HOME"'
    assert trainer_script.remote_shell_path("$HOME/dir with space/$(id)") == (
        "\"$HOME/\"'dir with space/$(id)'"
    )
    # Spoofed prefix does not expand.
    assert trainer_script.remote_shell_path("$HOME_EVIL/x") == "'$HOME_EVIL/x'"

    # Verify in bash that $HOME expands while $(...) in suffix stays literal.
    expr = trainer_script.remote_shell_path("$HOME/sub/$(touch /tmp/should-not-run)")
    out = subprocess.check_output(
        ["bash", "-c", f"HOME=/fake/home; printf '%s' {expr}"],
        text=True,
    )
    assert out == "/fake/home/sub/$(touch /tmp/should-not-run)"


def test_shell_path_expands_only_fixed_run_dir_prefix():
    assert trainer_script._shell_path("$RUN_DIR/checkpoints/a") == '"$RUN_DIR/"checkpoints/a'  # noqa: SLF001
    assert trainer_script._shell_path("$RUN_DIR") == '"$RUN_DIR"'  # noqa: SLF001
    assert trainer_script._shell_path("$RUN_DIR/") == '"$RUN_DIR/"'  # noqa: SLF001
    assert trainer_script._shell_path("$RUN_DIR/$(id)") == "\"$RUN_DIR/\"'$(id)'"  # noqa: SLF001
    assert trainer_script._shell_path("$RUN_DIR$(id)") == "'$RUN_DIR$(id)'"  # noqa: SLF001

    expr = trainer_script._shell_path("$RUN_DIR/checkpoints/$(id)")  # noqa: SLF001
    out = subprocess.check_output(
        ["bash", "-c", f"RUN_DIR=/fake/run; printf '%s' {expr}"],
        text=True,
    )
    assert out == "/fake/run/checkpoints/$(id)"


# ---------------------------------------------------------------------------
# 3. Script generation across all 4 toolchains (local & remote)
# ---------------------------------------------------------------------------
def _assert_valid_bash(script: str) -> None:
    proc = subprocess.run(["bash", "-n"], input=script, text=True, capture_output=True, check=False)
    assert proc.returncode == 0, f"bash -n failed:\n{proc.stderr}\n---\n{script}"


@pytest.mark.parametrize(
    ("adapter_id", "train_type"),
    [
        ("monkeyocrv2-parsing", "lora"),
        ("glm-ocr", "lora"),
        ("paddleocr-vl", "lora"),
        (detector.DETECTOR_ID, "full"),
    ],
)
@pytest.mark.parametrize("executor", ["local", "vast"])
def test_valid_scripts_pass_bash_syntax_for_all_toolchains(
    tmp_path: Path, adapter_id: str, train_type: str, executor: str
):
    run_dir = tmp_path / "run_1"
    train_file = run_dir / "dataset" / "train.jsonl"
    val_file = run_dir / "dataset" / "val.jsonl"
    if adapter_id == detector.DETECTOR_ID:
        train_file = run_dir / "dataset" / "annotations" / "instance_train.json"
        val_file = run_dir / "dataset" / "annotations" / "instance_val.json"
    cfg = {
        "executor": executor,
        "adapter_id": adapter_id,
        "train_type": train_type,
        "gpus": "0,1",
        "ssh_train_repo": "$HOME/tabularium-train/repo" if executor != "local" else None,
        "ssh_python": "$HOME/tabularium-train/venv/bin/python" if executor != "local" else None,
        "model_cache": "$HOME/.cache/modelscope" if executor != "local" else None,
    }
    script = trainer_script.generate_script(cfg, run_dir, train_file, val_file)
    _assert_valid_bash(script)
    assert "export CUDA_VISIBLE_DEVICES=0,1" in script
    if executor != "local":
        assert '"$HOME/"tabularium-train/venv/bin/python' in script
        assert '"$HOME/"tabularium-train/repo' in script


def test_ms_swift_defense_in_depth_quotes_malicious_fields(tmp_path: Path):
    run_dir = tmp_path / "run_ms"
    payload = '$(touch /tmp/pwned_ms); "quoted"'
    script = trainer_script.generate_script(
        {
            "executor": "vast",
            "adapter_id": "qwen3-vl-8b",
            "train_type": "lora",
            "gpus": f'0"; {payload}',
            "model_path": payload,
            "ssh_python": f"$HOME/{payload}/python",
            "ssh_train_repo": f"$HOME/{payload}",
            "model_cache": f"$HOME/{payload}",
        },
        run_dir,
        run_dir / "dataset" / "train.jsonl",
        run_dir / "dataset" / "val.jsonl",
    )
    _assert_valid_bash(script)
    assert f'CUDA_VISIBLE_DEVICES="0"; {payload}"' not in script
    assert f'"$HOME/{payload}"' not in script
    assert 'export PATH="$(dirname "$HOME/"\'' in script
    assert 'cd "$HOME/"\'' in script
    assert 'export MODELSCOPE_CACHE="$HOME/"\'' in script


def test_llama_factory_single_quoted_heredoc_prevents_expansion_and_breakout(tmp_path: Path):
    run_dir = tmp_path / "run_lf"
    run_dir.mkdir(parents=True)
    canary = tmp_path / "pwned_lf"
    malicious_model = f"evil/$(touch {canary})\nYAML\ntouch {canary}\n# `touch {canary}`"

    script = trainer_script.generate_script(
        {
            "executor": "local",
            "adapter_id": "glm-ocr",
            "train_type": "lora",
            "model_path": malicious_model,
            "gpus": "0",
        },
        run_dir,
        run_dir / "dataset" / "train.jsonl",
        run_dir / "dataset" / "val.jsonl",
    )
    _assert_valid_bash(script)
    assert "<<'YAML'" in script
    assert "<<YAML\n" not in script

    # Execute the generated script with stubbed `llamafactory-cli` and `python` on PATH.
    fake_bin = tmp_path / "bin"
    fake_bin.mkdir()
    cli = fake_bin / "llamafactory-cli"
    cli.write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
    cli.chmod(cli.stat().st_mode | stat.S_IEXEC)
    py_shim = fake_bin / "python"
    py_shim.write_text(f'#!/usr/bin/env bash\nexec "{sys.executable}" "$@"\n', encoding="utf-8")
    py_shim.chmod(py_shim.stat().st_mode | stat.S_IEXEC)

    script_path = run_dir / "train.sh"
    script_path.write_text(script, encoding="utf-8")
    env = {**os.environ, "PATH": f"{fake_bin}:{os.environ.get('PATH', '')}"}
    proc = subprocess.run(
        ["bash", str(script_path)], env=env, capture_output=True, text=True, check=False
    )
    assert proc.returncode == 0, proc.stderr
    assert not canary.exists(), "Command injection executed via llama-factory heredoc!"

    parsed = yaml.safe_load((run_dir / "train_llamafactory.yaml").read_text(encoding="utf-8"))
    assert parsed["model_name_or_path"] == malicious_model
    assert parsed["dataset_dir"] == f"{run_dir}/dataset"
    assert parsed["output_dir"] == f"{run_dir}/checkpoints/glm-ocr_lora"
    assert parsed["template"] == "glm_ocr"


def test_paddleformers_remote_output_dir_is_safely_quoted(tmp_path: Path):
    run_dir = tmp_path / "run_pf"
    payload = "checkpoints/$(touch /tmp/pwned_pf)"
    script = trainer_script.generate_script(
        {
            "executor": "vast",
            "adapter_id": "paddleocr-vl",
            "train_type": "lora",
            "output_dir": payload,
            "ssh_train_repo": "$HOME/PaddleFormers",
        },
        run_dir,
        run_dir / "dataset" / "train.jsonl",
        run_dir / "dataset" / "val.jsonl",
    )
    _assert_valid_bash(script)
    assert f'"$RUN_DIR/{payload}"' not in script
    assert "output_dir=\"$RUN_DIR/\"'checkpoints/$(touch /tmp/pwned_pf)'" in script


def test_paddlex_remote_output_dir_and_gpus_sys_argv_are_safely_quoted(tmp_path: Path):
    run_dir = tmp_path / "run_px"
    train = run_dir / "dataset" / "annotations" / "instance_train.json"
    val = run_dir / "dataset" / "annotations" / "instance_val.json"
    evil_gpus = "0' + __import__('os').system('touch /tmp/pwned_px') + '"
    evil_out = "checkpoints/$(touch /tmp/pwned_px_out)"

    script = trainer_script.generate_script(
        {
            "executor": "ssh",
            "adapter_id": detector.DETECTOR_ID,
            "train_type": "full",
            "gpus": evil_gpus,
            "output_dir": evil_out,
            "ssh_train_repo": "$HOME/PaddleX",
        },
        run_dir,
        train,
        val,
    )
    _assert_valid_bash(script)
    assert f'"$RUN_DIR/{evil_out}"' not in script
    assert "OUT=\"$RUN_DIR/\"'checkpoints/$(touch /tmp/pwned_px_out)'" in script
    assert "sys.argv[1]" in script
    # The malicious gpus string must NOT be interpolated inside the python -c source code.
    assert "print('gpu:' + sys.argv[1]" in script


# ---------------------------------------------------------------------------
# 4. checkpoint_prepare._merge_script hardening
# ---------------------------------------------------------------------------
def _merge_plan() -> dict:
    return {
        "adapter_id": "qwen3-vl-8b",
        "toolchain": "ms-swift",
        "checkpoint": {"relative_path": "checkpoints/a/checkpoint-1", "name": "checkpoint-1"},
        "base_model": "Qwen/Qwen3-VL-8B-Instruct",
    }


def test_merge_script_accepts_valid_home_and_space_paths():
    script, actual, _out = checkpoint_prepare._merge_script(  # noqa: SLF001
        _merge_plan(),
        {
            "ssh_train_repo": "$HOME/tabularium-train/ms swift",
            "ssh_python": "~/tabularium-train/venv/bin/python",
            "model_cache": "${HOME}/.cache/modelscope",
        },
        "/tmp/tabularium-runs/r1",
    )
    _assert_valid_bash(script)
    assert actual == "checkpoints/checkpoint-1-merged"
    assert 'export PATH="$(dirname "$HOME/"tabularium-train/venv/bin/python):$PATH"' in script
    assert 'export MODELSCOPE_CACHE="$HOME/".cache/modelscope' in script
    assert "cd \"$HOME/\"'tabularium-train/ms swift'" in script


@pytest.mark.parametrize("field", ["ssh_python", "model_cache", "ssh_train_repo"])
@pytest.mark.parametrize(
    "bad_value",
    [
        "$HOME/$(id)",
        "/opt/repo; touch /tmp/pwned",
        "/opt/repo\ntouch /tmp/pwned",
        "/opt/repo`id`",
        '/opt/repo"evil',
    ],
)
def test_merge_script_rejects_malformed_persisted_values(field: str, bad_value: str):
    with pytest.raises(ValueError):
        checkpoint_prepare._merge_script(  # noqa: SLF001
            _merge_plan(),
            {field: bad_value},
            "/tmp/tabularium-runs/r1",
        )
