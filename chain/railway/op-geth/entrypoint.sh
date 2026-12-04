#!/bin/sh
# Starts op-geth as the LONGYU sequencer's execution client.
# Flags follow BNB Chain's "Run your own L2" guide with three changes for a public host:
# - The public HTTP port (8545) serves only eth, net and web3. The guide's debug, txpool and engine
#   namespaces stay on the private WebSocket port (8546) and the authenticated engine port (8551).
# - gcmode full, not archive: the path state scheme keeps no archive, and Railway volumes are small.
# - No peers (--nodiscover, --maxpeers 0): this node is the only one, and Railway has no public UDP.
# ROLE=verifier runs it for the watchtower's own node instead: it builds no blocks, only those its
# op-node derives from BSC, and keeps the same proofs so that node can rebuild every state root.
# ROLE=archive runs it as the public RPC's archive node: it follows like a verifier and keeps every
# past state (the hash scheme with no pruning, the only way this version keeps one), serving eth, net
# and web3 over HTTP only, with a gas cap and a time limit on calls.
set -eu

DATA_DIR="${DATA_DIR:-/db}"
CHAIN_DIR="${CHAIN_DIR:-/chain}"
fail() { echo "op-geth: $*" >&2; exit 1; }
is_hex() { printf '%s' "$1" | grep -Eq "^(0x)?[0-9a-fA-F]{$2}\$"; }

[ -n "${L2_CHAIN_ID:-}" ] || fail "L2_CHAIN_ID is required"
case "$L2_CHAIN_ID" in *[!0-9]*) fail "L2_CHAIN_ID must be a number" ;; esac
ROLE="${ROLE:-sequencer}"
case "$ROLE" in
  sequencer) printf '%s' "${GS_SEQUENCER_ADDRESS:-}" | grep -Eq '^0x[0-9a-fA-F]{40}$' || fail "GS_SEQUENCER_ADDRESS must be an address" ;;
  verifier | archive) ;;
  *) fail "ROLE must be sequencer, verifier or archive" ;;
esac
SCHEME=path
[ "$ROLE" != archive ] || SCHEME=hash
is_hex "${ENGINE_JWT_SECRET:-}" 64 || fail "ENGINE_JWT_SECRET must be 32 bytes of hex (openssl rand -hex 32)"
CACHE_MB="${GETH_CACHE_MB:-4096}"
case "$CACHE_MB" in "" | *[!0-9]*) fail "GETH_CACHE_MB must be a number" ;; esac
[ -f "$CHAIN_DIR/genesis.json" ] || fail "$CHAIN_DIR/genesis.json is missing"
# The genesis baked into the image must be this chain's.
grep -Eq "\"chainId\"[[:space:]]*:[[:space:]]*$L2_CHAIN_ID([^0-9]|\$)" "$CHAIN_DIR/genesis.json" || fail "genesis.json is not for chain $L2_CHAIN_ID"

# Volumes mount owned by root; run geth as its own user when started as root.
mkdir -p "$DATA_DIR"
RUN=""
if [ "$(id -u)" = "0" ]; then
  [ "$(stat -c %u "$DATA_DIR")" = "$(id -u geth)" ] || chown -R geth:geth "$DATA_DIR"
  RUN="su-exec geth"
fi

JWT="$DATA_DIR/jwt.txt"
(umask 077 && printf '%s' "${ENGINE_JWT_SECRET#0x}" > "$JWT")
[ -z "$RUN" ] || chown geth:geth "$JWT"

# The chain data on the volume belongs to one genesis, and a different genesis.json is a different
# chain. Never start on another chain's data. Relaunching the testnet from a new genesis erases the
# data once, and only when RESET_CHAIN_FOR_GENESIS names that genesis file's SHA-256.
GENESIS_SHA=$(sha256sum < "$CHAIN_DIR/genesis.json" | cut -d' ' -f1)
MARK="$DATA_DIR/genesis.sha256"
if [ -d "$DATA_DIR/datadir/geth/chaindata" ]; then
  HAVE=$(cat "$MARK" 2>/dev/null || echo unknown)
  if [ "$HAVE" != "$GENESIS_SHA" ]; then
    [ "${RESET_CHAIN_FOR_GENESIS:-}" = "$GENESIS_SHA" ] ||
      fail "the volume holds the chain of genesis $HAVE, not $GENESIS_SHA. To erase it and start this chain, set RESET_CHAIN_FOR_GENESIS=$GENESIS_SHA"
    echo "op-geth: erasing the chain of genesis $HAVE"
    rm -rf "$DATA_DIR/datadir"
  fi
