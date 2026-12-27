"""Generation of the training scripts, one per toolchain.

The generator knows no model by name: it reads the adapter's recipe (`train_recipes.py`) and
produces the command that model's **official documentation** prescribes. Today the toolchains
are four:

- ``ms-swift`` (MonkeyOCRv2, Qwen3-VL, Unlimited-OCR-2, DeepSeek-OCR-2, dots.ocr, MinerU2.5).
  MonkeyOCRv2 uses the official fork in ``parsing/train/ms-swift``, where the flag is
  ``--train_type``; upstream ms-swift uses ``--tuner_type``. The flag is in the recipe.
- ``llama-factory`` (GLM-OCR): ``llamafactory-cli train <yaml>``.
- ``paddleformers`` (PaddleOCR-VL): ``paddleformers-cli train <config> key=value``.
- ``paddlex`` (the PP-DocLayoutV3 layout detector): ``python main.py -c <module config> -o
  Global.mode=...`` from a PaddleX checkout.

When a recipe is not executable the generator **fails**, pointing to the official doc: it never
produces a script that looks right and is not.
"""

from __future__ import annotations

import json
import shlex
from datetime import datetime, timezone
from pathlib import Path

from .. import config
from ..models import monkeyocrv2 as reference
from . import train_recipes as recipes
from .dataset_builder import _project_dir
from .training_views import build_view

# Historical defaults of the MonkeyOCRv2 reference: they stay the fallback when a call specifies
# nothing, but every model takes its own from the recipe.
DEFAULTS: dict = {
    "model": reference.HF_REPO,
    "model_path": "",
    "train_type": "lora",
    "lora_rank": 8,
    "lora_alpha": 32,
    "epochs": 1.0,
    "learning_rate": 1e-5,
    "batch_size": 4,
    "grad_accum": 1,
    "max_length": 16384,
    "max_pixels": reference.TRAIN_MAX_PIXELS,
    "gpus": "0",
    "nproc": 1,
    "eval_steps": 200,
    "save_steps": 500,
    "ssh_train_repo": "",
    "ssh_python": "",
}

FAMILIES = ("layout", "text_rec", "table", "formula")

# Canonical family → key of the recipe's prompts.
_FAMILY_PROMPT_KEY = {
    "layout": "layout",
    "text_rec": "text",
    "table": "table",
    "formula": "formula",
}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def remote_shell_path(value: str) -> str:
    """Quote a remote path while letting only a fixed `$HOME` prefix expand.

    The Vast rental returns `$HOME/tabularium-train/...`: quoting the whole string with
    `shlex.quote` would make `$HOME` literal, while double-quoting the suffix would allow shell
    expansion. Expanding only `"$HOME/"` and quoting the suffix with `shlex.quote` preserves
    `$HOME` expansion and neutralizes all metacharacters in the remainder.
    """
    text = str(value or "")
    for prefix in ("$HOME/", "${HOME}/", "~/"):
        if text.startswith(prefix):
            suffix = text[len(prefix) :]
            return f'"$HOME/"{shlex.quote(suffix)}' if suffix else '"$HOME/"'
    if text in ("$HOME", "${HOME}", "~"):
        return '"$HOME"'
    return shlex.quote(text)


def _dataset_source(project_id: int) -> tuple[Path, str | None]:
    """Resolve the latest immutable snapshot, with the public dataset as fallback."""
    base = _project_dir(project_id) / "dataset"
    if not base.exists():
        raise FileNotFoundError("dataset not present: build it first (M4)")
    report_path = base / "report.json"
    if report_path.exists():
        try:
            report = json.loads(report_path.read_text(encoding="utf-8"))
            snapshot_id = report.get("snapshot_id")
            snapshot_dir = Path(report.get("snapshot_dir") or base / "snapshots" / str(snapshot_id))
            if snapshot_id and snapshot_dir.is_dir():
                return snapshot_dir, str(snapshot_id)
        except (OSError, TypeError, ValueError):
            pass
    return base, None


