"""Seed a pre-annotated historical sample project (1908–13 Aden trade table)."""

from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any

from .. import config
from ..adapters import annotations
from ..adapters import projects as projectstore
from ..errors import AppError
from . import scan as scanmod

SAMPLE_PROJECT_NAME = "Aden Trade Sample (1908–13)"
SAMPLE_IMAGE_NAME = "aden-trade.jpg"
SAMPLE_IMAGE_PATH = Path(__file__).resolve().parents[1] / "assets" / "sample" / SAMPLE_IMAGE_NAME

_SAMPLE_YEARS = ("1908-09", "1909-10", "1910-11", "1911-12", "1912-13")

# Verified transcription from the 1912-13 Annual Statement of Sea-borne Trade
# (value of the trade of Aden, in pounds), matching frontend/src/pages/about/adenTrade.ts.
_SAMPLE_ROWS: tuple[tuple[str | None, str, tuple[int, ...]], ...] = (
    ("Imports", "Merchandise", (2805262, 2956054, 3106131, 3296658, 3970884)),
    (None, "Treasure", (475124, 518112, 438424, 814601, 410236)),
    (None, "Total", (3280386, 3474166, 3544555, 4111259, 4381120)),
    ("Exports", "Merchandise", (2580774, 2621781, 2671480, 2938327, 3560542)),
    (None, "Treasure", (496342, 537031, 518304, 809227, 790288)),
    (None, "Total", (3077116, 3158812, 3189784, 3747554, 4350830)),
    ("Grand Total Imports and Exports", "", (6357502, 6632978, 6734339, 7858813, 8731950)),
)


def build_sample_table_grid() -> dict[str, Any]:
    """Return the logical table grid (8 rows × 7 columns) for the Aden trade scan."""
    cells: list[dict[str, Any]] = [
        {"r": 0, "c": 0, "rowspan": 1, "colspan": 2, "text": ""},
    ]
    for col_offset, year in enumerate(_SAMPLE_YEARS):
        cells.append({"r": 0, "c": 2 + col_offset, "rowspan": 1, "colspan": 1, "text": year})

    for row_idx, (group, label, values) in enumerate(_SAMPLE_ROWS, start=1):
        if group == "Grand Total Imports and Exports":
            cells.append({"r": row_idx, "c": 0, "rowspan": 1, "colspan": 2, "text": group})
        else:
            if group is not None:
                cells.append({"r": row_idx, "c": 0, "rowspan": 3, "colspan": 1, "text": group})
            cells.append({"r": row_idx, "c": 1, "rowspan": 1, "colspan": 1, "text": label})
        for col_offset, value in enumerate(values):
            cells.append(
                {
                    "r": row_idx,
                    "c": 2 + col_offset,
                    "rowspan": 1,
                    "colspan": 1,
                    "text": f"{value:,}",
                }
            )

    return {
        "rows": 1 + len(_SAMPLE_ROWS),
        "cols": 2 + len(_SAMPLE_YEARS),
        "phantom_cols": [],
        "cells": cells,
    }


def create_sample_project(user: dict[str, Any]) -> int:
    """Create a self-contained sample project with one pre-annotated Aden trade table page.

    Each call copies the bundled scan into its own project directory so creating or deleting
    multiple sample projects never interferes with one another. If the bundled scan is missing
    or seeding fails, the partial project row and directory are removed before raising.
    """
    project_id = projectstore.create(
        SAMPLE_PROJECT_NAME,
        root_dir=str(config.DATA_DIR),
        archive_dir=None,
        owner_id=user.get("id"),
    )
    project_dir = config.DATA_DIR / str(project_id)
    try:
        if not SAMPLE_IMAGE_PATH.is_file():
            raise AppError(500, "sample_asset_missing")

        sample_dir = project_dir / "uploads" / "sample"
        sample_dir.mkdir(parents=True, exist_ok=True)
        dest_path = sample_dir / SAMPLE_IMAGE_NAME
        shutil.copy2(SAMPLE_IMAGE_PATH, dest_path)

        report = scanmod.ScanReport(found_files=1)
        with annotations.writing() as writer:
            scanmod.register_candidate(
                writer.conn,
                project_id,
                scanmod.Candidate(dest_path, "image"),
                sample_dir,
                report,
            )
            writer.commit()

            pages = projectstore.page_ids(project_id)
            if not pages:
                raise AppError(500, "sample_asset_missing")
            page_id = pages[0]

            writer.insert_block(
                page_id,
                label="Title",
                kind="rect",
                points=[[10, 8], [660, 88]],
                content="Value of the Trade of Aden (1908–13, £)",
                order_idx=0,
                confirmed=True,
            )
            table_block_id = writer.insert_block(
                page_id,
                label="Table",
                kind="rect",
                points=[[8, 8], [1732, 728]],
                content="",
                order_idx=1,
                confirmed=True,
            )
            writer.upsert_table(table_block_id, build_sample_table_grid())
            writer.mark_annotated(page_id)
            writer.commit()

        return project_id
    except Exception:
        projectstore.delete(project_id)
        shutil.rmtree(project_dir, ignore_errors=True)
        raise