fi

if [ ! -d "$DATA_DIR/datadir/geth/chaindata" ] && [ -n "${SNAPSHOT_URL:-}" ]; then
  echo "op-geth: downloading chain snapshot from $SNAPSHOT_URL"
  SNAP="$DATA_DIR/_snapshot.tar.zst"
  # Without a usable snapshot the node still starts: it rebuilds the chain from BSC, only slower.
  if ! wget -q --show-progress -O "$SNAP" "$SNAPSHOT_URL"; then
    rm -f "$SNAP"
    echo "op-geth: the snapshot could not be downloaded; syncing from the start instead" >&2
  else
    echo "op-geth: extracting snapshot"
    mkdir -p "$DATA_DIR/datadir"
    # BusyBox tar has no -I: zstd unpacks, tar reads the stream.
    if zstd -dc -q "$SNAP" | tar -xf - -C "$DATA_DIR/datadir" && [ -d "$DATA_DIR/datadir/geth/chaindata" ]; then
      printf '%s' "$GENESIS_SHA" > "$MARK"
      [ -z "$RUN" ] || chown -R geth:geth "$DATA_DIR/datadir"
      echo "op-geth: snapshot ready"
    else
      rm -rf "$DATA_DIR/datadir"
      echo "op-geth: the snapshot could not be extracted; syncing from the start instead" >&2
    fi
    rm -f "$SNAP"
  fi
fi

# A chain snapshot for Node servers (chain/node, SNAPSHOT_URL): set SNAPSHOT_EXPORT_TO to an rclone
# destination (for R2, r2:<bucket>/<file>.tar.zst with the RCLONE_CONFIG_R2_* settings). geth is not
# running yet, so its database is closed and consistent. Exported once per destination, or at every
# start when SNAPSHOT_EXPORT_EVERY_HOURS also refreshes it while the node runs (below) and geth last
# stopped cleanly: after a crash, geth rolls back to what it had written, and that is no snapshot to give.
CLEAN="$DATA_DIR/.stopped-cleanly"
if [ -n "${SNAPSHOT_EXPORT_TO:-}" ] && [ -d "$DATA_DIR/datadir/geth/chaindata" ]; then
  DONE="$DATA_DIR/.snapshot-exported"
  if { [ -n "${SNAPSHOT_EXPORT_EVERY_HOURS:-}" ] && [ -f "$CLEAN" ]; } || { [ -z "${SNAPSHOT_EXPORT_EVERY_HOURS:-}" ] && [ "$(cat "$DONE" 2>/dev/null)" != "$SNAPSHOT_EXPORT_TO" ]; }; then
    echo "op-geth: exporting a chain snapshot to $SNAPSHOT_EXPORT_TO"
    apk add --no-cache rclone >/dev/null 2>&1 || fail "rclone could not be installed for the snapshot export"
    if tar -C "$DATA_DIR/datadir" -cf - geth/chaindata | zstd -T0 -3 -q | rclone rcat --s3-chunk-size 64M --s3-upload-concurrency 8 "$SNAPSHOT_EXPORT_TO"; then
      printf '%s' "$SNAPSHOT_EXPORT_TO" > "$DONE"
      echo "op-geth: snapshot exported"
    else
      echo "op-geth: snapshot export failed; starting as usual" >&2
    fi
  fi
fi

if [ ! -d "$DATA_DIR/datadir/geth/chaindata" ]; then
  echo "op-geth: initialising chain $L2_CHAIN_ID from genesis $GENESIS_SHA"
  $RUN geth init --datadir="$DATA_DIR/datadir" --state.scheme "$SCHEME" --db.engine pebble "$CHAIN_DIR/genesis.json"
  printf '%s' "$GENESIS_SHA" > "$MARK"
