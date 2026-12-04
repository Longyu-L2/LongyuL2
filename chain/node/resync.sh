#!/bin/sh
# Starts this server's copy of the chain again from the latest LONGYU snapshot. For a server that has
# fallen far behind (the agent's log says "N hours behind" or "N days behind"): catching up from BNB
# Smart Chain is barely faster than BSC itself, so a day behind can take days, while a fresh snapshot
# takes minutes to download.
#
#   sh chain/node/resync.sh
#
# Only the chain is replaced. The node key (this server's identity, in the agent's volume) and the
# settings in .env are kept, so the Node stays approved and nothing has to be done in the app.
set -eu

cd "$(dirname "$0")"
printf 'Stopping op-node and op-geth (the agent and its node key are kept)...\n'
docker compose stop op-node op-geth
docker compose rm -f op-node op-geth
docker volume rm longyu-node_geth-data
printf 'Starting again from the latest snapshot. The download and unpacking take about 10 to 20 minutes.\n'
docker compose up -d
printf 'Done. Follow it with:  docker compose logs -f --tail 20 op-geth\n'
