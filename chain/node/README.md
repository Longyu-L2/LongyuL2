# Run a LONGYU Node

A LONGYU Node runs on a server: a full copy of the LONGYU chain that you keep online. This folder
has everything that server needs, started with one command.

## What the server does

- **It rebuilds the whole chain itself.** LONGYU posts every block's data to BNB Smart Chain (BSC).
  Your server reads that data from BSC and rebuilds every LONGYU block from it, the same way LONGYU's
  own watchtower does. It takes nothing on trust from LONGYU's servers.
- **It proves it, every five minutes.** The LONGYU API asks your server about a random address, and
  your server answers with a proof from its own copy of the chain. The proof is checked against the
  chain itself, so only a server that really holds the chain can give it. Each five-minute slot with
  an accepted proof counts as up.
- **Your Node earns by that uptime.** Rewards are proportional to your server's uptime that day.
  More uptime means more reward. Your Node's rewards and the double mining it gives you follow that.

The server runs three programs in Docker:

| | What it does |
|---|---|
| `op-geth` | Holds the chain's state: every account and contract, block by block. |
| `op-node` | Reads LONGYU's data from BSC and turns it into blocks for op-geth. |
| `agent` | This server's identity (its node key) and the proofs. It tells you what it is doing in plain words. |

Nothing is reachable from the internet: no port needs to be opened, and the only page the server
serves (its status) is on the server itself.

## What you need

- **A server that stays on** (Linux or Windows): your own machine or a rented one (a VPS or a
  dedicated server).
  - 4 CPUs (2 cannot keep up with the chain)
  - 8 GB of memory
  - 250 GB of SSD to start. The chain grows about 1.7 GB a day, so check the free space now and
    then. A hard disk (HDD) is too slow.
  - A steady internet connection.
