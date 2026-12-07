# LONGYU Nodes

A LONGYU Node is owned on BNB Smart Chain and runs on its owner's server: a real copy of the LONGYU
chain that rebuilds every LONGYU block from the data the chain posts to BNB Smart Chain, exactly
like LONGYU's own watchtower, and proves every five minutes that it holds the chain's state. The
owner's mining counts double on every day their server stays online and in sync.

Nodes are sold in seasons, in USDT or BNB on BNB Smart Chain. Each payment is split by the sale
contract itself: 70% goes to the Liquidity Vault (LONG's launch liquidity, which nobody can move
without a public seven-day notice on-chain) and 30% to running the chain. Up to 200 Nodes are given
free, by invitation, before the first season opens.

Who receives a free or discounted Node is private: no page, post, document or message says who they
are or how they were chosen. The people chosen see their own offer in their own app, and nothing else.

Wording: to people it is always a "Node" or "LONGYU Node" ("Node #123"), never an NFT or a licence;
the machine is "your server". In code the owned token is called the licence.
The reward is always written as "up to 500 LONG a day": it depends on uptime and on the pool, so
never as a fixed or promised amount.

This document is the design: what each part does, the numbers, and how the parts talk to each other.

## Numbers

| | Count | Price |
|---|---|---|
| Free, by invitation | 200 | free |
| Season 1 | 1,000 | 15 USDT |
| Season 2 | 900 | 19 USDT |
| Season 3 | 1,500 | 25 USDT |
| Season 4 | 2,000 | 35 USDT |
| Not assigned to a season yet | 600 | |
| **Total, fixed in the licence contract** | **6,200** | |

- A wallet may hold several Nodes, up to `maxPerWallet` (10, settable by the owner). Each pass buys a
  stated quantity in one transaction. One free Node per account at most; the 30% discount is used once,
  on one Node.
- Up to 1,000 invited accounts get a one-time 30% discount on any season.
- Seasons are added by the owner (the founders' Safe) with their own cap, price, start and end.
  Launch plan (L = the day the sale opens): Season 1 from L for one week; Season 2 from L+7 days for
  one week; Season 3 from L+14 days for one week; Season 4 from about L+60 days for 30 days. Nodes a
  season leaves unsold are freed for the next one (`endSeason`).
  A season's price never changes once it has started.
- Node reward: +100% mining (10,000 bps of boost), proportional to the day's uptime. The boost goes
  through the reward engine like every other boost: it raises a miner's share of the fixed daily
  budget and never creates LONG. The engine's boost cap still applies.

### Node rewards

On top of double mining, every Node earns its own LONG for the work its server does, whether or not
the owner opens the app that day.

- Up to 500 LONG a day per Node, proportional to the day's uptime (same rule as the boost), for 90
  days from the Node's first day running (`NODE_TERM_DAYS`; Nodes that existed before 4 December 2026
  start on that day, `NODE_TERM_FROM`): at most 45,000 LONG per Node. Counted per mining day by the
  API and shown in the app.
- Paid from the Node reward pool of 300,000,000 LONG, 40% of LONG's fixed supply of 750,000,000. The
  rewards are in the mining root and are claimed with mining (`NODE_REWARDS_CLAIMABLE`); all LONG is
  locked until the TGE anyway.
- When the pool is used up, Node rewards stop; double mining continues.
- Settings: `NODE_DAILY_REWARD` (500 LONG) and `NODE_REWARD_POOL` (300,000,000 LONG).
- Each Node earns its own reward, so an owner with three Nodes online earns up to three times 500.
  Double mining is per account and does not stack: any number of online Nodes gives one double.

At full size, 6,200 Nodes online every day of their 90 days earn 279,000,000 LONG, inside the pool.
What unsold Nodes would have earned is shared at the end of the 90 days among the Nodes that ran, by
days online and up to as much again per Node; the rest is never created.

## Contracts (BNB Smart Chain)

All in `contracts/src`, Solidity 0.8.28, OpenZeppelin, Foundry tests in `contracts/test`.

### `LongyuNode` (ERC-721 "LONGYU Node", symbol "NODE")

