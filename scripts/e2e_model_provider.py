"""Browser test for the model-first -> execution-provider flow.

The server must already be running.  The test intentionally uses the UI for
the whole interaction; only the health check is done outside the browser.
"""

from __future__ import annotations

import os
import shutil
import tempfile
from pathlib import Path

import requests
from selenium import webdriver
from selenium.webdriver.chrome.options import Options
from selenium.webdriver.chrome.service import Service
from selenium.webdriver.common.by import By
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

BASE = os.environ.get("TABULARIUM_E2E_URL", "http://127.0.0.1:8787").rstrip("/")


def _options(profile: Path) -> Options:
    options = Options()
    binary = os.environ.get("TABULARIUM_CHROMIUM", "")
    if binary:
        options.binary_location = binary
    for flag in (
        "--headless=new",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--no-first-run",
        f"--user-data-dir={profile}",
    ):
        options.add_argument(flag)
    return options


def _first_visible(driver: webdriver.Chrome, xpath: str):
    for element in driver.find_elements(By.XPATH, xpath):
        if element.is_displayed():
            return element
    return None


def main() -> int:
    """Check that the destination is chosen in the page and that the app says what *this*
    machine can do.

    The test is independent of the state: it does not presuppose that no model is configured
    yet. Depending on "no destination chosen" made it green only on a freshly installed
    machine, and red on that of whoever works on it.
    """
    requests.get(f"{BASE}/api/health", timeout=10).raise_for_status()
    info = requests.get(f"{BASE}/api/system/info", timeout=10).json()
    compute = info["capabilities"]["local_compute"]
    usable = compute["usable_runtimes"]
    registry = requests.get(f"{BASE}/api/models", timeout=10).json()
    target_model = "MonkeyOCRv2-Parsing"
    model_entry = next(
        (m for m in registry.get("items", []) if m.get("display_name") == target_model),
        None,
    )
    assert model_entry is not None, f"{target_model} missing from /api/models"
    model_local_runnable = bool((model_entry.get("local") or {}).get("runnable"))

    root = Path(tempfile.mkdtemp(prefix="tabularium-model-provider-e2e-"))
    driver = webdriver.Chrome(
        service=Service(os.environ.get("TABULARIUM_CHROMEDRIVER") or None),
        options=_options(root / "profile"),
    )
    wait = WebDriverWait(driver, 20)
    try:
        driver.set_window_size(1440, 1000)
        driver.get(f"{BASE}/models")
        wait.until(EC.presence_of_element_located((By.TAG_NAME, "h1")))

        # If a model is already configured on this instance, start from step 1 so the test
        # stays independent of prior state.
        choose_another = _first_visible(
            driver,
            "//button[contains(., 'Scegli un altro') or contains(., 'Choose another') or contains(., 'Choisir un autre')]",
        )
        if choose_another is not None:
            choose_another.click()

        # Step 1: the model catalog is rendered directly in the page (not behind a modal).
        assert (
            wait.until(
                lambda d: _first_visible(
                    d,
                    "//*[contains(., 'nel catalogo') or contains(., 'in the catalog') or contains(., 'au catalogue')]",
                )
            )
            is not None
        )

        # Choose the default supported model to advance to step 2 (Where it runs).
        wait.until(
            lambda d: _first_visible(
                d,
                f"//li[.//*[contains(., '{target_model}')]]//button[contains(., 'Scegli') or contains(., 'Choose') or contains(., 'Choisir') or contains(., 'Continua') or contains(., 'Continue')]",
            )
        ).click()

        # Step 2: declares what *this* machine can do before any destination is clicked.
        wait.until(
            lambda d: _first_visible(
                d,
                "//*[contains(., '2 · Dove eseguirlo') or contains(., '2 · Where it runs') or contains(., '2 · Où l')]",
            )
        )
        body = driver.find_element(By.TAG_NAME, "body").text
        assert compute["arch"] in body or compute["platform"] in body, body[:1200]

        local = wait.until(
            lambda d: _first_visible(
                d,
                "//button[contains(., 'Locale') or contains(., 'Local')]",
            )
        )
        assert local is not None
        if not model_local_runnable:
            # Model cannot run locally on this machine: the entry is disabled with the
            # reason written, instead of letting the click fail later.
            assert not local.is_enabled(), (
                "'Local' offered for a model that cannot run on this machine"
            )
            if not usable:
                assert any(
                    fragment.casefold() in body.casefold()
                    for fragment in (
                        "non può servire modelli in locale",
                        "cannot serve models locally",
                        "ne peut pas servir",
                    )
                ), body[:1200]
        else:
            assert local.is_enabled()

        checked = [f"choose_destination (local={'yes' if model_local_runnable else 'no'})"]

        # Step 3 for remote destinations: each provider card opens with the model already
        # chosen, without selecting it again.
        for expected_label, destination_xpath in (
            ("Vast.ai", "//button[contains(., 'Vast.ai')]"),
            ("RunPod", "//button[contains(., 'RunPod')]"),
            ("Modal", "//button[contains(., 'Modal')]"),
            (
                "endpoint",
                "//button[contains(., 'Compatible endpoint') or contains(., 'Endpoint compatibile') or contains(., 'Endpoint compatible')]",
            ),
        ):
            driver.get(f"{BASE}/models")
            wait.until(EC.presence_of_element_located((By.TAG_NAME, "h1")))
            wait.until(
                lambda d: _first_visible(
                    d,
                    "//button[contains(., 'Cambia destinazione') or contains(., 'Change destination') or contains(., 'Changer la destination')]",
                )
            ).click()
            destination = wait.until(lambda d: _first_visible(d, destination_xpath))
            assert destination is not None, (
                expected_label,
                driver.find_element(By.TAG_NAME, "body").text[:1500],
            )
            destination.click()
            wait.until(
                lambda d: (
                    expected_label.casefold() in d.find_element(By.TAG_NAME, "body").text.casefold()
                    and target_model.casefold()
                    in d.find_element(By.TAG_NAME, "body").text.casefold()
                )
            )
            body = driver.find_element(By.TAG_NAME, "body").text
            assert target_model in body, body[:2500]
            checked.append(expected_label)

            # Return to step 2 via the step navigation tab for the next destination.
            wait.until(
                lambda d: _first_visible(
                    d,
                    "//nav//button[.//span[normalize-space(.)='2']]",
                )
            ).click()
            wait.until(
                lambda d: _first_visible(
                    d,
                    "//*[contains(., '2 · Dove eseguirlo') or contains(., '2 · Where it runs') or contains(., '2 · Où l')]",
                )
            )

        print(
            f"e2e model provider OK: {compute['platform']}/{compute['arch']} -> {', '.join(checked)}"
        )
        return 0
    finally:
        try:
            driver.quit()
        finally:
            shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
