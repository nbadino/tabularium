#!/usr/bin/env bash
# Cross-platform browser smoke test: checks that the build served by the SPA really loads in
# Chromium and that the deep links do not break the fallback.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BASE_URL="${TABULARIUM_E2E_URL:-http://127.0.0.1:8787}"
# The Chromium binary: by default it is looked up in the PATH (`chromium`), on macOS and in CI
# it is pointed to directly with TABULARIUM_CHROMIUM. The quotes in the invocation are not
# cosmetic: on macOS every plausible path contains a space (`Google Chrome.app`,
# `Chromium.app`), and without them the variable is broken into words before reaching exec.
CHROME_BIN="${TABULARIUM_CHROMIUM:-}"
if [ -z "$CHROME_BIN" ]; then
  # On macOS there is no `chromium` in the PATH: the browsers live in the bundles.
  for candidate in chromium \
    "/Applications/Chromium.app/Contents/MacOS/Chromium" \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; do
    if command -v "$candidate" >/dev/null 2>&1; then CHROME_BIN="$candidate"; break; fi
  done
  CHROME_BIN="${CHROME_BIN:-chromium}"
fi
command -v "$CHROME_BIN" >/dev/null 2>&1 || {
  echo "e2e smoke: Chromium not found (set TABULARIUM_CHROMIUM)" >&2
  exit 1
}
TMP_HTML="$(mktemp /tmp/tabularium-e2e.XXXXXX.html)"
SERVER_PID=""
cleanup() {
  rm -f "$TMP_HTML"
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

if ! curl -fsS "$BASE_URL/api/health" >/dev/null 2>&1; then
  "$ROOT/scripts/run.sh" >/tmp/tabularium-e2e-server.log 2>&1 &
  SERVER_PID=$!
  # The first run can build the frontend before starting Uvicorn; six seconds were not enough on
  # slow machines or Windows/WSL.
  for _ in {1..120}; do
    curl -fsS "$BASE_URL/api/health" >/dev/null 2>&1 && break
    sleep 0.25
  done
fi
curl -fsS "$BASE_URL/api/health" >/dev/null

"$CHROME_BIN" --headless --no-sandbox --disable-gpu --virtual-time-budget=3000 \
  --dump-dom "$BASE_URL/" >"$TMP_HTML" 2>/dev/null
grep -qE '<title>[^<]*Tabularium</title>' "$TMP_HTML"
grep -q 'id="root"' "$TMP_HTML"

"$CHROME_BIN" --headless --no-sandbox --disable-gpu --virtual-time-budget=3000 \
  --dump-dom "$BASE_URL/dataset" >"$TMP_HTML" 2>/dev/null
grep -qE '<title>[^<]*Tabularium</title>' "$TMP_HTML"

echo "e2e smoke OK: SPA root, dataset deep-link e health endpoint"
