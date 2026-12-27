"""The data views per toolchain: same gold, different form (M18).

The point of these tests is not the file: it is that **the target does not change**. The prompt
changes when the vendor imposes its own, the containers change (`messages` vs `conversations`,
JSONL vs JSON), but the transcribed content and the image must be the same. A view that rewrites
the target is a different dataset in disguise.
"""

from __future__ import annotations

import json
from pathlib import Path

from app.services import train_recipes
from app.services.training_views import build_view


def _canonical_dataset(root: Path) -> Path:
    """A minimal canonical dataset: one family per file, train/val split."""
    root.mkdir(parents=True, exist_ok=True)
    source_images = root / "source-images"
    source_images.mkdir()
    for name in ("p1.png", "crop-text.png", "crop-table.png", "crop-formula.png"):
        (source_images / name).write_bytes(b"\x89PNG\r\n\x1a\nnot-really")
    rows = {
        "layout": {
            "images": [str(source_images / "p1.png")],
            "messages": [
                {
                    "role": "user",
                    "content": "<image>Please output the categories and coordinates of the document elements in reading order.",
                },
                {"role": "assistant", "content": '[{"bbox":[1,2,3,4],"label":"Text"}]'},
            ],
        },
        "text_rec": {
            "images": [str(source_images / "crop-text.png")],
            "messages": [
                {
                    "role": "user",
                    "content": "<image>Please output the text content from the image.",
                },
                {"role": "assistant", "content": "Abava (m. tank) Ru 71"},
            ],
        },
        "table": {
            "images": [str(source_images / "crop-table.png")],
            "messages": [
                {
                    "role": "user",
                    "content": "<image>Please extract the table from the image and represent it in OTSL format.",
                },
                {"role": "assistant", "content": "<fcel>Abava<fcel>Ru<nl><fcel>71<ecel><nl>"},
            ],
        },
        "formula": {
            "images": [str(source_images / "crop-formula.png")],
            "messages": [
                {
                    "role": "user",
                    "content": "<image>Please write out the expression of the formula in the image using LaTeX format.",
                },
                {"role": "assistant", "content": "$C_{0}$"},
            ],
        },
    }
    for family, row in rows.items():
        for split in ("train", "val"):
            (root / f"{family}_{split}.jsonl").write_text(
                json.dumps(row, ensure_ascii=False) + "\n", encoding="utf-8"
            )
    return root


def test_llamafactory_view_uses_official_glm_prompts_and_drops_layout(tmp_path: Path):
    recipe = train_recipes.get_recipe("glm-ocr")
    assert recipe is not None
    source = _canonical_dataset(tmp_path / "canonical")
    destination = tmp_path / "view"
    view = build_view(recipe, source, destination)

    rows = json.loads(view.train.read_text(encoding="utf-8"))
    assert rows, "the GLM view must not be empty"
    # No layout: GLM-OCR does not produce bboxes, training it on layout would teach an output
    # its protocol does not have.
    assert all("coordinates" not in row["messages"][0]["content"] for row in rows)
    prompts = {row["messages"][0]["content"] for row in rows}
    assert "<image>Text Recognition:" in prompts
    assert "<image>Table Recognition:" in prompts
    assert "<image>Formula Recognition:" in prompts
    # The target stays the canonical one, it is not regenerated.
    table = next(row for row in rows if "Table Recognition" in row["messages"][0]["content"])
    assert table["messages"][1]["content"].startswith("<fcel>Abava")
    assert table["images"][0].startswith("images/")
    assert (destination / table["images"][0]).is_file()
    # The dataset_info is the one LLaMA-Factory reads from the dataset_dir.
    info = json.loads((destination / "dataset_info.json").read_text(encoding="utf-8"))
    entry = info["tabularium_glm-ocr_train"]
    assert entry["file_name"] == "train.json"
    assert entry["formatting"] == "sharegpt"
    assert entry["tags"]["user_tag"] == "user"
    assert "layout" not in view.counts, "layout does not enter the GLM dataset"
    assert view.counts["table"]["train"] == 1


def test_paddleformers_view_uses_official_prompts_in_messages_shape(tmp_path: Path):
    recipe = train_recipes.get_recipe("paddleocr-vl")
    assert recipe is not None
    source = _canonical_dataset(tmp_path / "canonical")
    view = build_view(recipe, source, tmp_path / "view")
    rows = [json.loads(line) for line in view.train.read_text(encoding="utf-8").splitlines()]
    prompts = {row["messages"][0]["content"] for row in rows}
    assert "<image>OCR:" in prompts
    assert "<image>Table Recognition:" in prompts
    # The form is that of ms-swift/PaddleFormers: messages + images.
    assert all(set(row) == {"messages", "images"} for row in rows)
    assert all(row["messages"][0]["role"] == "user" for row in rows)
    assert "layout" not in view.counts