- `maxSupply` fixed at deploy (6,200). Token ids run from 1.
- One `minter` (the sale contract), set by the owner; a later sale contract can replace it.
- The constructor takes `minter_` too: the deploy script works out the sale's address in advance, so the sale
  is the minter and the Safe the owner from the first block, and the deploying key never holds either.
- `mint(address to, uint8 season) returns (uint256 id)`: minter only. Season 0 is the loyalty round.
  `seasonOf(id)` and `totalSupply()` are public.
- Transfers and approvals are locked, like LONG, until the owner calls `unlock()` or until
  `unlockDeadline` (fixed at deploy) passes. Minting works while locked. There is no burn.
- `tokenURI` is drawn on-chain (JSON and SVG, nothing hosted): the licence number and its season.
- Owner: the founders' Safe, with two-step ownership transfer.

### `NodeSale`

- Immutable: the licence contract, USDT (BSC-USD, 18 decimals), the Chainlink BNB/USD feed,
  the Liquidity Vault, the ops address, `liquidityBps` (7,000), `maxDiscountBps` (3,000),
  `freeCap` (200), `maxFeedAge` (3,600 s).
- Passes: every mint needs an EIP-712 pass signed by the API's pass key, domain
  `("LONGYU Node Sale", "1")`, type `Pass(address wallet,uint8 kind,uint16 discountBps,uint16 quantity,uint256 nonce,uint256 deadline)`.
  Kind 0 buys, kind 1 claims a free licence. The pass is only good for its own wallet, and the
  one-licence-per-wallet rule makes a used pass worthless. A leaked pass key can at most hand out
  the 200 free licences and 30% discounts: the contract enforces both limits itself.
- `claimFree(pass, sig)`: kind 1, while fewer than `freeCap` have been claimed.
- `buyWithUsdt(seasonId, pass, sig)`: kind 0, season open and not sold out. Price is the season
  price less the pass discount. Pulls the exact amount from the buyer and sends 70% to the vault,
  30% to ops, in the same transaction.
- `buyWithBnb(seasonId, pass, sig, maxWei)` (payable): the same, priced from the Chainlink feed
  (answer above zero, updated within `maxFeedAge`). The buyer caps what they pay with `maxWei`;
  anything sent above the price is returned. The split is sent on at once.
- The sale never holds funds. Events: `NodeBought(wallet, tokenId, season, payToken, paid, discountBps)`,
  `FreeNodeClaimed(wallet, tokenId)`, `SeasonAdded`, `SeasonEnded`, `PassSignerSet`, pause events.
- Owner (the founders' Safe): `addSeason(start, end, cap, priceUsd)`, `endSeason(id)` (ends it early,
  never extends or reprices it), `setPassSigner`, `pause`/`unpause`. The seasons' caps plus `freeCap`
  can never exceed the licence contract's `maxSupply`.
- Seasons never overlap: a new season starts no earlier than the previous one ends, so at most one is open.
- `endSeason(id)` frees a season's unsold Nodes for later seasons (its cap becomes what it sold), also for a
  season already over by time; a season ended before it starts never opens.
- Reentrancy guard on every paying function.

### `LiquidityVault`

- Holds the liquidity share in BNB and USDT. Owner: the founders' Safe.
- Nothing leaves without a public notice: `announce(token, to, amount)` records a release that can
  run `NOTICE` (7 days, fixed at deploy) later; `execute(id)` runs it then; `cancel(id)` drops it.
  Every step is an event, so anyone can watch the vault.

### Interfaces

These signatures are fixed: the API and the apps are written against them.

