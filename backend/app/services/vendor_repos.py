"""Official code repositories Tabularium clones by itself when local serving needs them —
distinct from the models' *weights*, managed by `model_registry.py`.

MonkeyOCRv2-Parsing is the only adapter that needs one: `parsing/serve.py` is not distributed
as a pip package, it must be run from the repo's checkout. Before, the user had to clone it
by hand and set `TABULARIUM_TRAIN_REPO`: now `serve_manager.start()` clones it by itself the
first time, when the user has not already configured a checkout of their own.
"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

from .. import config

MONKEYOCRV2_REPO_URL = "https://github.com/Yuliang-Liu/MonkeyOCRv2"
# Upstream has no tags: pin a commit, so every install runs the same `serve.py`.
# Bump it on purpose, after re-checking docs/spec/10-official-conventions.md (R3).
MONKEYOCRV2_COMMIT = "6cc0c0bb4864f2541fa6bc3a8f976cffaac8f359"


def monkeyocrv2_repo_dir() -> Path:
    return config.ROOT_DIR / "vendor" / "MonkeyOCRv2"


def _repin(target: Path) -> None:
    """Move a clone made before the pin, or at an older one, to MONKEYOCRV2_COMMIT.

    A folder that is not its own git checkout, or one with local changes, belongs to
    the user and stays as it is. Offline, the clone that is there keeps serving.
    """
    if not (target / ".git").exists():
        return  # without its own .git, `git -C` would act on an enclosing repository

    def git(*args: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            ["git", "-C", str(target), *args],
            capture_output=True,
            text=True,
            timeout=300,
        )

    try:
        head = git("rev-parse", "HEAD")
        if head.returncode != 0 or head.stdout.strip() == MONKEYOCRV2_COMMIT:
            return
        if git("status", "--porcelain", "--untracked-files=no").stdout.strip():
            return
        if git("cat-file", "-e", f"{MONKEYOCRV2_COMMIT}^{{commit}}").returncode != 0:
            git("fetch", "--filter=blob:none", "origin", MONKEYOCRV2_COMMIT)
        git("checkout", "--detach", MONKEYOCRV2_COMMIT)
    except (OSError, subprocess.TimeoutExpired):
        pass


def ensure_monkeyocrv2_repo() -> Path:
    """Clone (shallow, only once) the official repo when not already present."""
    target = monkeyocrv2_repo_dir()
    if (target / "parsing" / "serve.py").exists():
        _repin(target)
        return target
    if target.exists():
        # Partial/corrupt folder from a previous interrupted attempt.
        shutil.rmtree(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        for argv in (
            [
                "git",
                "clone",
                "--filter=blob:none",
                "--no-checkout",
                MONKEYOCRV2_REPO_URL,
                str(target),
            ],
            ["git", "-C", str(target), "checkout", "--detach", MONKEYOCRV2_COMMIT],
        ):
            subprocess.run(argv, check=True, capture_output=True, text=True, timeout=300)
    except subprocess.CalledProcessError as exc:
        raise RuntimeError(
            f"automatic clone of the MonkeyOCRv2 repo failed: {exc.stderr.strip()}"
        ) from exc
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(
            "automatic clone of the MonkeyOCRv2 repo too slow (5-minute timeout)"
        ) from exc
    return target
