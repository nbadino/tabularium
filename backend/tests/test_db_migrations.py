"""Versioned SQLite migrations.

The contract (docs/spec/40-data-model.md): current version → apply N+1 → update meta. These
tests simulate DBs at previous versions and check the upgrade, plus the defence against a
developer who adds a migration without updating SCHEMA_VERSION.
"""

from __future__ import annotations

import sqlite3

import pytest
from app import config, db


@pytest.fixture(autouse=True)
def _isolated_db(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "tabularium.db")


def _fresh_conn() -> sqlite3.Connection:
    """Connection to a clean DB (isolated per test in tmp_path)."""
    config.ensure_dirs()
    if config.DB_PATH.exists():
        config.DB_PATH.unlink()
    return db.connect()


def _version(conn: sqlite3.Connection) -> str | None:
    row = conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
    return row["value"] if row else None


def test_new_db_is_stamped_with_current_version():
    with _fresh_conn() as conn:
        db.init_db()
        assert _version(conn) == db.SCHEMA_VERSION


def test_legacy_db_without_version_gets_baseline_then_current():
    """A DB without a recorded ``schema_version`` (pre-history) is not overwritten in silence:
    it records the baseline, then the migrations."""
    with _fresh_conn() as conn:
        conn.executescript(db._SCHEMA)
        conn.commit()
        assert _version(conn) is None

    db.init_db()

    with db.connect() as conn:
        assert int(_version(conn)) == int(db.SCHEMA_VERSION)


def test_versioned_migration_applies_once_in_order(monkeypatch):
    """A DB at the baseline receives the migrations and records the current version."""
    with _fresh_conn() as conn:
        db.init_db()
        conn.execute("UPDATE meta SET value='6' WHERE key='schema_version'")
        conn.execute("DROP TRIGGER IF EXISTS invalidate_team_approval")
        conn.execute("ALTER TABLE pages DROP COLUMN annotation_revision")
        conn.commit()

    db.init_db()

    with db.connect() as conn:
        assert _version(conn) == db.SCHEMA_VERSION
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(pages)")}
        assert "annotation_revision" in cols


def test_migration_not_reapplied_on_second_init(monkeypatch):
    """Migrations happen only once: if a second init re-applied them, ALTER TABLE would fail for
    a duplicate column — so the success of the second init is the proof that they were not
    run again."""
    with _fresh_conn() as conn:
        db.init_db()

    db.init_db()  # first application

    # A third init with the same schema re-applies nothing.
    db.init_db()

    with db.connect() as conn:
        assert _version(conn) == db.SCHEMA_VERSION
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(pages)")}
        assert "annotation_revision" in cols


def test_incomplete_migration_chain_raises(monkeypatch):
    """Adding a migration without updating SCHEMA_VERSION is an error visible at startup, not a
    DB silently left behind."""
    with _fresh_conn() as conn:
        db.init_db()
        conn.execute("UPDATE meta SET value='6' WHERE key='schema_version'")
        conn.execute("DROP TRIGGER IF EXISTS invalidate_team_approval")
        conn.execute("ALTER TABLE pages DROP COLUMN annotation_revision")
        conn.commit()

    monkeypatch.setattr(db, "_MIGRATIONS", [])  # dimenticata la migrazione 7/8

    with pytest.raises(RuntimeError, match="a migration is missing"):
        db.init_db()


def test_projects_owner_id_has_foreign_key_and_restricts_delete():
    with _fresh_conn() as conn:
        db.init_db()
        conn.execute(
            "INSERT INTO users (username, password_hash, salt) VALUES (?, ?, ?)",
            ("owner", "hash", "salt"),
        )
        owner_id = conn.execute("SELECT id FROM users WHERE username='owner'").fetchone()[0]
        conn.execute(
            "INSERT INTO projects (name, root_dir, archive_dir, settings_json, owner_id) "
            "VALUES (?, ?, ?, ?, ?)",
            ("owned", "/tmp", "/tmp", "{}", owner_id),
        )
        foreign_keys = conn.execute("PRAGMA foreign_key_list(projects)").fetchall()
        assert any(row[2] == "users" and row[6] == "RESTRICT" for row in foreign_keys)
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute("DELETE FROM users WHERE id=?", (owner_id,))


