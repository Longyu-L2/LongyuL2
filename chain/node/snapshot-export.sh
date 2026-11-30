#!/bin/sh
# Exports a chain snapshot from a running LONGYU Node server.
# The snapshot is a .tar.zst archive of op-geth's datadir (geth/chaindata and ancients),
# ready for another server to start from: set SNAPSHOT_URL in .env and it skips the long sync.
#
# Run from chain/node while the server is stopped:
#   docker compose stop op-geth
#   sh snapshot-export.sh
#   docker compose start op-geth
#
# Stopping op-geth first lets it flush its state to disk cleanly. If you export while it is
# running, the snapshot may need a short repair on import (geth does this automatically).
set -eu

VOLUME=longyu-node_geth-data
OUT="${1:-longyu-snapshot-$(date +%Y%m%d).tar.zst}"

if ! docker volume inspect "$VOLUME" >/dev/null 2>&1; then
  echo "Volume $VOLUME does not exist. Is the server installed?" >&2
  exit 1
fi

echo "Exporting chain snapshot to $OUT"
echo "This may take a while for a large chain."

docker run --rm \
  -v "$VOLUME":/db:ro \
  -v "$(pwd)":/out \
  alpine:3.20 sh -c '
    apk add --no-cache zstd tar >/dev/null 2>&1
    cd /db/datadir
    tar cf - geth | zstd -3 -T0 -o "/out/'"$OUT"'"
  '

SIZE=$(ls -lh "$OUT" | awk '{print $5}')
echo "Done: $OUT ($SIZE)"
echo "Upload it and set SNAPSHOT_URL in .env on the target server."
