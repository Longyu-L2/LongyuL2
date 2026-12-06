# Installs a LONGYU Node server on Windows: checks Docker Desktop, asks for your LONGYU wallet,
# writes the settings to .env and starts the node with Docker Compose.
#
#   powershell chain/node/install.ps1
#
# Run it again at any time: it keeps the settings it wrote before and rebuilds and restarts the node.
# Without a terminal, give the wallet as: $env:OWNER_WALLET = "0x..."; powershell chain/node/install.ps1
$ErrorActionPreference = "Stop"

Push-Location (Split-Path -Parent $MyInvocation.MyCommand.Path)
try {

$NEED_DISK_GB = 100
$NEED_RAM_GB  = 4
$NEED_CPUS    = 2

function Say  ($msg) { Write-Host $msg }
function Warn ($msg) { Write-Warning $msg }
function Fail ($msg) { Write-Host "Stopped: $msg" -ForegroundColor Red; exit 1 }
function Ask-Yes ($prompt, $default) {
    if (-not [Environment]::UserInteractive) { return $default -eq "y" }
    $suffix = if ($default -eq "y") { "[Y/n]" } else { "[y/N]" }
    $answer = Read-Host "$prompt $suffix"
    if (-not $answer) { $answer = $default }
    return $answer -match "^[yY]"
}

Say "LONGYU Node server setup"
Say ""

# ---- Docker Desktop
$dockerInPath = $false
try { $null = Get-Command docker -ErrorAction Stop; $dockerInPath = $true } catch {}
if (-not $dockerInPath) {
    # Docker Desktop may be installed but this terminal was opened before it, so docker is not in PATH yet.
    $knownPaths = @(
        "$env:ProgramFiles\Docker\Docker\resources\bin\docker.exe",
        "$env:LOCALAPPDATA\Docker\Docker\resources\bin\docker.exe"
    )
    $found = $knownPaths | Where-Object { Test-Path $_ } | Select-Object -First 1
    if ($found) {
        Fail "Docker Desktop is installed but this terminal does not see it yet. Close this PowerShell window, open a new one, and run this again."
    } else {
        Fail "Docker is not installed. Install Docker Desktop first (https://docs.docker.com/desktop/setup/install/windows-install/), then close this window, open a new PowerShell, and run this again."
    }
}
try { docker compose version | Out-Null; if (-not $?) { throw "fail" } } catch { Fail "Docker Compose is missing. Make sure Docker Desktop is installed and running." }
try { docker info | Out-Null; if (-not $?) { throw "fail" } } catch { Fail "Docker is installed but not running. Start Docker Desktop, wait for it to finish loading, then run this again." }
$composeVer = (docker compose version --short 2>$null)
Say "Docker: ready ($composeVer)."

# ---- This machine
$problems = 0
$cpus = (Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfLogicalProcessors -Sum).Sum
if ($cpus -lt $NEED_CPUS) {
    Warn "This machine has $cpus CPU(s); a LONGYU node needs $NEED_CPUS. It may fall behind the chain."
    $problems++
}
$ramBytes = (Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory
$ramGB = [math]::Round($ramBytes / 1GB)
if ($ramBytes -lt ($NEED_RAM_GB * 1GB * 0.92)) {
    Warn "This machine has about $ramGB GB of memory; a LONGYU node needs $NEED_RAM_GB GB."
    $problems++
}
# Docker Desktop on Windows stores volumes inside WSL2, whose virtual disk lives on the user's
# Windows drive. docker info returns a Linux path (/var/lib/docker), so check the Windows home drive.
$driveLetter = $env:HOMEDRIVE
if (-not $driveLetter) { $driveLetter = "C:" }
$driveLetter = $driveLetter.TrimEnd(":")
try { $freeGB = [math]::Floor((Get-PSDrive $driveLetter -ErrorAction Stop).Free / 1GB) } catch { $freeGB = 0 }
if ($freeGB -lt $NEED_DISK_GB) {
    Warn "Drive $($driveLetter): has $freeGB GB free. A LONGYU node needs $NEED_DISK_GB GB of SSD."
    $problems++
}
Say "This machine: $cpus CPUs, about $ramGB GB of memory, $freeGB GB free on $($driveLetter):."
if ($problems -gt 0 -and $env:CONTINUE_ANYWAY -ne "1") {
    if (-not (Ask-Yes "This machine is below what a LONGYU node needs. Continue anyway?" "n")) {
        Fail "Nothing was changed."
    }
}
Say ""

# ---- Settings
function Valid-Wallet ($w) {
    return $w -match "^0x[0-9a-fA-F]{40}$" -and $w -ne "0x0000000000000000000000000000000000000000"
}

# The last value a setting has in .env, read line by line; "" when it has none.
function Env-Value ($name) {
    $value = ""
    foreach ($line in (Get-Content .env)) { if ($line -match "^$name=(.*)$") { $value = $Matches[1].Trim() } }
    return $value
}

if (Test-Path .env) {
    $wallet = Env-Value "OWNER_WALLET"
    $secret = Env-Value "ENGINE_JWT_SECRET"
    if (-not (Valid-Wallet $wallet)) { Fail ".env holds no valid OWNER_WALLET. Fix that line in .env (0x and 40 hex characters), or delete .env to start over." }
    if ($secret -notmatch "^(0x)?[0-9a-fA-F]{64}$") { Fail ".env holds no valid ENGINE_JWT_SECRET. Delete that line and regenerate it." }
    Say "Keeping the settings in .env (wallet $wallet)."
} else {
    $wallet = $env:OWNER_WALLET
    if (-not $wallet) {
        if (-not [Environment]::UserInteractive) { Fail "No terminal to ask in: set `$env:OWNER_WALLET = '0x...' before running this." }
        Say "Your LONGYU wallet is the address you sign in to the LONGYU app with (it holds your Node)."
        while ($true) {
            $wallet = (Read-Host "Your LONGYU wallet address (0x...)").Trim()
            if (Valid-Wallet $wallet) {
                if (Ask-Yes "Run the Node of wallet $wallet on this server?" "y") { break }
            } else {
                Say "That is not a wallet address: it starts with 0x, followed by 40 letters (a-f) and digits. Copy it from the LONGYU app."
            }
        }
    }
    if (-not (Valid-Wallet $wallet)) { Fail "OWNER_WALLET=$wallet is not a wallet address." }
    $bytes = New-Object byte[] 32
    $rng = New-Object System.Security.Cryptography.RNGCryptoServiceProvider
    $rng.GetBytes($bytes)
    $rng.Dispose()
    $secret = ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""
    if (-not (Test-Path .env.example)) { Fail ".env.example is missing; download the repository again." }
    $key = ""
    if (Test-Path node-key.backup) {
        $key = (Get-Content node-key.backup -Raw).Trim()
        if ($key -notmatch "^0x[0-9a-fA-F]{64}$") { Fail "node-key.backup is not a node key (0x and 64 hex digits)." }
    }
    # Tune cache sizes to this machine's RAM: 512 MB geth cache for 4 GB, 2048 for 8 GB+.
    if ($ramGB -ge 8) { $gethCache = 2048; $l1Cache = 3000 }
    elseif ($ramGB -ge 6) { $gethCache = 1024; $l1Cache = 2000 }
    else { $gethCache = 512; $l1Cache = 1000 }
    Say "Tuned for $ramGB GB of memory: geth cache $gethCache MB, BSC block cache $l1Cache."
    $content = (Get-Content .env.example -Raw) -replace "(?m)^OWNER_WALLET=.*", "OWNER_WALLET=$wallet" -replace "(?m)^ENGINE_JWT_SECRET=.*", "ENGINE_JWT_SECRET=$secret" -replace "(?m)^NODE_KEY=.*", "NODE_KEY=$key" -replace "(?m)^GETH_CACHE_MB=.*", "GETH_CACHE_MB=$gethCache" -replace "(?m)^# L1_RPC_MAX_CACHE_SIZE=.*", "L1_RPC_MAX_CACHE_SIZE=$l1Cache"
    [System.IO.File]::WriteAllText((Join-Path (Get-Location) ".env"), $content)
    Say "Settings written to .env (wallet $wallet)."
    if ($key) { Say "The node key from node-key.backup is in .env now. Delete node-key.backup once the server runs." }
}
Say ""

# ---- Start
Say "Building and starting the node (the first build downloads and builds three images; give it a few minutes)."
docker compose up -d --build
Say ""

# ---- Updates: every 6 hours the server takes the latest node software and restarts anything stopped.
$updater = Join-Path (Get-Location) "update.ps1"
$action = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$updater`""
schtasks /Create /F /SC HOURLY /MO 6 /TN "LONGYU Node update" /TR $action *> $null
$scheduled = $LASTEXITCODE
# Windows' defaults skip a run on battery or after a missed time, and let a hung run block the next
# ones for three days.
try {
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 4)
    Set-ScheduledTask -TaskName "LONGYU Node update" -Settings $settings -ErrorAction Stop | Out-Null
} catch {}
if ($scheduled -eq 0) { Say "Automatic updates: on (every 6 hours; the log is update.log in this folder)." }
else { Say "Warning: automatic updates could not be scheduled. Update by hand with: powershell -ExecutionPolicy Bypass -File `"$updater`"" }
Say ""

# The agent makes this server's node key on its first start; its address is what you approve.
$port = Env-Value "STATUS_PORT"
if ($port -notmatch "^\d+$") { $port = "9090" }
$address = ""
for ($tries = 0; $tries -lt 30 -and -not $address; $tries++) {
    try {
        $status = Invoke-RestMethod "http://127.0.0.1:$port/status" -TimeoutSec 3 -ErrorAction Stop
        if ($status.serverAddress -match "^0x[0-9a-fA-F]{40}$") { $address = $status.serverAddress }
    } catch {}
    if (-not $address) {
        # One string, empty while the agent has written nothing yet.
        $logs = (docker compose logs --no-color agent 2>$null) -join "`n"
        $m = [regex]::Match($logs, "This server's address is (0x[0-9a-fA-F]{40})")
        if ($m.Success) { $address = $m.Groups[1].Value }
    }
    if (-not $address) { Start-Sleep -Seconds 2 }
}

Say "The node is running."
Say ""
if ($address) {
    Say "  This server's address: $address"
    Say "  Approve this server in the LONGYU app to run your Node: open the Node screen with wallet"
    Say "  $wallet and approve the server $address. It appears there within a few minutes."
} else {
    Say "  Approve this server in the LONGYU app to run your Node: its address is in the agent's log"
    Say "  (docker compose logs agent), on the line `"This server's address is 0x...`"."
}
Say ""
Say "  Follow its progress (from this folder):"
Say "    docker compose logs -f agent          what the node is doing, in plain words"
Say "    Invoke-RestMethod http://127.0.0.1:$port/status   the same, as JSON"
Say "    docker compose ps                     the three containers"
Say ""
Say "  A new server first catches up with the chain from BSC; that can take many hours. Proofs, and"
Say "  your Node's uptime, start once it has. See README.md in this folder for everything else."

} finally { Pop-Location }