```solidity
// LongyuNode
function mint(address to, uint8 season) external returns (uint256 tokenId);   // minter only
function seasonOf(uint256 tokenId) external view returns (uint8);
function totalSupply() external view returns (uint256);
function maxSupply() external view returns (uint256);
function minter() external view returns (address);
function setMinter(address minter) external;                                   // owner
function unlock() external;                                                    // owner, once
function isUnlocked() external view returns (bool);  // unlock() called or unlockDeadline passed
function unlockDeadline() external view returns (uint64);
event MinterSet(address indexed minter);
event Unlocked(uint256 at);
// plus ERC-721 (Transfer, ownerOf, balanceOf, tokenURI ...)

// NodeSale
struct Pass { address wallet; uint8 kind; uint16 discountBps; uint16 quantity; uint256 nonce; uint256 deadline; }  // kind 0 buy, 1 free
// EIP-712 domain ("LONGYU Node Sale", "1", chainId, sale address)
// typehash keccak256("Pass(address wallet,uint8 kind,uint16 discountBps,uint16 quantity,uint256 nonce,uint256 deadline)")
// A pass is used once (its nonce, per wallet). Kind 1 (free) has quantity 1 and works once per wallet.
// A discount above 0 is only valid with quantity 1.
function seasonCount() external view returns (uint256);                        // seasons are 1..seasonCount
function seasons(uint256 id) external view returns (uint64 start, uint64 end, uint32 cap, uint32 sold, uint128 priceUsd);
function freeCap() external view returns (uint256);
function freeClaimed() external view returns (uint256);
function boughtBy(address wallet) external view returns (uint256 count);        // Nodes this sale minted to it
function freeClaimedBy(address wallet) external view returns (bool);
function passUsed(address wallet, uint256 nonce) external view returns (bool);
function maxPerWallet() external view returns (uint16);
function setMaxPerWallet(uint16 max) external;                                 // owner
function passSigner() external view returns (address);
function quote(uint256 seasonId, uint16 discountBps, uint16 quantity) external view returns (uint256 usdtAmount, uint256 bnbWei); // totals for the quantity
function claimFree(Pass calldata pass, bytes calldata sig) external returns (uint256 tokenId);
function buyWithUsdt(uint256 seasonId, Pass calldata pass, bytes calldata sig) external returns (uint256 firstTokenId); // mints pass.quantity
function buyWithBnb(uint256 seasonId, Pass calldata pass, bytes calldata sig, uint256 maxWei) external payable returns (uint256 firstTokenId);
function addSeason(uint64 start, uint64 end, uint32 cap, uint128 priceUsd) external returns (uint256 id);  // owner
function endSeason(uint256 id) external;                                       // owner
function setPassSigner(address signer) external;                               // owner
function pause() external; function unpause() external; function paused() external view returns (bool);
function node() external view returns (address);
function usdt() external view returns (address);
function bnbUsdFeed() external view returns (address);
function vault() external view returns (address);
function ops() external view returns (address);
function liquidityBps() external view returns (uint16);
function maxDiscountBps() external view returns (uint16);
function maxFeedAge() external view returns (uint32);
event NodeBought(address indexed wallet, uint256 indexed tokenId, uint256 indexed season, address payToken, uint256 paid, uint16 discountBps); // payToken 0 = BNB
event FreeNodeClaimed(address indexed wallet, uint256 indexed tokenId);
event SeasonAdded(uint256 indexed id, uint64 start, uint64 end, uint32 cap, uint128 priceUsd);
event SeasonEnded(uint256 indexed id, uint64 at);
event PassSignerSet(address indexed signer);

// LiquidityVault (token 0 = BNB)
function notice() external view returns (uint256);
function announce(address token, address to, uint256 amount) external returns (uint256 id);  // owner
function execute(uint256 id) external;                                                       // owner
function cancel(uint256 id) external;                                                        // owner
function releases(uint256 id) external view returns (address token, address to, uint256 amount, uint64 readyAt, uint8 state); // 1 announced, 2 executed, 3 cancelled
function releaseCount() external view returns (uint256);
event ReleaseAnnounced(uint256 indexed id, address indexed token, address indexed to, uint256 amount, uint64 readyAt);
event ReleaseExecuted(uint256 indexed id);
event ReleaseCancelled(uint256 indexed id);
event Received(address indexed from, uint256 amount);
```

Prices are in USDT units (18 decimals). The BNB price is `usd * 1e8 / answer` with the feed's
8-decimal answer.

### `LongyuNodeMirror` (on LONGYU)

