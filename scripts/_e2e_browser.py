"""Shared Selenium browser bootstrap and cleanup for E2E scripts."""

from __future__ import annotations

import os
import shutil
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from selenium import webdriver
from selenium.webdriver.chrome.options import Options
from selenium.webdriver.chrome.service import Service

DEFAULT_BASE_URL = "http://127.0.0.1:8787"
CHROMIUM_FALLBACK_PATHS = (
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/snap/bin/chromium",
    # macOS: no `chromium` in the PATH, the browsers live in the bundles.
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
)


def get_base_url() -> str:
    """Return the E2E server base URL from TABULARIUM_E2E_URL without trailing slashes."""
    return (os.environ.get("TABULARIUM_E2E_URL") or DEFAULT_BASE_URL).rstrip("/")


def resolve_chromium_binary() -> str:
    """Resolve the Chromium binary: explicit env var, then known OS paths, else empty."""
    binary = os.environ.get("TABULARIUM_CHROMIUM", "")
    if binary:
        return binary
    for candidate in CHROMIUM_FALLBACK_PATHS:
        if Path(candidate).exists():
            return candidate
    return ""


def chrome_options(profile_dir: Path) -> Options:
    """Build headless Chrome options with an isolated profile directory."""
    options = Options()
    binary = resolve_chromium_binary()
    if binary:
        options.binary_location = binary
    for flag in (
        "--headless=new",
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--no-first-run",
        f"--user-data-dir={profile_dir}",
    ):
        options.add_argument(flag)
    return options


@contextmanager
def chrome_session(
    prefix: str, *, profile_subdir: str = "profile"
) -> Iterator[tuple[webdriver.Chrome, Path]]:
    """Launch headless Chrome with a temporary directory and guarantee cleanup."""
    root = Path(tempfile.mkdtemp(prefix=prefix))
    driver: webdriver.Chrome | None = None
    try:
        driver = webdriver.Chrome(
            service=Service(os.environ.get("TABULARIUM_CHROMEDRIVER") or None),
            options=chrome_options(root / profile_subdir),
        )
        yield driver, root
    finally:
        try:
            if driver is not None:
                driver.quit()
        finally:
            shutil.rmtree(root, ignore_errors=True)
