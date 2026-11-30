#!/bin/sh
# Installs a LONGYU Node server: checks this machine, asks for your LONGYU wallet, writes the
# settings to .env (readable by you alone) and starts the node with Docker Compose.
#
#   sh chain/node/install.sh
#
# Run it again at any time: it keeps the settings it wrote before and rebuilds and restarts the node.
# Without a terminal (for example in a provisioning script) give the wallet as OWNER_WALLET=0x...
set -eu

cd "$(dirname "$0")"

NEED_DISK_GB=100
NEED_RAM_GB=4
NEED_CPUS=2

say() { printf '%s\n' "$*"; }
warn() { printf 'Warning: %s\n' "$*" >&2; }
fail() { printf 'Stopped: %s\n' "$*" >&2; exit 1; }
interactive() { [ -t 0 ]; }
# Asks a yes/no question; without a terminal the answer is the default.
ask_yes() {
  prompt="$1"
  default="$2"
  if ! interactive; then [ "$default" = y ]; return; fi
  if [ "$default" = y ]; then printf '%s [Y/n] ' "$prompt"; else printf '%s [y/N] ' "$prompt"; fi
  read -r answer || answer=""
  case "${answer:-$default}" in y | Y | yes | YES | Yes) return 0 ;; *) return 1 ;; esac
}

say "LONGYU Node server setup"
say ""

# ---- Docker
command -v docker >/dev/null 2>&1 || fail "Docker is not installed. Install Docker Engine first (https://docs.docker.com/engine/install/), then run this again."
docker compose version >/dev/null 2>&1 || fail "Docker Compose is missing. Install the Docker Compose plugin (https://docs.docker.com/compose/install/linux/), then run this again."
if ! docker info >/dev/null 2>&1; then
  fail "Docker is installed but this user cannot use it. Start Docker (sudo systemctl start docker), or run this with sudo, or add yourself to the docker group (sudo usermod -aG docker \$USER, then log in again)."
fi
command -v openssl >/dev/null 2>&1 || fail "openssl is missing (it makes a random secret for the node). Install it (on Ubuntu: sudo apt install openssl), then run this again."
say "Docker: ready ($(docker compose version --short 2>/dev/null || echo compose))."

# ---- This machine
problems=0
cpus=$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || echo 0)
if [ "$cpus" -lt "$NEED_CPUS" ] 2>/dev/null; then
  warn "this server has $cpus CPU(s); a LONGYU node needs $NEED_CPUS. It may fall behind the chain and miss slots."
  problems=$((problems + 1))
fi
ram_kb=$(awk '/^MemTotal:/ { print $2 }' /proc/meminfo 2>/dev/null || echo 0)
ram_gb=$(( (ram_kb + 524288) / 1048576 ))
# A machine sold as 8 GB reports a little less.
if [ "$ram_kb" -lt $(( NEED_RAM_GB * 1048576 * 92 / 100 )) ] 2>/dev/null; then
  warn "this server has about $ram_gb GB of memory; a LONGYU node needs $NEED_RAM_GB GB. op-geth may run out of memory and restart."
  problems=$((problems + 1))
fi
docker_root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)
[ -d "$docker_root" ] || docker_root=/
free_kb=$(df -Pk "$docker_root" 2>/dev/null | awk 'NR == 2 { print $4 }')
free_gb=$(( ${free_kb:-0} / 1048576 ))
if [ "$free_gb" -lt "$NEED_DISK_GB" ]; then
  warn "Docker keeps its data in $docker_root, which has $free_gb GB free. A LONGYU node needs $NEED_DISK_GB GB of SSD to start, and the chain grows about 1.7 GB a day."
  problems=$((problems + 1))
fi
say "This server: $cpus CPUs, about $ram_gb GB of memory, $free_gb GB free for Docker."
if [ "$problems" -gt 0 ] && [ "${CONTINUE_ANYWAY:-0}" != 1 ]; then
  ask_yes "This server is below what a LONGYU node needs. Continue anyway?" n ||
    fail "nothing was changed. (Without a terminal, CONTINUE_ANYWAY=1 goes on past these warnings.)"
fi
say ""

# ---- Settings
valid_wallet() { printf '%s' "$1" | grep -Eq '^0x[0-9a-fA-F]{40}$' && ! printf '%s' "$1" | grep -Eq '^0x0{40}$'; }

if [ -f .env ]; then
  wallet=$(sed -n 's/^OWNER_WALLET=//p' .env | tail -n 1 | tr -d '[:space:]')
  secret=$(sed -n 's/^ENGINE_JWT_SECRET=//p' .env | tail -n 1 | tr -d '[:space:]')
  valid_wallet "$wallet" || fail ".env holds no valid OWNER_WALLET. Fix that line in $(pwd)/.env (0x and 40 letters and digits), or delete .env to start over."
  printf '%s' "$secret" | grep -Eq '^(0x)?[0-9a-fA-F]{64}$' || fail ".env holds no valid ENGINE_JWT_SECRET. Delete that line's value and set it to the output of: openssl rand -hex 32"
  say "Keeping the settings in $(pwd)/.env (wallet $wallet)."
  chmod 600 .env
