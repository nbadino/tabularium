"""Runtime configuration.

Every path is derived from env vars, never hard-coded.

- TABULARIUM_ROOT: root of the data (projects, db, crops, runs). Default: <repo>/data from a
  checkout, ~/Tabularium from an installation (`uv tool install tabularium`)
- TABULARIUM_HOST / TABULARIUM_PORT: bind address of the API server
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

from dotenv import load_dotenv

# --- Resources and installation modes ------------------------------------------
# Two ways of running, with the same resources (VERSION, frontend/dist, scripts/, conf/) in
# different places:
# - repo checkout: the resources are in the root of the repo;
# - installed package (wheel, `uv tool install`): the build copies them into `app/_bundle/`,
#   with the same layout.
# The scripts the backend delivers to remote GPUs (`scripts/cloud/…`) are always read from here:
# the code run in the cloud is the installed one.
_BUNDLE_DIR = Path(__file__).resolve().parent / "_bundle"
_CHECKOUT_DIR = Path(__file__).resolve().parents[2]
INSTALLED: bool = (_BUNDLE_DIR / "VERSION").is_file()
RESOURCE_DIR: Path = _BUNDLE_DIR if INSTALLED else _CHECKOUT_DIR
# Historical name: kept as an alias for whoever reads the repo's resources.
REPO_DIR: Path = RESOURCE_DIR

APP_NAME = "Tabularium"
VERSION = (RESOURCE_DIR / "VERSION").read_text(encoding="utf-8").strip()

# The interpreters the release is tested on; pyproject's requires-python says the same.
# uv does not enforce it for `uv tool install` when the system Python is newer.
SUPPORTED_PYTHON = ((3, 11), (3, 13))
PYTHON_REINSTALL = "uv tool install --reinstall --python 3.13 tabularium"


def python_problem() -> str | None:
    """Why the running interpreter is unsupported, or None when it is supported."""
    current = tuple(sys.version_info[:2])
    low, high = SUPPORTED_PYTHON
    if low <= current <= high:
        return None
    return (
        f"Python {current[0]}.{current[1]} is not supported "
        f"(Tabularium runs on {low[0]}.{low[1]}–{high[0]}.{high[1]})"
    )


# --- Data root ---------------------------------------------------------------
# From a checkout the data sits next to the code; installed, the package lives in an environment
# that an update replaces, so the data goes in the user's home.
_DEFAULT_ROOT = (Path.home() / "Tabularium") if INSTALLED else (_CHECKOUT_DIR / "data")

# The .env must be loaded by the app itself, not only by the launchers: a start that bypasses
# scripts/run_backend.sh (direct uvicorn, systemd, IDE) would otherwise begin without the
# secrets — the vault goes off, every credential looks "absent" and the UI loses the saved API
# key with no visible error. `override=False`: variables already in the environment win over the
# file's. Checkout: `<repo>/.env`. Installed: `.env` in the data root, the only place that
# survives a package update.
_ENV_ROOT = Path(os.environ.get("TABULARIUM_ROOT", "").strip() or _DEFAULT_ROOT).expanduser()
ENV_FILE: Path = (_ENV_ROOT / ".env") if INSTALLED else (_CHECKOUT_DIR / ".env")
load_dotenv(ENV_FILE, override=False)

_LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "::1")


def bypass_proxy_for_loopback() -> None:
    """Never send the app's calls to its own local servers (127.0.0.1) through a proxy.

    Python reads the operating system's proxy (macOS, Windows) when no `*_proxy` variable
    is set; a network proxy without a localhost exception then swallows every readiness
    probe and recognition sent to a local model server. Setting `no_proxy` alone would make
    Python ignore the system proxy for the internet too, so it is copied to the environment
    first and keeps working for downloads.
    """
    import urllib.request

    for scheme, url in urllib.request.getproxies().items():
        if scheme != "no":
            os.environ.setdefault(f"{scheme}_proxy", url)
    current = [
        h.strip()
        for h in (os.environ.get("no_proxy") or os.environ.get("NO_PROXY") or "").split(",")
        if h.strip()
    ]
    merged = ",".join(current + [h for h in _LOOPBACK_HOSTS if h not in current])
    os.environ["no_proxy"] = os.environ["NO_PROXY"] = merged


bypass_proxy_for_loopback()


def _root() -> Path:
    env = os.environ.get("TABULARIUM_ROOT", "").strip()
    if env:
        return Path(env).expanduser().resolve()
    return _DEFAULT_ROOT.resolve()


ROOT_DIR: Path = _root()
DATA_DIR: Path = ROOT_DIR / "projects"
DB_PATH: Path = ROOT_DIR / "tabularium.db"
# Model weights downloaded from the model registry (one per adapter_id).
MODELS_DIR: Path = Path(
    os.environ.get("TABULARIUM_MODELS_DIR", "").strip() or (ROOT_DIR / "models")
).expanduser()

# --- Server ------------------------------------------------------------------
# Hash the source files of pages registered before content dedup existed, in a
# background thread at start-up (services/content_identity.py). Off only in tests,
# where a thread racing the fixtures would make them flaky.
CONTENT_HASH_BACKFILL = os.environ.get("TABULARIUM_CONTENT_HASH_BACKFILL", "1").strip() not in {
    "0",
    "false",
    "no",
}
HOST = os.environ.get("TABULARIUM_HOST", "127.0.0.1")
PORT = int(os.environ.get("TABULARIUM_PORT", "8787"))

# --- Training -----------------------------------------------------------------
# Checkout of the official MonkeyOCRv2 repo (with parsing/train/ms-swift).
TRAIN_REPO = os.environ.get("TABULARIUM_TRAIN_REPO", "").strip()
# Environment dedicato al training (conda) o python eseguibile esplicito.
TRAIN_ENV = os.environ.get("TABULARIUM_TRAIN_ENV", "monkeyocrv2-train").strip()
TRAIN_PYTHON = os.environ.get("TABULARIUM_TRAIN_PYTHON", "").strip()
# Checkouts of LLaMA-Factory and PaddleFormers, each with its own environment: they are the
# official toolchains of GLM-OCR and PaddleOCR-VL (see train_recipes.py). A model is not trained
# with another's toolchain: when the folder is missing, the preflight says so and does not
# generate a script that will fail.
LLAMAFACTORY_DIR = os.environ.get("TABULARIUM_LLAMAFACTORY_DIR", "").strip()
PADDLEFORMERS_DIR = os.environ.get("TABULARIUM_PADDLEFORMERS_DIR", "").strip()
# A PaddleX checkout (`main.py`) with `paddlex --install PaddleDetection` done, for the
# PP-DocLayoutV3 layout recipe.
PADDLEX_DIR = os.environ.get("TABULARIUM_PADDLEX_DIR", "").strip()

# --- Local serving (model_registry.py / serve_manager.py) ----------------------
# Explicit Python to serve generic models through `vllm serve` (MinerU2.5, dots.ocr, ...).
# MonkeyOCRv2 does not use it: its `serve_command` delegates to the dedicated
# `scripts/serve_model.sh`, which already has its own env. Empty = assume `vllm`/`python` are
# already on the backend process's PATH.
SERVE_PYTHON = os.environ.get("TABULARIUM_SERVE_PYTHON", "").strip()

# DFlash: MonkeyOCRv2's official speculative decoding (README, news 2026.07.24), stated as "up
# to 2x faster inference". The draft (~170 MB) is downloaded the first time it is served. `0`
# disables it and brings serving back to the command without `-d`.
MONKEY_DFLASH = os.environ.get("TABULARIUM_MONKEY_DFLASH", "1").strip() not in {"0", "false", "no"}

# --- Inferenza (vLLM, endpoint OpenAI-compatibile) ------------------------------
VLLM_URL = os.environ.get("TABULARIUM_VLLM_URL", "http://127.0.0.1:8888/v1").strip()
VLLM_MODEL = os.environ.get("TABULARIUM_VLLM_MODEL", "MonkeyOCRv2").strip()
VLLM_API_KEY = os.environ.get("TABULARIUM_VLLM_API_KEY", "").strip()
VLLM_TIMEOUT = int(os.environ.get("TABULARIUM_VLLM_TIMEOUT", "180"))
# Extra headers in JSON format when given (e.g. for ngrok or a custom cloud proxy)
_headers_env = os.environ.get("TABULARIUM_VLLM_EXTRA_HEADERS", "").strip()
try:
    import json

    VLLM_EXTRA_HEADERS = json.loads(_headers_env) if _headers_env else {}
except Exception:
    VLLM_EXTRA_HEADERS = {}

# Explicit global override of the pixel cap. Without this env var the per-model recipes choose
# the default: MonkeyOCRv2 uses 1 MP like upstream; the other models keep the native
# preprocessor when the recipe declares no cap. `0` disables the global limit.
_max_pixels_env = os.environ.get("TABULARIUM_VLLM_MAX_PIXELS", "").strip()
VLLM_MAX_PIXELS: int | None = int(_max_pixels_env) if _max_pixels_env else 1_003_520
if VLLM_MAX_PIXELS is not None and VLLM_MAX_PIXELS <= 0:
    VLLM_MAX_PIXELS = None

# --- OCR per pseudo-labeling (rapidocr | paddleocr | auto) ----------------------
OCR_ENGINE = os.environ.get("TABULARIUM_OCR_ENGINE", "auto").strip()

# --- Frontend built --------------------------------------------------------------
FRONTEND_DIST = RESOURCE_DIR / "frontend" / "dist"

# --- Authentication (self-hosted) ----------------------------------------------
# `on` (default): login required for every API; the first start shows the setup screen that
# creates the administrator. `off`: historical local single-user mode, no checks (the tests use
# this mode).
AUTH_MODE = os.environ.get("TABULARIUM_AUTH", "on").strip().lower()

# Duration of login sessions in days (HttpOnly cookie + session in SQLite).
SESSION_TTL_DAYS = int(os.environ.get("TABULARIUM_SESSION_TTL_DAYS", "30"))

# Name of the session cookie (HttpOnly + SameSite=Strict: the UI is same-origin, so no
# cross-site CSRF; API clients can use Authorization: Bearer).
SESSION_COOKIE = os.environ.get("TABULARIUM_SESSION_COOKIE", "tab_session")
# In HTTPS deployments set this to 1. Local HTTP development keeps it off so
# the browser can use the cookie on 127.0.0.1.
# Proxies whose X-Forwarded-For uvicorn trusts. The client address keys the login
# rate limit, so behind a proxy that is not on 127.0.0.1 (a Docker bridge gateway,
# another host) list it here, or every client looks like the proxy.
FORWARDED_ALLOW_IPS = os.environ.get("TABULARIUM_FORWARDED_ALLOW_IPS", "127.0.0.1").strip()
SESSION_COOKIE_SECURE = os.environ.get("TABULARIUM_SESSION_COOKIE_SECURE", "0").strip() != "0"
SSH_KNOWN_HOSTS = Path(
    os.environ.get("TABULARIUM_SSH_KNOWN_HOSTS", "").strip() or (ROOT_DIR / "known_hosts")
)
BACKUP_RETENTION = max(1, int(os.environ.get("TABULARIUM_BACKUP_RETENTION", "10")))
VAULT_KEY = os.environ.get("TABULARIUM_VAULT_KEY", "").strip()

# ZIP import limits (docs/COLLECTIONS.md). An archive over a global limit is refused
# whole; a file over the per-file limits is skipped and reported.
_MB = 1024 * 1024
ZIP_MAX_ARCHIVE_BYTES = int(os.environ.get("TABULARIUM_ZIP_MAX_ARCHIVE_MB", "2048")) * _MB
ZIP_MAX_ENTRIES = int(os.environ.get("TABULARIUM_ZIP_MAX_ENTRIES", "5000"))
ZIP_MAX_TOTAL_BYTES = int(os.environ.get("TABULARIUM_ZIP_MAX_TOTAL_MB", "4096")) * _MB
ZIP_MAX_FILE_BYTES = int(os.environ.get("TABULARIUM_ZIP_MAX_FILE_MB", "200")) * _MB
ZIP_MAX_RATIO = int(os.environ.get("TABULARIUM_ZIP_MAX_RATIO", "100"))
# Below Cloudflare's 100 MB request cap, so a large archive goes up in pieces.
ZIP_CHUNK_BYTES = 16 * _MB

# Model archive import limits (tar.gz / zip). Uncompressed bytes are checked both from
# archive metadata and while streaming to disk so zip-bombs cannot exhaust storage.
MODEL_IMPORT_MAX_BYTES = int(
    os.environ.get("TABULARIUM_MODEL_IMPORT_MAX_BYTES", str(50 * 1024 * _MB))
)
MODEL_IMPORT_MAX_ENTRIES = int(os.environ.get("TABULARIUM_MODEL_IMPORT_MAX_ENTRIES", "10000"))

# Page revision snapshots: rapid autosaves from the same author coalesce within this window;
# older autosaves beyond the per-page cap are pruned while milestones (submit/review/approve/
# clear/delete_block/restore) are always retained.
REVISION_COALESCE_SECONDS = int(os.environ.get("TABULARIUM_REVISION_COALESCE_SECONDS", "60"))
REVISION_AUTOSAVE_LIMIT = int(os.environ.get("TABULARIUM_REVISION_AUTOSAVE_LIMIT", "100"))


def ensure_vault_key() -> None:
    """Installed, nobody runs `setup_backend.sh`: the vault key is generated by the first start,
    in the data root's `.env` (permissions 600).

    From a checkout nothing is touched: the setup script generates it, as always. The key is
    never regenerated when it exists: changing it would make the credentials already saved
    unreadable.
    """
    global VAULT_KEY
    if not INSTALLED or os.environ.get("TABULARIUM_VAULT_KEY", "").strip():
        return
    from cryptography.fernet import Fernet

    key = Fernet.generate_key().decode()
    ENV_FILE.parent.mkdir(parents=True, exist_ok=True)
    with ENV_FILE.open("a", encoding="utf-8") as fh:
        fh.write(
            f"\n# Encrypts provider credentials saved from the UI. Keep this file.\nTABULARIUM_VAULT_KEY={key}\n"
        )
    try:
        ENV_FILE.chmod(0o600)
    except OSError:
        pass
    os.environ["TABULARIUM_VAULT_KEY"] = key
    VAULT_KEY = key


# Registration closed by default: a self-hosted instance must not accept accounts from anyone
# who reaches it. The admin opens it from Settings.
REGISTRATION_OPEN = os.environ.get("TABULARIUM_REGISTRATION_OPEN", "0").strip() != "0"


def auth_enabled() -> bool:
    """True when the APIs require authentication."""
    return AUTH_MODE == "on"


def ensure_dirs() -> None:
    """Create the directories needed at first start."""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    # `thumbs/` is not only a cache: importing a PDF writes the source PNG there (`scan.py`,
    # `pil_img.save(pdf_image_path(page_id))`) before confirming the page. Without the folder
    # the import dies with `FileNotFoundError` in the middle of the transaction and registers
    # nothing.
    (ROOT_DIR / "thumbs").mkdir(parents=True, exist_ok=True)
