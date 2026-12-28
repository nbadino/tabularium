import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts import _e2e_browser


def test_get_base_url_defaults_and_strips_trailing_slashes(monkeypatch):
    monkeypatch.delenv("TABULARIUM_E2E_URL", raising=False)
    assert _e2e_browser.get_base_url() == "http://127.0.0.1:8787"

    monkeypatch.setenv("TABULARIUM_E2E_URL", "")
    assert _e2e_browser.get_base_url() == "http://127.0.0.1:8787"

    monkeypatch.setenv("TABULARIUM_E2E_URL", "http://127.0.0.1:9000///")
    assert _e2e_browser.get_base_url() == "http://127.0.0.1:9000"


def test_resolve_chromium_binary_prefers_env_var(monkeypatch):
    monkeypatch.setenv("TABULARIUM_CHROMIUM", "/custom/chromium")
    monkeypatch.setattr(Path, "exists", lambda _self: True)

    assert _e2e_browser.resolve_chromium_binary() == "/custom/chromium"


def test_resolve_chromium_binary_uses_fallback_paths_in_order(monkeypatch):
    monkeypatch.delenv("TABULARIUM_CHROMIUM", raising=False)
    present = {
        "/snap/bin/chromium",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    }
    monkeypatch.setattr(Path, "exists", lambda self: str(self) in present)

    assert _e2e_browser.resolve_chromium_binary() == "/snap/bin/chromium"


def test_resolve_chromium_binary_returns_empty_when_nothing_exists(monkeypatch):
    monkeypatch.delenv("TABULARIUM_CHROMIUM", raising=False)
    monkeypatch.setattr(Path, "exists", lambda _self: False)

    assert _e2e_browser.resolve_chromium_binary() == ""


def test_chrome_options_includes_all_flags_and_optional_binary(monkeypatch, tmp_path):
    profile_dir = tmp_path / "profile"
    monkeypatch.setattr(_e2e_browser, "resolve_chromium_binary", lambda: "/usr/bin/chromium")

    options = _e2e_browser.chrome_options(profile_dir)

    assert options.binary_location == "/usr/bin/chromium"
    assert options.arguments == [
        "--headless=new",
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--no-first-run",
        f"--user-data-dir={profile_dir}",
    ]

    monkeypatch.setattr(_e2e_browser, "resolve_chromium_binary", lambda: "")
    options_without_binary = _e2e_browser.chrome_options(profile_dir)
    assert options_without_binary.binary_location == ""


def test_chrome_session_yields_driver_and_cleans_up(monkeypatch, tmp_path):
    session_root = tmp_path / "tabularium-test-session"
    session_root.mkdir()
    monkeypatch.setattr(_e2e_browser.tempfile, "mkdtemp", lambda prefix: str(session_root))
    monkeypatch.setenv("TABULARIUM_CHROMEDRIVER", "/usr/bin/chromedriver")

    seen: dict[str, object] = {}

    class FakeDriver:
        def __init__(self) -> None:
            self.quit_called = False

        def quit(self) -> None:
            self.quit_called = True

    fake_driver = FakeDriver()

    def fake_service(path):
        seen["service_path"] = path
        return ("service", path)

    def fake_chrome(*, service, options):
        seen["service"] = service
        seen["options"] = options
        return fake_driver

    monkeypatch.setattr(_e2e_browser, "Service", fake_service)
    monkeypatch.setattr(_e2e_browser.webdriver, "Chrome", fake_chrome)

    with _e2e_browser.chrome_session(
        prefix="tabularium-e2e-", profile_subdir="browser-profile"
    ) as (driver, root):
        assert driver is fake_driver
        assert root == session_root
        assert root.exists()
        assert not fake_driver.quit_called

    assert fake_driver.quit_called
    assert not session_root.exists()
    assert seen["service_path"] == "/usr/bin/chromedriver"
    assert f"--user-data-dir={session_root / 'browser-profile'}" in seen["options"].arguments


def test_chrome_session_cleans_up_when_startup_raises(monkeypatch, tmp_path):
    session_root = tmp_path / "tabularium-startup-fail"
    session_root.mkdir()
    monkeypatch.setattr(_e2e_browser.tempfile, "mkdtemp", lambda prefix: str(session_root))
    monkeypatch.delenv("TABULARIUM_CHROMEDRIVER", raising=False)

    seen_service_paths: list[object] = []

    def fake_service(path):
        seen_service_paths.append(path)
        return ("service", path)

    def failing_chrome(*, service, options):
        raise RuntimeError("driver failed to start")

    monkeypatch.setattr(_e2e_browser, "Service", fake_service)
    monkeypatch.setattr(_e2e_browser.webdriver, "Chrome", failing_chrome)

    with pytest.raises(RuntimeError, match="driver failed to start"):
        with _e2e_browser.chrome_session("tabularium-e2e-"):
            pytest.fail("body should not execute when startup fails")

    assert seen_service_paths == [None]
    assert not session_root.exists()


def test_chrome_session_cleans_up_when_quit_raises(monkeypatch, tmp_path):
    session_root = tmp_path / "tabularium-quit-fail"
    session_root.mkdir()
    monkeypatch.setattr(_e2e_browser.tempfile, "mkdtemp", lambda prefix: str(session_root))

    class FailingQuitDriver:
        def quit(self) -> None:
            raise RuntimeError("quit failed")

    monkeypatch.setattr(_e2e_browser, "Service", lambda path: ("service", path))
    monkeypatch.setattr(
        _e2e_browser.webdriver, "Chrome", lambda *, service, options: FailingQuitDriver()
    )

    with pytest.raises(RuntimeError, match="quit failed"):
        with _e2e_browser.chrome_session("tabularium-e2e-") as (_driver, root):
            assert root.exists()

    assert not session_root.exists()


def test_chrome_session_quits_and_cleans_up_when_body_raises(monkeypatch, tmp_path):
    session_root = tmp_path / "tabularium-body-fail"
    session_root.mkdir()
    monkeypatch.setattr(_e2e_browser.tempfile, "mkdtemp", lambda prefix: str(session_root))

    quit_called = False

    class FakeDriver:
        def quit(self) -> None:
            nonlocal quit_called
            quit_called = True

    monkeypatch.setattr(_e2e_browser, "Service", lambda path: ("service", path))
    monkeypatch.setattr(_e2e_browser.webdriver, "Chrome", lambda *, service, options: FakeDriver())

    with pytest.raises(ValueError, match="test assertion failed"):
        with _e2e_browser.chrome_session("tabularium-e2e-"):
            raise ValueError("test assertion failed")

    assert quit_called
    assert not session_root.exists()
