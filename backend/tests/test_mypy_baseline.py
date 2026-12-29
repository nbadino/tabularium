"""Guard the mypy ratcheted baseline in pyproject.toml against stale overrides."""

from __future__ import annotations

import importlib.util
import json
import re
import shutil
import subprocess
import sys
import tomllib
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
PYPROJECT = REPO_ROOT / "pyproject.toml"
ERROR_LINE_RE = re.compile(r"^(?P<path>.+?):\d+(?::\d+)?: error:")


def _ignored_modules(mypy_cfg: dict[str, object]) -> list[str]:
    overrides = mypy_cfg.get("overrides", [])
    assert isinstance(overrides, list)
    modules: list[str] = []
    for entry in overrides:
        if not isinstance(entry, dict) or not entry.get("ignore_errors"):
            continue
        raw = entry.get("module", [])
        if isinstance(raw, str):
            modules.append(raw)
        elif isinstance(raw, list):
            modules.extend(str(item) for item in raw)
    return modules


def _module_exists(module_name: str) -> bool:
    parts = module_name.split(".")
    base = REPO_ROOT / "backend" / Path(*parts)
    return base.with_suffix(".py").is_file() or (base / "__init__.py").is_file()


def _format_toml_value(value: object) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return json.dumps(value)
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, list):
        return "[" + ", ".join(_format_toml_value(item) for item in value) + "]"
    raise TypeError(f"Unsupported [tool.mypy] value type: {type(value).__name__}")


def _write_stripped_config(mypy_cfg: dict[str, object], dest: Path) -> None:
    lines = ["[tool.mypy]"]
    for key, value in mypy_cfg.items():
        if key == "overrides":
            continue
        lines.append(f"{key} = {_format_toml_value(value)}")
    dest.write_text("\n".join(lines) + "\n", encoding="utf-8")


def _path_to_module(raw_path: str) -> str | None:
    path = Path(raw_path)
    if not path.is_absolute():
        path = REPO_ROOT / path
    try:
        rel = path.resolve().relative_to((REPO_ROOT / "backend").resolve())
    except ValueError:
        return None
    if rel.suffix != ".py":
        return None
    parts = list(rel.with_suffix("").parts)
    if parts and parts[-1] == "__init__":
        parts.pop()
    return ".".join(parts) if parts else None


def _mypy_command() -> list[str]:
    if importlib.util.find_spec("mypy") is not None:
        return [sys.executable, "-m", "mypy"]
    mypy_bin = shutil.which("mypy")
    if mypy_bin is not None:
        return [mypy_bin]
    raise AssertionError("mypy is not installed in this environment")


def test_mypy_ignored_modules_exist_and_still_have_errors(tmp_path: Path) -> None:
    data = tomllib.loads(PYPROJECT.read_text(encoding="utf-8"))
    mypy_cfg = data.get("tool", {}).get("mypy", {})
    assert isinstance(mypy_cfg, dict)

    ignored = _ignored_modules(mypy_cfg)
    missing = [mod for mod in ignored if not _module_exists(mod)]
    assert not missing, f"Suppressed mypy modules do not exist on disk: {', '.join(missing)}"

    if not ignored:
        return

    config_path = tmp_path / "mypy_baseline.toml"
    _write_stripped_config(mypy_cfg, config_path)

    result = subprocess.run(
        [
            *_mypy_command(),
            "--config-file",
            str(config_path),
            "--cache-dir",
            str(tmp_path / ".mypy_cache"),
            "--no-error-summary",
            "backend/app",
        ],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode in (0, 1), (
        f"mypy exited with unexpected status {result.returncode}:\n{result.stderr}\n{result.stdout}"
    )

    modules_with_errors: set[str] = set()
    for line in result.stdout.splitlines():
        match = ERROR_LINE_RE.match(line)
        if not match:
            continue
        module = _path_to_module(match.group("path"))
        if module:
            modules_with_errors.add(module)

    clean = sorted(mod for mod in ignored if mod not in modules_with_errors)
    assert not clean, (
        "These suppressed modules pass mypy cleanly and must be removed from "
        "[[tool.mypy.overrides]] in pyproject.toml: " + ", ".join(clean)
    )