def resolve_config(cfg: dict) -> tuple[recipes.TrainRecipe, dict, str]:
    """Recipe + effective configuration + validated training type.

    Values passed explicitly win; the recipe dictates the missing ones, with its official
    defaults for the training type. A type the model does not allow (e.g. LoRA where the vendor
    documents only full-SFT) fails here, not halfway through the run.
    """
    adapter_id = str(cfg.get("adapter_id") or "monkeyocrv2-parsing")
    recipe = recipes.get_recipe(adapter_id)
    if recipe is None:
        raise ValueError(
            f"no training recipe for '{adapter_id}': the model cannot be trained or is not "
            "open-weight"
        )
    if not recipe.trainable:
        reason = recipe.note or "the vendor distributes no training code"
        raise ValueError(f"'{adapter_id}' cannot be trained: {reason}")
    if not recipe.script_ready:
        raise NotImplementedError(
            f"recipe '{recipe.toolchain}' of '{adapter_id}' cannot be run by Tabularium yet; "
            f"official doc: {recipe.official_doc}"
        )
    train_type = str(
        cfg.get("train_type") or (recipe.train_types[0] if recipe.train_types else "lora")
    )
    if train_type not in recipe.train_types:
        raise ValueError(
            f"'{adapter_id}' does not support '{train_type}' training (allowed: "
            f"{', '.join(recipe.train_types)}); official doc: {recipe.official_doc}"
        )
    effective = dict(DEFAULTS)
    effective.update(recipe.defaults_for(train_type))
    effective.update({key: value for key, value in cfg.items() if value is not None})
    # The default checkpoint is the recipe's, not the historical MonkeyOCRv2: without this line
    # a model chosen by adapter but without an explicit `model` would download the wrong
    # checkpoint.
    if not str(cfg.get("model_path") or "").strip() and not str(cfg.get("model") or "").strip():
        effective["model"] = recipe.hf_repo
    return recipe, effective, train_type