Every Node bought on BSC also appears, with the same number, in the same wallet on the LONGYU
chain, so it shows in LONGYU's own explorer too. The BSC token is the real one; the mirror follows it.

- ERC-721 "LONGYU Node", symbol "NODE", on LONGYU (chain 668800). Owner: the LONGYU Safe.
- Only the minter (an API key with a little gas on LONGYU) can create or move a mirror, and only to
  match BSC. Holders cannot transfer or approve it.
- The same on-chain artwork and metadata as the BSC Node, saying it mirrors Node #N on BNB Smart Chain.

```solidity
function mirror(address to, uint256 tokenId, uint8 season) external;  // minter: mints, or moves it to `to` to follow BSC
function seasonOf(uint256 tokenId) external view returns (uint8);
function exists(uint256 tokenId) external view returns (bool);
function totalSupply() external view returns (uint256);
function minter() external view returns (address);
function setMinter(address minter) external;                         // owner
event Mirrored(uint256 indexed tokenId, address indexed to, uint8 season);
event MinterSet(address indexed minter);
```

The API's `nodes` job mirrors each Node it records (idempotent: it checks `exists` and `ownerOf`
first) and, once BSC transfers are unlocked, moves the mirror when the BSC owner changes.

### Deploy

`contracts/script/DeployNodes.s.sol` deploys the three contracts, makes the sale the licence's
minter and hands ownership to the Safe. A local mode deploys a mock USDT and a mock price feed
for anvil. ABIs are exported in `packages/abis`.

## The node (`chain/node`, `apps/node-agent`)

Three containers, started with one command (`chain/node/install.sh`, Docker Compose):

1. **op-geth** in the verifier role (`chain/railway/op-geth`, `ROLE=verifier`).
2. **op-node** in the verifier role (`chain/railway/op-node`, `ROLE=verifier`): it derives every
   block from the batches on BSC and trusts nothing the sequencer says.
3. **agent** (`apps/node-agent`): the node's identity and its proofs.

Needs: 4 CPUs, 8 GB RAM, 250 GB SSD to start (the chain grows about 1.7 GB a day), and a BSC RPC
endpoint (a public one by default).

### Agent

- Makes its node key on first start (secp256k1, kept in its volume, mode 0600). The node address
  is this key's address.
- `OWNER_WALLET` (asked by the installer): the LONGYU wallet that holds the licence.
- Every hour, and at start: `hello`. The API lists the node in the owner's app as waiting for
  approval. The owner approves it there, and from then on it runs that owner's licence.
- Every five minutes (one slot): asks for a challenge, answers it with a proof from its own op-geth,
  and logs the result in plain words. A local status page on port 9090 shows the same.

### Community operators

Most owners will not rent a server. They can let a community operator's server run their Node.

- Any approved server can host other people's Nodes. Its account turns hosting on in the app and
  gives it a public name. A server is listed for others only while it proves steadily: an accepted proof in at least 9 of the last 12 five-minute slots.
- One server hosts at most `NODE_OPERATOR_MAX` Nodes (100), so the network stays spread out.
- An owner picks an operator from the list in the app (`delegate`), and can move to another one or
  back to their own server at any time; the change counts from the next slot.
- The server proves every slot as before. One accepted proof marks the slot up for every Node it runs.
- The operator keeps `NODE_OPERATOR_FEE_BPS` (10%) of the Node rewards of each Node it hosts; the owner
  gets the rest. Double mining is the owner's alone. An account that runs its own Node on its own
  server pays no fee.
- An account needs no Node of its own to be an operator.

### Agent protocol

