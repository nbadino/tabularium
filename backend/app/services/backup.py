"""Online SQLite backup, verification and controlled restore."""

from __future__ import annotations

import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from .. import config


def backup_dir() -> Path:
    path = config.ROOT_DIR / "backups"
    path.mkdir(parents=True, exist_ok=True)
    return path


def integrity(path: Path | None = None) -> dict:
    target = path or config.DB_PATH
    with sqlite3.connect(target) as conn:
        result = conn.execute("PRAGMA integrity_check").fetchall()
        journal = conn.execute("PRAGMA journal_mode").fetchone()[0]
    ok = len(result) == 1 and result[0][0] == "ok"
    return {"ok": ok, "journal_mode": journal, "messages": [row[0] for row in result]}


def snapshot(target: Path) -> dict:
    """Consistent copy of the live database to `target`, verified."""
    # Connection.backup correctly includes the WAL and does not require copying .wal/.shm
    # separately while the backend is working.
    source = sqlite3.connect(config.DB_PATH)
    dest = sqlite3.connect(target)
    try:
        source.backup(dest)
        dest.commit()
    finally:
        dest.close()
        source.close()
    return integrity(target)


def create_backup(*, reason: str = "manual", keep: str | None = None) -> dict:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    target = backup_dir() / f"tabularium-{stamp}-{reason}.db"
    check = snapshot(target)
    if not check["ok"]:
        target.unlink(missing_ok=True)
        raise RuntimeError("the backup failed its integrity check")
    # `keep` is the backup about to be restored: pruning it would destroy the very
    # copy the user asked for (R9), when it is the oldest one on disk.
    for old in sorted(backup_dir().glob("tabularium-*.db"), reverse=True)[
        config.BACKUP_RETENTION :
    ]:
        if old.name != keep:
            old.unlink(missing_ok=True)
    return {
        "path": str(target),
        "name": target.name,
        "size": target.stat().st_size,
        "reason": reason,
        **check,
    }


def list_backups() -> list[dict]:
    out = []
    for path in sorted(backup_dir().glob("tabularium-*.db"), reverse=True):
        try:
            out.append(
                {
                    "name": path.name,
                    "size": path.stat().st_size,
                    "modified_at": datetime.fromtimestamp(
                        path.stat().st_mtime, timezone.utc
                    ).isoformat(),
                }
            )
        except OSError:
            continue
    return out


def restore(name: str) -> dict:
    candidate = (backup_dir() / name).resolve()
    if (
        candidate.parent != backup_dir().resolve()
        or candidate.name != name
        or not candidate.is_file()
    ):
        raise ValueError("invalid backup")
    check = integrity(candidate)
    if not check["ok"]:
        raise ValueError("the backup failed its integrity check")
    # The caller creates the pre-backup before calling this function.
    source = sqlite3.connect(candidate)
    dest = sqlite3.connect(config.DB_PATH)
    try:
        source.backup(dest)
        dest.commit()
    finally:
        dest.close()
        source.close()
    # A backup from an older release has an older schema: migrate it now, not at
    # the next restart, or the running code reads tables it does not expect.
    from ..adapters import users as accountstore
    from ..db import init_db

    init_db()
    # The snapshot holds sessions signed out and links used since: none comes back.
    accountstore.revoke_all_access()
    return {"restored": candidate.name, **integrity()}
