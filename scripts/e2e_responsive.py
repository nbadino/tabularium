"""Check primary routes for horizontal overflow at supported viewport sizes."""

from __future__ import annotations

import requests
from _e2e_browser import chrome_session, get_base_url
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait

BASE = get_base_url()
ROUTES = (
    "/",
    "/results",
    "/pages",
    "/models",
    "/projects",
    "/studio",
    "/dataset",
    "/train",
    "/evaluate",
    "/playground",
)
VIEWPORTS = ((390, 844), (768, 900), (1440, 1000))


def main() -> int:
    requests.get(f"{BASE}/api/health", timeout=10).raise_for_status()
    with chrome_session("tabularium-responsive-e2e-") as (driver, _root):
        for width, height in VIEWPORTS:
            driver.set_window_size(width, height)
            for route in ROUTES:
                driver.get(f"{BASE}{route}")
                WebDriverWait(driver, 20).until(
                    lambda d: d.find_element(By.TAG_NAME, "body").text.strip() != ""
                )
                WebDriverWait(driver, 10).until(
                    lambda d: d.execute_script("return document.readyState") == "complete"
                )
                dimensions = driver.execute_script(
                    "return {width: innerWidth, scroll: document.documentElement.scrollWidth, body: document.body.scrollWidth}"
                )
                assert dimensions["scroll"] <= dimensions["width"] + 2, (width, route, dimensions)
            print(f"{width}px responsive audit OK ({len(ROUTES)} routes)")
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
