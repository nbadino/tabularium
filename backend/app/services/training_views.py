"""Data views per training toolchain.

Tabularium's canonical dataset (`dataset_builder.py`) is the only source of truth: one family
per file, per-page split, 0–1000 coordinates, tables in OTSL. Every toolchain, however, wants a
different form of the same samples:

| View | File | Consumers |
|---|---|---|
| `ms-swift-jsonl` | `train.jsonl`, `val.jsonl` | MonkeyOCRv2, Qwen3-VL, Unlimited-OCR-2, DeepSeek-OCR-2, dots.ocr, MinerU2.5 |
| `paddleformers-messages` | `train.jsonl`, `val.jsonl` | PaddleOCR-VL (`paddleformers-cli`) |
| `llamafactory-sharegpt` | `train.json`, `val.json`, `dataset_info.json` | GLM-OCR (`llamafactory-cli`) |
| `paddlex-layout` | `images/`, `images_mask/`, `annotations/instance_{train,val}.json` | PP-DocLayoutV3 (PaddleX) |

The view **does not rewrite the target**: it changes only the prompt when the vendor imposes its
own (GLM-OCR and PaddleOCR-VL publish training prompts different from the inference ones) and
discards the families that model cannot produce (layout for the models without bboxes). A
missing target or an empty family is not invented: the view's manifest declares them and the
preflight reads them.

For ms-swift and PaddleFormers the images stay at the absolute paths of the crops already
generated: copying them for every run would duplicate gigabytes without changing a byte. The
exception is LLaMA-Factory: the GLM-OCR doc wants the paths **relative** to the `dataset_dir`
(like `data/` in the repo), so the GLM view always materialises the pixels in `dataset/images/`
and writes `images/<file>`. Remote training materialises the pixels too, with the prefix the
host will see (`images_prefix`), so the run is self-sufficient and the executor synchronises it
together with the script.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
from dataclasses import dataclass, field
from pathlib import Path

from .model_adapters import get_adapter
from .train_recipes import TrainRecipe


@dataclass
class DataView:
    """Outcome of materialising a view."""

    view: str
    train: Path
    val: Path
    files: list[Path] = field(default_factory=list)
    counts: dict[str, dict[str, int]] = field(default_factory=dict)
    prompts_replaced: dict[str, str] = field(default_factory=dict)
    skipped_families: tuple[str, ...] = ()
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "view": self.view,
            "train": str(self.train),
            "val": str(self.val),
            "files": [str(path) for path in self.files],
            "counts": self.counts,
            "prompts_replaced": self.prompts_replaced,
            "skipped_families": list(self.skipped_families),
            "warnings": self.warnings,
        }


def _rewrite_prompt(row: dict, prompt: str | None, images: list[str]) -> dict:
    """Replace only the user prompt, preserving target and images.

    The number of `<image>` must stay equal to that of `images` (ms-swift contract, see
    docs/spec/10-official-conventions.md): the prefix is rebuilt from the data, it is not
    assumed that the adapter's prompt already contains it.
    """
    if prompt is None:
        return row
    messages = list(row.get("messages") or [])
    if not messages:
        return row
    messages[0] = {**messages[0], "content": "<image>" * len(images) + prompt}
    return {**row, "messages": messages}


def _read_family(source: Path, family: str, split: str) -> list[dict]:
    path = source / f"{family}_{split}.jsonl"
    if not path.is_file():
        return []
    rows: list[dict] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            rows.append(json.loads(line))
    return rows


def _sharegpt_row(row: dict) -> dict:
    """LLaMA-Factory format: `messages` with role/content (like the GLM doc)."""
    messages = [
        {"role": item.get("role"), "content": item.get("content", "")}
        for item in row.get("messages") or []
        if item.get("role") in {"user", "assistant", "system"}
    ]
    return {"messages": messages, "images": list(row.get("images") or [])}


_FAMILY_TASK = {
    "layout": "layout",
    "text_rec": "text",
    "table": "table",
    "formula": "formula",
}


def training_prompts(recipe: TrainRecipe) -> dict[str, str]:
    """Prompt with which *this* model will see the family at inference.

    The canonical dataset may have been built with another adapter: the view must realign the
    prompts to the model being trained, otherwise a Monkey run trained on a dataset built for
    GLM would learn "Text Recognition:" and at runtime would receive the canonical sentence. The
    recipe always wins; without an override the prompts of the model's adapter are used.
    """
    prompts: dict[str, str] = {}
    if recipe.prompts:
        prompts.update(recipe.prompts)
    try:
        adapter = get_adapter(recipe.adapter_id)
    except ValueError:
        return prompts
    for family, task in _FAMILY_TASK.items():
        if family in prompts:
            continue
        try:
            prompt = adapter.prompt_for(task)
        except (NotImplementedError, ValueError):
            continue
        if prompt:
            prompts[family] = prompt
    return prompts


def _materialize_images(rows: list[dict], destination_dir: Path, prefix: str) -> None:
    """Copy (or link) the pixels into the run and rewrite the paths for the remote host.

    The name includes a hash of the source path: two crops of different families can have the
    same name. `os.link` avoids duplicating the bytes when source and destination are on the
    same filesystem; the fallback is a copy. A missing image is an explicit error: a JSONL that
    points to nothing trains until the first batch and then dies.
    """
    images_dir = destination_dir / "images"
    images_dir.mkdir(parents=True, exist_ok=True)
    for row in rows:
        rewritten: list[str] = []
        for value in row.get("images") or []:
            source = Path(value)
            if not source.is_file():
                raise FileNotFoundError(f"dataset image not found: {source}")
            digest = hashlib.sha1(str(source).encode("utf-8")).hexdigest()[:12]
            target = images_dir / f"{digest}_{source.name}"
            if not target.exists():
                try:
                    os.link(source, target)
                except OSError:
                    shutil.copy2(source, target)
            rewritten.append(f"{prefix.rstrip('/')}/{target.name}")
        row["images"] = rewritten


def build_view(
    recipe: TrainRecipe,
    source_dir: Path,
    destination_dir: Path,
    *,
    images_prefix: str | None = None,
) -> DataView:
    """Write the run's files in the form of the recipe's toolchain.

    `source_dir` is the immutable snapshot of the canonical dataset. `destination_dir` is the
    run's folder: the view lives there, so two runs do not overwrite each other and the recipe's
    manifest can hash what was really read.
    """
    destination_dir.mkdir(parents=True, exist_ok=True)
    view = recipe.data_view
    if view == "paddlex-layout":
        return _paddlex_layout_view(recipe, source_dir, destination_dir)
    prompts = training_prompts(recipe)
    families = [family for family in recipe.families]

    if view in {"ms-swift-jsonl", "paddleformers-messages"}:
        return _messages_view(recipe, source_dir, destination_dir, families, prompts, images_prefix)
    if view == "llamafactory-sharegpt":
        return _sharegpt_view(recipe, source_dir, destination_dir, families, prompts, images_prefix)
    raise ValueError(
        f"data view '{view}' unknown for '{recipe.adapter_id}': a recipe without a view cannot be "
        "run"
    )


def _messages_view(
    recipe: TrainRecipe,
    source_dir: Path,
    destination_dir: Path,
    families: list[str],
    prompts: dict[str, str],
    images_prefix: str | None,
) -> DataView:
    result = DataView(
        view=recipe.data_view,
        train=destination_dir / "train.jsonl",
        val=destination_dir / "val.jsonl",
    )
    counts: dict[str, dict[str, int]] = {}
    replaced: dict[str, str] = {}
    for split in ("train", "val"):
        rows: list[dict] = []
        for family in families:
            family_rows = _read_family(source_dir, family, split)
            counts.setdefault(family, {})[split] = len(family_rows)
            prompt = prompts.get(family)
            if prompt:
                replaced[family] = prompt
            for row in family_rows:
                images = list(row.get("images") or [])
                rows.append(_rewrite_prompt(row, prompt, images))
        if images_prefix:
            _materialize_images(rows, destination_dir, images_prefix)
        target = getattr(result, split)
        with target.open("w", encoding="utf-8") as handle:
            for row in rows:
                handle.write(json.dumps(row, ensure_ascii=False) + "\n")
    result.files = [result.train, result.val]
    result.counts = counts
    result.prompts_replaced = replaced
    missing = [family for family in families if not counts.get(family, {}).get("train")]
    if missing:
        result.warnings.append("empty families in the dataset: " + ", ".join(missing))
    return result


def _sharegpt_view(
    recipe: TrainRecipe,
    source_dir: Path,
    destination_dir: Path,
    families: list[str],
    prompts: dict[str, str],
    images_prefix: str | None,
) -> DataView:
    result = DataView(
        view=recipe.data_view,
        train=destination_dir / "train.json",
        val=destination_dir / "val.json",
    )
    counts: dict[str, dict[str, int]] = {}
    replaced: dict[str, str] = {}
    for split in ("train", "val"):
        rows: list[dict] = []
        for family in families:
            family_rows = _read_family(source_dir, family, split)
            counts.setdefault(family, {})[split] = len(family_rows)
            prompt = prompts.get(family)
            if prompt:
                replaced[family] = prompt
            for row in family_rows:
                images = list(row.get("images") or [])
                rows.append(_sharegpt_row(_rewrite_prompt(row, prompt, images)))
        # GLM-OCR/LLaMA-Factory resolves image paths relative to the `dataset_dir` (the official
        # doc wants them relative to `data/`), it does not accept the absolute path of the
        # canonical crops. So they are always materialised inside the run and `images/<file>` is
        # written.
        _materialize_images(rows, destination_dir, "images")
        getattr(result, split).write_text(
            json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    dataset_info = {
        f"tabularium_{recipe.adapter_id}_train": {
            "file_name": result.train.name,
            "formatting": "sharegpt",
            "columns": {"messages": "messages", "images": "images"},
            "tags": {
                "role_tag": "role",
                "content_tag": "content",
                "user_tag": "user",
                "assistant_tag": "assistant",
            },
        },
        f"tabularium_{recipe.adapter_id}_val": {
            "file_name": result.val.name,
            "formatting": "sharegpt",
            "columns": {"messages": "messages", "images": "images"},
            "tags": {
                "role_tag": "role",
                "content_tag": "content",
                "user_tag": "user",
                "assistant_tag": "assistant",
            },
        },
    }
    info_path = destination_dir / "dataset_info.json"
    info_path.write_text(json.dumps(dataset_info, ensure_ascii=False, indent=2), encoding="utf-8")
    result.files = [result.train, result.val, info_path]
    result.counts = counts
    result.prompts_replaced = replaced
    missing = [family for family in families if not counts.get(family, {}).get("train")]
    if missing:
        result.warnings.append("empty families in the dataset: " + ", ".join(missing))
    return result


def _paddlex_layout_view(recipe: TrainRecipe, source_dir: Path, destination_dir: Path) -> DataView:
    """The snapshot's layout family as a PaddleX layout-analysis dataset.

    The snapshot keeps boxes on the 0-1000 grid of the page image; PaddleX wants pixels,
    so each box is scaled by the image's own size (the detector resizes to 800 px, finer
    than the grid). Pixels are always linked into the run: the folder is `Global.dataset_dir`
    as it is, locally and on a remote host. A label with no PP-DocLayoutV3 category stops
    the view: training on a page with an unlabelled region would teach it to ignore ink.
    """
    from PIL import Image

    from . import paddle_dataset

    result = DataView(
        view=recipe.data_view,
        train=destination_dir / "annotations" / "instance_train.json",
        val=destination_dir / "annotations" / "instance_val.json",
    )
    names: dict[str, str] = {}
    unmapped: set[str] = set()
    for split in ("train", "val"):
        pages: list[dict] = []
        for index, row in enumerate(_read_family(source_dir, "layout", split)):
            source = Path((row.get("images") or [""])[0])
            if not source.is_file():
                raise FileNotFoundError(f"dataset image not found: {source}")
            with Image.open(source) as image:
                width, height = image.size
            items = json.loads(row["messages"][-1]["content"])
            if str(source) not in names:
                digest = hashlib.sha1(str(source).encode("utf-8")).hexdigest()[:12]
                names[str(source)] = paddle_dataset.link_layout_image(
                    destination_dir, source, f"{digest}_{source.name}"
                )
            pages.append(
                {
                    "id": index,
                    "file_name": names[str(source)],
                    "width": width,
                    "height": height,
                    "boxes": [
                        (
                            str(item["label"]),
                            [
                                round(item["bbox"][0] / 1000 * width, 1),
                                round(item["bbox"][1] / 1000 * height, 1),
                                round(item["bbox"][2] / 1000 * width, 1),
                                round(item["bbox"][3] / 1000 * height, 1),
                            ],
                        )
                        for item in items
                    ],
                }
            )
        coco, missing = paddle_dataset.layout_coco(pages)
        unmapped.update(missing)
        paddle_dataset.write_layout_split(destination_dir, split, coco)
        result.counts.setdefault("layout", {})[split] = len(pages)
    if unmapped:
        raise ValueError(
            "labels without a PP-DocLayoutV3 category (declare them in "
            "models/pp_doclayoutv3.py CATEGORY_FOR_LABEL): " + ", ".join(sorted(unmapped))
        )
    if not result.counts["layout"]["train"]:
        result.warnings.append("empty families in the dataset: layout")
    result.files = [result.train, result.val]
    return result
