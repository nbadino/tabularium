#!/usr/bin/env bash
# Build the frontend into frontend/dist (requirement: npm install already run).
set -euo pipefail
cd "$(dirname "$0")/../frontend" || exit 1
npm run build
echo ">> Frontend build in frontend/dist."