def test_additive_migrations_have_no_semicolon_in_comments():
    """Additive migrations are split on ';' before comments are stripped: a ';' in a
    comment cuts a statement in half (it broke migration 22 once)."""
    import re as _re

    additive = {"16", "17", "18", "21", "22", "25"}
    for version, ddl in db._MIGRATIONS:
        if version not in additive:
            continue
        for line in ddl.splitlines():
            if _re.match(r"\s*--", line):
                assert ";" not in line, f"migration {version}: ';' in a comment: {line.strip()}"


def test_prerelease_consensus_db_at_23_gets_email_confirmed():
    """A pre-release build used version 23 for the consensus tables, and 0.7.0
    used it for ``users.email_confirmed``. A database stamped 23 by the former
    lacks the column; migration 24 must add it and keep the consensus rows."""
    with _fresh_conn() as conn:
        db.init_db()
        conn.execute("ALTER TABLE users DROP COLUMN email_confirmed")
        conn.execute("UPDATE meta SET value='23' WHERE key='schema_version'")
        conn.execute("INSERT INTO projects (name, root_dir) VALUES ('p', '/tmp/p')")
        conn.execute("INSERT INTO consensus_runs (project_id, state) VALUES (1, 'finished')")
        conn.commit()

    db.init_db()

    with db.connect() as conn:
        assert _version(conn) == db.SCHEMA_VERSION
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(users)")}
        assert "email_confirmed" in cols
        assert conn.execute("SELECT count(*) FROM consensus_runs").fetchone()[0] == 1