def prepare_training_files(
    project_id: int,
    destination_dir: Path | None = None,
    adapter_id: str = "monkeyocrv2-parsing",
    train_type: str = "lora",
    *,
    images_prefix: str | None = None,
) -> tuple[Path, Path]:
    """Materialise the recipe's data view and return its train/val.

    The view lives in the run's folder: two runs do not overwrite each other, and the generated
    script reads exactly the files the manifest declares.
    """
    recipe = recipes.get_recipe(adapter_id)
    if recipe is None or not recipe.trainable:
        raise ValueError(f"no data view for '{adapter_id}'")
    source, _snapshot_id = _dataset_source(project_id)
    target = destination_dir or (_project_dir(project_id) / "dataset")
    view = build_view(recipe, source, target, images_prefix=images_prefix)
    # The view's manifest: it says which families went in, with which prompts, and what was
    # empty. The run attaches it, so a checkpoint has its data provenance without having to
    # reconstruct it.
    (target / "view.json").write_text(
        json.dumps(view.to_dict(), ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return view.train, view.val


def _python_bootstrap(cfg: dict, *, remote: bool, toolchain: str) -> str:
    """Interpreter/environment that makes the toolchain's command visible.

    `TRAIN_PYTHON` (or `ssh_python`) is authoritative: when set, its folder enters the PATH, so
    `swift`, `llamafactory-cli` and `paddleformers-cli` come from the same environment. Without
    it, the `.venv` of the toolchain's checkout is tried, and only for MonkeyOCRv2 is the
    official conda environment the fallback.
    """
    python_path = str(cfg.get("ssh_python") or "") if remote else config.TRAIN_PYTHON
    if python_path:
        return f'export PATH="$(dirname {remote_shell_path(python_path)}):$PATH"\n'
    if toolchain == "paddlex" and not remote and config.PADDLEX_DIR:
        venv = Path(config.PADDLEX_DIR) / ".venv" / "bin"
        if (venv / "python").exists():
            return f'export PATH={shlex.quote(str(venv))}:"$PATH"\n'
    if toolchain == "ms-swift" and str(cfg.get("adapter_id") or "") == "monkeyocrv2-parsing":
        return (
            "if command -v conda >/dev/null 2>&1; then\n"
            '  source "$(conda info --base)/etc/profile.d/conda.sh"\n'
            f"  conda activate {config.TRAIN_ENV}\n"
            "fi\n"
        )
    return ""


def _workdir(cfg: dict, *, remote: bool, toolchain: str, adapter_id: str) -> str:
    """Directory to run the command from (the toolchain's config is relative)."""
    if remote:
        return str(cfg.get("ssh_train_repo") or "")
    if toolchain == "llama-factory":
        return config.LLAMAFACTORY_DIR
    if toolchain == "paddleformers":
        return config.PADDLEFORMERS_DIR
    if toolchain == "paddlex":
        return config.PADDLEX_DIR
    if adapter_id == "monkeyocrv2-parsing":
        repo = Path(config.TRAIN_REPO) / "parsing" / "train" if config.TRAIN_REPO else None
        return str(repo) if repo and repo.is_dir() else ""
    return ""


def _preamble(
    cfg: dict, *, remote: bool, toolchain: str, workdir: str, nproc_env: bool = True
) -> str:
    lines = [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "",
        'export PYTORCH_CUDA_ALLOC_CONF="expandable_segments:True"',
        f"export CUDA_VISIBLE_DEVICES={shlex.quote(str(cfg.get('gpus') or '0'))}",
    ]
    if nproc_env:
        lines.append(f"export NPROC_PER_NODE={int(cfg.get('nproc') or 1)}")
    lines += [
        "",
        _python_bootstrap(cfg, remote=remote, toolchain=toolchain).rstrip(),
        "",
        'RUN_DIR="$(cd "$(dirname "$0")" && pwd)"',
    ]
    if workdir:
        lines.append(f"cd {remote_shell_path(workdir)}")
    lines.append("")
    return "\n".join(lines)


def _shell_path(value: str) -> str:
    """Path for the shell: only a fixed `$RUN_DIR` prefix expands, the suffix is quoted."""
    if value == "$RUN_DIR":
        return '"$RUN_DIR"'
    if value.startswith("$RUN_DIR/"):
        suffix = value[len("$RUN_DIR/") :]
        return f'"$RUN_DIR/"{shlex.quote(suffix)}' if suffix else '"$RUN_DIR/"'
    return shlex.quote(value)


def _resume_block(output_dir: str) -> str:
    """Official resume: the highest `checkpoint-N` in the output_dir."""
    return f"""output_dir={_shell_path(output_dir)}
resume_options=""
if [ -d "$output_dir" ]; then
  latest=$(find "$output_dir" -maxdepth 1 -type d -name 'checkpoint-[0-9]*' -print 2>/dev/null \\
    | sed -E 's/.*checkpoint-([0-9]+)$/\\1 &/' | sort -n | tail -1 | cut -d' ' -f2-)
  if [ -n "$latest" ]; then
    resume_options="--resume_from_checkpoint $latest"
    echo ">> resuming from $latest"
  fi
fi
"""


def _attention(flag: str, *, packing: bool | None, padding_free: bool | None) -> str:
    """`attn_impl` + declared fallback when flash-attn is not installed.

    The official doc assumes flash-attn. When it is missing, `swift` with `flash_attention_2`
    fails at once: an explicit fallback in the log is better. `packing` and `padding_free`
    require flash-attn to be correct: with the fallback they are switched off, instead of
    leaving two flags that cannot work (`padding_free` without flash-attn does not isolate the
    sequences).
    """
    packing_value = "" if packing is None else ("True" if packing else "False")
    padding_value = "" if padding_free is None else ("True" if padding_free else "False")
    lines = [f'PACKING="{packing_value}"', f'PADDING_FREE="{padding_value}"']
    if flag == "flash_attention_2":
        lines.append('ATTN="flash_attention_2"')
        lines.append('if ! python -c "import flash_attn" >/dev/null 2>&1; then')
        lines.append(
            '  echo ">> flash-attn not available: using attn_impl=eager, packing/padding_free off"'
        )
        lines.append('  ATTN="eager"; PACKING="False"; PADDING_FREE="False"')
        lines.append("fi")
    elif flag == "flash_attn":
        lines.append('ATTN="flash_attn"')
        lines.append('if ! python -c "import flash_attn" >/dev/null 2>&1; then')
        lines.append(
            '  echo ">> flash-attn not available: using attn_impl=sdpa, packing/padding_free off"'
        )
        lines.append('  ATTN="sdpa"; PACKING="False"; PADDING_FREE="False"')
        lines.append("fi")
    elif flag:
        lines.append(f'ATTN="{flag}"')
    else:
        lines.append('ATTN=""')
    return "\n".join(lines) + "\n"


def _dataset_args(cfg: dict, *, remote: bool, train_file: Path, val_file: Path) -> tuple[str, str]:
    if remote:
        return "dataset/train.jsonl", "dataset/val.jsonl"
    return str(train_file), str(val_file)


def _output_dir(
    cfg: dict, recipe: recipes.TrainRecipe, run_dir: Path, train_type: str, *, remote: bool
) -> str:
    explicit = str(cfg.get("output_dir") or "").strip()
    if explicit:
        return explicit
    name = f"{recipe.adapter_id}_{train_type}"
    if remote:
        return f"checkpoints/{name}"
    return str(run_dir / "checkpoints" / name)


# ---------------------------------------------------------------------------
# ms-swift
# ---------------------------------------------------------------------------
def _ms_swift_script(
    cfg: dict, recipe: recipes.TrainRecipe, run_dir: Path, train_file: Path, val_file: Path
) -> str:
    remote = str(cfg.get("executor", "local")).strip().lower() in {"ssh", "vast", "runpod"}
    train_type = str(cfg.get("train_type") or "lora")
    flags = recipe.flags
    model_ref = str(cfg.get("model_path") or "").strip() or str(cfg.get("model") or recipe.hf_repo)
    train_arg, val_arg = _dataset_args(cfg, remote=remote, train_file=train_file, val_file=val_file)
    out_dir = _output_dir(cfg, recipe, run_dir, train_type, remote=remote)
    if remote:
        # The script does `cd` into the toolchain's repo: paths relative to the synchronised
        # directory (`dataset/`, `checkpoints/`) would become paths of the repo. `$RUN_DIR` is
        # computed before the `cd`.
        train_arg = "$RUN_DIR/dataset/train.jsonl"
        val_arg = "$RUN_DIR/dataset/val.jsonl"
        out_dir = f"$RUN_DIR/checkpoints/{recipe.adapter_id}_{train_type}"
    workdir = _workdir(cfg, remote=remote, toolchain="ms-swift", adapter_id=recipe.adapter_id)

    env_lines = []
    # Qwen-VL token bounds (ms-swift `qwen3_vl`/`qwen3_5` env vars): declared per recipe.
    if flags.get("image_min_token_num"):
        env_lines.append(f"export IMAGE_MIN_TOKEN_NUM={int(flags['image_min_token_num'])}")
    if flags.get("image_max_token_num"):
        env_lines.append(f"export IMAGE_MAX_TOKEN_NUM={int(flags['image_max_token_num'])}")
    if cfg.get("max_pixels") and "max_pixels" in recipe.defaults:
        env_lines.append(f"export MAX_PIXELS={int(cfg['max_pixels'])}")
    # The weights cache is shared and persistent, not a folder of the run: a checkpoint is
    # immutable and downloading it again at every run costs tens of GB (and on a remote host the
    # run lives in /tmp, so it is lost on reboot). `model_cache` lets it be pointed explicitly
    # (data disk, NFS…).
    explicit_cache = str(cfg.get("model_cache") or "").strip()
    if remote:
        env_lines.append(
            f"export MODELSCOPE_CACHE={remote_shell_path(explicit_cache)}"
            if explicit_cache
            else 'export MODELSCOPE_CACHE="${MODELSCOPE_CACHE:-$HOME/.cache/modelscope}"'
        )
    else:
        env_lines.append(
            f"export MODELSCOPE_CACHE={shlex.quote(explicit_cache or str(config.ROOT_DIR / 'cache' / 'modelscope'))}"
        )

    args: list[str] = [
        f"  --model {shlex.quote(model_ref)} \\",
        f"  --model_type {recipe.swift_model_type} \\",
        f"  --template {recipe.swift_template} \\",
    ]
    if cfg.get("use_hf"):
        # The recipes' repos are HuggingFace: on a host outside China ModelScope is only a
        # slower mirror and may not have the checkpoint.
        args.append("  --use_hf true \\")
    if flags.get("attn_impl"):
        args.append('  --attn_impl "$ATTN" \\')
    args += [
        f'  --dataset "{train_arg}" \\',
        f'  --val_dataset "{val_arg}" \\',
        # The split is per page and Tabularium does it: ms-swift must not cut itself a 1% out of
        # the training set (default 0.01) and change the pages.
        "  --split_dataset_ratio 0.0 \\",
        "  --load_from_cache_file True \\",
        # With DeepSpeed the DataLoader workers cannot serialise the engine's hook (`Can't
        # pickle ... _module_forward_post_hook`): the run dies at the first batch. 0 workers is
        # slower but it runs; the official value 4 stays when DeepSpeed is not in use.
        f"  --dataloader_num_workers {0 if (flags.get('deepspeed') and not cfg.get('disable_deepspeed')) else 4} \\",
        "  --dataset_num_proc 4 \\",
        "  --dataset_shuffle True \\",
        "  --streaming False \\",
        f"  --max_length {int(cfg['max_length'])} \\",
        "  --truncation_strategy right \\",
    ]
    if cfg.get("max_pixels") and "max_pixels" in recipe.defaults:
        args.append(f"  --max_pixels {int(cfg['max_pixels'])} \\")
    if "packing" in flags:
        args.append('  --packing "$PACKING" \\')
    if "padding_free" in flags:
        args.append('  --padding_free "$PADDING_FREE" \\')
    args.append(f"  {recipe.tuner_flag} {train_type} \\")
    if train_type == "lora":
        args += [
            f"  --lora_rank {int(cfg['lora_rank'])} \\",
            f"  --lora_alpha {int(cfg['lora_alpha'])} \\",
            "  --target_modules all-linear \\",
        ]
    for key, cli in (
        ("freeze_vit", "freeze_vit"),
        ("freeze_aligner", "freeze_aligner"),
        ("freeze_llm", "freeze_llm"),
    ):
        if key in flags:
            value = cfg.get(key, flags[key]) if key == "freeze_vit" else flags[key]
            args.append(f"  --{cli} {'True' if value else 'False'} \\")
    if "gradient_checkpointing" in flags:
        args.append(
            f"  --gradient_checkpointing {'True' if flags['gradient_checkpointing'] else 'False'} \\"
        )
    if "vit_gradient_checkpointing" in flags:
        args.append(
            f"  --vit_gradient_checkpointing {'True' if flags['vit_gradient_checkpointing'] else 'False'} \\"
        )
    args += [
        f"  --torch_dtype {flags.get('torch_dtype', 'bfloat16')} \\",
    ]
    if flags.get("deepspeed") and not cfg.get("disable_deepspeed"):
        args.append(f"  --deepspeed {flags['deepspeed']} \\")
    args += [
        f"  --per_device_train_batch_size {int(cfg['batch_size'])} \\",
        f"  --per_device_eval_batch_size {int(flags.get('eval_batch_size', 2))} \\",
        f"  --gradient_accumulation_steps {int(cfg['grad_accum'])} \\",
        f"  --num_train_epochs {float(cfg['epochs']):g} \\",
        f"  --learning_rate {float(cfg['learning_rate']):g} \\",
        "  --warmup_ratio 0.05 \\",
        "  --lr_scheduler_type cosine \\",
        f"  --eval_steps {int(cfg['eval_steps'])} \\",
        f"  --save_steps {int(cfg['save_steps'])} \\",
        "  --save_total_limit 2 \\",
        "  --logging_steps 5 \\",
        "  --no_add_version \\",
        '  --output_dir "$output_dir" \\',
        "  $resume_options",
    ]
    command = "swift sft \\\n" + "\n".join(args)
    return (
        _preamble(cfg, remote=remote, toolchain="ms-swift", workdir=workdir)
        + "\n".join(env_lines)
        + "\n\n"
        + _attention(
            str(flags.get("attn_impl") or ""),
            packing=flags.get("packing"),
            padding_free=flags.get("padding_free"),
        )
        + "\n"
        + _resume_block(out_dir)
        + "\n"
        + command
        + "\n"
    )


# ---------------------------------------------------------------------------
# LLaMA-Factory (GLM-OCR)
# ---------------------------------------------------------------------------
def _llamafactory_yaml(cfg: dict, recipe: recipes.TrainRecipe, train_type: str) -> str:
    flags = recipe.flags
    model_ref = str(cfg.get("model_path") or cfg.get("model") or recipe.hf_repo)
    lines = [
        f"model_name_or_path: {json.dumps(model_ref)}",
        f"template: {recipe.llamafactory_template}",
        f"trust_remote_code: {'true' if flags.get('trust_remote_code', True) else 'false'}",
        "",
        "stage: sft",
        "do_train: true",
        "do_eval: true",
        f"finetuning_type: {train_type}",
    ]
    if train_type == "lora":
        lines += [
            f"lora_rank: {int(cfg['lora_rank'])}",
            f"lora_target: {flags.get('lora_target', 'all')}",
        ]
    else:
        lines += [
            f"freeze_vision_tower: {'true' if flags.get('freeze_vision_tower', True) else 'false'}",
            "freeze_multi_modal_projector: "
            f"{'true' if flags.get('freeze_multi_modal_projector', True) else 'false'}",
            f"freeze_language_model: {'true' if flags.get('freeze_language_model', False) else 'false'}",
        ]
    lines += [
        "",
        f"dataset: tabularium_{recipe.adapter_id}_train",
        f"eval_dataset: tabularium_{recipe.adapter_id}_val",
        f"cutoff_len: {int(cfg['max_length'])}",
        "preprocessing_num_workers: 8",
        "",
        "logging_steps: 5",
        f"save_steps: {int(cfg['save_steps'])}",
        "save_total_limit: 2",
        "plot_loss: true",
        "overwrite_output_dir: true",
        "report_to: none",
        "",
        f"per_device_train_batch_size: {int(cfg['batch_size'])}",
        "per_device_eval_batch_size: 2",
        f"gradient_accumulation_steps: {int(cfg['grad_accum'])}",
        f"learning_rate: {float(cfg['learning_rate']):g}",
        f"num_train_epochs: {float(cfg['epochs']):g}",
        f"lr_scheduler_type: {flags.get('lr_scheduler_type', 'cosine')}",
        f"warmup_ratio: {float(flags.get('warmup_ratio', 0.1)):g}",
        "bf16: true",
        f"eval_steps: {int(cfg['eval_steps'])}",
        "eval_strategy: steps",
    ]
    return "\n".join(lines) + "\n"


def _llama_factory_script(
    cfg: dict, recipe: recipes.TrainRecipe, run_dir: Path, train_file: Path, val_file: Path
) -> str:
    remote = str(cfg.get("executor", "local")).strip().lower() in {"ssh", "vast", "runpod"}
    train_type = str(cfg.get("train_type") or "lora")
    workdir = _workdir(cfg, remote=remote, toolchain="llama-factory", adapter_id=recipe.adapter_id)
    nproc = int(cfg.get("nproc") or 1)
    yaml_text = _llamafactory_yaml(cfg, recipe, train_type)
    output_rel = f"checkpoints/{recipe.adapter_id}_{train_type}"
    launch = 'DISABLE_VERSION_CHECK=1 llamafactory-cli train "$RUN_DIR/train_llamafactory.yaml"'
    if nproc > 1:
        launch = (
            f"DISABLE_VERSION_CHECK=1 FORCE_TORCHRUN=1 NNODES=1 NPROC_PER_NODE={nproc} \\\n"
            '  llamafactory-cli train "$RUN_DIR/train_llamafactory.yaml" \\\n'
            "  --deepspeed examples/deepspeed/ds_z2_config.json"
        )
    return (
        _preamble(cfg, remote=remote, toolchain="llama-factory", workdir=workdir)
        + "\n"
        # Single-quoted heredoc disables all bash expansion on user-controlled values; `$RUN_DIR`
        # paths are appended via Python with JSON quoting so LLaMA-Factory receives absolute paths.
        + "{\n"
        + "  cat <<'YAML'\n"
        + yaml_text
        + "YAML\n"
        + "  python -c 'import json, sys; "
        + 'print("dataset_dir:", json.dumps(sys.argv[1] + "/dataset")); '
        + 'print("output_dir:", json.dumps(sys.argv[1] + "/" + sys.argv[2]))\' '
        + f'"$RUN_DIR" {shlex.quote(output_rel)}\n'
        + '} > "$RUN_DIR/train_llamafactory.yaml"\n\n'
        + launch
        + "\n"
    )


# ---------------------------------------------------------------------------
# PaddleFormers (PaddleOCR-VL)
# ---------------------------------------------------------------------------
def _paddleformers_script(
    cfg: dict, recipe: recipes.TrainRecipe, run_dir: Path, train_file: Path, val_file: Path
) -> str:
    remote = str(cfg.get("executor", "local")).strip().lower() in {"ssh", "vast", "runpod"}
    train_type = str(cfg.get("train_type") or "full")
    config_file = recipe.paddleformers_config.get(train_type)
    if not config_file:
        raise NotImplementedError(
            f"PaddleFormers does not document '{train_type}' training for '{recipe.adapter_id}'; "
            f"official doc: {recipe.official_doc}"
        )
    workdir = _workdir(cfg, remote=remote, toolchain="paddleformers", adapter_id=recipe.adapter_id)
    train_arg, val_arg = _dataset_args(cfg, remote=remote, train_file=train_file, val_file=val_file)
    out_dir = _output_dir(cfg, recipe, run_dir, train_type, remote=remote)
    flags = recipe.flags
    pre_alloc = flags.get("pre_alloc_memory") or {}
    pre_alloc_value = pre_alloc.get(train_type) if isinstance(pre_alloc, dict) else pre_alloc

    # On a remote host the local paths do not exist: the script runs from the synchronised
    # folder, so only the fixed `$RUN_DIR/` prefix expands while the suffix is shell-quoted.
    def run_path(value: str) -> str:
        if not remote:
            return shlex.quote(value)
        if value == "$RUN_DIR" or value.startswith("$RUN_DIR/"):
            return _shell_path(value)
        return f'"$RUN_DIR/"{shlex.quote(value)}' if value else '"$RUN_DIR/"'

    overrides = [
        f"model_name_or_path={shlex.quote(str(cfg.get('model_path') or cfg.get('model') or recipe.hf_repo))}",
        f"train_dataset_path={run_path(train_arg)}",
        f"eval_dataset_path={run_path(val_arg)}",
        f"output_dir={run_path(out_dir)}",
        f"max_seq_len={int(cfg['max_length'])}",
        f"per_device_train_batch_size={int(cfg['batch_size'])}",
        f"gradient_accumulation_steps={int(cfg['grad_accum'])}",
        f"learning_rate={float(cfg['learning_rate']):g}",
        f"num_train_epochs={float(cfg['epochs']):g}",
        f"save_steps={int(cfg['save_steps'])}",
        f"eval_steps={int(cfg['eval_steps'])}",
        "logging_steps=5",
    ]
    if train_type == "lora":
        overrides.append(f"lora_rank={int(cfg['lora_rank'])}")
    if pre_alloc_value:
        overrides.append(f"pre_alloc_memory={int(pre_alloc_value)}")
    command = (
        "paddleformers-cli train \\\n"
        f"  {config_file} \\\n" + "".join(f"  {arg} \\\n" for arg in overrides)
    ).rstrip(" \\\n")
    return (
        # PaddleFormers uses all the visible GPUs and discards NPROC_PER_NODE: it must not be
        # exported, so as not to suggest a parallelism it does not control.
        _preamble(cfg, remote=remote, toolchain="paddleformers", workdir=workdir, nproc_env=False)
        + "\n"
        + command
        + "\n"
    )


# ---------------------------------------------------------------------------
# PaddleX (PP-DocLayoutV3)
# ---------------------------------------------------------------------------
# `main.py` (`Engine().run()`) with two in-process patches, the vendor tree untouched.
# 1. PaddleX 3.7 `instance_seg.model.evaluate` calls len() on the device ids, which are None
#    on "cpu" (an empty list means the same single device).
# 2. The PaddleDetection config picks `best_model` by `target_metrics: mask`, but its metric
#    runs with `eval_mask: False`, so mask AP is never computed: every epoch scored 0 and
#    `best_model` was simply the last one (run_1795177808184, 2026-11-20). The detector is
#    used for its boxes, so the best epoch is chosen on bbox AP.
# shortcut: drop each patch when PaddleX fixes it upstream.
_PADDLEX_MAIN = """from paddlex.engine import Engine
from paddlex.repo_apis.PaddleDetection_api.instance_seg import config as instance_config
from paddlex.repo_apis.PaddleDetection_api.instance_seg import model as instance_seg
_parse_device = instance_seg.parse_device
instance_seg.parse_device = lambda device: (lambda kind, ids: (kind, ids or []))(*_parse_device(device))
_dump = instance_config.InstanceSegConfig.dump
def _dump_bbox(self, config_path):
    self._dict["target_metrics"] = "bbox"
    return _dump(self, config_path)
instance_config.InstanceSegConfig.dump = _dump_bbox
Engine().run()
"""


def _paddlex_script(
    cfg: dict, recipe: recipes.TrainRecipe, run_dir: Path, train_file: Path, val_file: Path
) -> str:
    """check_dataset -> evaluate the official weights -> train -> evaluate best_model.

    Both evaluations use the vendor's metric on the same val split, so the run says what
    fine-tuning changed. `Global.output` sits under `checkpoints/`, the folder a remote run
    brings home.
    """
    from ..models import pp_doclayoutv3 as detector

    if str(cfg.get("resume_run_id") or "").strip():
        raise NotImplementedError(
            "PP-DocLayoutV3: resuming a run is not supported yet; start a new run"
        )
    remote = str(cfg.get("executor", "local")).strip().lower() in {"ssh", "vast", "runpod"}
    workdir = _workdir(cfg, remote=remote, toolchain="paddlex", adapter_id=recipe.adapter_id)
    dataset = '"$RUN_DIR/dataset"' if remote else shlex.quote(str(train_file.parent.parent))
    out_dir = _output_dir(cfg, recipe, run_dir, "full", remote=remote)
    if remote:
        if out_dir == "$RUN_DIR" or out_dir.startswith("$RUN_DIR/"):
            output = _shell_path(out_dir)
        else:
            output = f'"$RUN_DIR/"{shlex.quote(out_dir)}' if out_dir else '"$RUN_DIR/"'
    else:
        output = shlex.quote(out_dir)
    flags = recipe.flags
    url = str(flags["pretrained_weights"])
    # `Evaluate.weight_path` must be a local file (PaddleX takes its abspath), so the official
    # weights are fetched once into the shared PaddleX cache, never into the run.
    weights = str(cfg.get("model_path") or "").strip()
    fetch = []
    if not weights:
        weights = "$WEIGHTS"
        fetch = [
            f'WEIGHTS="${{PADDLE_PDX_CACHE_HOME:-$HOME/.paddlex}}/official_pretrained_model/{url.rsplit("/", 1)[-1]}"',
            'if [ ! -s "$WEIGHTS" ]; then',
            '  mkdir -p "$(dirname "$WEIGHTS")"',
            f'  python -c "import sys, urllib.request; urllib.request.urlretrieve(sys.argv[1], sys.argv[2] + \'.part\')" {shlex.quote(url)} "$WEIGHTS"',
            '  mv "$WEIGHTS.part" "$WEIGHTS"',
            "fi",
        ]
    weights_arg = '"$WEIGHTS"' if weights == "$WEIGHTS" else shlex.quote(weights)
    gpus = str(cfg.get("gpus") or "0")
    train = [
        f"Train.epochs_iters={int(cfg['epochs'])}",
        f"Train.batch_size={int(cfg['batch_size'])}",
        f"Train.learning_rate={float(cfg['learning_rate']):g}",
        f"Train.warmup_steps={int(cfg['warmup_steps'])}",
        f"Train.log_interval={int(cfg['log_interval'])}",
        f"Train.eval_interval={int(cfg['eval_interval'])}",
        f"Train.pretrain_weight_path={weights_arg}",
    ]
    lines = [
        _preamble(cfg, remote=remote, toolchain="paddlex", workdir=workdir, nproc_env=False),
        f"CONFIG={shlex.quote(str(flags['paddlex_config']))}",
        f"DATA={dataset}",
        f"OUT={output}",
        # A registered training device of the module: GPU when this paddle has CUDA, else CPU.
        f"DEVICE=$(python -c \"import sys, paddle; print('gpu:' + sys.argv[1] if paddle.device.is_compiled_with_cuda() else 'cpu')\" {shlex.quote(gpus)})",
        'echo ">> PaddleX device: $DEVICE"',
        *fetch,
        # Run from the PaddleX checkout (its `paddlex/` package), as `python main.py` would.
        "pdx() {",
        '  python - -c "$CONFIG" -o Global.dataset_dir="$DATA" -o Global.device="$DEVICE" \\',
        f"    -o Train.num_classes={int(flags['num_classes'])} \"$@\" <<'PY'",
        _PADDLEX_MAIN.rstrip(),
        "PY",
        "}",
        # PaddleX writes `<Global.output>/evaluate_result.json`; the run keeps a copy.
        "pdx_eval() {",
        '  local name="$1"; shift',
        '  pdx -o Global.mode=evaluate -o Global.output="$OUT/$name" "$@"',
        '  cp "$OUT/$name/evaluate_result.json" "$RUN_DIR/$name.json"',
        '  echo ">> $name: $(cat "$RUN_DIR/$name.json" | tr -d "\\n ")"',
        "}",
        "",
        'pdx -o Global.mode=check_dataset -o Global.output="$OUT/check_dataset"',
        'echo ">> evaluate the official weights on the val split"',
        f"pdx_eval eval_base -o Evaluate.weight_path={weights_arg}",
        'pdx -o Global.mode=train -o Global.output="$OUT" \\',
        "".join(f"  -o {arg} \\\n" for arg in train).rstrip(" \\\n"),
        'echo ">> evaluate best_model on the val split"',
        f'pdx_eval eval_trained -o Evaluate.weight_path="$OUT/{detector.BEST_WEIGHTS}"',
        f'test -f "$OUT/{detector.INFERENCE_DIR}/inference.yml"',
        f'echo ">> layout checkpoint: $OUT/{detector.INFERENCE_DIR}"',
    ]
    return "\n".join(lines) + "\n"


def generate_script(cfg: dict, run_dir: Path, train_file: Path, val_file: Path) -> str:
    """Script of the adapter's recipe, in the toolchain the vendor documents."""
    recipe, effective, train_type = resolve_config(cfg)
    run_dir = Path(run_dir)
    if recipe.toolchain == "ms-swift":
        return _ms_swift_script(effective, recipe, run_dir, train_file, val_file)
    if recipe.toolchain == "llama-factory":
        return _llama_factory_script(effective, recipe, run_dir, train_file, val_file)
    if recipe.toolchain == "paddleformers":
        return _paddleformers_script(effective, recipe, run_dir, train_file, val_file)
    if recipe.toolchain == "paddlex":
        return _paddlex_script(effective, recipe, run_dir, train_file, val_file)
    raise NotImplementedError(
        f"toolchain '{recipe.toolchain}' not run by this generator (data view "
        f"'{recipe.data_view}'); official doc: {recipe.official_doc}"
    )
