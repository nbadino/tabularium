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


def test_dependabot_docker_tracks_all_dockerfiles():
    # Every Dockerfile under docker/ must be monitored by Dependabot with grouped weekly updates.
    import yaml

    cfg = yaml.safe_load((REPO / ".github" / "dependabot.yml").read_text(encoding="utf-8"))
    docker_entries = [u for u in cfg.get("updates", []) if u.get("package-ecosystem") == "docker"]
    assert len(docker_entries) == 1, "Expected a single docker entry covering all Dockerfiles"
    docker_entry = docker_entries[0]

    expected_dirs = {
        f"/docker/{p.parent.name}" for p in sorted((REPO / "docker").glob("*/Dockerfile"))
    }
    dirs = set(docker_entry.get("directories") or [])
    if "directory" in docker_entry:
        dirs.add(docker_entry["directory"])
    assert expected_dirs.issubset(dirs), (
        f"docker entry must track all Dockerfiles {sorted(expected_dirs)}, got {sorted(dirs)}"
    )
    assert docker_entry.get("schedule", {}).get("interval") == "weekly"

    groups = docker_entry.get("groups") or {}
    assert any("*" in (g.get("patterns") or []) for g in groups.values()), (
        "docker entry must group updates under a wildcard pattern"
    )


def test_dockerfiles_pin_digests_git_shas_and_fail_fast_pip():
    import re

    digest_re = re.compile(r"^FROM\s+\S+:[^@\s]+@sha256:[0-9a-f]{64}(\s+AS\s+\S+)?$", re.I)
    ref_re = re.compile(r"^ARG\s+\w+_REF=([0-9a-f]{40})$")
    dockerfiles = sorted((REPO / "docker").glob("*/Dockerfile"))
    assert dockerfiles, "Expected Dockerfiles under docker/"

    for df in dockerfiles:
        rel = df.relative_to(REPO)
        lines = df.read_text(encoding="utf-8").splitlines()
        from_lines = [line.strip() for line in lines if line.strip().upper().startswith("FROM ")]
        assert from_lines, f"{rel} has no FROM instruction"
        for line in from_lines:
            assert digest_re.match(line), f"{rel} FROM line must pin tag@sha256:<64-hex>: {line}"

        for lineno, line in enumerate(lines, 1):
            stripped = line.strip()
            if stripped.startswith("#"):
                continue
            assert "git clone" not in stripped, (
                f"{rel}:{lineno} must not use unpinned 'git clone'; use ARG + git fetch <40-char SHA>"
            )
            if stripped.startswith("ARG ") and "_REF=" in stripped:
                assert ref_re.match(stripped), (
                    f"{rel}:{lineno} *_REF ARG must pin a 40-char commit SHA: {stripped}"
                )
            if "pip install" in stripped:
                assert "|| true" not in stripped, (
                    f"{rel}:{lineno} must not mask pip install failures with '|| true'"
                )
