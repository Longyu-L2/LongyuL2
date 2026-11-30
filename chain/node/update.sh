#!/bin/sh
# Keeps this LONGYU Node server current and running: pulls the latest node software and rebuilds what
# changed, and starts any container that has stopped. install.sh runs it every 6 hours; run it by hand
# at any time:
#
#   sh chain/node/update.sh
#
# The settings in .env and the chain and node key in Docker's volumes are never touched.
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