fi

if [ "$ROLE" = sequencer ]; then
  set -- --mine --miner.newpayload-timeout=650ms --miner.gaslimit=150000000 --miner.gasprice=1 \
    --miner.etherbase="$GS_SEQUENCER_ADDRESS"
else
  set --
fi
if [ "$ROLE" = archive ]; then
  set -- "$@" --gcmode=archive --state.scheme=hash --rpc.gascap=50000000 --rpc.evmtimeout=5s
else
  # WS_RPC=off (LONGYU Node servers): the agent reads plain HTTP only, so no WebSocket server and no
  # debug or txpool API at all.
  if [ "${WS_RPC:-on}" != off ]; then
    set -- "$@" --ws --ws.addr=0.0.0.0 --ws.port=8546 --ws.origins="*" --ws.api=eth,net,web3,debug,txpool
  fi
  set -- "$@" --gcmode=full --journalfile --pathdb.nodebuffer=list --pathdb.proposeblock=3600 --pathdb.enableproofkeeper
fi
# PEERS=off (LONGYU Node servers): there are no peers (--maxpeers 0), and geth's peer port refuses any
# address but its own.
if [ "${PEERS:-on}" = off ]; then
  set -- "$@" --netrestrict=127.0.0.1/32
fi
# METRICS=off (LONGYU Node servers): nothing there reads them.
if [ "${METRICS:-on}" != off ]; then
  set -- "$@" --metrics --metrics.addr=0.0.0.0 --metrics.port=6060
fi

set -- \
  --datadir "$DATA_DIR/datadir" \
  --http --http.addr=0.0.0.0 --http.port=8545 --http.vhosts="*" --http.corsdomain="*" --http.api=eth,net,web3 \
  --syncmode=full \
  "$@" \
  --nodiscover --maxpeers=0 \
  --networkid="$L2_CHAIN_ID" \
  --authrpc.vhosts="*" --authrpc.addr=0.0.0.0 --authrpc.port=8551 --authrpc.jwtsecret="$JWT" \
  --txpool.globalslots=20000 --txpool.globalqueue=10000 --txpool.accountqueue=500 --txpool.accountslots=500 \
  --txpool.pricelimit=1 --txpool.nolocals=true --txpool.reannouncetime=3m --txpool.reannounceremotes=true \
  --cache="$CACHE_MB" --cache.preimages \
  --rollup.disabletxpoolgossip=false \
  --history.transactions=0 \
  --verbosity=3

