#!/usr/bin/env bash
# One command, one truth. This is the "definition of done" in AGENTS.md.
#
#   scripts/check.sh          everything CI runs (backend, frontend, invariants)
#   scripts/check.sh --fast   invariants + Ruff + Biome + ShellCheck (needs frontend/node_modules; skips full pytest/frontend tests/build)
#   scripts/check.sh --docs   strict MkDocs build (requires mkdocs + mkdocs-material)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FAST=0
DOCS=0
if [[ "$#" -gt 1 ]]; then
  echo "usage: $0 [--fast|--docs]" >&2
  exit 2
fi
case "${1:-}" in
  --fast) FAST=1 ;;
  --docs) DOCS=1 ;;
  "") ;;
  *) echo "usage: $0 [--fast|--docs]" >&2; exit 2 ;;
esac

step() { printf '\n\033[1m▸ %s\033[0m\n' "$1"; }

if [[ "$DOCS" -eq 1 ]]; then
  if command -v mkdocs >/dev/null 2>&1; then
    MKDOCS="$(command -v mkdocs)"
  elif [[ -x "$ROOT/backend/.venv/bin/mkdocs" ]]; then
    MKDOCS="$ROOT/backend/.venv/bin/mkdocs"
  else
    echo 'mkdocs not found: install with: pip install "mkdocs<2" "mkdocs-material==9.*"' >&2
    exit 2
  fi
  step "docs build"
  (cd "$ROOT" && "$MKDOCS" build --strict)
  printf '\ndocs check: OK\n'
  exit 0
fi

PY="$ROOT/backend/.venv/bin/python"
if [[ ! -x "$PY" ]]; then
  echo "backend/.venv not found: run scripts/setup_backend.sh" >&2
  exit 2
fi

step "model surfaces"
"$PY" "$ROOT/scripts/surfaces.py" --check

step "surface invariants"
(cd "$ROOT/backend" && "$PY" -m pytest tests/test_model_surface.py tests/test_model_specs.py -q)

step "python lint & format (ruff)"
(cd "$ROOT" && "$PY" -m ruff check backend scripts clients && "$PY" -m ruff format --check backend scripts clients)

if [[ ! -d "$ROOT/frontend/node_modules" ]]; then
  echo "frontend/node_modules not found: run scripts/setup_frontend.sh" >&2
  exit 2
fi

step "frontend lint & format (biome)"
(cd "$ROOT/frontend" && npm run --silent check)

if command -v shellcheck >/dev/null 2>&1; then
  SHELLCHECK="$(command -v shellcheck)"
elif [[ -x "$ROOT/backend/.venv/bin/shellcheck" ]]; then
  SHELLCHECK="$ROOT/backend/.venv/bin/shellcheck"
else
  echo 'shellcheck not found: install system shellcheck or run "pip install shellcheck-py" (or "scripts/setup_backend.sh")' >&2
  exit 2
fi

step "shell scripts (bash -n & shellcheck)"
(
  cd "$ROOT"
  git ls-files -z '*.sh' | xargs -0 -n 1 bash -n
  git ls-files -z '*.sh' | xargs -0 "$SHELLCHECK"
)

if [[ "$FAST" -eq 1 ]]; then
  printf '\nfast check: OK\n'
  exit 0
fi

step "backend tests"
(cd "$ROOT/backend" && "$PY" -m pytest tests -n auto --dist loadfile -q)

step "python typecheck (mypy)"
(cd "$ROOT" && "$PY" -m mypy backend/app && "$PY" -m mypy clients/python scripts)

step "frontend typecheck"
(cd "$ROOT/frontend" && npm run --silent typecheck)

step "frontend tests"
(cd "$ROOT/frontend" && npm test --silent)

step "frontend build"
(cd "$ROOT/frontend" && npm run --silent build)

printf '\ncheck: OK\n'