else
  wallet="${OWNER_WALLET:-}"
  if [ -z "$wallet" ]; then
    interactive || fail "no terminal to ask in: give your wallet as OWNER_WALLET=0x... sh install.sh"
    say "Your LONGYU wallet is the address you sign in to the LONGYU app with (it holds your Node)."
    while :; do
      printf 'Your LONGYU wallet address (0x...): '
      read -r wallet || fail "no answer."
      wallet=$(printf '%s' "$wallet" | tr -d '[:space:]')
      if valid_wallet "$wallet"; then
        ask_yes "Run the Node of wallet $wallet on this server?" y && break
      else
        say "That is not a wallet address: it starts with 0x, followed by 40 letters (a to f) and digits. Copy it from the LONGYU app."
      fi
    done
  fi
  valid_wallet "$wallet" || fail "OWNER_WALLET=$wallet is not a wallet address (0x and 40 letters a to f and digits)."
  secret=$(openssl rand -hex 32)
  [ -f .env.example ] || fail ".env.example is missing from $(pwd); download the repository again."
  # A node key brought from another server (README.md, "Move to a new server") keeps its address.
  key=""
  if [ -f node-key.backup ]; then
    key=$(tr -d '[:space:]' < node-key.backup)
    printf '%s' "$key" | grep -Eq '^0x[0-9a-fA-F]{64}$' || fail "node-key.backup is not a node key (0x and 64 hex digits). Copy it again from the old server, or remove it to make a new key."
  fi
  # Tune cache sizes to this server's RAM: 512 MB geth cache for 4 GB, 2048 for 8 GB+.
  if [ "$ram_gb" -ge 8 ]; then
    geth_cache=2048; l1_cache=3000
  elif [ "$ram_gb" -ge 6 ]; then
    geth_cache=1024; l1_cache=2000
  else
    geth_cache=512; l1_cache=1000
  fi
  say "Tuned for $ram_gb GB of memory: geth cache $geth_cache MB, BSC block cache $l1_cache."
  # Readable by you alone, from the first byte.
  (
    umask 077
    sed -e "s|^OWNER_WALLET=.*|OWNER_WALLET=$wallet|" -e "s|^ENGINE_JWT_SECRET=.*|ENGINE_JWT_SECRET=$secret|" -e "s|^NODE_KEY=.*|NODE_KEY=$key|" -e "s|^GETH_CACHE_MB=.*|GETH_CACHE_MB=$geth_cache|" -e "s|^# L1_RPC_MAX_CACHE_SIZE=.*|L1_RPC_MAX_CACHE_SIZE=$l1_cache|" .env.example > .env.new
    mv .env.new .env
  )
  chmod 600 .env
  say "Settings written to $(pwd)/.env (readable by you alone)."
  [ -z "$key" ] || say "The node key from node-key.backup is in .env now: this server keeps the old one's address. Delete node-key.backup once the server runs."
fi
say ""

# ---- Start
say "Building and starting the node (the first build downloads and builds three images; give it a few minutes)."
docker compose up -d --build
say ""

# ---- Updates: every 6 hours the server takes the latest node software and restarts anything stopped.
here=$(pwd)
if command -v crontab >/dev/null 2>&1; then
  minute=$(( $(od -An -N1 -tu1 /dev/urandom | tr -d ' ') % 60 ))
  line="$minute */6 * * * cd '$here' && sh update.sh >> '$here/update.log' 2>&1 # longyu-node-update"
  { crontab -l 2>/dev/null | grep -v 'longyu-node-update' || true; printf '%s\n' "$line"; } | crontab -
  say "Automatic updates: on (every 6 hours; the log is $here/update.log)."
else
  warn "cron is not installed, so this server will not update by itself. Install it (on Ubuntu: sudo apt install cron), then run this again; until then update by hand with: sh $here/update.sh"
fi
say ""

# The agent makes this server's node key on its first start; its address is what you approve.
port=$(sed -n 's/^STATUS_PORT=//p' .env | tail -n 1 | tr -d '[:space:]')
port="${port:-9090}"
address=""
tries=0
while [ -z "$address" ] && [ "$tries" -lt 30 ]; do
  if command -v curl >/dev/null 2>&1; then
    address=$(curl -fsS "http://127.0.0.1:$port/status" 2>/dev/null | sed -n 's/.*"serverAddress": *"\(0x[0-9a-fA-F]\{40\}\)".*/\1/p' | head -n 1)
  fi
  if [ -z "$address" ]; then
    address=$(docker compose logs --no-color agent 2>/dev/null | sed -n "s/.*This server's address is \(0x[0-9a-fA-F]\{40\}\).*/\1/p" | tail -n 1)
  fi
  [ -n "$address" ] || { tries=$((tries + 1)); sleep 2; }
done

say "The node is running."
say ""
if [ -n "$address" ]; then
  say "  This server's address: $address"
  say "  Approve this server in the LONGYU app to run your Node: open the Node screen with wallet"
  say "  $wallet and approve the server $address. It appears there within a few minutes."
else
  say "  Approve this server in the LONGYU app to run your Node: its address is in the agent's log"
  say "  (docker compose logs agent), on the line \"This server's address is 0x...\"."
fi
say ""
say "  Follow its progress (from $(pwd)):"
say "    docker compose logs -f agent          what the node is doing, in plain words"
say "    curl -s http://127.0.0.1:$port/status   the same, as JSON"
say "    docker compose ps                     the three containers"
say ""
say "  A new server first catches up with the chain from BSC; that can take many hours. Proofs, and"
say "  your Node's uptime, start once it has. See README.md in this folder for everything else."
