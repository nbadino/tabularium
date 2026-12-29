"""Operational guardrails for GitHub Actions workflows.

Every workflow under `.github/workflows/` must declare read-only top-level token
permissions, a concurrency group, positive integer `timeout-minutes` on every job,
and full 40-character commit SHA pinning on every third-party `uses` reference so
runs cannot hang for the 6-hour default, race on mutable release tags, or execute
unpinned third-party actions.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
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


def _find_step(
    job: dict[str, Any], *, step_id: str | None = None, name: str | None = None
) -> dict[str, Any]:
    steps = job.get("steps")
    assert isinstance(steps, list), "job must define a list of steps"
    for step in steps:
        if not isinstance(step, dict):
            continue
        if step_id is not None and step.get("id") == step_id:
            return step
        if name is not None and step.get("name") == name:
            return step
    raise AssertionError(f"Step not found (id={step_id!r}, name={name!r})")


def _parse_github_output(path: Path) -> dict[str, str]:
    outputs: dict[str, str] = {}
    lines = path.read_text(encoding="utf-8").splitlines()
    idx = 0
    while idx < len(lines):
        line = lines[idx]
        if "<<" in line:
            key, delimiter = line.split("<<", 1)
            idx += 1
            value_lines: list[str] = []
            while idx < len(lines) and lines[idx] != delimiter:
                value_lines.append(lines[idx])
                idx += 1
            outputs[key] = "\n".join(value_lines)
        elif "=" in line:
            key, value = line.split("=", 1)
            outputs[key] = value
        idx += 1
    return outputs


def _init_git_repo(repo_dir: Path, *, version: str, tags: list[str]) -> None:
    repo_dir.mkdir(parents=True, exist_ok=True)
    (repo_dir / "VERSION").write_text(f"{version}\n", encoding="utf-8")
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "Test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }
    subprocess.run(["git", "init", "-q"], cwd=repo_dir, env=env, check=True)
    subprocess.run(["git", "add", "VERSION"], cwd=repo_dir, env=env, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=repo_dir, env=env, check=True)
    for tag in tags:
        subprocess.run(["git", "tag", tag], cwd=repo_dir, env=env, check=True)


def test_release_build_fetches_tags_and_exports_classification_outputs() -> None:
    workflow = _load_workflow(WORKFLOWS_DIR / "release.yml")
    build_job = workflow["jobs"]["build"]

    outputs = build_job.get("outputs")
    assert isinstance(outputs, dict), "release.yml: `build.outputs` must be a mapping"
    assert outputs.get("is_prerelease") == "${{ steps.version.outputs.is_prerelease }}"
    assert outputs.get("is_latest") == "${{ steps.version.outputs.is_latest }}"

    checkout_steps = [
        step
        for step in build_job["steps"]
        if isinstance(step, dict) and str(step.get("uses", "")).startswith("actions/checkout@")
    ]
    assert checkout_steps, "release.yml: `build` job must run actions/checkout"
    assert checkout_steps[0].get("with", {}).get("fetch-tags") is True, (
        "release.yml: `build` checkout must set `fetch-tags: true` to compare existing tags"
    )


@pytest.mark.parametrize(
    ("version", "ref_type", "ref_name", "existing_tags", "expected_prerelease", "expected_latest"),
    [
        # First stable tag in a repository
        ("0.1.0", "tag", "v0.1.0", ["v0.1.0"], "false", "true"),
        # Highest stable tag with numeric comparison (0.10.0 > 0.9.5) and higher prerelease/non-semver tags ignored
        (
            "0.10.0",
            "tag",
            "v0.10.0",
            ["v0.9.5", "v0.10.0", "v1.0.0-rc.1", "v2.0.0a1", "v99-experimental", "v1.2"],
            "false",
            "true",
        ),
        # Backport tag when a newer stable tag already exists
        ("0.9.5", "tag", "v0.9.5", ["v0.9.5", "v0.10.0"], "false", "false"),
        # SemVer hyphen prereleases
        ("1.0.0-rc.1", "tag", "v1.0.0-rc.1", ["v0.10.0", "v1.0.0-rc.1"], "true", "false"),
        ("1.0.0-alpha", "tag", "v1.0.0-alpha", ["v0.10.0", "v1.0.0-alpha"], "true", "false"),
        ("1.0.0-beta.2", "tag", "v1.0.0-beta.2", ["v0.10.0", "v1.0.0-beta.2"], "true", "false"),
        ("1.0.0-dev.0", "tag", "v1.0.0-dev.0", ["v0.10.0", "v1.0.0-dev.0"], "true", "false"),
        # PEP 440 prerelease markers
        ("1.0.0rc1", "tag", "v1.0.0rc1", ["v0.10.0", "v1.0.0rc1"], "true", "false"),
        ("1.0.0a1", "tag", "v1.0.0a1", ["v0.10.0", "v1.0.0a1"], "true", "false"),
        ("1.0.0b2", "tag", "v1.0.0b2", ["v0.10.0", "v1.0.0b2"], "true", "false"),
        ("1.0.0.dev0", "tag", "v1.0.0.dev0", ["v0.10.0", "v1.0.0.dev0"], "true", "false"),
        # Manual workflow_dispatch defaults both flags to false
        ("0.10.0", "branch", "main", ["v0.10.0"], "false", "false"),
    ],
)
def test_release_resolve_version_classifies_tags(
    tmp_path: Path,
    version: str,
    ref_type: str,
    ref_name: str,
    existing_tags: list[str],
    expected_prerelease: str,
    expected_latest: str,
) -> None:
    workflow = _load_workflow(WORKFLOWS_DIR / "release.yml")
    step = _find_step(workflow["jobs"]["build"], step_id="version")
    script = step["run"]

    repo_dir = tmp_path / "repo"
    _init_git_repo(repo_dir, version=version, tags=existing_tags)
    output_file = tmp_path / "github_output.txt"
    output_file.touch()

    env = {
        **os.environ,
        "GITHUB_REF_TYPE": ref_type,
        "GITHUB_REF_NAME": ref_name,
        "GITHUB_OUTPUT": str(output_file),
    }
    subprocess.run(["bash", "-euo", "pipefail", "-c", script], cwd=repo_dir, env=env, check=True)

    outputs = _parse_github_output(output_file)
    assert outputs["version"] == version
    assert outputs["is_prerelease"] == expected_prerelease
    assert outputs["is_latest"] == expected_latest


@pytest.mark.parametrize(
    ("is_prerelease", "is_latest", "expected_flags", "forbidden_flags"),
    [
        ("false", "true", ["--latest"], ["--prerelease", "--latest=false"]),
        ("true", "false", ["--prerelease", "--latest=false"], ["--latest"]),
        ("false", "false", ["--latest=false"], ["--prerelease", "--latest"]),
    ],
)
def test_release_publish_step_passes_expected_gh_flags(
    tmp_path: Path,
    is_prerelease: str,
    is_latest: str,
    expected_flags: list[str],
    forbidden_flags: list[str],
) -> None:
    workflow = _load_workflow(WORKFLOWS_DIR / "release.yml")
    step = _find_step(workflow["jobs"]["release"], name="Publish release")
    step_env = step.get("env", {})
    assert step_env.get("IS_PRERELEASE") == "${{ needs.build.outputs.is_prerelease }}"
    assert step_env.get("IS_LATEST") == "${{ needs.build.outputs.is_latest }}"

    work_dir = tmp_path / "work"
    (work_dir / "out").mkdir(parents=True)
    (work_dir / "out" / "artifact.whl").write_text("wheel", encoding="utf-8")
    (work_dir / "notes.md").write_text("notes", encoding="utf-8")

    args_log = tmp_path / "gh_args.txt"
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    fake_gh = bin_dir / "gh"
    fake_gh.write_text(
        f"#!{sys.executable}\n"
        "import sys\n"
        "from pathlib import Path\n"
        f"Path({str(args_log)!r}).write_text('\\n'.join(sys.argv[1:]), encoding='utf-8')\n",
        encoding="utf-8",
    )
    fake_gh.chmod(0o755)

    env = {
        **os.environ,
        "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
        "GH_TOKEN": "fake-token",
        "GITHUB_REF_NAME": "v0.10.0",
        "GITHUB_REPOSITORY": "nbadino/tabularium",
        "VERSION": "0.10.0",
        "IS_PRERELEASE": is_prerelease,
        "IS_LATEST": is_latest,
    }
    subprocess.run(
        ["bash", "-euo", "pipefail", "-c", step["run"]],
        cwd=work_dir,
        env=env,
        check=True,
    )

    recorded_args = args_log.read_text(encoding="utf-8").splitlines()
    for flag in expected_flags:
        assert flag in recorded_args, f"Expected {flag!r} in gh args: {recorded_args}"
    for flag in forbidden_flags:
        assert flag not in recorded_args, f"Did not expect {flag!r} in gh args: {recorded_args}"


def test_release_image_job_guards_latest_and_always_publishes_sha_tag(tmp_path: Path) -> None:
    workflow = _load_workflow(WORKFLOWS_DIR / "release.yml")
    image_job = workflow["jobs"]["image"]

    needs = image_job.get("needs")
    assert needs == ["build", "release"], (
        "release.yml: `image.needs` must be `[build, release]` so it can read `is_latest`"
    )

    meta_step = _find_step(image_job, step_id="meta")
    assert meta_step.get("env", {}).get("IS_LATEST") == "${{ needs.build.outputs.is_latest }}"

    push_step = _find_step(image_job, step_id="push")
    push_with = push_step.get("with", {})
    assert push_with.get("tags") == "${{ steps.meta.outputs.tags }}"
    assert push_with.get("provenance") == "mode=max"

    attest_step = _find_step(image_job, name="Attest image build provenance")
    assert attest_step.get("with", {}).get("subject-name") == "${{ steps.meta.outputs.image }}"

    work_dir = tmp_path / "work"
    work_dir.mkdir()
    (work_dir / "VERSION").write_text("0.10.0\n", encoding="utf-8")
    sha = "0123456789abcdef0123456789abcdef01234567"

    for is_latest, expect_latest_tag in (("true", True), ("false", False)):
        output_file = tmp_path / f"meta_{is_latest}.txt"
        output_file.touch()
        env = {
            **os.environ,
            "GITHUB_REPOSITORY": "nbadino/tabularium",
            "GITHUB_SHA": sha,
            "IS_LATEST": is_latest,
            "GITHUB_OUTPUT": str(output_file),
        }
        subprocess.run(
            ["bash", "-euo", "pipefail", "-c", meta_step["run"]],
            cwd=work_dir,
            env=env,
            check=True,
        )
        outputs = _parse_github_output(output_file)
        tags = outputs["tags"].splitlines()
        assert "ghcr.io/nbadino/tabularium:0.10.0" in tags
        assert f"ghcr.io/nbadino/tabularium:sha-{sha}" in tags
        if expect_latest_tag:
            assert "ghcr.io/nbadino/tabularium:latest" in tags
        else:
            assert "ghcr.io/nbadino/tabularium:latest" not in tags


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
