"""Check sticky views for keyboard focus visibility (WCAG 2.2 SC 2.4.11)."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import requests
from _e2e_browser import chrome_session, get_base_url
from PIL import Image
from selenium import webdriver
from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.support.ui import WebDriverWait

BASE = get_base_url()
FOCUS_CLEARANCE_PX = 12
VIEWPORTS = ((1440, 900), (390, 844))
MAX_TAB_STEPS = 35

CHECK_ACTIVE_OCCLUSION_JS = """
const active = document.activeElement;
if (!active || active === document.body || active === document.documentElement) {
  return { skipped: true, reason: 'body' };
}
const activeStyle = getComputedStyle(active);
if (activeStyle.visibility === 'hidden' || activeStyle.display === 'none') {
  return { skipped: true, reason: 'hidden' };
}
const rect = active.getBoundingClientRect();
if (rect.width < 2 || rect.height < 2) {
  return { skipped: true, reason: 'tiny' };
}
// Ignore sr-only skip links that are clipped to 1px when not visually active.
if (active.classList.contains('sr-only') && rect.width <= 2 && rect.height <= 2) {
  return { skipped: true, reason: 'sr-only' };
}
const stickyRegions = [];
for (const el of document.querySelectorAll('*')) {
  if (el === active || el.contains(active) || active.contains(el)) continue;
  const st = getComputedStyle(el);
  if (st.position !== 'sticky') continue;
  if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
  const sRect = el.getBoundingClientRect();
  if (sRect.width < 2 || sRect.height < 2) continue;
  const overlapX = Math.max(0, Math.min(rect.right, sRect.right) - Math.max(rect.left, sRect.left));
  const overlapY = Math.max(0, Math.min(rect.bottom, sRect.bottom) - Math.max(rect.top, sRect.top));
  if (overlapX > 1 && overlapY > 1) {
    // Only count as obscured if the sticky element (or its descendant) paints above activeElement
    // at the center of the overlap rectangle.
    const cx = (Math.max(rect.left, sRect.left) + Math.min(rect.right, sRect.right)) / 2;
    const cy = (Math.max(rect.top, sRect.top) + Math.min(rect.bottom, sRect.bottom)) / 2;
    const stack = document.elementsFromPoint(cx, cy);
    const stickyIdx = stack.findIndex((node) => node === el || el.contains(node));
    const activeIdx = stack.findIndex((node) => node === active || active.contains(node));
    if (stickyIdx === -1 || (activeIdx !== -1 && activeIdx < stickyIdx)) {
      continue;
    }
    const activeArea = rect.width * rect.height;
    const overlapArea = overlapX * overlapY;
    stickyRegions.push({
      tag: el.tagName,
      className: String(el.className || '').slice(0, 120),
      testId: el.getAttribute('data-testid') || '',
      stickyRect: {
        top: Math.round(sRect.top),
        bottom: Math.round(sRect.bottom),
        left: Math.round(sRect.left),
        right: Math.round(sRect.right),
      },
      overlapRatio: Number((overlapArea / activeArea).toFixed(3)),
    });
  }
}
return {
  skipped: false,
  active: {
    tag: active.tagName,
    text: (active.textContent || active.getAttribute('aria-label') || '').trim().slice(0, 60),
    rect: {
      top: Math.round(rect.top),
      bottom: Math.round(rect.bottom),
      left: Math.round(rect.left),
      right: Math.round(rect.right),
    },
  },
  occlusions: stickyRegions,
};
"""

HEADER_METRICS_JS = """
const header = document.querySelector('header.app-header');
const htmlStyle = getComputedStyle(document.documentElement);
const headerStyle = header ? getComputedStyle(header) : null;
const headerRect = header ? header.getBoundingClientRect() : null;
return {
  scrollPaddingTop: htmlStyle.scrollPaddingTop,
  headerVar: document.documentElement.style.getPropertyValue('--sticky-header-h').trim(),
  headerPosition: headerStyle ? headerStyle.position : null,
  headerHeight: headerRect ? Math.round(headerRect.height) : 0,
};
"""


def wait_page_ready(driver: webdriver.Chrome) -> None:
    WebDriverWait(driver, 20).until(
        lambda d: d.find_element(By.TAG_NAME, "body").text.strip() != ""
    )
    WebDriverWait(driver, 10).until(
        lambda d: d.execute_script("return document.readyState") == "complete"
    )


def seed_project(root: Path) -> int:
    """Create a temporary project with enough pages and annotations to scroll sticky views."""
    archive_dir = root / "archive"
    archive_dir.mkdir(parents=True, exist_ok=True)
    for idx in range(1, 13):
        Image.new("RGB", (600, 800), (235 - idx, 232, 228)).save(
            archive_dir / f"page_{idx:02d}.png"
        )

    created = requests.post(
        f"{BASE}/api/projects",
        json={"name": "E2E focus visibility", "archive_dir": str(archive_dir)},
        timeout=10,
    )
    created.raise_for_status()
    project_id = int(created.json()["id"])

    scan = requests.post(f"{BASE}/api/projects/{project_id}/scan", timeout=20)
    scan.raise_for_status()

    pages = requests.get(f"{BASE}/api/projects/{project_id}/pages", timeout=10).json()["items"]
    assert len(pages) >= 10, f"expected >= 10 scanned pages, got {len(pages)}"

    # Seed blocks across several pages so Search, TableSeries, and Studio have scrollable content.
    for page in pages[:6]:
        items: list[dict[str, Any]] = [
            {
                "label": "Table",
                "kind": "rect",
                "points": [[20, 20], [560, 260]],
                "content": "",
                "order_idx": 0,
                "confirmed": True,
            },
        ]
        for idx in range(1, 10):
            top = 280 + (idx - 1) * 50
            items.append(
                {
                    "label": "Text",
                    "kind": "rect",
                    "points": [[20, top], [560, top + 40]],
                    "content": f"Sample register entry {idx} on page {page['id']}",
                    "order_idx": idx,
                    "confirmed": True,
                }
            )
        put_ann = requests.put(
            f"{BASE}/api/pages/{page['id']}/annotations",
            json={"items": items},
            timeout=10,
        )
        put_ann.raise_for_status()
        ann_items = requests.get(f"{BASE}/api/pages/{page['id']}/annotations", timeout=10).json()[
            "items"
        ]
        table_block = next(item for item in ann_items if item["label"] == "Table")
        put_table = requests.put(
            f"{BASE}/api/blocks/{table_block['id']}/table",
            json={
                "rows": 3,
                "cols": 2,
                "cells": [
                    {"r": 0, "c": 0, "rowspan": 1, "colspan": 1, "text": "Vessel"},
                    {"r": 0, "c": 1, "rowspan": 1, "colspan": 1, "text": "Port"},
                    {"r": 1, "c": 0, "rowspan": 1, "colspan": 1, "text": f"Ship {page['id']}"},
                    {"r": 1, "c": 1, "rowspan": 1, "colspan": 1, "text": "Genoa"},
                    {"r": 2, "c": 0, "rowspan": 1, "colspan": 1, "text": f"Bark {page['id']}"},
                    {"r": 2, "c": 1, "rowspan": 1, "colspan": 1, "text": "Livorno"},
                ],
            },
            timeout=10,
        )
        put_table.raise_for_status()

    return project_id


def parse_px(value: str) -> float:
    return float(value.replace("px", "").strip()) if value.endswith("px") else 0.0


def verify_header_scroll_padding(driver: webdriver.Chrome, project_id: int) -> None:
    """Verify dynamic ResizeObserver header-height syncing and compact reflow resets."""
    driver.set_window_size(1440, 900)
    header_routes = (
        "/projects",
        f"/projects/{project_id}",
        f"/projects/{project_id}/fine-tuning/train",
    )
    measured_heights: list[int] = []
    for route in header_routes:
        driver.get(f"{BASE}{route}")
        wait_page_ready(driver)
        WebDriverWait(driver, 10).until(
            lambda d: d.execute_script(HEADER_METRICS_JS)["headerVar"] != ""
        )
        metrics = driver.execute_script(HEADER_METRICS_JS)
        expected = metrics["headerHeight"] + FOCUS_CLEARANCE_PX
        actual = parse_px(metrics["scrollPaddingTop"])
        assert abs(actual - expected) <= 2, (route, metrics, expected)
        measured_heights.append(metrics["headerHeight"])

    assert measured_heights[0] < measured_heights[1] < measured_heights[2], (
        f"expected 1-row < 2-row < 3-row header heights, got {measured_heights}"
    )

    # Compact reflow viewports: <= 640px width and <= 480px height must unpin and reset offset.
    for width, height in ((390, 844), (1280, 440)):
        driver.set_window_size(width, height)
        driver.get(f"{BASE}/projects/{project_id}")
        wait_page_ready(driver)
        metrics = driver.execute_script(HEADER_METRICS_JS)
        assert metrics["headerPosition"] == "relative", (width, height, metrics)
        assert parse_px(metrics["scrollPaddingTop"]) == 0, (width, height, metrics)


def verify_tab_focus_visibility(
    driver: webdriver.Chrome,
    route: str,
    width: int,
    height: int,
    screenshot_dir: Path | None,
) -> int:
    """Tab forward and backward on a route and assert no sticky region covers activeElement."""
    driver.get(f"{BASE}{route}")
    wait_page_ready(driver)

    # Scroll down first so reverse-tabbing exercises sticky top-region clearance.
    driver.execute_script("window.scrollTo(0, document.documentElement.scrollHeight)")
    checked = 0
    actions = ActionChains(driver)

    # Forward Tab pass
    for step in range(MAX_TAB_STEPS):
        actions.send_keys(Keys.TAB).perform()
        result = driver.execute_script(CHECK_ACTIVE_OCCLUSION_JS)
        if not result.get("skipped"):
            checked += 1
            assert not result["occlusions"], (
                f"focus obscured on {route} at {width}x{height} (Tab step {step}): {result}"
            )

    # Backward Shift+Tab pass
    for step in range(MAX_TAB_STEPS):
        actions.key_down(Keys.SHIFT).send_keys(Keys.TAB).key_up(Keys.SHIFT).perform()
        result = driver.execute_script(CHECK_ACTIVE_OCCLUSION_JS)
        if not result.get("skipped"):
            checked += 1
            assert not result["occlusions"], (
                f"focus obscured on {route} at {width}x{height} (Shift+Tab step {step}): {result}"
            )

    if screenshot_dir is not None:
        safe_name = route.strip("/").replace("/", "_").replace("?", "_").replace("=", "_") or "root"
        driver.save_screenshot(str(screenshot_dir / f"focus_{width}x{height}_{safe_name}.png"))

    return checked


def main() -> int:
    requests.get(f"{BASE}/api/health", timeout=10).raise_for_status()
    screenshot_dir_env = os.environ.get("TABULARIUM_FOCUS_SCREENSHOT_DIR", "").strip()
    screenshot_dir = Path(screenshot_dir_env) if screenshot_dir_env else None
    if screenshot_dir is not None:
        screenshot_dir.mkdir(parents=True, exist_ok=True)

    project_id: int | None = None
    with chrome_session("tabularium-focus-e2e-") as (driver, root):
        try:
            project_id = seed_project(root)
            verify_header_scroll_padding(driver, project_id)

            routes = (
                "/projects",
                f"/projects/{project_id}",
                f"/projects/{project_id}/recognitions",
                f"/projects/{project_id}/search?q=Sample",
                f"/projects/{project_id}/tables",
                f"/projects/{project_id}/fine-tuning/train",
                f"/projects/{project_id}/studio",
            )

            for width, height in VIEWPORTS:
                driver.set_window_size(width, height)
                total_checked = 0
                for route in routes:
                    total_checked += verify_tab_focus_visibility(
                        driver, route, width, height, screenshot_dir
                    )
                print(
                    f"{width}x{height} focus-visibility audit OK "
                    f"({len(routes)} routes, {total_checked} focus checks)"
                )
            return 0
        finally:
            if project_id is not None:
                requests.delete(f"{BASE}/api/projects/{project_id}?confirm=true", timeout=10)


if __name__ == "__main__":
    raise SystemExit(main())