def test_db_from_070_at_23_gets_consensus_tables():
    """A database upgraded by 0.7.0 (version 23, no consensus tables) gets them."""
    with _fresh_conn() as conn:
        db.init_db()
        conn.execute("DROP TABLE consensus_outputs")
        conn.execute("DROP TABLE consensus_runs")
        conn.execute("UPDATE meta SET value='23' WHERE key='schema_version'")
        conn.commit()

    db.init_db()

    with db.connect() as conn:
        tables = {
            r["name"] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert {"consensus_runs", "consensus_outputs"} <= tables


def test_db_at_24_gets_the_shared_consensus_decisions():
    """Migration 25: the decisions taken in a comparison move from each browser to the
    database, so a database at 24 gets the table and keeps its runs."""
    with _fresh_conn() as conn:
        db.init_db()
        conn.execute("DROP TABLE consensus_decisions")
        conn.execute("UPDATE meta SET value='24' WHERE key='schema_version'")
        conn.execute("INSERT INTO projects (name, root_dir) VALUES ('p', '/tmp/p')")
        conn.execute("INSERT INTO consensus_runs (project_id, state) VALUES (1, 'finished')")
        conn.commit()

    db.init_db()

    with db.connect() as conn:
        assert _version(conn) == db.SCHEMA_VERSION
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(consensus_decisions)")}
        assert {
            "run_id",
            "page_id",
            "cluster_id",
            "block_id",
            "kind",
            "model_key",
            "before_json",
            "after_json",
            "comment",
            "user_id",
            "created_at",
            "about_id",
            "reverted_by",
        } <= cols
        assert conn.execute("SELECT count(*) FROM consensus_runs").fetchone()[0] == 1


def test_db_at_25_moves_saved_model_keys_to_their_admin():
    """Migration 26: a saved model's key belongs to the administrator who saved it.

    The key leaves the profile (where every user could spend it) for that admin's own
    row in `user_model_keys`, still encrypted, byte for byte: the migration never
    decrypts. Without a creator in the audit trail, the first active admin gets it; a
    database with no user at all (local mode) keeps the key on the profile.
    """
    with _fresh_conn() as conn:
        db.init_db()
        conn.execute("DROP TABLE user_model_keys")
        conn.execute("ALTER TABLE compute_profiles DROP COLUMN key_required")
        conn.execute("UPDATE meta SET value='25' WHERE key='schema_version'")
        conn.execute("DELETE FROM compute_profiles")
        conn.execute("DELETE FROM users")
        for uid, name, role in (
            (10, "first", "admin"),
            (11, "creator", "admin"),
            (12, "ed", "editor"),
        ):
            conn.execute(
                "INSERT INTO users (id, username, password_hash, salt, role) VALUES (?,?,'h','s',?)",
                (uid, name, role),
            )
        profiles = (
            (1, "Argon", "gemini-argon", "custom", "vault:consensus_profile_aaa"),
            (2, "OCRia", "llamaindex-ocria-1", "llamaindex", "vault:consensus_profile_bbb"),
            (3, "Local GPU", "monkeyocrv2-parsing", "local", None),
            (4, "legacy-active", "monkeyocrv2-parsing", "local", "vault:inference"),
        )
        for pid, name, adapter, provider, ref in profiles:
            conn.execute(
                "INSERT INTO compute_profiles (id, name, provider, purpose, model_adapter_id, "
                "served_model_name, endpoint, credential_ref) VALUES (?,?,?,'inference',?,'m','https://x',?)",
                (pid, name, provider, adapter, ref),
            )
        for name, cipher in (
            ("consensus_profile_aaa", "CIPHER-A"),
            ("consensus_profile_bbb", "CIPHER-B"),
            ("inference", "CIPHER-I"),
        ):
            conn.execute("INSERT INTO secrets (name, ciphertext) VALUES (?,?)", (name, cipher))
        conn.execute(
            "INSERT INTO audit_events (actor_id, action, resource_type, resource_id) "
            "VALUES (11, 'compute_profile.created', 'compute_profile', 1)"
        )
        conn.commit()

    db.init_db()

    with db.connect() as conn:
        assert _version(conn) == db.SCHEMA_VERSION
        keys = {
            (r["user_id"], r["profile_id"]): r["ciphertext"]
            for r in conn.execute("SELECT * FROM user_model_keys")
        }
        assert keys == {(11, 1): "CIPHER-A", (10, 2): "CIPHER-B"}
        rows = {
            r["id"]: r
            for r in conn.execute("SELECT id, credential_ref, key_required FROM compute_profiles")
        }
        assert rows[1]["credential_ref"] is None and rows[2]["credential_ref"] is None
        assert rows[1]["key_required"] == 1 and rows[2]["key_required"] == 1
        assert rows[3]["key_required"] == 0
        # The global configuration's key (the active model) is not a saved model's key.
        assert rows[4]["credential_ref"] == "vault:inference"
        secrets = {r["name"] for r in conn.execute("SELECT name FROM secrets")}
        assert secrets == {"inference"}


def test_db_at_25_without_users_keeps_the_key_on_the_profile():
    with _fresh_conn() as conn:
        db.init_db()
        conn.execute("DROP TABLE user_model_keys")
        conn.execute("ALTER TABLE compute_profiles DROP COLUMN key_required")
        conn.execute("UPDATE meta SET value='25' WHERE key='schema_version'")
        conn.execute("DELETE FROM compute_profiles")
        conn.execute("DELETE FROM users")
        conn.execute(
            "INSERT INTO compute_profiles (id, name, provider, purpose, model_adapter_id, "
            "served_model_name, endpoint, credential_ref) VALUES (1,'OCRia','llamaindex','inference',"
            "'llamaindex-ocria-1','m','https://x','vault:consensus_profile_ccc')"
        )
        conn.execute("INSERT INTO secrets (name, ciphertext) VALUES ('consensus_profile_ccc','C')")
        conn.commit()

    db.init_db()

    with db.connect() as conn:
        assert conn.execute("SELECT count(*) FROM user_model_keys").fetchone()[0] == 0
        row = conn.execute("SELECT credential_ref, key_required FROM compute_profiles").fetchone()
        assert row["credential_ref"] == "vault:consensus_profile_ccc" and row["key_required"] == 1
        assert conn.execute("SELECT count(*) FROM secrets").fetchone()[0] == 1


def test_db_at_26_backfills_consensus_cleared_through_after_replace_all():
    """Migration 27: pages overwritten by a newer `replace_all` run have their
    older consensus comparison marked superseded (`consensus_cleared_through`), while
    `replace_drafts` runs and comparisons newer than `replace_all` stay active."""
    with _fresh_conn() as conn:
        db.init_db()
        conn.execute("ALTER TABLE pages DROP COLUMN consensus_cleared_through")
        conn.execute("UPDATE meta SET value='26' WHERE key='schema_version'")
        conn.execute("DELETE FROM projects")
        conn.execute("INSERT INTO projects (id, name, root_dir) VALUES (1, 'P', '/tmp/p')")
        for pid in (1, 2, 3):
            conn.execute(
                "INSERT INTO pages (id, project_id, rel_path, abs_path) VALUES (?,1,?,?)",
                (pid, f"p{pid}.png", f"/tmp/p/p{pid}.png"),
            )
        conn.execute("INSERT INTO consensus_runs (id, project_id, state) VALUES (1, 1, 'finished')")
        conn.execute("INSERT INTO consensus_runs (id, project_id, state) VALUES (2, 1, 'finished')")
        # p1 & p2 had consensus run 1 finished on Nov 16; p3 had consensus run 2 on Nov 20.
        for cid, pid, t in (
            (1, 1, "2026-11-16T10:00:00+00:00"),
            (1, 2, "2026-11-16T10:00:00+00:00"),
            (2, 3, "2026-11-20T10:00:00+00:00"),
        ):
            conn.execute(
                "INSERT INTO consensus_outputs (run_id, page_id, model_key, state, ended_at) "
                "VALUES (?, ?, 'm1', 'finished', ?)",
                (cid, pid, t),
            )
        # Recognition run 1 (replace_all) on p1 and p3 at Nov 19; run 2 (replace_drafts) on p2 at Nov 19.
        conn.execute(
            "INSERT INTO recognition_runs (id, project_id, state, engine, mode) "
            "VALUES (1, 1, 'finished', 'model', 'replace_all')"
        )
        conn.execute(
            "INSERT INTO recognition_runs (id, project_id, state, engine, mode) "
            "VALUES (2, 1, 'finished', 'model', 'replace_drafts')"
        )
        for rid, pid in ((1, 1), (2, 2), (1, 3)):
            conn.execute(
                "INSERT INTO recognition_run_items (run_id, page_id, state, ended_at) "
                "VALUES (?, ?, 'finished', '2026-11-19T15:00:00+00:00')",
                (rid, pid),
            )
        conn.commit()

    db.init_db()

    with db.connect() as conn:
        assert _version(conn) == db.SCHEMA_VERSION
        rows = {
            r["id"]: r["consensus_cleared_through"]
            for r in conn.execute("SELECT id, consensus_cleared_through FROM pages ORDER BY id")
        }
        assert rows == {1: 1, 2: 0, 3: 0}


def test_db_at_30_gets_the_api_tokens():
    db.init_db()
    with db.connect() as conn:
        conn.execute("DROP TABLE api_tokens")
        conn.execute("UPDATE meta SET value='30' WHERE key='schema_version'")
        user = conn.execute(
            "INSERT INTO users(username, password_hash, salt, role, created_at) VALUES ('t31', 'x', 's', 'editor', 'now')"
        ).lastrowid
        conn.commit()
    db.init_db()
    with db.connect() as conn:
        assert _version(conn) == db.SCHEMA_VERSION
        insert = "INSERT INTO api_tokens(user_id, name, token_hash, scope, created_at) VALUES (?, 'n', 'h', ?, 'now')"
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(insert, (user, "admin"))
        conn.execute(insert, (user, "read"))
        conn.execute("DELETE FROM users WHERE id=?", (user,))
        assert conn.execute("SELECT COUNT(*) FROM api_tokens").fetchone()[0] == 0


def test_db_at_32_gets_tables_grid_hash():
    db.init_db()
    with db.connect() as conn:
        pid = conn.execute("INSERT INTO projects(name, root_dir) VALUES ('M33', '/m33')").lastrowid
        page_id = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height) VALUES (?, 'p.png', '/m33/p.png', 100, 100)",
            (pid,),
        ).lastrowid
        block_id = conn.execute(
            "INSERT INTO blocks(page_id, label, points, content) VALUES (?, 'Table', '[]', '')",
            (page_id,),
        ).lastrowid
        conn.execute("INSERT INTO tables(block_id, grid_json) VALUES (?, '{}')", (block_id,))
        conn.execute("DROP INDEX IF EXISTS idx_tables_block_hash")
        conn.execute("ALTER TABLE tables DROP COLUMN grid_hash")
        conn.execute("UPDATE meta SET value='32' WHERE key='schema_version'")
        conn.commit()

    db.init_db()
    with db.connect() as conn:
        assert _version(conn) == db.SCHEMA_VERSION
        cols = {r["name"]: r for r in conn.execute("PRAGMA table_info(tables)")}
        assert "grid_hash" in cols
        assert cols["grid_hash"]["notnull"] == 0
        row = conn.execute("SELECT grid_hash FROM tables WHERE block_id=?", (block_id,)).fetchone()
        assert row["grid_hash"] is None
        indexes = {r["name"] for r in conn.execute("PRAGMA index_list(tables)")}
        assert "idx_tables_block_hash" in indexes


