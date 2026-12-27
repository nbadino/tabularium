"""The installable package (`pyproject.toml`) stays aligned with the checkout."""

from __future__ import annotations

import tomllib
from pathlib import Path

from app import config

REPO = Path(__file__).resolve().parents[2]


def _requirements() -> set[str]:
    lines = (REPO / "backend" / "requirements.txt").read_text(encoding="utf-8").splitlines()
    return {line.strip() for line in lines if line.strip() and not line.lstrip().startswith("#")}


def test_pyproject_dependencies_match_requirements():
    project = tomllib.loads((REPO / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    assert set(project["dependencies"]) == _requirements()


def test_wheel_bundles_every_resource_the_backend_reads():
    """Every resource read from RESOURCE_DIR must end up in `app/_bundle/`."""
    build = tomllib.loads((REPO / "pyproject.toml").read_text(encoding="utf-8"))["tool"]["hatch"][
        "build"
    ]
    bundled = build["targets"]["wheel"]["force-include"]
    for source in (
        "VERSION",
        "frontend/dist",
        "conf",
        "scripts/cloud",
        "scripts/local",
        "scripts/serve_model.sh",
    ):
        assert bundled.get(source) == f"app/_bundle/{source}"


def test_checkout_uses_the_repository_as_resource_dir():
    assert config.INSTALLED is False
    assert config.RESOURCE_DIR == REPO
    assert config.VERSION == (REPO / "VERSION").read_text(encoding="utf-8").strip()


def test_every_version_field_matches_the_version_file():
    # R14: scripts/version.py bump is the only writer; a field it forgets drifts.
    import json
    import re

    version = (REPO / "VERSION").read_text(encoding="utf-8").strip()
    assert json.loads((REPO / "frontend/package.json").read_text())["version"] == version
    citation = (REPO / "CITATION.cff").read_text(encoding="utf-8")
    assert re.search(r'^version: "?([^"\n]+)"?$', citation, re.M).group(1) == version


def test_the_lock_pins_every_requirement_within_its_range():
    # constraints.txt is what images and CI install: it must satisfy requirements.txt.
    from packaging.requirements import Requirement

    pins = {}
    for line in (REPO / "backend/constraints.txt").read_text().splitlines():
        if "==" in line and not line.startswith((" ", "#")):
            name, version = line.split(";")[0].strip().split("==")
            pins.setdefault(name.lower().replace("_", "-"), []).append(version)
    for line in (REPO / "backend/requirements.txt").read_text().splitlines():
        if line.strip() and not line.startswith("#"):
            req = Requirement(line)
            versions = pins.get(req.name.lower().replace("_", "-"))
            assert versions, f"{req.name} is not pinned in constraints.txt"
            assert all(req.specifier.contains(v) for v in versions), (req, versions)


def test_dependabot_pip_tracks_root_and_backend():
    # Dependabot must update pyproject.toml (/) and backend/requirements.txt (/backend)
    # in the same PR, otherwise test_pyproject_dependencies_match_requirements fails.
    import yaml

    cfg = yaml.safe_load((REPO / ".github" / "dependabot.yml").read_text(encoding="utf-8"))
    pip_entries = [u for u in cfg.get("updates", []) if u.get("package-ecosystem") == "pip"]
    assert len(pip_entries) == 1, "Expected a single pip entry covering both / and /backend"
    pip_entry = pip_entries[0]

    dirs = set(pip_entry.get("directories") or [])
    if "directory" in pip_entry:
        dirs.add(pip_entry["directory"])
    assert {"/", "/backend"}.issubset(dirs), f"pip entry must track '/' and '/backend', got {dirs}"

    assert pip_entry.get("versioning-strategy") == "increase-if-necessary"

    groups = pip_entry.get("groups") or {}
    version_update_types: set[str] = set()
    has_security_group = False
    for group in groups.values():
        patterns = group.get("patterns") or []
        if "*" not in patterns:
            continue
        applies_to = group.get("applies-to", "version-updates")
        if applies_to == "version-updates":
            update_types = group.get("update-types")
            version_update_types.update(
                update_types if update_types else ("major", "minor", "patch")
            )
        elif applies_to == "security-updates":
            has_security_group = True

    assert {"minor", "patch", "major"}.issubset(version_update_types), (
        f"pip groups must cover minor, patch, and major version-updates, got {version_update_types}"
    )
    assert has_security_group, "pip groups must include a wildcard security-updates group"
