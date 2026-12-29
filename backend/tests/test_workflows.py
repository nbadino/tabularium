"""Operational guardrails for GitHub Actions workflows.

Every workflow under `.github/workflows/` must declare read-only top-level token
permissions, a concurrency group, positive integer `timeout-minutes` on every job,
and full 40-character commit SHA pinning on every third-party `uses` reference so
runs cannot hang for the 6-hour default, race on mutable release tags, or execute
unpinned third-party actions.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import pytest
import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKFLOWS_DIR = REPO_ROOT / ".github" / "workflows"
ALLOWED_TOP_LEVEL_PERMISSIONS = frozenset({"read", "none"})
SHA_PINNED_USES_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_./-]+@[0-9a-f]{40}$")


def _workflow_paths() -> list[Path]:
    paths = sorted(WORKFLOWS_DIR.glob("*.yml"))
    assert paths, f"No workflow files found in {WORKFLOWS_DIR}"
    return paths


def _load_workflow(path: Path) -> dict[str, Any]:
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    assert isinstance(data, dict), f"{path.name}: workflow must parse to a YAML mapping"
    return data


def _is_positive_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def _assert_read_only_top_level_permissions(workflow: dict[str, Any], name: str) -> None:
    permissions = workflow.get("permissions")
    assert isinstance(permissions, dict) and permissions, (
        f"{name}: top-level `permissions` mapping is required"
    )
    disallowed = {
        scope: level
        for scope, level in permissions.items()
        if not isinstance(level, str) or level not in ALLOWED_TOP_LEVEL_PERMISSIONS
    }
    assert not disallowed, (
        f"{name}: top-level `permissions` values must be `read` or `none`, found: {disallowed}"
    )


def _iter_third_party_uses(workflow: dict[str, Any]) -> list[tuple[str, str]]:
    refs: list[tuple[str, str]] = []
    jobs = workflow.get("jobs")
    if not isinstance(jobs, dict):
        return refs
    for job_id, job in jobs.items():
        if not isinstance(job, dict):
            continue
        job_uses = job.get("uses")
        if isinstance(job_uses, str) and not job_uses.startswith(("./", "docker://")):
            refs.append((f"jobs.{job_id}.uses", job_uses))
        steps = job.get("steps")
        if not isinstance(steps, list):
            continue
        for idx, step in enumerate(steps):
            if not isinstance(step, dict):
                continue
            step_uses = step.get("uses")
            if isinstance(step_uses, str) and not step_uses.startswith(("./", "docker://")):
                refs.append((f"jobs.{job_id}.steps[{idx}].uses", step_uses))
    return refs


def _assert_sha_pinned_uses(workflow: dict[str, Any], name: str) -> None:
    unpinned = [
        f"{location}={ref}"
        for location, ref in _iter_third_party_uses(workflow)
        if not SHA_PINNED_USES_RE.fullmatch(ref)
    ]
    assert not unpinned, (
        f"{name}: third-party `uses` references must be pinned to a 40-character hexadecimal "
        f"commit SHA: {', '.join(unpinned)}"
    )


def test_workflows_directory_is_non_empty() -> None:
    assert _workflow_paths()


@pytest.mark.parametrize("workflow_path", _workflow_paths(), ids=lambda p: p.name)
def test_workflow_declares_permissions_concurrency_and_job_timeouts(workflow_path: Path) -> None:
    workflow = _load_workflow(workflow_path)

    _assert_read_only_top_level_permissions(workflow, workflow_path.name)

    concurrency = workflow.get("concurrency")
    assert isinstance(concurrency, dict), (
        f"{workflow_path.name}: top-level `concurrency` mapping is required"
    )
    group = concurrency.get("group")
    assert isinstance(group, str) and group.strip(), (
        f"{workflow_path.name}: `concurrency.group` must be a non-empty string"
    )
    assert "cancel-in-progress" in concurrency, (
        f"{workflow_path.name}: `concurrency.cancel-in-progress` must be set explicitly"
    )

    jobs = workflow.get("jobs")
    assert isinstance(jobs, dict) and jobs, f"{workflow_path.name}: `jobs` mapping is required"

    missing_timeouts: list[str] = []
    for job_id, job in jobs.items():
        if not isinstance(job, dict) or not _is_positive_int(job.get("timeout-minutes")):
            missing_timeouts.append(str(job_id))
    assert not missing_timeouts, (
        f"{workflow_path.name}: jobs missing positive integer `timeout-minutes`: "
        f"{', '.join(missing_timeouts)}"
    )


@pytest.mark.parametrize("workflow_path", _workflow_paths(), ids=lambda p: p.name)
def test_workflow_pins_third_party_uses_to_full_commit_sha(workflow_path: Path) -> None:
    workflow = _load_workflow(workflow_path)
    _assert_sha_pinned_uses(workflow, workflow_path.name)


def test_read_only_permissions_guard_rejects_write() -> None:
    with pytest.raises(AssertionError, match="contents"):
        _assert_read_only_top_level_permissions(
            {"permissions": {"contents": "write"}}, "example.yml"
        )


def test_sha_pinning_guard_rejects_mutable_tag() -> None:
    with pytest.raises(AssertionError, match=r"actions/checkout@v4"):
        _assert_sha_pinned_uses(
            {"jobs": {"ci": {"steps": [{"uses": "actions/checkout@v4"}]}}},
            "example.yml",
        )


def test_release_workflow_serializes_without_canceling() -> None:
    release_path = WORKFLOWS_DIR / "release.yml"
    workflow = _load_workflow(release_path)

    concurrency = workflow.get("concurrency")
    assert isinstance(concurrency, dict), "release.yml: top-level `concurrency` mapping is required"
    assert concurrency.get("cancel-in-progress") is False, (
        "release.yml: `concurrency.cancel-in-progress` must be false so active releases are not "
        "aborted mid-publish"
    )
    group = concurrency.get("group")
    assert isinstance(group, str) and group.strip(), (
        "release.yml: `concurrency.group` must be a non-empty string"
    )
    assert "github.ref" not in group, (
        "release.yml: `concurrency.group` must not be scoped by `github.ref` so distinct release "
        "tags serialize before pushing `:latest`"
    )
