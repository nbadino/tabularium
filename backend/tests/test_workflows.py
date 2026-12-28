"""Operational guardrails for GitHub Actions workflows.

Every workflow under `.github/workflows/` must declare explicit token permissions,
a concurrency group, and positive integer `timeout-minutes` on every job so runs
cannot hang for the 6-hour default or race on mutable release tags.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKFLOWS_DIR = REPO_ROOT / ".github" / "workflows"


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


def test_workflows_directory_is_non_empty() -> None:
    assert _workflow_paths()


@pytest.mark.parametrize("workflow_path", _workflow_paths(), ids=lambda p: p.name)
def test_workflow_declares_permissions_concurrency_and_job_timeouts(workflow_path: Path) -> None:
    workflow = _load_workflow(workflow_path)

    permissions = workflow.get("permissions")
    assert isinstance(permissions, dict) and permissions, (
        f"{workflow_path.name}: top-level `permissions` mapping is required"
    )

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
