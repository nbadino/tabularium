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


def _job_needs(job: dict[str, Any]) -> list[str]:
    needs = job.get("needs")
    if isinstance(needs, str):
        return [needs]
    if isinstance(needs, list):
        return [str(item) for item in needs]
    return []


def _steps_run_text(job: dict[str, Any]) -> str:
    steps = job.get("steps")
    assert isinstance(steps, list), "job must declare a list of steps"
    return "\n".join(str(step.get("run", "")) for step in steps if isinstance(step, dict))


def test_release_verify_job_matches_ci_static_checks() -> None:
    workflow = _load_workflow(WORKFLOWS_DIR / "release.yml")
    jobs = workflow.get("jobs")
    assert isinstance(jobs, dict)

    verify_job = jobs.get("verify")
    assert isinstance(verify_job, dict), "release.yml: `verify` job is required"

    steps = verify_job.get("steps")
    assert isinstance(steps, list) and steps

    mypy_steps = [
        step
        for step in steps
        if isinstance(step, dict) and "python -m mypy backend/app" in str(step.get("run", ""))
    ]
    assert mypy_steps, "release.yml: `verify` must run `python -m mypy backend/app`"
    assert mypy_steps[0].get("working-directory") in (None, "."), (
        "release.yml: `verify` mypy step must run from the repository root"
    )

    shell_steps = [
        step
        for step in steps
        if isinstance(step, dict)
        and "bash -n" in str(step.get("run", ""))
        and "shellcheck" in str(step.get("run", ""))
    ]
    assert shell_steps, (
        "release.yml: `verify` must run `bash -n` and `shellcheck` on tracked .sh files"
    )
    assert shell_steps[0].get("working-directory") in (None, "."), (
        "release.yml: `verify` shell check step must run from the repository root"
    )

    all_runs = _steps_run_text(verify_job)
    for required_cmd in (
        "python -m ruff check backend scripts clients",
        "python -m ruff format --check backend scripts clients",
        "python -m pytest tests -q",
        "surfaces.py --check",
        "npm run check",
        "npm run typecheck",
        "npm test",
    ):
        assert required_cmd in all_runs, f"release.yml: `verify` missing `{required_cmd}`"


def test_release_workflow_verifies_container_before_publishing() -> None:
    workflow = _load_workflow(WORKFLOWS_DIR / "release.yml")
    permissions = workflow.get("permissions")
    assert permissions == {"contents": "read"}, (
        "release.yml: top-level `permissions` must stay read-only (`contents: read`)"
    )

    jobs = workflow.get("jobs")
    assert isinstance(jobs, dict)

    verify_image = jobs.get("verify-image")
    assert isinstance(verify_image, dict), "release.yml: `verify-image` job is required"
    assert "verify" in _job_needs(verify_image), (
        "release.yml: `verify-image` must depend on `verify`"
    )
    assert "if" not in verify_image, (
        "release.yml: `verify-image` must run on both `v*` tags and `workflow_dispatch`"
    )
    verify_image_perms = verify_image.get("permissions")
    if isinstance(verify_image_perms, dict):
        assert verify_image_perms.get("packages") != "write", (
            "release.yml: `verify-image` must remain read-only without `packages: write`"
        )

    verify_steps = verify_image.get("steps")
    assert isinstance(verify_steps, list) and verify_steps
    build_steps = [
        step
        for step in verify_steps
        if isinstance(step, dict)
        and str(step.get("uses", "")).startswith("docker/build-push-action@")
    ]
    assert build_steps, (
        "release.yml: `verify-image` must build the image with docker/build-push-action"
    )
    build_with = build_steps[0].get("with")
    assert isinstance(build_with, dict)
    assert build_with.get("file") == "docker/app/Dockerfile"
    assert build_with.get("load") is True
    assert build_with.get("push") is False
    assert "scope=app-release" in str(build_with.get("cache-to", "")), (
        "release.yml: `verify-image` must export Buildx cache to scope `app-release`"
    )

    verify_runs = _steps_run_text(verify_image)
    assert "TABULARIUM_AUTH=off" in verify_runs, (
        "release.yml: `verify-image` must start the container with `TABULARIUM_AUTH=off`"
    )
    assert "/api/health" in verify_runs, "release.yml: `verify-image` must poll `/api/health`"
    assert "docker logs" in verify_runs, (
        "release.yml: `verify-image` must print `docker logs` when startup fails"
    )

    release_job = jobs.get("release")
    assert isinstance(release_job, dict), "release.yml: `release` job is required"
    release_needs = _job_needs(release_job)
    assert "build" in release_needs and "verify-image" in release_needs, (
        "release.yml: `release` must require both `build` and `verify-image`"
    )

    image_job = jobs.get("image")
    assert isinstance(image_job, dict), "release.yml: `image` job is required"
    image_steps = image_job.get("steps")
    assert isinstance(image_steps, list) and image_steps
    push_steps = [
        step
        for step in image_steps
        if isinstance(step, dict)
        and str(step.get("uses", "")).startswith("docker/build-push-action@")
    ]
    assert push_steps, "release.yml: `image` must build and push with docker/build-push-action"
    push_with = push_steps[0].get("with")
    assert isinstance(push_with, dict)
    assert push_with.get("file") == "docker/app/Dockerfile"
    assert push_with.get("push") is True
    assert "scope=app-release" in str(push_with.get("cache-from", "")), (
        "release.yml: `image` must reuse the `app-release` Buildx cache scope"
    )
    assert any(
        isinstance(step, dict)
        and str(step.get("uses", "")).startswith("actions/attest-build-provenance@")
        for step in image_steps
    ), "release.yml: `image` must preserve build provenance attestation"
