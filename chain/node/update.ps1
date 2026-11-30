# Keeps this LONGYU Node server current and running (Windows): pulls the latest node software and
# rebuilds what changed, and starts any container that has stopped. install.ps1 schedules it every
# 6 hours; run it by hand at any time from this folder:  powershell -ExecutionPolicy Bypass -File update.ps1
# The settings in .env and the chain and node key in Docker's volumes are never touched.
$ErrorActionPreference = "Continue"
Push-Location $PSScriptRoot
try {
    $log = Join-Path $PSScriptRoot "update.log"
    $repo = (git rev-parse --show-toplevel).Trim()
    $before = (git -c safe.directory=$repo -C $repo rev-parse HEAD).Trim()
    git -c safe.directory=$repo -C $repo pull --ff-only -q
    $after = (git -c safe.directory=$repo -C $repo rev-parse HEAD).Trim()
    $stamp = (Get-Date).ToUniversalTime().ToString("yyyy-MM-dd HH:mm:ss")
    if ($before -ne $after) {
        Add-Content $log "$stamp update: $($before.Substring(0,7)) -> $($after.Substring(0,7)), rebuilding."
        docker compose up -d --build --remove-orphans *>> $log
    } else {
        # Nothing new: still start anything that stopped (after a restart of Windows or Docker Desktop).
        docker compose up -d *>> $log
    }
} finally { Pop-Location }