def test_msswift_view_keeps_the_adapter_prompt(tmp_path: Path):
    recipe = train_recipes.get_recipe("monkeyocrv2-parsing")
    assert recipe is not None
    source = _canonical_dataset(tmp_path / "canonical")
    view = build_view(recipe, source, tmp_path / "view")
    rows = [json.loads(line) for line in view.train.read_text(encoding="utf-8").splitlines()]
    # Four families × train: layout stays, the prompt is not rewritten.
    assert view.counts == {
        family: {"train": 1, "val": 1} for family in ("layout", "text_rec", "table", "formula")
    }
    assert any("represent it in OTSL format" in row["messages"][0]["content"] for row in rows)
    # The view rewrites the prompt even when it coincides: so a dataset built for another model
    # does not carry its prompts into this run.
    assert "layout" in view.prompts_replaced


def test_view_realigns_prompts_to_the_trained_model(tmp_path: Path):
    """Dataset costruito per GLM, training Monkey: i prompt tornano canonici."""
    source = _canonical_dataset(tmp_path / "canonical")
    # Simulate a build made with the GLM adapter.
    for path in source.glob("*.jsonl"):
        row = json.loads(path.read_text(encoding="utf-8"))
        row["messages"][0]["content"] = "<image>Text Recognition:"
        path.write_text(json.dumps(row, ensure_ascii=False) + "\n", encoding="utf-8")
    view = build_view(train_recipes.get_recipe("monkeyocrv2-parsing"), source, tmp_path / "view")
    rows = [json.loads(line) for line in view.train.read_text(encoding="utf-8").splitlines()]
    assert all("Text Recognition:" not in row["messages"][0]["content"] for row in rows)
    assert any(
        row["messages"][0]["content"].startswith("<image>Please output the text") for row in rows
    )


def test_missing_family_is_declared_not_invented(tmp_path: Path):
    recipe = train_recipes.get_recipe("glm-ocr")
    assert recipe is not None
    source = _canonical_dataset(tmp_path / "canonical")
    (source / "table_train.jsonl").unlink()
    view = build_view(recipe, source, tmp_path / "view")
    assert view.counts["table"]["train"] == 0
    assert any("table" in warning for warning in view.warnings)


def test_remote_view_materializes_images_and_rewrites_the_prefix(tmp_path: Path):
    """On a remote host the local crops do not exist: the run must bring them along."""
    recipe = train_recipes.get_recipe("monkeyocrv2-parsing")
    assert recipe is not None
    source = _canonical_dataset(tmp_path / "canonical")
    image = tmp_path / "crops" / "crop.png"
    image.parent.mkdir()
    image.write_bytes(b"\x89PNG\r\n\x1a\nnot-really")
    for path in source.glob("*.jsonl"):
        row = json.loads(path.read_text(encoding="utf-8"))
        row["images"] = [str(image)]
        path.write_text(json.dumps(row, ensure_ascii=False) + "\n", encoding="utf-8")

    destination = tmp_path / "view"
    prefix = "/tmp/tabularium-runs/run_1/dataset/images"
    view = build_view(recipe, source, destination, images_prefix=prefix)

    rows = [json.loads(line) for line in view.train.read_text(encoding="utf-8").splitlines()]
    assert rows
    for row in rows:
        assert len(row["images"]) == 1
        assert row["images"][0].startswith(prefix + "/")
        materialized = destination / "images" / Path(row["images"][0]).name
        assert materialized.is_file()
        assert materialized.read_bytes() == image.read_bytes()
    # The same source is materialised only once, not once per family.
    assert len(list((destination / "images").iterdir())) == 1


def test_remote_view_fails_loudly_on_a_missing_crop(tmp_path: Path):
    recipe = train_recipes.get_recipe("glm-ocr")
    assert recipe is not None
    source = _canonical_dataset(tmp_path / "canonical")
    for path in source.glob("*.jsonl"):
        row = json.loads(path.read_text(encoding="utf-8"))
        row["images"] = [str(tmp_path / "does-not-exist.png")]
        path.write_text(json.dumps(row, ensure_ascii=False) + "\n", encoding="utf-8")
    import pytest

    with pytest.raises(FileNotFoundError, match="dataset image not found"):
        build_view(recipe, source, tmp_path / "view", images_prefix="/remote/images")