# geth runs under a watch when either of these is set:
#   SNAPSHOT_EXPORT_EVERY_HOURS (with SNAPSHOT_EXPORT_TO): every that many hours geth stops, the snapshot
#     is uploaded over the last one, and geth starts again.
#   WATCHDOG_MINUTES: geth that has not answered its own RPC for that long is stopped, and the container
#     ends so that Railway starts it again. On 3 Dec 2026 a verifier hung for hours, its RPC dead.
# Stopping geth never waits for ever: it gets STOP_SECONDS (300) to write its state and exit, then it is
# killed. Only a geth that exited by itself leaves a database fit to give out as a snapshot.
EVERY="${SNAPSHOT_EXPORT_EVERY_HOURS:-}"
WATCH="${WATCHDOG_MINUTES:-}"
STOP_SECONDS="${STOP_SECONDS:-300}"
if { [ -n "$EVERY" ] && [ -n "${SNAPSHOT_EXPORT_TO:-}" ]; } || [ -n "$WATCH" ]; then
  if [ -n "$EVERY" ]; then
    case "$EVERY" in *[!0-9]* | 0) fail "SNAPSHOT_EXPORT_EVERY_HOURS must be a whole number of hours" ;; esac
    apk add --no-cache rclone >/dev/null 2>&1 || fail "rclone could not be installed for the snapshot export"
  fi
  case "$WATCH" in "" ) ;; *[!0-9]* | 0) fail "WATCHDOG_MINUTES must be a whole number of minutes" ;; esac
  case "$STOP_SECONDS" in *[!0-9]* | 0) fail "STOP_SECONDS must be a whole number of seconds" ;; esac
  GETH=""
  # TERM, then up to STOP_SECONDS for geth to finish; 0 when it stopped by itself (and the database is clean).
  stop_geth() {
    [ -n "$GETH" ] || return 0
    kill -TERM "$GETH" 2>/dev/null
    waited=0
    while kill -0 "$GETH" 2>/dev/null; do
      if [ "$waited" -ge "$STOP_SECONDS" ]; then
        echo "op-geth: geth did not stop within $STOP_SECONDS seconds; killing it" >&2
        kill -KILL "$GETH" 2>/dev/null
        wait "$GETH" 2>/dev/null
        GETH=""
        return 1
      fi
      sleep 5
      waited=$((waited + 5))
    done
    wait "$GETH" 2>/dev/null
    GETH=""
    touch "$CLEAN"
    return 0
  }
  stop_all() {
    stop_geth || true
    exit 0
  }
  trap stop_all TERM INT
  # The block number from geth's own RPC; empty when it does not answer within 10 seconds.
  height() {
    wget -q -T 10 -O - --header 'content-type: application/json' \
      --post-data '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' http://127.0.0.1:8545 2>/dev/null | grep -o '"result":"0x[0-9a-f]*"'
  }
  # Seconds since the newest block geth holds; very large when it does not answer.
  age() {
    ts=$(wget -q -T 10 -O - --header 'content-type: application/json' \
      --post-data '{"jsonrpc":"2.0","id":1,"method":"eth_getBlockByNumber","params":["latest",false]}' http://127.0.0.1:8545 2>/dev/null |
      grep -o '"timestamp":"0x[0-9a-f]*"' | grep -o '0x[0-9a-f]*')
    if [ -n "$ts" ]; then echo "$(($(date +%s) - ts))"; else echo 999999999; fi
  }
  while :; do
    rm -f "$CLEAN"
    $RUN geth "$@" &
    GETH=$!
    started=$(date +%s)
    silent=0
    while :; do
      # In the background, so that a stop signal is handled at once rather than after the sleep.
      sleep 30 &
      wait $!
      # geth ended on its own: the container ends with it, and Railway starts it again.
      if ! kill -0 "$GETH" 2>/dev/null; then
        wait "$GETH"
        exit $?
      fi
      if [ -n "$WATCH" ]; then
        if [ -n "$(height)" ]; then silent=0; else silent=$((silent + 30)); fi
        # The first minutes after a start are for opening the database, not answering.
        if [ "$silent" -ge "$((WATCH * 60))" ] && [ "$(($(date +%s) - started))" -ge 600 ]; then
          echo "op-geth: geth has not answered for $WATCH minutes; restarting it" >&2
          stop_geth || true
          exit 1
        fi
      fi
      if [ -n "$EVERY" ] && [ -n "${SNAPSHOT_EXPORT_TO:-}" ] && [ "$(($(date +%s) - started))" -ge "$((EVERY * 3600))" ]; then
        # Only a node that is current gives a snapshot worth having: one behind waits for the next time.
        if [ "$(age)" -le 3600 ]; then break; fi
        echo "op-geth: newest block is $(age) seconds old; no snapshot until this node is current" >&2
        started=$(date +%s)
      fi
    done
    echo "op-geth: stopping for the scheduled snapshot"
    if stop_geth; then
      if tar -C "$DATA_DIR/datadir" -cf - geth/chaindata | zstd -T0 -3 -q | rclone rcat --s3-chunk-size 64M --s3-upload-concurrency 8 "$SNAPSHOT_EXPORT_TO"; then
        echo "op-geth: snapshot exported"
      else
        echo "op-geth: snapshot export failed; trying again next time" >&2
      fi
    else
      echo "op-geth: no snapshot this time: geth did not stop cleanly, so its database is not one to give out" >&2
    fi
  done
fi

exec $RUN geth "$@"