- **Docker**: on Linux, Docker Engine with the Compose plugin
  (https://docs.docker.com/engine/install/ — on Ubuntu, `curl -fsSL https://get.docker.com | sh`
  installs both). On Windows, Docker Desktop
  (https://docs.docker.com/desktop/setup/install/windows-install/).
- **Your LONGYU wallet**: the one you sign in to the LONGYU app with, which holds your Node. The
  installer asks for its address.
- **A BSC endpoint.** BNB Chain's public one is used by default and works; see
  [BSC endpoint and rate limits](#bsc-endpoint-and-rate-limits) for using your own.

## Install

### Linux

```sh
git clone https://github.com/Longyu-L2/LongyuL2.git
cd LongyuL2
sh chain/node/install.sh
```

If Docker needs `sudo` on your server, run `sudo sh chain/node/install.sh` and use `sudo` for the
`docker compose` commands below too.

### Windows

Install [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/) and
start it. Then open any terminal (right-click the **Start** button → **Terminal** or
**PowerShell** or **Command Prompt**) and run:

```
git clone https://github.com/Longyu-L2/LongyuL2.git
cd LongyuL2
chain\node\install.bat
```

If the installer says it cannot find Docker even though Docker Desktop is open, close the
terminal, open a new one, and run `chain\node\install.bat` again from the `LongyuL2` folder.

### What the installer does

The installer checks Docker, the CPUs, the memory and the disk, asks for your LONGYU wallet, writes
the settings to `chain/node/.env`, builds the three programs and starts them. The first build takes
a few minutes. At the end it prints this server's address.

The commands below all run from `chain/node`:

```sh
cd LongyuL2/chain/node
```

## Approve this server in the LONGYU app

Right after it starts, the server introduces itself to LONGYU, even while it is still catching up
with the chain. To let it run your Node:

1. Open the LONGYU app (LONGYU MINE, on Android or at https://mine.longyu.network) with the wallet
   you gave the installer.
2. Open the **Node** screen. The server is listed there as waiting, under its address (the one the
   installer printed, also in the log line "This server's address is 0x...").
3. Approve it.

One server runs your Node at a time. Approving another server later moves your Node to it, and the
old one stops counting.

## Check on it

```sh
docker compose logs -f agent      # what the server is doing, in plain words (Ctrl+C to stop watching)
curl -s http://127.0.0.1:9090/status
docker compose ps                 # the three programs and whether they are up
```

What the log lines mean:

| Line | Meaning |
|---|---|
| `Syncing: at LONGYU block 1,234,567, 2 days 4 hours behind.` | Still catching up with the chain. Normal for a new server: it rebuilds every block since LONGYU started. Nothing to do. |
| `Approve this server in the LONGYU app to run your Node ...` | Waiting for you to approve it (see above). |
| `Synced to LONGYU block 2,901,727.` | Caught up. |
| `Proof accepted — uptime today 97%` | A slot counted as up, and today's uptime so far. |
| `Proof not accepted: ...` | That slot did not count; the line says why and what to do. |
| `Warning: ...` or `Problem: ...` | Something needs a look; the line says what. |

The status page (`/status`) shows the same as JSON: this server's address and owner wallet, whether
the app has approved it, how far it has synced, the last proof and today's uptime:

```json
{
  "serverAddress": "0x...",
  "ownerWallet": "0x...",
  "approval": "active",
  "node": "LONGYU Node #123",
  "sync": { "state": "synced", "block": 2901727, "behindSeconds": 160, "l1Head": 135012345, "safeL2": 2901727, "unsafeL2": 2901727 },
  "lastProof": { "at": 1795400000, "accepted": true, "block": 2901727, "reason": null },
  "uptimeToday": 0.97,
  "message": "Proof accepted — uptime today 97%",
  "problem": null
}
```

The page is on the server only (127.0.0.1). To open it from your own computer, forward the port over
SSH: `ssh -L 9090:127.0.0.1:9090 you@your-server`, then open http://127.0.0.1:9090/status.

## Update

```sh
cd LongyuL2
git pull
sh chain/node/install.sh
```

The installer keeps your settings and the chain, rebuilds what changed and restarts it. The server
misses at most a slot or two while it restarts.

## Security

The node needs no incoming connections. It only connects out: to your BSC endpoint, to
api.longyu.network and, on first start, to the snapshot download.

- **Ports.** The only port published to the server is the status page, on `127.0.0.1:9090`. The
  chain's RPC (8545), the engine port (8551, which also needs the secret in `.env`) and op-node's RPC
  (8547) exist only on the node's private Docker network. There are no peers: op-geth runs with
  `--maxpeers 0` and accepts peer connections from itself only, and op-node's P2P is off. op-geth serves
  plain HTTP JSON-RPC (`eth`, `net`, `web3`) to the agent: no WebSocket, `debug` or `txpool` API, and
  no metrics.
- **Users and permissions.** No container is privileged, uses the host's network, or mounts the
  Docker socket or a host folder; each uses its own Docker volume. Every container drops all Linux
  capabilities and keeps only the few it needs to give its volume to its own user, and none can gain
  more (`no-new-privileges`). op-geth runs as `geth`, op-node as `op-node`, the agent as uid 10001,
  and the node key folder is readable by the agent's user only.
- **Images.** op-geth and op-node are BNB Chain's releases, pinned by digest; everything else is built
  on your server from this repository.

To lock the server down:

```sh
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw enable
```

Use SSH keys and turn off password login. Do not add `ports:` to `docker-compose.yml`: Docker's
published ports bypass ufw. To see the status page from your own computer, use an SSH tunnel:
`ssh -L 9090:127.0.0.1:9090 you@your-server`, then open `http://localhost:9090/status`.

To check: `sudo ss -tlnp` shows no Docker port other than `127.0.0.1:9090`.

The installer does not need root: your user needs access to Docker. Membership of the `docker` group
amounts to root on the server, so for stricter separation use rootless Docker. Updates come from
the cron entry the installer adds under the user who ran it (every 6 hours); to review changes
first, remove that entry and run `sh chain/node/update.sh` yourself.

## Stop and start

```sh
docker compose stop        # stop all three; the chain and the node key stay
docker compose start       # start them again
docker compose down        # remove the containers; the chain and the node key still stay
docker compose up -d       # create and start them again
```

The programs restart by themselves after a crash or a reboot of the server, unless you stopped them.

Never run `docker compose down -v` unless you mean it: `-v` deletes the chain (days to rebuild) and
the node key (this server's identity, which you would have to approve again).

## Back up the node key

The node key is this server's identity: its address is what you approved in the app. It lives in the
agent's Docker volume. To keep a copy:

```sh
docker compose cp agent:/data/node-key ./node-key.backup && chmod 600 ./node-key.backup
```

Keep that file private and somewhere other than the server. Anyone with it can act as this server.

## Move to a new server

The simplest way: install on the new server as above and approve it in the app. Your Node moves to
the new server, and the old one stops counting; then stop the old one (`docker compose down`).

To keep the same server address instead, give the new server the old node key before its first start.
Stop the old server first (`docker compose down`): two servers with one key are one server to
LONGYU, and only one of them is ever counted. On the new server, after `git clone`, copy your
`node-key.backup` into `LongyuL2/chain/node/`, then run `sh chain/node/install.sh`: it takes the key
into `.env` (as `NODE_KEY`). Delete `node-key.backup` once the new server runs.

A new server rebuilds the chain from BSC. To skip that, use a snapshot (see below).

## Start from a snapshot

A snapshot is a compressed copy of the chain at a point in time. Starting from one takes minutes
instead of the hours a full sync needs; the server catches up the remaining blocks itself.

### Use a snapshot

Set `SNAPSHOT_URL` in `chain/node/.env` before the first start:

```sh
SNAPSHOT_URL=https://api.longyu.network/v1/node-snapshot
```

Then start the server as usual (`docker compose up -d`). op-geth downloads the snapshot once,
extracts it, and picks up from there. The URL is ignored on every start after the first.

### A server that has fallen behind

Catching up from BNB Smart Chain takes time, so a server that is many hours or days behind (the
agent's log says so every few minutes) is better off starting its chain again from the latest
snapshot. LONGYU makes a new one every day.

The server does this by itself. At each of its 6-hourly updates it compares its own chain with the
latest snapshot, and when the snapshot is at least six hours ahead it starts again from it: once a
day at most, and never when the snapshot would not help. `update.log` in this folder says what it
decided each time. To keep the server from ever replacing its chain on its own, set
`AUTO_RESYNC=off` in `chain/node/.env` and run `docker compose up -d`.

To do it now instead of waiting for the next update:

```sh
cd LongyuL2/chain/node
sh resync.sh                          # Windows: powershell -ExecutionPolicy Bypass -File resync.ps1
```

It replaces only the chain. The node key and `.env` stay, so the Node stays approved and there is
nothing to do in the app. The download and unpacking take about 10 to 20 minutes; proofs start
once the server has caught up the last few minutes.

### Export a snapshot from your server

If you run a server and want to share its chain (for another server of your own, or to host
the snapshot for others):

```sh
cd LongyuL2/chain/node
docker compose stop op-geth        # flush the state to disk
sh snapshot-export.sh               # creates longyu-snapshot-YYYYMMDD.tar.zst
docker compose start op-geth        # back online
```

Upload the file to any HTTPS host and give the URL as `SNAPSHOT_URL`.

## Host Nodes for others

Most people who own a Node will not rent a server. Any approved server can run their Nodes too:

- **Turn hosting on** for your server on the Node screen of the LONGYU app, and give it a public name.
  You do not need a Node of your own to host.
- **It is listed once it is online at 90% uptime or more.** Owners pick a server from that list, and
  can move to another one, or to their own server, at any time; a move counts from the next slot.
- **Up to 100 Nodes per server**, so the network stays spread over many servers.
- **One proof counts for every Node the server runs.** Nothing else changes on the server: the same
  agent, the same five-minute proof.
- **You keep 10% of the Node rewards** of each Node you host; its owner gets the rest. The double
  mining stays the owner's alone.

When the API reports it, the log and the status page show how many Nodes the server runs
(`Running 37 Nodes on this server.`, and `hosted` on the status page).

Hosting needs no more CPU than running your own Node: what matters is that the server stays up, since
every Node it hosts loses the slots it misses. For a hosting server we recommend:

- 16 GB of memory and 500 GB or more of NVMe SSD, so the server never runs short as the chain grows;
- a provider with a good record of uptime, not a machine at home;
- a BSC endpoint of your own (see below), so a public endpoint's limits never stall it;
- time sync on, automatic security updates, and an alert when the server goes down;
- updating soon after each new release, at a quiet moment.

## BSC endpoint and rate limits

op-node reads LONGYU's data from a BSC endpoint. By default that is BNB Chain's public one,
`https://bsc-dataseed.bnbchain.org`, which allows each server about 10,000 requests every five
minutes (about 33 a second) and refuses the rest of that window once a server goes over.
The server reads BSC through its own small cache (the `l1-cache` container), which fetches the BSC
blocks ahead of the one op-node is reading and spreads the requests over several public endpoints,
keeping inside that allowance. That is what lets a server that is behind catch up several times faster than
the chain moves.

You can use an endpoint of your own: a keyed plan from a BSC provider, or your own BSC node. In
`chain/node/.env`:

```sh
L1_RPC_URL=https://your-bsc-endpoint.example/your-key
L1_RPC_RATE_LIMIT=100     # requests a second your plan allows
L1_RPC_KIND=              # blank = standard; only some providers need theirs (alchemy, quicknode, erigon ...)
```

Then apply it with `docker compose up -d`. The endpoint must be for BSC mainnet (chain 56).

## Troubleshooting

Start with the agent's log (`docker compose logs --tail 50 agent`): it says what is wrong and what
to do. The other two programs' logs are `docker compose logs --tail 50 op-node` and `... op-geth`.

- **"Cannot reach op-geth" or "Cannot reach op-node".** Right after a start, give it a minute. If it
  stays, check `docker compose ps` and that program's log.
- **Syncing takes long.** A new server rebuilds every LONGYU block from BSC; how long that takes
  depends mostly on the BSC endpoint. If op-node's log shows requests refused (`429`, "rate limit"),
  see [BSC endpoint and rate limits](#bsc-endpoint-and-rate-limits). If the block number in
  `Syncing: at LONGYU block ...` does not move for an hour, look at op-node's log.
- **Waiting for approval.** Open the Node screen of the LONGYU app with the wallet in
  `OWNER_WALLET` and approve the server's address. If the server is not listed, check that
  `OWNER_WALLET` in `.env` is that wallet; after a change run `docker compose up -d`.
- **"Proof not accepted: block ... is more than 10 minutes behind the chain."** The server has fallen
  behind; it catches up by itself. If it keeps happening, the server or its BSC endpoint is too slow.
- **"Proof not accepted: it arrived after its challenge expired."** Each challenge is good for 60
  seconds. An overloaded server or a slow connection is usually why.
- **"This server's own proof did not check out" or "Proof not accepted: it did not check out".**
  op-geth's copy of the chain may be damaged (for example after the disk filled up or the power
  went). Rebuild it: `docker compose down`, `docker volume rm longyu-node_geth-data`, then
  `docker compose up -d`. This keeps the node key; the server syncs again from the start.
- **The clock.** If the log warns that the clock is off, turn on time sync (on Ubuntu:
  `sudo timedatectl set-ntp true`).
- **op-geth keeps restarting** with little memory free: lower `GETH_CACHE_MB` in `.env` (1024),
  or give the server more memory.
- **The disk is full.** `df -h` shows it. Give the server more disk; the chain only grows.
- **"The node key file ... is damaged".** Put back your copy (see
  [Back up the node key](#back-up-the-node-key)) with
  `docker compose cp ./node-key.backup agent:/data/node-key`, or delete it to make a new key (a new
  server address, which you approve again in the app).

## Settings

All in `chain/node/.env`, explained in [.env.example](.env.example). After a change, run
`docker compose up -d`.

| Setting | Default | |
|---|---|---|
| `OWNER_WALLET` | (asked by the installer) | Your LONGYU wallet, which holds your Node. |
| `ENGINE_JWT_SECRET` | (made by the installer) | Lets op-node, and only op-node, drive op-geth. |
| `L1_RPC_URL` | BNB Chain's public endpoints | A BSC endpoint of your own, used in place of the public ones. |
| `L1_RPC_RATE_LIMIT` | 28 | Requests a second sent to a BSC endpoint of your own. The public ones are kept inside their own allowance. |
| `L1_RPC_MAX_CACHE_SIZE` | 3000 | BSC blocks op-node keeps in memory while catching up. Raise it only on a server with more than 8 GB of memory. |
| `L1_RPC_KIND` | standard | How BSC receipts are read: a whole block in one call. Change only for a provider that needs it. |
| `GETH_CACHE_MB` | 2048 | op-geth's memory cache; 4096 with 16 GB of memory or more. |
| `STATUS_PORT` | 9090 | The status page's port on 127.0.0.1. |
| `NODE_KEY` | blank | Blank: the key the agent made on first start. Set it only to bring a key from another server. |