All bodies are JSON. Every request carries `node` (the node address), `ts` (unix seconds, within
60 s of the API's clock) and `sig`, an EIP-191 signature by the node key of
`keccak256(utf8("LONGYU node " + kind + "\n" + canonicalJson(body without sig)))`.

| Request | Body | Answer |
|---|---|---|
| `POST /v1/node-agent/hello` | `node, owner, version, ts, sig` | `{ status: "pending" \| "active" \| "revoked", licence? }` |
| `POST /v1/node-agent/challenge` | `node, ts, sig` | `{ slot, nonce, address, expiresAt }` |
| `POST /v1/node-agent/proof` | `node, ts, sig, nonce, blockNumber, blockHash, accountProof, sync` | `{ ok, reason?, uptimeToday }` |

- The challenge is a random address the node has never seen. The node answers with
  `eth_getProof(address, [], block)` from its own op-geth, at its own latest block.
- The API accepts the proof when: the node is active; the nonce is its open challenge for this slot
  and not expired (60 s); the block is on the canonical chain (its hash matches) and no more than
  2,400 blocks (10 minutes) behind the chain's safe head; and the account proof verifies against that
  block's state root. One accepted proof marks the slot as up.
- `sync` carries the node's own view (`l1Head`, `safeL2`, `unsafeL2`) for display only.

### Why a proof needs a real node

The public RPC serves `eth_getProof` only for the message passer contract, which withdrawals need.
A proof for any other address, at a recent block, can only come from a node that holds the chain's
state. The account proof is checked against the state root in the canonical block header, so it
cannot be invented. `packages/node-proof` holds the Merkle Patricia proof check, used by the API
and by the agent's own self-check.

## API

Off until `NODES_ENABLED=true`.

### Tables

- `node_licenses`: every licence minted on BSC (token id, wallet, account, season, kind, paid token,
  amount, discount, transaction).
- `nodes`: node addresses, their owner wallet and account, licence, status (`pending`, `active`,
  `revoked`), version, first and last seen.
- `node_challenges`: one per node and slot: the nonce, the challenge address, when it was answered,
  the block, and the outcome.
- `node_days`: per licence and mining day: slots up, uptime, boost given.
- `node_allocations` and `node_allocation_batches`: the free and discount lists, made by one admin
  and approved by another.

### Endpoints

- `GET /v1/nodes/stats` (public): licences sold per season and free claimed, nodes online now,
  Liquidity Vault balances.
- `GET /v1/nodes` (signed in): the sale, the account's offer (free, discount or full price), its
  licence, its nodes with status and uptime today, and the boost today.
- `POST /v1/nodes/pass` (signed in): a pass for the account's own wallet. Refused when the account is
  banned, restricted or not device-checked, already holds a licence, or the sale is off.
- `POST /v1/nodes/approve`, `POST /v1/nodes/revoke` (signed in): bind a waiting node to the licence,
  or drop it. One active node per licence; approving a new one replaces the old.
- Agent endpoints as above, rate limited per IP and per node.
- Admin: `GET /v1/admin/nodes/candidates` (plain account facts for the admins' own review),
  `POST /v1/admin/nodes/allocations` (a draft list of account ids: free and discount),
  `POST /v1/admin/nodes/allocations/:id/approve` (another admin), `GET /v1/admin/nodes` (overview).

### Shapes

Amounts are decimal strings in wei / USDT units (18 decimals); times are unix seconds as numbers.

```ts
// GET /v1/nodes/stats
{ enabled: boolean;
  sale: { address: string; licence: string; chainId: 56; usdt: string } | null;
  seasons: { id: number; start: number; end: number; cap: number; sold: number; priceUsd: string; open: boolean }[];
  free: { cap: number; claimed: number };
  licences: number;            // minted in total
  online: number;              // nodes with an accepted proof in the last 15 minutes
  vault: { address: string; bnb: string; usdt: string } | null;
  ops: { address: string } | null }

// GET /v1/nodes  (signed in) = stats, plus
{ offer: { kind: "free" | "discount" | "full"; discountBps: number } | null;  // null: not eligible to buy
  blocked: null | "sale_off" | "banned" | "restricted" | "not_checked" | "wallet_full";
  canBuy: number;              // how many more Nodes this account may buy now (wallet limit, season left)
  wallet: string;              // the account's wallet, which must buy
  licences: { tokenId: number; season: number; kind: "free" | "paid"; txHash: string;
              mirrorTxHash: string | null; runBy: { mode: "own" | "operator"; server: string; operatorName: string | null } | null;
              uptimeToday: number; rewards: { today: string; total: string } }[];   // replaces `licence`
  nodes: { address: string; status: "pending" | "active" | "revoked"; version: string | null;
           firstSeen: number; lastSeen: number | null; lastProofAt: number | null;
           uptimeToday: number /* 0..1 */ }[];
  boostTodayBps: number }
// Additions for community operators (see "Community operators"):
//   (runBy is on each entry of `licences` above)
//   each nodes[] entry gains   hosting: boolean; hostingName: string | null; hosted: number;
//                              capacity: number; listed: boolean
//   top level gains  operatorRewards: { today: string; total: string }   // fees earned as an operator

// GET /v1/nodes/operators (public)
{ operators: { server: string; name: string; hosted: number; capacity: number;
               uptime7d: number /* 0..1 */; version: string | null; since: number }[] }

// POST /v1/nodes/delegate    body { server: string; tokenIds?: number[] }  -> { ok: true }  // run these Nodes (default: all mine) on this operator
// POST /v1/nodes/run-own     body { server: string; tokenIds?: number[] }  -> { ok: true }  // run them on my own approved server
// POST /v1/nodes/hosting     body { server: string; on: boolean; name?: string } -> { ok: true }

// POST /v1/nodes/pass  body { kind: "buy" | "free"; quantity?: number /* buy only, default 1 */ }
{ pass: { wallet: string; kind: 0 | 1; discountBps: number; quantity: number; nonce: string /* decimal */; deadline: number }; signature: string;
  sale: string; chainId: 56; seasonId: number | null;   // the open season for kind 0
  price: { usdt: string; bnbWei: string } | null }      // null for a free claim

// POST /v1/nodes/approve | /v1/nodes/revoke  body { node: string }  ->  { ok: true }

// GET /v1/admin/nodes/candidates?after=<userId>&limit=5000   (paged, admins only)
{ rows: { userId: string; xId: string | null; xUsername: string | null; wallet: string; joinedAt: number;
          daysMined: number; lastMinedDay: number | null; claimed: boolean; checked: boolean;
          clean: boolean /* not banned, restricted, held or flagged */ }[]; next: string | null }

// POST /v1/admin/nodes/allocations  body { free: string[]; discount: string[] }  (account ids)
//   ->  { id: string; status: "pending"; free: number; discount: number }
// POST /v1/admin/nodes/allocations/:id/approve  ->  { id: string; status: "approved" }
// GET /v1/admin/nodes
{ licences: number; free: { cap: number; claimed: number }; nodes: { active: number; pending: number; online: number };
  allocations: { id: string; status: "pending" | "approved"; requestedBy: string; approvedBy: string | null;
                 createdAt: number; free: number; discount: number }[] }
```

Errors use the API's usual `{ error: code }` with codes `nodes_off`, `not_eligible`, `wallet_full`,
`no_open_season`, `node_not_found`, `not_your_node`, `licence_needed`.

### Free and discount lists

The admins choose the accounts outside this system and submit them as a list of account ids. The API
refuses ids that are banned, restricted, not device-checked or unknown, caps the list at the free
and discount counts, and makes it count only after a second admin approves it. The API holds no rule
for choosing.

### Jobs

- `nodes` (every 30 s): reads `NodeBought` and `FreeNodeClaimed` on BSC, 15 blocks deep, from a
  saved cursor, and records each licence against the account whose wallet bought it.
- Settlement: for mining day D, a licence with an active node gets its node boost from D's uptime,
  added to the owner's session boost and recorded in `node_days`.
- Health: `node sale` (readable, indexer not behind) and `node proofs` (proofs accepted lately).

## Apps

- **LONGYU MINE** (Android and web): a Node screen. The season and how much is left, the account's
  price, buying from the in-app wallet in USDT or BNB, the licence, the node's status and uptime today,
  approving a waiting node, and the setup guide.
- **app.longyu.network/node**: the public page. Licences sold, nodes online, the Liquidity Vault and
  ops balances, buying with a browser wallet, and how to run a node.
- **Admin console**: a Nodes tab with the allocation lists and their approval, and an overview.
- **Developers page**: a "Run a LONGYU node" section.
