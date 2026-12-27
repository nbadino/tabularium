"""Verify that every primary SPA route reaches its actual page heading."""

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
from selenium.webdriver.support.ui import WebDriverWait

BASE = os.environ.get("TABULARIUM_E2E_URL", "http://127.0.0.1:8787").rstrip("/")
# `{p}` is a temporary project created for the run: every working section lives
# inside a project (docs/UX_SIMPLIFICATION.md); the old addresses redirect there.
ROUTES = {
    "/projects": ("Progetti", "Projects", "Projets"),
    "/projects/{p}": (
        "Trascina qui immagini, PDF o uno ZIP",
        "Drop images, PDFs or a ZIP here",
        "Déposez ici des images, des PDF ou un ZIP",
    ),
    "/projects/{p}/advanced": ("Regole di trascrizione", "Transcription rules"),
    "/projects/{p}/recognitions": (
        "Riconosci immagini",
        "Recognize images",
        "Reconnaître les images",
    ),
    "/projects/{p}/studio": ("Elenco pagine", "Page list"),
    "/projects/{p}/fine-tuning": ("Fine-tuning",),
    "/projects/{p}/fine-tuning/data": ("Dataset",),
    "/projects/{p}/fine-tuning/train": ("Fine-tuning",),
    "/projects/{p}/fine-tuning/evaluate": ("Valutazione", "Evaluation", "Évaluation"),
    "/projects/{p}/fine-tuning/compare": ("Confronta modelli", "Compare models"),
    "/annotazione": ("Elenco pagine", "Page list"),
    "/models": ("Modelli", "Models", "Modèles"),
    "/playground": ("Prova modello", "Try model", "Essayer le modèle"),
}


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


def main() -> int:
    requests.get(f"{BASE}/api/health", timeout=10).raise_for_status()
    root = Path(tempfile.mkdtemp(prefix="tabularium-navigation-e2e-"))
    driver = webdriver.Chrome(
        service=Service(os.environ.get("TABULARIUM_CHROMEDRIVER") or None),
        options=_options(root / "profile"),
    )
    wait = WebDriverWait(driver, 20)
    checked: list[str] = []
    created = requests.post(f"{BASE}/api/projects", json={"name": "E2E navigation"}, timeout=10)
    created.raise_for_status()
    project_id = created.json()["id"]
    try:
        driver.set_window_size(1440, 1000)
        # The old addresses resolve through the remembered project.
        driver.get(f"{BASE}/projects/{project_id}")
        for template, headings in ROUTES.items():
            route = template.format(p=project_id)
            driver.get(f"{BASE}{route}")

            def page_is_ready(d: webdriver.Chrome) -> bool:
                body = d.find_element(By.TAG_NAME, "body").text
                if "Errore imprevisto" in body or "Unexpected error" in body:
                    return False
                return any(label.casefold() in body.casefold() for label in headings)

            try:
                wait.until(page_is_ready)
            except Exception as exc:
                raise AssertionError(
                    f"route {route} did not reach its content; body={driver.find_element(By.TAG_NAME, 'body').text[:800]!r}"
                ) from exc
            checked.append(route)
        print(f"e2e navigation OK: {', '.join(checked)}")
        return 0
    finally:
        requests.delete(f"{BASE}/api/projects/{project_id}?confirm=true", timeout=10)
        driver.quit()
        shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