def test_db_at_32_gets_soft_delete_columns_and_partial_indexes():
    """Migration 33 adds deleted_at/deleted_by and makes idx_pages_unique partial on active pages."""
    with _fresh_conn() as conn:
        db.init_db()
        conn.execute("DROP INDEX IF EXISTS idx_pages_unique")
        conn.execute("DROP INDEX IF EXISTS idx_pages_trash")
        conn.execute("DROP INDEX IF EXISTS idx_projects_trash")
        conn.execute("ALTER TABLE pages DROP COLUMN deleted_at")
        conn.execute("ALTER TABLE pages DROP COLUMN deleted_by")
        conn.execute("ALTER TABLE projects DROP COLUMN deleted_at")
        conn.execute("ALTER TABLE projects DROP COLUMN deleted_by")
        conn.execute("UPDATE meta SET value='32' WHERE key='schema_version'")
        conn.execute("INSERT INTO projects (name, root_dir) VALUES ('p', '/tmp/p')")
        conn.commit()

    db.init_db()

    with db.connect() as conn:
        assert _version(conn) == db.SCHEMA_VERSION
        project_cols = {r["name"] for r in conn.execute("PRAGMA table_info(projects)")}
        page_cols = {r["name"] for r in conn.execute("PRAGMA table_info(pages)")}
        assert {"deleted_at", "deleted_by"} <= project_cols
        assert {"deleted_at", "deleted_by"} <= page_cols
        indexes = {
            r["name"]: r["sql"]
            for r in conn.execute("SELECT name, sql FROM sqlite_master WHERE type='index'")
        }
        assert "idx_pages_trash" in indexes
        assert "idx_projects_trash" in indexes
        assert "WHERE deleted_at IS NULL" in (indexes.get("idx_pages_unique") or "")
        # Partial unique index allows inserting a new active page with the same path as a trashed one.
        conn.execute(
            "INSERT INTO pages (project_id, rel_path, abs_path, deleted_at) "
            "VALUES (1, 'a.png', '/tmp/p/a.png', '2026-01-01T00:00:00+00:00')"
        )
        conn.execute(
            "INSERT INTO pages (project_id, rel_path, abs_path) VALUES (1, 'a.png', '/tmp/p/a.png')"
        )
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(
                "INSERT INTO pages (project_id, rel_path, abs_path) VALUES (1, 'a.png', '/tmp/p/a.png')"
            )


