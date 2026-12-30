"""SQLite persistence layer.

Schema with projects, pages, annotations and the self-hosted layer. Versions up to the baseline
are absorbed by the initial schema plus the historical migrations by column presence; from there
on every change is an explicit, ordered migration (see ``_apply_migrations``).
"""

from __future__ import annotations

import json
import logging
import os
import re
import sqlite3
from contextlib import closing

from . import config

SCHEMA_VERSION = "44"

_SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT    NOT NULL,
    root_dir      TEXT    NOT NULL,
    archive_dir   TEXT,
    settings_json TEXT    NOT NULL DEFAULT '{}',
    created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
    deleted_at    TEXT,
    deleted_by    INTEGER REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS pages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id  INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    rel_path    TEXT    NOT NULL,
    abs_path    TEXT    NOT NULL,
    source_kind TEXT    NOT NULL DEFAULT 'image',
    pdf_page    INTEGER,
    width       INTEGER NOT NULL DEFAULT 0,
    height      INTEGER NOT NULL DEFAULT 0,
    issue_date  TEXT,
    issue_no    TEXT,
    page_no     TEXT,
    page_type   TEXT,
    status      TEXT    NOT NULL DEFAULT 'new',
    thumb_path  TEXT,
    meta_json   TEXT    NOT NULL DEFAULT '{}',
    created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
    deleted_at  TEXT,
    deleted_by  INTEGER REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_pages_project ON pages(project_id);

