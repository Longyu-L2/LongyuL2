# Keeps this LONGYU Node server current and running (Windows): pulls the latest node software and
# rebuilds what changed, starts any container that has stopped, and starts the chain again from the
# latest LONGYU snapshot when the server has fallen hours behind it. install.ps1 schedules it every
# 6 hours; run it by hand at any time from this folder:  powershell -ExecutionPolicy Bypass -File update.ps1
# The settings in .env and the node key in its Docker volume are never touched. The chain is replaced
# only by that snapshot, and only when it is hours ahead of this server's own copy; AUTO_RESYNC=off
# in .env keeps even that from happening.
$ErrorActionPreference = "Continue"
Push-Location $PSScriptRoot
try {
    $log = Join-Path $PSScriptRoot "update.log"
    # A schedule made by an older install.ps1 keeps Windows' defaults: no run on battery or after a
    # missed time, and a hung run blocks the next ones for three days. Put right once.
    try {
        $task = Get-ScheduledTask -TaskName "LONGYU Node update" -ErrorAction Stop
        if (-not $task.Settings.StartWhenAvailable) {
            $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 4)
            Set-ScheduledTask -TaskName "LONGYU Node update" -Settings $settings -ErrorAction Stop | Out-Null
        }
    } catch {}
    $repo= (git rev-parse --show-toplevel).Trim()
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
    # Far behind, with a snapshot hours ahead: the agent says so (apps/node-agent/src/resync.ts), and the
    # chain starts again from that snapshot. Any other answer, or none, leaves the chain as it is.
    docker compose exec -T agent node --import tsx src/resync.ts *>> $log
    if ($LASTEXITCODE -eq 0) {
        powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "resync.ps1") *>> $log
        # Whatever stops the restart half way, the server is started again.
        if ($LASTEXITCODE -ne 0) { docker compose up -d *>> $log }
    }
} finally { Pop-Location }
