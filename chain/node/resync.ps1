# Starts this server's copy of the chain again from the latest LONGYU snapshot (Windows). For a server
# that has fallen far behind (the agent's log says "N hours behind" or "N days behind"): a fresh
# snapshot takes minutes to download, catching up from BNB Smart Chain can take days.
# Run it from this folder:  powershell -ExecutionPolicy Bypass -File resync.ps1
# Only the chain is replaced. The node key (in the agent's volume) and the settings in .env are kept,
# so the Node stays approved and nothing has to be done in the app.
$ErrorActionPreference = "Stop"
Push-Location $PSScriptRoot
try {
    Write-Host "Stopping op-node and op-geth (the agent and its node key are kept)..."
    docker compose stop op-node op-geth
    docker compose rm -f op-node op-geth
    docker volume rm longyu-node_geth-data
    Write-Host "Starting again from the latest snapshot. The download and unpacking take about 10 to 20 minutes."
    docker compose up -d
    Write-Host "Done. Follow it with:  docker compose logs -f --tail 20 op-geth"
} finally { Pop-Location }