CREATE TABLE IF NOT EXISTS blocks (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    page_id        INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    label          TEXT    NOT NULL,
    kind           TEXT    NOT NULL DEFAULT 'rect',
    points         TEXT    NOT NULL DEFAULT '[]',
    content        TEXT    NOT NULL DEFAULT '',
    order_idx      INTEGER,
    prefill_source TEXT,
    confirmed      INTEGER NOT NULL DEFAULT 0,
    updated_at     TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_blocks_page  ON blocks(page_id);
CREATE INDEX IF NOT EXISTS idx_blocks_order ON blocks(page_id, order_idx);

CREATE TABLE IF NOT EXISTS tables (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    block_id   INTEGER NOT NULL UNIQUE REFERENCES blocks(id) ON DELETE CASCADE,
    grid_json  TEXT    NOT NULL DEFAULT '{}',
    updated_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS cell_values (
    block_id         INTEGER NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    r                INTEGER NOT NULL,
    c                INTEGER NOT NULL,
    value            TEXT    NOT NULL,
    text_at_decision TEXT    NOT NULL,
    user_id          INTEGER,
    decided_at       TEXT    NOT NULL,
    PRIMARY KEY (block_id, r, c)
);

CREATE INDEX IF NOT EXISTS idx_cell_values_block ON cell_values(block_id);

CREATE TABLE IF NOT EXISTS quality_audits (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id         INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    series_key         TEXT    NOT NULL,
    columns_json       TEXT    NOT NULL,
    scope_json         TEXT    NOT NULL,
    seed               INTEGER NOT NULL,
    size               INTEGER NOT NULL,
    population         INTEGER NOT NULL,
    strata_counts_json TEXT    NOT NULL DEFAULT '{}',
    created_by         INTEGER,
    created_at         TEXT    NOT NULL,
    closed_at          TEXT
);

CREATE INDEX IF NOT EXISTS idx_quality_audits_project ON quality_audits(project_id);

CREATE TABLE IF NOT EXISTS quality_audit_cells (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    audit_id     INTEGER NOT NULL REFERENCES quality_audits(id) ON DELETE CASCADE,
    stratum      TEXT    NOT NULL,
    block_id     INTEGER NOT NULL,
    page_id      INTEGER NOT NULL,
    r            INTEGER NOT NULL,
    c            INTEGER NOT NULL,
    column_name  TEXT    NOT NULL,
    issue_date   TEXT,
    text_at_draw TEXT    NOT NULL,
    reading      TEXT,
    illegible    INTEGER NOT NULL DEFAULT 0,
    verdict      TEXT,
    reader_id    INTEGER,
    read_at      TEXT
);

CREATE INDEX IF NOT EXISTS idx_quality_audit_cells_audit ON quality_audit_cells(audit_id);
CREATE INDEX IF NOT EXISTS idx_quality_audit_cells_page ON quality_audit_cells(page_id);

CREATE TABLE IF NOT EXISTS project_entities (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id     INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind           TEXT    NOT NULL,
    canonical_name TEXT    NOT NULL,
    external_id    TEXT,
    authority      TEXT,
    notes          TEXT,
    created_by     INTEGER,
    created_at     TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_project_entities_project ON project_entities(project_id);

CREATE TABLE IF NOT EXISTS entity_mentions (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id   INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    column_name  TEXT    NOT NULL,
    mention_norm TEXT    NOT NULL,
    mention_raw  TEXT    NOT NULL,
    entity_id    INTEGER REFERENCES project_entities(id) ON DELETE SET NULL,
    status       TEXT    NOT NULL,
    decided_by   INTEGER,
    decided_at   TEXT    NOT NULL,
    UNIQUE(project_id, column_name, mention_norm)
);

CREATE INDEX IF NOT EXISTS idx_entity_mentions_project ON entity_mentions(project_id);

CREATE TABLE IF NOT EXISTS page_reviews (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    page_id    INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    reviewer   TEXT NOT NULL DEFAULT 'local',
    status     TEXT NOT NULL CHECK(status IN ('pending','pass','fail')),
    errors_json TEXT NOT NULL DEFAULT '[]',
    notes      TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_page_reviews_page ON page_reviews(page_id);

-- Self-hosted: users, sessions, project ownership and members (v6).
CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT    NOT NULL UNIQUE,
    email         TEXT,
    password_hash TEXT    NOT NULL,
    salt          TEXT    NOT NULL,
    role          TEXT    NOT NULL DEFAULT 'editor'
                  CHECK(role IN ('admin','editor','viewer')),
    active        INTEGER NOT NULL DEFAULT 1,
    -- First access / password reset by the admin: the user must choose one of
    -- their own before they can use the instance (see api/auth.py).
    must_change_password INTEGER NOT NULL DEFAULT 0,
    -- Invitation by link: only the token's hash and the expiry are kept.
    invite_token_hash TEXT,
    invite_expires_at TEXT,
    created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
    last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    token_hash TEXT    NOT NULL UNIQUE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT    NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT    NOT NULL,
    ip         TEXT,
    user_agent TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS project_members (
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role       TEXT    NOT NULL DEFAULT 'editor'
               CHECK(role IN ('editor','viewer')),
    created_at TEXT    NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (project_id, user_id)
);
"""

# Historical additive migrations (versions ≤ 6): columns added along the way, applied by
# *presence* (idempotent, free order).
_LEGACY_COLUMN_MIGRATIONS = [
    ("projects", "archive_dir", "ALTER TABLE projects ADD COLUMN archive_dir TEXT"),
    # Self-hosted: every project has an owner (NULL for existing projects: they are assigned to
    # the administrator at first setup, see services/auth.py).
    ("projects", "owner_id", "ALTER TABLE projects ADD COLUMN owner_id INTEGER"),
    # SQLite has no `ADD COLUMN IF NOT EXISTS`. Migrating by presence makes the addition
    # idempotent also in tests/restores that realign the recorded version while leaving the
    # newer tables intact.
    (
        "blocks",
        "recognition_run_id",
        "ALTER TABLE blocks ADD COLUMN recognition_run_id INTEGER "
        "REFERENCES recognition_runs(id) ON DELETE SET NULL",
    ),
]

# Version 6 is the *baseline*: earlier versions are absorbed by the initial schema +
# _ensure_columns. From here on every schema change is an explicit, ordered migration: (version,
# DDL), applied once only, in increasing order, to the databases behind it.
BASELINE_VERSION = 6

# Versioned migrations from 7 on. Example of the expected shape:
#   _MIGRATIONS = [("7", "ALTER TABLE pages ADD COLUMN rotation_deg REAL NOT NULL DEFAULT 0")]
_MIGRATIONS: list[tuple[str, str]] = [
    # Optimistic concurrency for the page-wide annotation autosave. Keeping
    # the counter on pages makes the whole annotation snapshot one revision.
    ("7", "ALTER TABLE pages ADD COLUMN annotation_revision INTEGER NOT NULL DEFAULT 0"),
    (
        "8",
        """
        CREATE TABLE IF NOT EXISTS audit_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            action TEXT NOT NULL,
            resource_type TEXT,
            resource_id INTEGER,
            payload_json TEXT NOT NULL DEFAULT '{}',
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_audit_resource
            ON audit_events(resource_type, resource_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_audit_actor
            ON audit_events(actor_id, created_at);
    """,
    ),
    (
        "9",
        """
        CREATE TABLE IF NOT EXISTS jobs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            kind TEXT NOT NULL,
            owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
            provider TEXT NOT NULL DEFAULT 'local',
            pid INTEGER,
            process_group INTEGER,
            remote_job_id TEXT,
            state TEXT NOT NULL,
            heartbeat_at TEXT,
            command_json TEXT NOT NULL DEFAULT '{}',
            log_path TEXT,
            cost_json TEXT NOT NULL DEFAULT '{}',
            recovery_strategy TEXT,
            started_at TEXT NOT NULL DEFAULT (datetime('now')),
            ended_at TEXT,
            exit_code INTEGER,
            error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_jobs_project ON jobs(project_id, started_at);
        CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs(state, heartbeat_at);
    """,
    ),
    (
        "10",
        """
        CREATE TABLE IF NOT EXISTS compute_profiles (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE,
            provider TEXT NOT NULL CHECK(provider IN ('local','ssh','vast','runpod','modal','custom')),
            purpose TEXT NOT NULL CHECK(purpose IN ('inference','training','both')),
            model_adapter_id TEXT NOT NULL,
            model_revision TEXT,
            served_model_name TEXT NOT NULL,
            endpoint TEXT NOT NULL,
            credential_ref TEXT,
            runtime_recipe_id TEXT,
            generation_profile_id TEXT,
            image_profile_id TEXT,
            hardware_profile_json TEXT NOT NULL DEFAULT '{}',
            active INTEGER NOT NULL DEFAULT 0,
            last_health_check TEXT,
            last_health_ok INTEGER,
            last_health_error TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_compute_active ON compute_profiles(active) WHERE active=1;
    """,
    ),
    (
        "11",
        """
        CREATE TABLE IF NOT EXISTS rate_limits (
            key TEXT PRIMARY KEY,
            window_started REAL NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0
        );
    """,
    ),
    (
        "12",
        """
        -- `owner_id` was introduced additively in the v6 baseline, before
        -- projects had a real FK. Rebuild the table so old and new databases
        -- share the same ownership invariant. NULL remains valid for legacy
        -- projects in auth-off mode; a non-NULL value must reference users.
        PRAGMA foreign_keys = OFF;
        CREATE TABLE projects_owner_fk_new (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            name          TEXT    NOT NULL,
            root_dir      TEXT    NOT NULL,
            archive_dir   TEXT,
            settings_json TEXT    NOT NULL DEFAULT '{}',
            created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
            owner_id      INTEGER REFERENCES users(id) ON DELETE RESTRICT
        );
        INSERT INTO projects_owner_fk_new
            (id, name, root_dir, archive_dir, settings_json, created_at, owner_id)
        SELECT id, name, root_dir, archive_dir, settings_json, created_at, owner_id
          FROM projects;
        DROP TABLE projects;
        ALTER TABLE projects_owner_fk_new RENAME TO projects;
        CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_id);
        PRAGMA foreign_keys = ON;
    """,
    ),
    (
        "13",
        """
        CREATE TABLE IF NOT EXISTS secrets (
            name TEXT PRIMARY KEY,
            ciphertext TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
    """,
    ),
    (
        "14",
        """
        -- Models the user adds freely (any Hugging Face repo, not one of the
        -- adapters with a verified OCR protocol): download plus generic serving
        -- through `vllm serve` only, as in LM Studio.
        -- `id` is the adapter_id used everywhere in the model registry (prefix
        -- 'custom-' so it never collides with the fixed ids of model_adapters.py).
        CREATE TABLE IF NOT EXISTS custom_models (
            id TEXT PRIMARY KEY,
            display_name TEXT NOT NULL,
            hf_repo TEXT NOT NULL,
            hf_revision TEXT,
            served_model_name TEXT NOT NULL,
            trust_remote_code INTEGER NOT NULL DEFAULT 0,
            max_model_len INTEGER,
            gpu_memory_utilization REAL,
            extra_args TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
    """,
    ),
    (
        "15",
        """
        -- A recognition run is independent of the browser's connection: it keeps
        -- configuration, progress and per-page result, so the compute can be
        -- switched off before the review.
        CREATE TABLE IF NOT EXISTS recognition_runs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
            state TEXT NOT NULL CHECK(state IN (
                'queued','running','finished','finished_with_errors','failed','cancelled'
            )),
            engine TEXT NOT NULL CHECK(engine IN ('model','ocr')),
            mode TEXT NOT NULL DEFAULT 'replace_drafts',
            model_mode TEXT NOT NULL DEFAULT 'native',
            model_name TEXT,
            adapter_id TEXT,
            provider TEXT NOT NULL DEFAULT 'local',
            endpoint TEXT,
            stop_policy TEXT NOT NULL DEFAULT 'none'
                CHECK(stop_policy IN ('none','disable_inference')),
            total_pages INTEGER NOT NULL DEFAULT 0,
            completed_pages INTEGER NOT NULL DEFAULT 0,
            succeeded_pages INTEGER NOT NULL DEFAULT 0,
            failed_pages INTEGER NOT NULL DEFAULT 0,
            error TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            started_at TEXT,
            heartbeat_at TEXT,
            ended_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_recognition_runs_project
            ON recognition_runs(project_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_recognition_runs_state
            ON recognition_runs(state, heartbeat_at);

        CREATE TABLE IF NOT EXISTS recognition_run_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id INTEGER NOT NULL REFERENCES recognition_runs(id) ON DELETE CASCADE,
            page_id INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
            state TEXT NOT NULL CHECK(state IN (
                'queued','running','finished','failed','cancelled'
            )),
            detected INTEGER NOT NULL DEFAULT 0,
            inserted INTEGER NOT NULL DEFAULT 0,
            result_json TEXT NOT NULL DEFAULT '{}',
            error TEXT,
            started_at TEXT,
            ended_at TEXT,
            UNIQUE(run_id, page_id)
        );
        CREATE INDEX IF NOT EXISTS idx_recognition_items_run
            ON recognition_run_items(run_id, state, id);

        CREATE INDEX IF NOT EXISTS idx_blocks_recognition_run
            ON blocks(recognition_run_id);
    """,
    ),
    (
        "16",
        """
        -- A checkpoint produced by fine-tuning can become a reusable local
        -- model. We keep the reference to the run and to the base adapter:
        -- prompt, OTSL and serialisation stay the adapter's verified ones,
        -- while the serving uses the checkpoint.
        ALTER TABLE custom_models ADD COLUMN source_path TEXT;
        ALTER TABLE custom_models ADD COLUMN base_adapter_id TEXT;
        ALTER TABLE custom_models ADD COLUMN source_run_id TEXT;
    """,
    ),
    (
        "17",
        """
        -- A LoRA run produces an adapter, not a complete model: the serving
        -- must load the base model and apply this adapter.
        ALTER TABLE custom_models ADD COLUMN source_train_type TEXT;
    """,
    ),
    (
        "18",
        """
        -- Onboarding and account security: password to change at the first
        -- access (or after an admin reset) and expiring invitation link.
        ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE users ADD COLUMN invite_token_hash TEXT;
        ALTER TABLE users ADD COLUMN invite_expires_at TEXT;
    """,
    ),
    (
        "19",
        """
        CREATE TABLE IF NOT EXISTS page_work (
            page_id INTEGER PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
            assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            reviewer_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            state TEXT NOT NULL DEFAULT 'annotation' CHECK(state IN ('annotation','pending','changes_requested','approved')),
            version INTEGER NOT NULL DEFAULT 1,
            submitted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
            submitted_revision INTEGER,
            approved_revision INTEGER,
            note TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            CHECK(assignee_id IS NULL OR reviewer_id IS NULL OR assignee_id != reviewer_id)
        );
        CREATE INDEX IF NOT EXISTS idx_page_work_assignee ON page_work(assignee_id, state);
        CREATE INDEX IF NOT EXISTS idx_page_work_reviewer ON page_work(reviewer_id, state);
        CREATE TRIGGER IF NOT EXISTS invalidate_team_approval AFTER UPDATE OF annotation_revision ON pages
        WHEN NEW.annotation_revision != OLD.annotation_revision
          AND EXISTS(SELECT 1 FROM page_work WHERE page_id=NEW.id AND state='approved')
        BEGIN
            UPDATE page_work SET state='changes_requested', version=version+1,
                updated_at=datetime('now') WHERE page_id=NEW.id;
            UPDATE pages SET status='review' WHERE id=NEW.id AND status IN ('approved','exported');
        END;
    """,
    ),
    (
        "20",
        """
        -- LlamaIndex/LlamaCloud is a first-class remote OCR provider, not a
        -- generic OpenAI-compatible endpoint. Rebuild the CHECK constraint so
        -- active profiles keep their provider identity across restarts.
        PRAGMA foreign_keys = OFF;
        CREATE TABLE compute_profiles_v20 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE,
            provider TEXT NOT NULL CHECK(provider IN ('local','ssh','vast','runpod','modal','custom','llamaindex')),
            purpose TEXT NOT NULL CHECK(purpose IN ('inference','training','both')),
            model_adapter_id TEXT NOT NULL,
            model_revision TEXT,
            served_model_name TEXT NOT NULL,
            endpoint TEXT NOT NULL,
            credential_ref TEXT,
            runtime_recipe_id TEXT,
            generation_profile_id TEXT,
            image_profile_id TEXT,
            hardware_profile_json TEXT NOT NULL DEFAULT '{}',
            active INTEGER NOT NULL DEFAULT 0,
            last_health_check TEXT,
            last_health_ok INTEGER,
            last_health_error TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO compute_profiles_v20 (
            id, name, provider, purpose, model_adapter_id, model_revision,
            served_model_name, endpoint, credential_ref, runtime_recipe_id,
            generation_profile_id, image_profile_id, hardware_profile_json,
            active, last_health_check, last_health_ok, last_health_error,
            created_at, updated_at
        )
        SELECT id, name, provider, purpose, model_adapter_id, model_revision,
               served_model_name, endpoint, credential_ref, runtime_recipe_id,
               generation_profile_id, image_profile_id, hardware_profile_json,
               active, last_health_check, last_health_ok, last_health_error,
               created_at, updated_at
          FROM compute_profiles;
        DROP TABLE compute_profiles;
        ALTER TABLE compute_profiles_v20 RENAME TO compute_profiles;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_compute_active ON compute_profiles(active) WHERE active=1;
        PRAGMA foreign_keys = ON;
    """,
    ),
    (
        "21",
        """
        -- Collections group the pages of one project, typically by document type
        -- (docs/COLLECTIONS.md). A NULL collection_id is the declared state
        -- "no collection". SET NULL is only a safety net, the API always asks.
        -- Applied additively: a restored database can already have the column.
        CREATE TABLE IF NOT EXISTS collections (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id  INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            name        TEXT    NOT NULL,
            created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
            updated_at  TEXT    NOT NULL DEFAULT (datetime('now'))
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_collections_name
            ON collections(project_id, name COLLATE NOCASE);
        ALTER TABLE pages ADD COLUMN collection_id INTEGER
            REFERENCES collections(id) ON DELETE SET NULL;
        CREATE INDEX IF NOT EXISTS idx_pages_collection ON pages(project_id, collection_id);
    """,
    ),
    (
        "22",
        """
        -- The page shown as a collection's cover in the page list. NULL is the
        -- declared state "no cover". Additive like 21.
        ALTER TABLE collections ADD COLUMN cover_page_id INTEGER
            REFERENCES pages(id) ON DELETE SET NULL;
    """,
    ),
    (
        "23",
        """
        -- SSO links a sign-in to the account holding the same email, so it must know
        -- who wrote that email: 1 = an administrator (or the provider itself), 0 = the
        -- account's owner (registration, own profile). Existing rows stay linkable
        -- (1): marking them 0 would lock every current user out of SSO at upgrade.
        ALTER TABLE users ADD COLUMN email_confirmed INTEGER NOT NULL DEFAULT 1;
    """,
    ),
    (
        "24",
        """
        -- A database that ran the pre-release consensus build recorded that
        -- table set as version 23 and so never received the users column of
        -- the real migration 23 above. Adding it here (skipped when present)
        -- brings such a database level with every other one.
        ALTER TABLE users ADD COLUMN email_confirmed INTEGER NOT NULL DEFAULT 1;

        -- Consensus: the same pages sent to several models (saved compute
        -- profiles) to see where they disagree. Each model's blocks are kept
        -- here, never in `blocks`/`tables`: a comparison must not touch the
        -- annotations. The profile name and model are copied so a run still
        -- reads after its profile is deleted.
        CREATE TABLE IF NOT EXISTS consensus_runs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            state TEXT NOT NULL CHECK(state IN (
                'queued','running','finished','finished_with_errors','failed','cancelled'
            )),
            models_json TEXT NOT NULL DEFAULT '[]',
            error TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            started_at TEXT,
            ended_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_consensus_runs_project
            ON consensus_runs(project_id, created_at);

        CREATE TABLE IF NOT EXISTS consensus_outputs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id INTEGER NOT NULL REFERENCES consensus_runs(id) ON DELETE CASCADE,
            page_id INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
            model_key TEXT NOT NULL,
            state TEXT NOT NULL CHECK(state IN (
                'queued','running','finished','failed','cancelled'
            )),
            blocks_json TEXT NOT NULL DEFAULT '[]',
            error TEXT,
            started_at TEXT,
            ended_at TEXT,
            UNIQUE(run_id, page_id, model_key)
        );
        CREATE INDEX IF NOT EXISTS idx_consensus_outputs_page
            ON consensus_outputs(page_id, run_id);
    """,
    ),
    (
        "25",
        """
        -- Consensus decisions, shared by everyone on the project: what a person
        -- settled in a comparison (an area fine as it is, a model's reading taken,
        -- their own reading confirmed, a column confirmed at once, a model's table
        -- added, a model's reading adopted for the page), with the value before
        -- and after so it can be reverted. A revert or a comment is a row too
        -- (about_id names the decision it is about). The settled state of an
        -- area is derived from these rows, never kept in a browser.
        CREATE TABLE IF NOT EXISTS consensus_decisions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id INTEGER NOT NULL REFERENCES consensus_runs(id) ON DELETE CASCADE,
            page_id INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
            cluster_id INTEGER,
            block_id INTEGER REFERENCES blocks(id) ON DELETE SET NULL,
            kind TEXT NOT NULL CHECK(kind IN (
                'resolved','reopened','use_model','removed','confirm_mine',
                'group_confirm','add_table','adopt_page','revert','comment'
            )),
            model_key TEXT,
            before_json TEXT NOT NULL DEFAULT 'null',
            after_json TEXT NOT NULL DEFAULT 'null',
            comment TEXT,
            user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            about_id INTEGER REFERENCES consensus_decisions(id) ON DELETE SET NULL,
            reverted_by INTEGER REFERENCES consensus_decisions(id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS idx_consensus_decisions_page
            ON consensus_decisions(page_id, run_id, id);
    """,
    ),
    (
        "26",
        """
        -- A saved model's API key belongs to a user, not to the model: each user
        -- adds their own (Recognition, Saved models) and a run uses the key of the
        -- user who starts it. The ciphertext is the vault's (Fernet,
        -- TABULARIUM_VAULT_KEY). `key_required` marks the models that reach a paid
        -- API: without a key of their own, a user cannot run them.
        ALTER TABLE compute_profiles ADD COLUMN key_required INTEGER NOT NULL DEFAULT 0;
        CREATE TABLE IF NOT EXISTS user_model_keys (
            user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            profile_id INTEGER NOT NULL REFERENCES compute_profiles(id) ON DELETE CASCADE,
            ciphertext TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            PRIMARY KEY (user_id, profile_id)
        );
        UPDATE compute_profiles SET key_required=1
         WHERE name != 'legacy-active'
           AND (COALESCE(credential_ref, '') != ''
                OR model_adapter_id IN ('gemini-argon', 'llamaindex-ocria-1')
                OR provider = 'llamaindex');
        -- The key a saved model carried was the key of the admin who saved it (the
        -- audit trail names them, else the first active admin). It moves, still
        -- encrypted, to that admin's own row. With no user to give it to (a local,
        -- single-user database) it stays on the profile, read only in local mode.
        INSERT OR IGNORE INTO user_model_keys (user_id, profile_id, ciphertext)
        SELECT owner, id, ciphertext FROM (
            SELECT p.id AS id, s.ciphertext AS ciphertext, COALESCE(
                (SELECT a.actor_id FROM audit_events a JOIN users u ON u.id = a.actor_id
                  WHERE a.action = 'compute_profile.created'
                    AND a.resource_type = 'compute_profile' AND a.resource_id = p.id
                  ORDER BY a.id LIMIT 1),
                (SELECT u.id FROM users u WHERE u.role = 'admin' AND u.active = 1
                  ORDER BY u.id LIMIT 1)
            ) AS owner
              FROM compute_profiles p
              JOIN secrets s ON 'vault:' || s.name = p.credential_ref
             WHERE p.name != 'legacy-active'
               AND p.credential_ref LIKE 'vault:consensus_profile_%'
        ) WHERE owner IS NOT NULL;
        DELETE FROM secrets
         WHERE 'vault:' || name IN (
            SELECT credential_ref FROM compute_profiles
             WHERE credential_ref LIKE 'vault:consensus_profile_%'
               AND id IN (SELECT profile_id FROM user_model_keys));
        UPDATE compute_profiles SET credential_ref = NULL
         WHERE credential_ref LIKE 'vault:consensus_profile_%'
           AND id IN (SELECT profile_id FROM user_model_keys);
    """,
    ),
    (
        "27",
        """
        -- The content of a page's source file: its SHA-256 and byte size. An upload,
        -- a zip import or a scan skips a file whose content is already a page of the
        -- project, so sending a folder again is safe. Pages registered before this
        -- migration get both values from a background backfill
        -- (services/content_identity.py), until then name + size stands in.
        ALTER TABLE pages ADD COLUMN content_sha256 TEXT;
        ALTER TABLE pages ADD COLUMN file_size INTEGER;
        CREATE INDEX IF NOT EXISTS idx_pages_content_sha256 ON pages(project_id, content_sha256);
    """,
    ),
    (
        "28",
        """
        -- Full-page overwrite (`replace_all`) supersedes older consensus comparisons
        -- on that page without deleting historical `consensus_runs` / `consensus_outputs`
        -- (R9/R13). Default Studio & Table Editor queries only consider consensus runs
        -- strictly newer than `consensus_cleared_through`, while explicit `?run_id=` views
        -- keep reading historical runs.
        ALTER TABLE pages ADD COLUMN consensus_cleared_through INTEGER NOT NULL DEFAULT 0;
        UPDATE pages
           SET consensus_cleared_through = MAX(
               consensus_cleared_through,
               COALESCE((
                   SELECT MAX(co.run_id)
                     FROM consensus_outputs co
                     JOIN recognition_run_items ri
                       ON ri.page_id = pages.id AND ri.state = 'finished'
                     JOIN recognition_runs rr
                       ON rr.id = ri.run_id AND rr.mode = 'replace_all'
                    WHERE co.page_id = pages.id
                      AND co.state = 'finished'
                      AND COALESCE(co.ended_at, '') < COALESCE(ri.ended_at, '')
               ), 0)
           );
    """,
    ),
    # A draft a person corrected without ticking "Verified": "replace drafts" keeps it.
    ("29", "ALTER TABLE blocks ADD COLUMN edited INTEGER NOT NULL DEFAULT 0"),
    # Full-text search. The triggers only note which blocks changed; `adapters/search.py` indexes
    # them before a search. A migration that rebuilds `blocks` or `tables` must create them again.
    # `INSERT OR IGNORE` is not used: the conflict policy of the outer statement would replace it.
    (
        "30",
        """
        CREATE VIRTUAL TABLE IF NOT EXISTS search_index USING fts5(words, tokenize='unicode61');
        CREATE VIRTUAL TABLE IF NOT EXISTS search_words USING fts5vocab('search_index', 'row');
        CREATE TABLE IF NOT EXISTS search_dirty (block_id INTEGER PRIMARY KEY);
        INSERT OR IGNORE INTO search_dirty(block_id) SELECT id FROM blocks;

        CREATE TRIGGER IF NOT EXISTS search_block_insert AFTER INSERT ON blocks BEGIN
            INSERT INTO search_dirty(block_id) SELECT NEW.id
            WHERE NOT EXISTS (SELECT 1 FROM search_dirty WHERE block_id = NEW.id);
        END;

        CREATE TRIGGER IF NOT EXISTS search_block_update AFTER UPDATE OF content ON blocks BEGIN
            INSERT INTO search_dirty(block_id) SELECT NEW.id
            WHERE NOT EXISTS (SELECT 1 FROM search_dirty WHERE block_id = NEW.id);
        END;

        CREATE TRIGGER IF NOT EXISTS search_block_delete AFTER DELETE ON blocks BEGIN
            INSERT INTO search_dirty(block_id) SELECT OLD.id
            WHERE NOT EXISTS (SELECT 1 FROM search_dirty WHERE block_id = OLD.id);
        END;

        CREATE TRIGGER IF NOT EXISTS search_table_insert AFTER INSERT ON tables BEGIN
            INSERT INTO search_dirty(block_id) SELECT NEW.block_id
            WHERE NOT EXISTS (SELECT 1 FROM search_dirty WHERE block_id = NEW.block_id);
        END;

        CREATE TRIGGER IF NOT EXISTS search_table_update AFTER UPDATE OF grid_json ON tables BEGIN
            INSERT INTO search_dirty(block_id) SELECT NEW.block_id
            WHERE NOT EXISTS (SELECT 1 FROM search_dirty WHERE block_id = NEW.block_id);
        END;

        CREATE TRIGGER IF NOT EXISTS search_table_delete AFTER DELETE ON tables BEGIN
            INSERT INTO search_dirty(block_id) SELECT OLD.block_id
            WHERE NOT EXISTS (SELECT 1 FROM search_dirty WHERE block_id = OLD.block_id);
        END;
    """,
    ),
    # Personal API tokens: a script acts as its owner, never as an administrator. Only the hash
    # is stored, as for sessions (`services/auth.py`).
    (
        "31",
        """
        CREATE TABLE IF NOT EXISTS api_tokens (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            name         TEXT NOT NULL,
            token_hash   TEXT NOT NULL UNIQUE,
            scope        TEXT NOT NULL CHECK(scope IN ('read', 'write')),
            created_at   TEXT NOT NULL,
            expires_at   TEXT,
            last_used_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);
    """,
    ),
    # Standoff inline textual tags and per-block editorial comments.
    # Both hang off blocks(id) with ON DELETE CASCADE so block deletion cleans them up,
    # while sync_annotations preserves existing block IDs across autosaves.
    (
        "32",
        """
        CREATE TABLE IF NOT EXISTS block_tags (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            block_id     INTEGER NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
            tag_type     TEXT    NOT NULL
                         CHECK(tag_type IN ('unclear','abbreviation','gap','strikethrough','superscript')),
            start_offset INTEGER NOT NULL,
            end_offset   INTEGER NOT NULL,
            attrs_json   TEXT    NOT NULL DEFAULT '{}',
            author       TEXT    NOT NULL DEFAULT 'local',
            created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
            CHECK(start_offset >= 0 AND end_offset > start_offset)
        );
        CREATE INDEX IF NOT EXISTS idx_block_tags_block ON block_tags(block_id);

        CREATE TABLE IF NOT EXISTS block_comments (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            block_id    INTEGER NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
            author      TEXT    NOT NULL DEFAULT 'local',
            body        TEXT    NOT NULL,
            resolved    INTEGER NOT NULL DEFAULT 0,
            created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
            resolved_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_block_comments_block ON block_comments(block_id);
    """,
    ),
    # Content fingerprint of `tables.grid_json` (`<byte_len>:<crc32_hex>`) so `/sum-failures`
    # and `/review-queue` can verify `_SUMS_CACHE` hits without reading `grid_json` blobs.
    # The covering index avoids walking `grid_json` overflow pages to read `grid_hash`.
    (
        "33",
        """
        ALTER TABLE tables ADD COLUMN grid_hash TEXT;
        CREATE INDEX IF NOT EXISTS idx_tables_block_hash ON tables(block_id, grid_hash);
    """,
    ),
    # 14-day soft-delete recycle bin for pages and projects.
    (
        "34",
        """
        ALTER TABLE projects ADD COLUMN deleted_at TEXT;
        ALTER TABLE projects ADD COLUMN deleted_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
        ALTER TABLE pages ADD COLUMN deleted_at TEXT;
        ALTER TABLE pages ADD COLUMN deleted_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
        DROP INDEX IF EXISTS idx_pages_unique;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_pages_unique
            ON pages(project_id, abs_path, COALESCE(pdf_page, -1))
            WHERE deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_pages_trash
            ON pages(project_id, deleted_at)
            WHERE deleted_at IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_projects_trash
            ON projects(deleted_at)
            WHERE deleted_at IS NOT NULL;
    """,
    ),
    (
        "35",
        """
        -- Persistent per-page revision snapshots (blocks + linked table grids + tags/comments).
        CREATE TABLE IF NOT EXISTS page_revisions (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            page_id       INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
            revision      INTEGER NOT NULL,
            actor_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
            actor_name    TEXT    NOT NULL DEFAULT 'local',
            trigger       TEXT    NOT NULL,
            summary_json  TEXT    NOT NULL DEFAULT '{}',
            snapshot_json TEXT    NOT NULL,
            created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_page_revisions_page
            ON page_revisions(page_id, id DESC);
        CREATE INDEX IF NOT EXISTS idx_page_revisions_page_rev
            ON page_revisions(page_id, revision);
    """,
    ),
    # Covering index for per-page block and draft counts in `adapters/pages.py::list_for_project`:
    # avoids table-row lookups when aggregating `blocks` for matched pages.
    (
        "36",
        """
        CREATE INDEX IF NOT EXISTS idx_blocks_page_drafts
            ON blocks(page_id, confirmed, prefill_source);
    """,
    ),
    # FTS5 trigram index for project-wide literal find & replace prefiltering (`adapters/search.py`).
    # Existing triggers on `blocks` and `tables` (v30) already queue writes into `search_dirty`.
    (
        "37",
        """
        CREATE VIRTUAL TABLE IF NOT EXISTS search_trigram USING fts5(raw_text, tokenize='trigram');
        INSERT OR IGNORE INTO search_dirty(block_id) SELECT id FROM blocks;
    """,
    ),
    # Manual page ordering per project. NULL means "never reordered": those pages keep the
    # file-name order, so upgrading changes no project's order.
    (
        "38",
        """
        ALTER TABLE pages ADD COLUMN sort_order INTEGER;
        CREATE INDEX IF NOT EXISTS idx_pages_project_sort
            ON pages(project_id, sort_order, rel_path, pdf_page, id);
    """,
    ),
    # Project-scoped color page tags and many-to-many page-to-tag assignments.
    # Kept separate from `block_tags`, which stores inline text-span annotations on blocks.
    (
        "39",
        """
        CREATE TABLE IF NOT EXISTS page_tags (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            name       TEXT    NOT NULL,
            color      TEXT    NOT NULL DEFAULT 'slate',
            created_at TEXT    NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT    NOT NULL DEFAULT (datetime('now')),
            UNIQUE(project_id, name COLLATE NOCASE)
        );
        CREATE INDEX IF NOT EXISTS idx_page_tags_project ON page_tags(project_id);

        CREATE TABLE IF NOT EXISTS page_tag_assignments (
            page_id    INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
            tag_id     INTEGER NOT NULL REFERENCES page_tags(id) ON DELETE CASCADE,
            created_at TEXT    NOT NULL DEFAULT (datetime('now')),
            PRIMARY KEY (page_id, tag_id)
        );
        CREATE INDEX IF NOT EXISTS idx_page_tag_assignments_tag
            ON page_tag_assignments(tag_id, page_id);
    """,
    ),
    # Value layer manual cell overrides (stored only with the transcription text they were decided on).
    (
        "40",
        """
        CREATE TABLE IF NOT EXISTS cell_values (
            block_id         INTEGER NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
            r                INTEGER NOT NULL,
            c                INTEGER NOT NULL,
            value            TEXT    NOT NULL,
            text_at_decision TEXT    NOT NULL,
            user_id          INTEGER,
            decided_at       TEXT    NOT NULL,
            PRIMARY KEY (block_id, r, c)
        );
        CREATE INDEX IF NOT EXISTS idx_cell_values_block ON cell_values(block_id);
    """,
    ),
    # Quality audit samples and blind readings (no FK cascade on block_id/page_id so evidence survives deletion).
    (
        "41",
        """
        CREATE TABLE IF NOT EXISTS quality_audits (
            id                 INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id         INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            series_key         TEXT    NOT NULL,
            columns_json       TEXT    NOT NULL,
            scope_json         TEXT    NOT NULL,
            seed               INTEGER NOT NULL,
            size               INTEGER NOT NULL,
            population         INTEGER NOT NULL,
            strata_counts_json TEXT    NOT NULL DEFAULT '{}',
            created_by         INTEGER,
            created_at         TEXT    NOT NULL,
            closed_at          TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_quality_audits_project ON quality_audits(project_id);
        CREATE TABLE IF NOT EXISTS quality_audit_cells (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            audit_id     INTEGER NOT NULL REFERENCES quality_audits(id) ON DELETE CASCADE,
            stratum      TEXT    NOT NULL,
            block_id     INTEGER NOT NULL,
            page_id      INTEGER NOT NULL,
            r            INTEGER NOT NULL,
            c            INTEGER NOT NULL,
            column_name  TEXT    NOT NULL,
            issue_date   TEXT,
            text_at_draw TEXT    NOT NULL,
            reading      TEXT,
            illegible    INTEGER NOT NULL DEFAULT 0,
            verdict      TEXT,
            reader_id    INTEGER,
            read_at      TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_quality_audit_cells_audit ON quality_audit_cells(audit_id);
        CREATE INDEX IF NOT EXISTS idx_quality_audit_cells_page ON quality_audit_cells(page_id);
    """,
    ),
    # Entity layer: project-scoped canonical entities and explicit mention links (no auto-confirmation).
    (
        "42",
        """
        CREATE TABLE IF NOT EXISTS project_entities (
            id             INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id     INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            kind           TEXT    NOT NULL,
            canonical_name TEXT    NOT NULL,
            external_id    TEXT,
            authority      TEXT,
            notes          TEXT,
            created_by     INTEGER,
            created_at     TEXT    NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_project_entities_project ON project_entities(project_id);
        CREATE TABLE IF NOT EXISTS entity_mentions (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id   INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            column_name  TEXT    NOT NULL,
            mention_norm TEXT    NOT NULL,
            mention_raw  TEXT    NOT NULL,
            entity_id    INTEGER REFERENCES project_entities(id) ON DELETE SET NULL,
            status       TEXT    NOT NULL,
            decided_by   INTEGER,
            decided_at   TEXT    NOT NULL,
            UNIQUE(project_id, column_name, mention_norm)
        );
        CREATE INDEX IF NOT EXISTS idx_entity_mentions_project ON entity_mentions(project_id);
    """,
    ),
    # Selective risk control calibrations, optional token logprobs summary, and visual index metadata.
    (
        "43",
        """
        ALTER TABLE consensus_outputs ADD COLUMN confidence_json TEXT;
        CREATE TABLE IF NOT EXISTS risk_calibrations (
            id                INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id        INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            audit_id          INTEGER REFERENCES quality_audits(id) ON DELETE SET NULL,
            alpha             REAL    NOT NULL,
            delta             REAL    NOT NULL,
            certified         INTEGER NOT NULL DEFAULT 0,
            threshold         REAL,
            calibration_cells INTEGER NOT NULL DEFAULT 0,
            low_risk_pages    INTEGER NOT NULL DEFAULT 0,
            population_pages  INTEGER NOT NULL DEFAULT 0,
            strata_json       TEXT    NOT NULL DEFAULT '{}',
            summary_json      TEXT    NOT NULL DEFAULT '{}',
            created_by        INTEGER,
            created_at        TEXT    NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_risk_calibrations_project
            ON risk_calibrations(project_id, id DESC);
        CREATE TABLE IF NOT EXISTS visual_index_pages (
            project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            page_id    INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
            provider   TEXT    NOT NULL,
            model_name TEXT    NOT NULL,
            grid_rows  INTEGER NOT NULL,
            grid_cols  INTEGER NOT NULL,
            dim        INTEGER NOT NULL,
            quant      TEXT    NOT NULL DEFAULT 'int8',
            vec_path   TEXT    NOT NULL,
            indexed_at TEXT    NOT NULL,
            PRIMARY KEY (project_id, page_id, provider)
        );
        CREATE INDEX IF NOT EXISTS idx_visual_index_project
            ON visual_index_pages(project_id, provider);
    """,
    ),
    # Risk score, check state and revision of the open pages when an audit was drawn. NULL on the
    # audits drawn before: they stay valid as audits and cannot calibrate risk control.
    ("44", "ALTER TABLE quality_audits ADD COLUMN risk_snapshot_json TEXT;"),
]


def connect() -> sqlite3.Connection:
    config.ensure_dirs()
    # `timeout` (seconds to wait before raising "database is locked") plus `busy_timeout` (the
    # SQLite-side equivalent, in ms): sqlite3's default waits too little under real concurrent
    # requests — this backend has several polling loops active in parallel (Modal state every
    # 2s, model serve state every 3s) besides the user's requests. `journal_mode=WAL` is
    # configured only once in `init_db`: on every connection it is a write operation and can
    # block the start exactly while another request is reading the database.
    conn = sqlite3.connect(config.DB_PATH, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 30000")
    return conn


def _ensure_columns(conn: sqlite3.Connection) -> None:
    """Historical migrations by column presence (versions ≤ baseline)."""
    for table, column, ddl in _LEGACY_COLUMN_MIGRATIONS:
        cols = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})")}
        if column not in cols:
            conn.execute(ddl)


def _stored_version(conn: sqlite3.Connection) -> int | None:
    row = conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
    if row is None:
        return None
    try:
        return int(row["value"])
    except (TypeError, ValueError):
        return None


def _apply_migrations(conn: sqlite3.Connection) -> None:
    """Bring the DB to the current version, one migration at a time.

    Sequence for every migration: read version → apply only the later migrations → update the
    recorded version. No more unconditional overwriting: the version in ``meta`` really tells
    where the DB is.
    """
    stored = _stored_version(conn)
    if stored is None:
        # Either the DB is newborn (the schema is already the current one) or it predates the
        # recording of the version: in both cases _ensure_columns has already aligned the known
        # columns, so we start from the baseline and apply only the later migrations.
        stored = BASELINE_VERSION
        conn.execute(
            "INSERT INTO meta (key, value) VALUES ('schema_version', ?)",
            (str(BASELINE_VERSION),),
        )
    current = stored
    for version, ddl in sorted(_MIGRATIONS, key=lambda m: int(m[0])):
        if int(version) <= current:
            continue
        if version in {
            "16",
            "17",
            "18",
            "21",
            "22",
            "23",
            "24",
            "25",
            "26",
            "27",
            "28",
            "29",
            "33",
            "34",
            "38",
            "43",
            "44",
        }:
            _execute_additive_migration(conn, ddl)
            conn.execute("UPDATE meta SET value=? WHERE key='schema_version'", (version,))
            conn.commit()
        else:
            _run_migration(conn, version, ddl)
        current = int(version)
    if current != int(SCHEMA_VERSION):
        raise RuntimeError(
            f"incomplete schema: the DB is at version {current} but the code expects "
            f"{SCHEMA_VERSION}; a migration is missing from _MIGRATIONS"
        )


_FK_PRAGMA = re.compile(r"(?mi)^\s*PRAGMA\s+foreign_keys\s*=\s*(?:ON|OFF)\s*;\s*$")


def _run_migration(conn: sqlite3.Connection, version: str, ddl: str) -> None:
    """Apply one migration and record its version in the same transaction.

    `executescript` commits statement by statement, so a crash between the DDL and
    the version update re-ran a non-idempotent migration at the next start. The
    foreign-key PRAGMA is a no-op inside a transaction, so it is lifted out of it.
    """
    fk_off = bool(_FK_PRAGMA.search(ddl))
    body = _FK_PRAGMA.sub("", ddl)
    if fk_off:
        conn.commit()
        conn.execute("PRAGMA foreign_keys = OFF")
    try:
        conn.executescript(
            f"BEGIN;\n{body}\n;UPDATE meta SET value='{int(version)}' WHERE key='schema_version';\nCOMMIT;"
        )
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        if fk_off:
            conn.execute("PRAGMA foreign_keys = ON")


def _execute_additive_migration(conn: sqlite3.Connection, ddl: str) -> None:
    """Run a migration keeping ``ADD COLUMN`` idempotent.

    Restored databases can have a schema more recent than the version recorded in ``meta``.
    SQLite does not support ``ADD COLUMN IF NOT EXISTS``; so we ignore only an addition already
    present and let every other error propagate.
    """
    for statement in ddl.split(";"):
        sql = re.sub(r"(?m)^\s*--[^\n]*(?:\n|$)", "", statement).strip()
        if not sql:
            continue
        match = re.match(
            r"ALTER\s+TABLE\s+([\w\"]+)\s+ADD\s+COLUMN\s+([\w\"]+)",
            sql,
            re.IGNORECASE,
        )
        if not match:
            conn.execute(sql)
            continue
        table = match.group(1).strip('"')
        column = match.group(2).strip('"')
        columns = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})")}
        if column not in columns:
            conn.execute(sql)


def _has_tables() -> bool:
    with closing(sqlite3.connect(config.DB_PATH)) as conn:
        return (
            conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").fetchone()
            is not None
        )


def _stored_version_before_changes() -> int | None:
    """The schema version on disk, read before init_db writes anything."""
    with closing(sqlite3.connect(config.DB_PATH)) as conn:
        try:
            row = conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
        except sqlite3.OperationalError:  # no meta table: older than the versioning
            return None
    try:
        return int(row[0]) if row else None
    except (TypeError, ValueError):
        return None


def _guard_upgrade() -> None:
    """Refuse a database from a newer release; back up one that is about to migrate.

    Migrations only go forward, so the copy taken here is the way back (R9).
    """
    if not _has_tables():
        return  # an empty file, created before the first init: nothing to protect
    stored = _stored_version_before_changes()
    if stored is not None and stored > int(SCHEMA_VERSION):
        raise RuntimeError(
            f"the database is at schema version {stored}, newer than this release "
            f"({SCHEMA_VERSION}): a later Tabularium upgraded it. Start that release, or "
            "restore the backup taken before the upgrade (docs/guide/upgrading.md)."
        )
    if stored is None or stored < int(SCHEMA_VERSION):
        from .services import backup

        backup.create_backup(reason=f"pre-migration-v{stored if stored is not None else 'legacy'}")


# Columns that store absolute paths, some of them under the data root.
_ROOT_PATH_COLUMNS = (
    ("projects", "root_dir"),
    ("projects", "archive_dir"),
    ("pages", "abs_path"),
    ("pages", "thumb_path"),
    ("jobs", "log_path"),
    # A fine-tuned model registered from a run: without it the model is lost on a move.
    ("custom_models", "source_path"),
)


def _follow_data_root(conn: sqlite3.Connection) -> None:
    """Rewrite stored paths under the previous data root when the root has moved.

    Paths are stored absolute; without this, a data root copied or moved to a new
    place keeps pointing at the old one and pages lose their images.
    shortcut: paths inside jobs.command_json stay as they were; they only describe
    past runs.
    """
    root = str(config.ROOT_DIR)
    row = conn.execute("SELECT value FROM meta WHERE key='data_root'").fetchone()
    old = row["value"] if row else None
    if old and old != root:
        conn.commit()
        from .services import backup

        backup.create_backup(reason="pre-relocation")
        sep_old = old.rstrip("/\\") + os.sep
        cut = len(sep_old) - 1
        for table, column in _ROOT_PATH_COLUMNS:
            conn.execute(
                f"UPDATE {table} SET {column} = ? || substr({column}, ?) "
                f"WHERE {column} = ? OR substr({column}, 1, ?) = ?",
                (root, cut + 1, old, len(sep_old), sep_old),
            )
        for page in conn.execute(
            "SELECT id, meta_json FROM pages WHERE meta_json LIKE '%extracted_path%'"
        ).fetchall():
            try:
                meta = json.loads(page["meta_json"] or "{}")
            except ValueError:
                continue
            path = meta.get("extracted_path")
            if isinstance(path, str) and path.startswith(sep_old):
                meta["extracted_path"] = root + path[cut:]
                conn.execute(
                    "UPDATE pages SET meta_json=? WHERE id=?", (json.dumps(meta), page["id"])
                )
        logging.getLogger("tabularium").warning(
            "data root moved from %s to %s: stored paths updated", old, root
        )
    if old != root:
        conn.execute(
            "INSERT INTO meta(key, value) VALUES('data_root', ?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (root,),
        )


def init_db() -> None:
    config.ensure_dirs()
    new_database = not config.DB_PATH.exists()
    if not new_database:
        _guard_upgrade()
    with connect() as conn:
        # Bootstrap only: on an existing DB the PRAGMA is a write that can wait during another
        # read. The current database is already WAL; for new DBs we enable it before the schema.
        if new_database:
            conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(_SCHEMA)
        _ensure_columns(conn)
        # Migrated installations must have the same concurrent behaviour too: the journal mode
        # is a property of the file, not of the process that created it.
        if conn.execute("PRAGMA journal_mode").fetchone()[0].lower() != "wal":
            conn.execute("PRAGMA journal_mode = WAL")
        _apply_migrations(conn)
        # Uniqueness per project on active (abs_path, page). With COALESCE because NULL does not
        # collide in SQLite's UNIQUE indexes (for images pdf_page = NULL), and filtered to active
        # rows so re-uploading a path while a soft-deleted copy is in Trash is allowed.
        conn.execute("DROP INDEX IF EXISTS idx_pages_unique")
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_pages_unique "
            "ON pages(project_id, abs_path, COALESCE(pdf_page, -1)) "
            "WHERE deleted_at IS NULL"
        )
        _follow_data_root(conn)
