#!/bin/sh
# Keeps this LONGYU Node server current and running: pulls the latest node software and rebuilds what
# changed, starts any container that has stopped, and starts the chain again from the latest LONGYU
# snapshot when the server has fallen hours behind it. install.sh runs it every 6 hours; run it by
# hand at any time:
#
#   sh chain/node/update.sh
#
# The settings in .env and the node key in its Docker volume are never touched. The chain is replaced
# only by that snapshot, and only when it is hours ahead of this server's own copy; AUTO_RESYNC=off
# in .env keeps even that from happening.
set -eu

cd "$(dirname "$0")"
repo=$(git rev-parse --show-toplevel)
# A repository cloned by one user and updated from root's schedule: git asks to be told it is safe.
g() { git -c safe.directory="$repo" -C "$repo" "$@"; }

before=$(g rev-parse HEAD)
if ! g pull --ff-only -q; then
  printf '%s update: could not pull the latest node software; trying again next time.\n' "$(date -u '+%F %T')" >&2
fi
after=$(g rev-parse HEAD)

if [ "$before" != "$after" ]; then
  printf '%s update: %s -> %s, rebuilding.\n' "$(date -u '+%F %T')" "$(printf %.7s "$before")" "$(printf %.7s "$after")"
  docker compose up -d --build --remove-orphans
else
  # Nothing new: still start anything that stopped (after a reboot, a crash or by hand).
  docker compose up -d
fi

# Far behind, with a snapshot hours ahead: the agent says so (apps/node-agent/src/resync.ts), and the
# chain starts again from that snapshot. Any other answer, or none, leaves the chain as it is.
if docker compose exec -T agent node --import tsx src/resync.ts; then
  # Whatever stops the restart half way, the server is started again.
  sh ./resync.sh || docker compose up -d
fi
