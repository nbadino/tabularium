# Start the dev frontend on Windows (PowerShell) (Vite, proxy /api -> 127.0.0.1:8787).
$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..\frontend")
npm run dev
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