def test_db_at_35_gets_blocks_covering_index():
    """Migration 36 adds idx_blocks_page_drafts(page_id, confirmed, prefill_source)."""
    with _fresh_conn() as conn:
        db.init_db()
        conn.execute("DROP INDEX IF EXISTS idx_blocks_page_drafts")
        conn.execute("UPDATE meta SET value='35' WHERE key='schema_version'")
        conn.commit()

    db.init_db()

    with db.connect() as conn:
        assert _version(conn) == db.SCHEMA_VERSION
        indexes = {r["name"] for r in conn.execute("PRAGMA index_list(blocks)")}
        assert "idx_blocks_page_drafts" in indexes
        assert "idx_blocks_page" in indexes
        cols = [
            r["name"]
            for r in sorted(
                conn.execute("PRAGMA index_info(idx_blocks_page_drafts)").fetchall(),
                key=lambda r: r["seqno"],
            )
        ]
        assert cols == ["page_id", "confirmed", "prefill_source"]


def test_db_at_36_gets_search_trigram_and_backfills_existing_blocks():
    """Migration 37 creates search_trigram and queues existing text and table blocks for refresh."""
    import json

    from app.adapters import search as searchstore

    with _fresh_conn() as conn:
        db.init_db()
        pid = conn.execute("INSERT INTO projects(name, root_dir) VALUES ('P', '/p')").lastrowid
        page = conn.execute(
            "INSERT INTO pages(project_id, rel_path, abs_path, width, height) "
            "VALUES (?, 'a.png', '/p/a.png', 1000, 2000)",
            (pid,),
        ).lastrowid
        text_block = conn.execute(
            "INSERT INTO blocks(page_id, label, content) VALUES (?, 'Text', 'Arrivées Marseille')",
            (page,),
        ).lastrowid
        table_block = conn.execute(
            "INSERT INTO blocks(page_id, label, content) VALUES (?, 'Table', '')",
            (page,),
        ).lastrowid
        conn.execute(
            "INSERT INTO tables(block_id, grid_json) VALUES (?, ?)",
            (
                table_block,
                json.dumps({"rows": 1, "cols": 2, "cells": [{"r": 0, "c": 0, "text": "Dunkirh"}]}),
            ),
        )
        searchstore.refresh()
        # Simulate a v36 database without search_trigram and with an empty search_dirty queue.
        conn.execute("DROP TABLE search_trigram")
        conn.execute("DELETE FROM search_dirty")
        conn.execute("UPDATE meta SET value='36' WHERE key='schema_version'")
        conn.commit()

    db.init_db()

    with db.connect() as conn:
        assert _version(conn) == db.SCHEMA_VERSION
        tables = {
            r["name"] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert "search_trigram" in tables
        dirty = {r[0] for r in conn.execute("SELECT block_id FROM search_dirty").fetchall()}
        assert {text_block, table_block} <= dirty

    assert searchstore.refresh() >= 2
    assert [
        row["block_id"] for row in searchstore.candidates_for_replace(pid, find="Marseille")
    ] == [text_block]
    assert [
        row["block_id"]
        for row in searchstore.candidates_for_replace(pid, include_tables=True, find="Dunkirh")
    ] == [table_block]


def test_db_at_37_gets_sort_order_without_changing_any_order():
    """Migration 38 adds pages.sort_order as NULL: no project was reordered yet."""
    with _fresh_conn() as conn:
        db.init_db()
        conn.execute("DROP INDEX IF EXISTS idx_pages_project_sort")
        conn.execute("ALTER TABLE pages DROP COLUMN sort_order")
        conn.execute("UPDATE meta SET value='37' WHERE key='schema_version'")
        conn.execute("INSERT INTO projects (name, root_dir) VALUES ('p1', '/tmp/p1')")
        conn.execute("INSERT INTO projects (name, root_dir) VALUES ('p2', '/tmp/p2')")
        # Project 1: out-of-order inserts + a trashed row (should remain NULL)
        conn.execute(
            "INSERT INTO pages (project_id, rel_path, abs_path) VALUES (1, 'b.png', '/tmp/p1/b.png')"
        )
        conn.execute(
            "INSERT INTO pages (project_id, rel_path, abs_path) VALUES (1, 'a.png', '/tmp/p1/a.png')"
        )
        conn.execute(
            "INSERT INTO pages (project_id, rel_path, abs_path, deleted_at) "
            "VALUES (1, 'c.png', '/tmp/p1/c.png', '2026-01-01T00:00:00+00:00')"
        )
        # Project 2: PDF pages
        conn.execute(
            "INSERT INTO pages (project_id, rel_path, abs_path, source_kind, pdf_page) "
            "VALUES (2, 'doc.pdf', '/tmp/p2/doc.pdf', 'pdf', 1)"
        )
        conn.execute(
            "INSERT INTO pages (project_id, rel_path, abs_path, source_kind, pdf_page) "
            "VALUES (2, 'doc.pdf', '/tmp/p2/doc.pdf', 'pdf', 0)"
        )
        conn.commit()

    db.init_db()

    with db.connect() as conn:
        assert _version(conn) == db.SCHEMA_VERSION
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(pages)")}
        assert "sort_order" in cols
        indexes = {r["name"] for r in conn.execute("PRAGMA index_list(pages)")}
        assert "idx_pages_project_sort" in indexes

        orders = conn.execute("SELECT sort_order FROM pages").fetchall()
        assert [r["sort_order"] for r in orders] == [None] * 5
