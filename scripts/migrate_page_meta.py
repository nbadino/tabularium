#!/usr/bin/env python3
"""Migration of the page metadata and reset of the invalid annotations.

It does three things, all on real data, so by default it runs as a **dry run**:

1. **Metadata from the file name.** `issue_no`, `page_no` and `page_type` are deduced from
   `LSI_17186_015.tif` instead of staying empty. The page type decides the annotation recipe
   (index = one table; voyage-supplement = columns of entries), so without it the rest of the
   flow does not know what to propose.

2. **Date of the issue.** `issue_date` contained the EXIF date, that is, when the archive was
   *digitised* (2018), not when the newspaper came out (1973). It falsified the split by year,
   which would have put the whole corpus in a single group. It is moved to
   `meta_json.scan_date`, where it is an honest datum, and `issue_date` goes back to empty until
   it is read from the masthead.

3. **Blocks to redo** (`--reset-pages`). The pages pre-annotated with line OCR have hundreds of
   `Text` blocks with a random reading order and the content of merged columns: as ground truth
   they would teach the error. They must be redone with the right tools, not corrected.

Usage:
    python3 scripts/migrate_page_meta.py                      # dry run
    python3 scripts/migrate_page_meta.py --apply
    python3 scripts/migrate_page_meta.py --apply --reset-pages 16,17
"""
from __future__ import annotations

import argparse
import json
import shutil
import sqlite3
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from app import config  # noqa: E402
from app.services import page_meta  # noqa: E402


def backup(db_path: Path) -> Path:
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    dest = db_path.with_name(f"{db_path.stem}.{stamp}.bak")
    shutil.copy2(db_path, dest)
    return dest


def migrate_metadata(conn: sqlite3.Connection, apply: bool) -> list[str]:
    lines: list[str] = []
    rows = conn.execute(
        "SELECT id, rel_path, issue_date, issue_no, page_no, page_type, meta_json FROM pages"
    ).fetchall()

    for row in rows:
        meta = page_meta.parse_filename(Path(row["rel_path"]).name)
        updates = meta.as_updates()
        try:
            extra = json.loads(row["meta_json"] or "{}")
        except (TypeError, ValueError):
            extra = {}

        # The EXIF date is the scan date: it is kept, but not as issue_date.
        moved = None
        if row["issue_date"]:
            extra.setdefault("scan_date", row["issue_date"])
            moved = row["issue_date"]
            updates["issue_date"] = None
        if meta.publication:
            extra["publication"] = meta.publication

        if not updates and extra == json.loads(row["meta_json"] or "{}"):
            continue

        described = ", ".join(
            f"{k}={v!r}" for k, v in updates.items() if k != "issue_date"
        )
        note = f"  page {row['id']:>3} {Path(row['rel_path']).name:<24} {described}"
        if moved:
            note += f"  (issue_date {moved!r} → meta.scan_date)"
        lines.append(note)

        if apply:
            sets = ", ".join(f"{k}=?" for k in updates)
            conn.execute(
                f"UPDATE pages SET {sets}, meta_json=? WHERE id=?",
                (*updates.values(), json.dumps(extra), row["id"]),
            )
    return lines


def reset_pages(conn: sqlite3.Connection, page_ids: list[int], apply: bool) -> list[str]:
    lines: list[str] = []
    for pid in page_ids:
        row = conn.execute(
            "SELECT p.rel_path, p.status, COUNT(b.id) AS n "
            "FROM pages p LEFT JOIN blocks b ON b.page_id = p.id "
            "WHERE p.id = ? GROUP BY p.id",
            (pid,),
        ).fetchone()
        if row is None:
            lines.append(f"  page {pid}: not found, skipped")
            continue
        lines.append(
            f"  page {pid:>3} {Path(row['rel_path']).name:<24} "
            f"delete {row['n']} blocks, status {row['status']!r} → 'new'"
        )
        if apply:
            # The table grids hang from blocks with ON DELETE CASCADE.
            conn.execute("DELETE FROM blocks WHERE page_id=?", (pid,))
            conn.execute("UPDATE pages SET status='new' WHERE id=?", (pid,))
    return lines


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="apply the changes")
    parser.add_argument(
        "--reset-pages",
        default="",
        help="comma-separated page ids: delete the blocks and set the status back to 'new'",
    )
    args = parser.parse_args()

    db_path = Path(config.DB_PATH)
    if not db_path.exists():
        print(f"DB not found: {db_path}")
        return 1

    page_ids = [int(x) for x in args.reset_pages.split(",") if x.strip()]

    if args.apply:
        dest = backup(db_path)
        print(f"backup: {dest}")

    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        print("\n— metadata from the file name —")
        meta_lines = migrate_metadata(conn, args.apply)
        print("\n".join(meta_lines) if meta_lines else "  niente da aggiornare")

        if page_ids:
            print("\n— azzeramento annotazioni —")
            print("\n".join(reset_pages(conn, page_ids, args.apply)))

        if args.apply:
            conn.commit()
            print("\napplicato.")
        else:
            print("\ndry run: no change written. Add --apply to execute.")
    finally:
        conn.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
