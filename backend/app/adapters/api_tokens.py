"""Personal API tokens (`api_tokens`): only their hashes, each owned by one user."""

from __future__ import annotations

from typing import Any

from ..db import connect

_PUBLIC = "id, name, scope, created_at, expires_at, last_used_at"


def insert(
    user_id: int, name: str, token_hash: str, scope: str, created_at: str, expires_at: str | None
) -> dict[str, Any]:
    with connect() as conn:
        token_id = conn.execute(
            "INSERT INTO api_tokens (user_id, name, token_hash, scope, created_at, expires_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (user_id, name, token_hash, scope, created_at, expires_at),
        ).lastrowid
        return dict(
            conn.execute(f"SELECT {_PUBLIC} FROM api_tokens WHERE id=?", (token_id,)).fetchone()
        )


def for_user(user_id: int) -> list[dict[str, Any]]:
    with connect() as conn:
        rows = conn.execute(
            f"SELECT {_PUBLIC} FROM api_tokens WHERE user_id=? ORDER BY id DESC", (user_id,)
        )
        return [dict(row) for row in rows]


def delete(user_id: int, token_id: int) -> bool:
    with connect() as conn:
        return (
            conn.execute(
                "DELETE FROM api_tokens WHERE id=? AND user_id=?", (token_id, user_id)
            ).rowcount
            > 0
        )


def owner(token_hash: str) -> dict[str, Any] | None:
    """The user row behind a token, plus `token_id`, `token_scope` and `token_expires`."""
    with connect() as conn:
        row = conn.execute(
            "SELECT u.*, t.id AS token_id, t.scope AS token_scope, t.expires_at AS token_expires "
            "FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash=?",
            (token_hash,),
        ).fetchone()
    return dict(row) if row is not None else None


def touch(token_id: int, now: str, *, stale_before: str) -> None:
    """Note the use, at most once per interval: a script's reads must not each cost a write."""
    with connect() as conn:
        used = conn.execute(
            "SELECT last_used_at FROM api_tokens WHERE id=?", (token_id,)
        ).fetchone()
        if used is not None and (used[0] is None or used[0] < stale_before):
            conn.execute("UPDATE api_tokens SET last_used_at=? WHERE id=?", (now, token_id))
