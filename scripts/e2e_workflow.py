"""E2E smoke of the archive -> dataset -> training preflight path."""

from __future__ import annotations

import sys

import requests
from _e2e_browser import chrome_session, get_base_url
from PIL import Image
from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

BASE = get_base_url()


def wait_for(driver, condition, timeout: float = 15):
    return WebDriverWait(driver, timeout).until(condition)


def main() -> int:
    project_id: int | None = None
    stage = "bootstrap"
    try:
        with chrome_session(prefix="tabularium-e2e-", profile_subdir="browser-profile") as (
            driver,
            root,
        ):
            try:
                Image.new("RGB", (900, 1300), (230, 230, 230)).save(root / "page.png")
                driver.set_window_size(1440, 1000)

                # The synthetic project is created through the API to avoid depending on the headless
                # browser's keyboard; the operational work that follows goes through the real UI.
                stage = "project setup"
                created = requests.post(
                    f"{BASE}/api/projects",
                    json={"name": "E2E temporary project", "archive_dir": str(root)},
                    timeout=10,
                )
                assert created.status_code == 201, created.text
                project_id = int(created.json()["id"])
                # The steps below find buttons by their Italian text; a browser that never
                # chose a language now gets English, so choose Italian as a user would.
                driver.get(f"{BASE}/")
                driver.execute_script("localStorage.setItem('tabularium.locale', 'it')")
                driver.get(f"{BASE}/projects/{project_id}")
                wait_for(
                    driver,
                    EC.presence_of_element_located(
                        (By.XPATH, "//button[contains(., 'Registra pagine dalla cartella')]")
                    ),
                )
                wait_for(
                    driver,
                    EC.element_to_be_clickable(
                        (By.XPATH, "//button[contains(., 'Registra pagine dalla cartella')]")
                    ),
                ).click()
                wait_for(
                    driver,
                    EC.presence_of_element_located(
                        (
                            By.XPATH,
                            "//*[contains(., 'Registrati') or contains(., 'Registered') or contains(., 'Enregistrés')]",
                        )
                    ),
                )

                # Minimal annotation through the API to make the test deterministic.
                pages = requests.get(f"{BASE}/api/projects/{project_id}/pages", timeout=10).json()[
                    "items"
                ]
                assert len(pages) == 1, pages
                page = pages[0]
                _put_ann = requests.put(
                    f"{BASE}/api/pages/{page['id']}/annotations",
                    json={
                        "items": [
                            {
                                "label": "Table",
                                "kind": "rect",
                                "points": [[20, 20], [850, 600]],
                                "content": "",
                                "order_idx": 0,
                                "confirmed": True,
                            },
                            # The row of a `Table` block shows the grid editor in place of the transcription
                            # textarea (see `ContentPane`): to check the autosave of the content a non-table
                            # block is needed, otherwise one writes in a cell of the grid. Non-empty
                            # content: the approval further down demands a transcription for every block
                            # (`compute_readiness`). The UI replaces it anyway in the next step.
                            {
                                "label": "Text",
                                "kind": "rect",
                                "points": [[20, 620], [850, 700]],
                                "content": "Test line.",
                                "order_idx": 1,
                                "confirmed": True,
                            },
                        ]
                    },
                    timeout=10,
                )
                assert _put_ann.ok, _put_ann.text
                items = requests.get(
                    f"{BASE}/api/pages/{page['id']}/annotations", timeout=10
                ).json()["items"]
                block = next(item for item in items if item["label"] == "Table")
                text_block = next(item for item in items if item["label"] == "Text")
                _put_table = requests.put(
                    f"{BASE}/api/blocks/{block['id']}/table",
                    json={
                        "rows": 2,
                        "cols": 2,
                        "cells": [{"r": 0, "c": 0, "rowspan": 1, "colspan": 1, "text": "Vessel"}],
                    },
                    timeout=10,
                )
                assert _put_table.ok, _put_table.text
                # page_type is set with the PATCH; the state goes to approval with the dedicated
                # endpoint: the state transition is protected (self-hosted).
                _patch_page = requests.patch(
                    f"{BASE}/api/pages/{page['id']}", json={"page_type": "shipping"}, timeout=10
                )
                assert _patch_page.ok, _patch_page.text
                _approve = requests.post(f"{BASE}/api/pages/{page['id']}/approve", timeout=10)
                assert _approve.ok, _approve.text

                # Dataset snapshot through the API (the UI is still loaded and checked right after; it
                # avoids depending on the timing of the React select).
                stage = "dataset UI"
                built = requests.post(
                    f"{BASE}/api/projects/{project_id}/datasets/build",
                    json={"split_ratio": 0.5, "approved_only": True},
                    timeout=30,
                )
                assert built.status_code == 200, built.text
                driver.get(f"{BASE}/projects/{project_id}/fine-tuning/data")
                wait_for(
                    driver,
                    EC.presence_of_element_located((By.XPATH, "//*[contains(., 'Dataset')]")),
                )
                report = requests.get(
                    f"{BASE}/api/projects/{project_id}/datasets", timeout=10
                ).json()
                assert report.get("built") is True and report["report"]["pages"]["with_blocks"] == 1

                # Table editor and OTSL preview in the DOM.
                stage = "table editor DOM"
                # The project is in the URL: the Studio opens on it without a selector.
                driver.get(f"{BASE}/projects/{project_id}/studio")
                wait_for(
                    driver,
                    EC.element_to_be_clickable((By.XPATH, "//button[contains(., 'page.png')]")),
                ).click()
                # An already verified block sits on a single row and opens on click: the text one is
                # opened, as a person would do.
                wait_for(
                    driver,
                    EC.element_to_be_clickable(
                        (By.XPATH, "//li[@data-block][contains(., 'Test line.')]")
                    ),
                ).click()
                # Controlled edit of the content: the Saved indicator proves the debounced autosave, not
                # only the explicit save. Match `aria-label` rather than the first `<textarea>` (table
                # cells come first in the DOM). Block labels are localized across it/en/fr.
                content_box = (
                    By.XPATH,
                    "//textarea[contains(@aria-label, 'Testo') or contains(@aria-label, 'Text') or contains(@aria-label, 'Texte')]",
                )
                textarea = wait_for(driver, EC.presence_of_element_located(content_box))
                # The row opens by sliding (260 ms, `lib/motion.ts`) and while it grows the content is
                # clipped: clicking on it at once gives "element not interactable". We wait for the
                # rows' animations to finish, as a person would do. The CSS animations (`stream-in`)
                # have a name and do not count.
                wait_for(
                    driver,
                    lambda d: d.execute_script(
                        "return [...document.querySelectorAll('li[data-block]')].every("
                        "li => li.getAnimations().every(a => a.animationName || a.playState !== 'running'))"
                    ),
                )
                textarea.click()
                # `clear()` does not go through React's events: the controlled field would go back to
                # the old value and the text would be appended. Select everything and write over it, as
                # a person would do.
                driver.execute_script("arguments[0].select()", textarea)
                textarea.send_keys("Synthetic maritime record.")
                wait_for(
                    driver,
                    lambda d: (
                        "Synthetic maritime record."
                        in d.find_element(*content_box).get_attribute("value")
                    ),
                )
                # The indicator can disappear quickly; the strong contract is the persisted data read
                # from the backend after the debounce.
                import time

                time.sleep(2)
                persisted = requests.get(
                    f"{BASE}/api/pages/{page['id']}/annotations", timeout=10
                ).json()["items"]
                assert any(
                    item["id"] == text_block["id"]
                    and item["content"] == "Synthetic maritime record."
                    for item in persisted
                ), persisted
                # The table is corrected in its **work view**: in the rail only the card with the
                # command that opens it stays. A register does not fit in 520 px of rail — measured: the
                # columns alone ask for 459 of them.
                stage = "table workspace open"
                wait_for(
                    driver,
                    EC.element_to_be_clickable(
                        (
                            By.XPATH,
                            "//button[contains(., 'Apri la tabella') or contains(., 'Open the table') or contains(., 'Ouvrir le tableau')]",
                        )
                    ),
                ).click()
                # The surface is Univer, which loads on demand: its container arrives after the lazy
                # chunk.
                host = wait_for(
                    driver,
                    EC.presence_of_element_located(
                        (By.CSS_SELECTOR, "[data-testid='univer-host']")
                    ),
                    timeout=40,
                )
                wait_for(
                    driver,
                    EC.presence_of_element_located(
                        (By.CSS_SELECTOR, "[data-testid='univer-host'][data-ready]")
                    ),
                    timeout=40,
                )
                # "Salva griglia" stays off until the sheet has changes: the grid saved through the API
                # already carries the OTSL generated by the server.
                assert "<fcel>Vessel" in _put_table.json()["otsl"], _put_table.text

                # Writing in a cell **must** reach the server. With Univer the grid is on canvas: there
                # are no `<td>` to look for, so the cell is pointed at from the geometry we declare to
                # the sheet (46 px of row header, 22 of column header, 96x24 per cell). Selenium's
                # offsets are from the **centre** of the element.
                #
                # The step exists because this path was silently broken: with the handlers in the wrong
                # place the text stayed in the DOM and was lost on reload, and no test looked at it.
                stage = "table cell edit"
                time.sleep(3)
                before = requests.get(f"{BASE}/api/blocks/{block['id']}/table", timeout=10).json()[
                    "grid"
                ]
                assert all(c.get("text") != "Voyage" for c in before["cells"]), before
                # The geometry holds from the drawn sheet, not from the container: above the sheet, in
                # the same container, there is the formula bar. The sheet is the largest canvas inside
                # the host.
                canvases = host.find_elements(By.TAG_NAME, "canvas")
                sheet = (
                    max(canvases, key=lambda c: c.rect["width"] * c.rect["height"])
                    if canvases
                    else host
                )
                box = sheet.rect
                target_x = box["x"] + 46 + 1.5 * 96
                target_y = box["y"] + 22 + 1.5 * 24
                ActionChains(driver).move_to_element(sheet).move_by_offset(
                    int(target_x - (box["x"] + box["width"] / 2)),
                    int(target_y - (box["y"] + box["height"] / 2)),
                ).click().perform()
                time.sleep(1)
                ActionChains(driver).send_keys("Voyage").perform()
                ActionChains(driver).send_keys(Keys.ENTER).perform()
                time.sleep(3)
                saved = requests.get(f"{BASE}/api/blocks/{block['id']}/table", timeout=10).json()[
                    "grid"
                ]
                edited = {(c["r"], c["c"]): c.get("text") for c in saved["cells"]}
                assert edited.get((1, 1)) == "Voyage", saved

                # Training center e preflight.
                stage = "training UI"
                driver.get(f"{BASE}/projects/{project_id}/fine-tuning/train")
                wait_for(
                    driver,
                    EC.presence_of_element_located(
                        (
                            By.XPATH,
                            "//h1[contains(., 'Addestramento') or contains(., 'Training') or contains(., 'Entraînement')]",
                        )
                    ),
                )
                preflight = requests.post(
                    f"{BASE}/api/projects/{project_id}/training/preflight", json={}, timeout=10
                )
                assert preflight.status_code == 200, preflight.text
                print(
                    "e2e workflow OK: UI import/scan -> annotation -> dataset snapshot -> training preflight"
                )
                return 0
            except Exception as exc:  # noqa: BLE001
                buttons = [
                    (b.text, b.is_enabled()) for b in driver.find_elements(By.TAG_NAME, "button")
                ]
                inputs = [
                    (i.get_attribute("value"), i.get_attribute("placeholder"))
                    for i in driver.find_elements(By.CSS_SELECTOR, "input")
                ]
                print(
                    f"url={driver.current_url} inputs={inputs} buttons={buttons} body={driver.find_element(By.TAG_NAME, 'body').text[:400]!r}",
                    file=sys.stderr,
                )
                print(
                    f"e2e workflow FAILED at {stage}: {type(exc).__name__}: {exc}",
                    file=sys.stderr,
                )
                return 1
    except Exception as exc:  # noqa: BLE001
        print(f"e2e workflow FAILED at {stage}: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1
    finally:
        if project_id is not None:
            try:
                requests.delete(f"{BASE}/api/projects/{project_id}?confirm=true", timeout=10)
            except requests.RequestException:
                pass


if __name__ == "__main__":
    raise SystemExit(main())
