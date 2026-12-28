#!/usr/bin/env bash
# SINGLE-PROCESS start: FastAPI backend + built frontend served on http://<host>:8787. Rebuilds
# the frontend when the sources are newer than the build.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# Optional local configuration (TABULARIUM_TRAIN_REPO, TABULARIUM_TRAIN_ENV, ...). The variables
# passed to the command take precedence over the .env file: it also serves the browser tests
# (`TABULARIUM_AUTH=off`) and makes the local overrides explicit.
_auth_from_environment="${TABULARIUM_AUTH-}"
_auth_was_set=0
[ "${TABULARIUM_AUTH+x}" = x ] && _auth_was_set=1
_port_from_environment="${TABULARIUM_PORT-}"
_port_was_set=0
[ "${TABULARIUM_PORT+x}" = x ] && _port_was_set=1
if [ -f "$ROOT/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$ROOT/.env"
  set +a
fi
if [ "$_auth_was_set" -eq 1 ]; then export TABULARIUM_AUTH="$_auth_from_environment"; fi
if [ "$_port_was_set" -eq 1 ]; then export TABULARIUM_PORT="$_port_from_environment"; fi

DIST_INDEX="$ROOT/frontend/dist/index.html"
needs_build=0
if [ -f "$ROOT/frontend/dist/.prebuilt" ]; then
  # Release archive: the frontend ships prebuilt and Node.js is not required.
  needs_build=0
elif [ ! -f "$DIST_INDEX" ]; then
  needs_build=1
elif [ -n "$(find "$ROOT/frontend/src" "$ROOT/frontend/index.html" "$ROOT/frontend/package.json" "$ROOT/frontend/package-lock.json" \
    -type f -newer "$DIST_INDEX" -print -quit 2>/dev/null)" ]; then
  needs_build=1
fi
if [ "${TABULARIUM_BUILD_FRONTEND:-0}" = "1" ]; then
  needs_build=1
fi
if [ "$needs_build" -eq 1 ]; then
  echo ">> frontend/dist missing or out of date: building it..."
  "$ROOT/scripts/build_frontend.sh"
fi

cd "$ROOT/backend" || exit 1
BACKEND_ENV="${TABULARIUM_BACKEND_ENV:-$ROOT/backend/.venv}"
# When the dedicated UVDoc runtime has been installed, use it automatically. The base Python
# 3.14 environment has no compatible PaddlePaddle wheel.
if [ -z "${TABULARIUM_BACKEND_ENV:-}" ] && [ -x "$ROOT/.venv-uvdoc/bin/uvicorn" ]; then
  BACKEND_ENV="$ROOT/.venv-uvdoc"
fi
# shellcheck disable=SC1091 # virtualenv activate script is created at setup time
source "$BACKEND_ENV/bin/activate"
exec uvicorn app.main:app --host "${TABULARIUM_HOST:-127.0.0.1}" --port "${TABULARIUM_PORT:-8787}"
