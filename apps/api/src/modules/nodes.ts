/**
 * LONGYU Nodes (docs/NODES.md): the sale's figures, an account's Nodes and its servers, the pass the
 * sale on BSC checks, which server runs each Node (the holder's own, or a community operator's), the
 * servers' own endpoints (hello, challenge, proof) and the admins' free and discount lists. People are told
 * about a "Node" (the owned token, "licence" in the code) and "your server" (the machine, a "node" in
 * the code).
 */
import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { getAddress, recoverMessageAddress, type Address, type Hex } from "viem";
import { assertCountryAllowed, authenticate, clientIp, currentDay, loadUser, seasonOver, type Deps, type UserRow } from "../context.ts";
import type { Queryable } from "../db/index.ts";
import { HttpError, badRequest, conflict, forbidden, isUniqueViolation, notFound, toBig, tooMany, unauthorized, uuid } from "../lib/util.ts";
import { isRestricted } from "../restrictions.ts";
import { presignGet } from "../lib/presign.ts";
import { BSC_USD, signNodePass, type SaleSeason, type SaleSnapshot } from "../services/node-chain.ts";
import {
  candidates, currentRun, dayOfSlot, firstSlotOf, licencesOn, listedOf, nodeRewardsTotal, operatorDayOf, operatorRewardsOf, ownerRewardsByToken,
  ownerRewardsOf, runningNow, serverLoad, setRun, slotAt, slotStart, slotsCounted, slotsPerDay, stopServer, termOf, termStarts, uptime7d,
} from "../nodes.ts";
import { loadDevice } from "./device-wallet.ts";
import { adminName } from "./public-admin.ts";

/** A pass lasts this long. */
export const PASS_SECONDS = 900n;
/** Passes one account may ask for in a day (a buy that did not go through can be tried again). */
export const PASSES_PER_ACCOUNT_PER_DAY = 10;
/** Different accounts one network may get passes for in a day. */
export const PASS_ACCOUNTS_PER_NETWORK_PER_DAY = 10;
/** A challenge must be answered within this long. */
export const CHALLENGE_SECONDS = 60n;
/** A server's request must be dated within this long of the API's clock. */
export const AGENT_CLOCK_SKEW = 60n;
/** "Online": an accepted proof in this long. */
export const ONLINE_SECONDS = 900n;
/** LONGYU blocks in an hour, one every 250 ms: the admin overview's measure of how far behind a server is. */
const BLOCKS_PER_HOUR = 14_400;
/** A server whose newest BSC block is this far behind the proving servers' is not reading BSC. */
const BSC_BEHIND_BLOCKS = 10_000;
/** Servers one wallet may have waiting or approved at once. */
export const NODES_PER_OWNER = 10;
/** Requests one server may make, after its signature is checked: per kind, in a window. */
const AGENT_LIMITS = { hello: { max: 20, window: 3600n }, challenge: { max: 10, window: 300n }, proof: { max: 10, window: 300n } } as const;
type AgentKind = keyof typeof AGENT_LIMITS;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const NodeBody = z.object({ node: z.string().regex(ADDRESS) });
const ServerBody = z.object({ server: z.string().regex(ADDRESS) });
/** An operator's public name: 3 to 32 letters, numbers, spaces, dots, dashes or underscores. */
const HOSTING_NAME = /^[A-Za-z0-9 ._-]{3,32}$/;

// ------------------------------------------------------------------ the sale

const snapshots = new WeakMap<Deps, { at: bigint; value: SaleSnapshot }>();

/**
 * The sale as BSC has it, read at most every 30 seconds; when BSC cannot be read, the last reading
 * (or null). `fresh` reads it now and throws when it cannot.
 */
async function saleNow(deps: Deps, fresh = false): Promise<SaleSnapshot | null> {
  const chain = deps.nodes;
  if (!chain) return null;
  const hit = snapshots.get(deps);
  if (!fresh && hit && deps.clock.now() - hit.at < 30n) return hit.value;
  try {
    const value = await chain.sale();
    snapshots.set(deps, { at: deps.clock.now(), value });
    return value;
  } catch (e) {
    if (fresh) throw bscDown();
    console.warn("node sale could not be read", (e as Error).message);
    return hit?.value ?? null;
  }
}

const bscDown = () => new HttpError(503, "nodes_unavailable", "BNB Smart Chain cannot be read right now, try again in a minute");

const wallets = new WeakMap<Deps, Map<string, { at: bigint; value: { bought: number; freeClaimed: boolean } }>>();

/**
 * What the sale has given a wallet (its Nodes, the free one included, and whether it claimed that), read
 * at most every 30 seconds for the account's own page; null when BSC cannot be read.
 */
async function walletNow(deps: Deps, wallet: Address): Promise<{ bought: number; freeClaimed: boolean } | null> {
  if (!deps.nodes) return null;
  let m = wallets.get(deps);
  if (!m) wallets.set(deps, (m = new Map()));
  const hit = m.get(wallet);
  if (hit && deps.clock.now() - hit.at < 30n) return hit.value;
  try {
    const value = await deps.nodes.walletState(wallet);
    if (m.size > 10_000) m.clear();
    m.set(wallet, { at: deps.clock.now(), value });
    return value;
  } catch {
    return hit?.value ?? null;
  }
}

/** Tests change the fake sale between readings. */
export const clearNodeCache = (deps: Deps): void => {
  snapshots.delete(deps);
  wallets.delete(deps);
  operatorLists.delete(deps);
};

/** NODE_SEASON_FOLDS as from -> into, only where both seasons are on the sale. */
function foldsOf(deps: Deps, seasons: SaleSeason[]): Map<number, number> {
  const ids = new Set(seasons.map((s) => s.id));
  const pairs = deps.config.NODE_SEASON_FOLDS ? deps.config.NODE_SEASON_FOLDS.split(",").map((p) => p.split(":").map(Number) as [number, number]) : [];
  return new Map(pairs.filter(([from, into]) => from < into && ids.has(from) && ids.has(into)));
}

/**
 * The seasons as people see them: a season replaced to lower its price is left out, and the one that
 * carries it on takes its sold Nodes and its old price (fullPriceUsd). `n` is the season's number in
 * that list; `id` stays the season on the sale, the one a purchase names.
 */
export function shownSeasons(deps: Deps, seasons: SaleSeason[]): { season: SaleSeason; n: number; fullPriceUsd: bigint | null }[] {
  const folds = foldsOf(deps, seasons);
  const byId = new Map(seasons.map((s) => [s.id, s]));
  const shown = [...seasons].sort((a, b) => a.id - b.id).filter((s) => !folds.has(s.id)).map((s) => {
    const before = [...folds].filter(([, into]) => into === s.id).map(([from]) => byId.get(from)!);
    const sold = before.reduce((n, b) => n + b.sold, 0);
    const full = before.reduce<bigint | null>((p, b) => (b.priceUsd > s.priceUsd && (p === null || b.priceUsd > p) ? b.priceUsd : p), null);
    return { season: { ...s, cap: s.cap + sold, sold: s.sold + sold }, fullPriceUsd: full };
  });
  return shown.map((x, i) => ({ ...x, n: i + 1 }));
}

/** A season's number as people see it (a Node bought in a replacement season shows the season it carries on). */
function seasonNumber(deps: Deps, snap: SaleSnapshot | null, id: number): number {
  if (!snap) return id;
  const target = foldsOf(deps, snap.seasons).get(id) ?? id;
  return shownSeasons(deps, snap.seasons).find((x) => x.season.id === target)?.n ?? id;
}

const seasonOpen = (s: SaleSeason, now: bigint, paused: boolean): boolean => !paused && s.start <= now && now < s.end && s.sold < s.cap;

/** Whether passes can be given at all: Nodes on, the sale and the pass key configured. */
const passesConfigured = (deps: Deps): boolean =>
  deps.config.NODES_ENABLED && Boolean(deps.config.NODE_SALE_ADDRESS && deps.config.NODE_LICENCE_ADDRESS && deps.nodes && deps.nodePassSigner);

const count = (v: unknown): number => Number(toBig(v ?? 0n));
const num = (v: bigint | null): number | null => (v === null ? null : Number(v));

/** GET /v1/nodes/stats, also the first part of GET /v1/nodes. */
async function publicStats(deps: Deps) {
  const c = deps.config;
  const now = deps.clock.now();
  const db = (await deps.db.query<{ licences: bigint; free: bigint; online: bigint }>(
    `SELECT (SELECT count(*) FROM node_licenses)::bigint AS licences,
            (SELECT count(*) FROM node_licenses WHERE kind = 'free')::bigint AS free,
            (SELECT count(*) FROM nodes WHERE status = 'active' AND (last_proof_at > $1 OR last_seen > $1))::bigint AS online`,
    [now - ONLINE_SECONDS],
  )).rows[0]!;
  const rewards = {
    rewardsTotal: (await nodeRewardsTotal(deps.db)).toString(), rewardPool: c.NODE_REWARD_POOL.toString(),
    // The Node term: days of Node rewards each Node gets, from `from` (unix seconds) on; null without one.
    nodeTerm: c.NODE_TERM_FROM === undefined ? null : { days: c.NODE_TERM_DAYS, from: Number(c.NODE_TERM_FROM) },
  };
  if (!c.NODES_ENABLED) {
    return { enabled: false, sale: null, seasons: [], free: { cap: 0, claimed: 0 }, licences: 0, online: 0, vault: null, ops: null, ...rewards };
  }
  const snap = await saleNow(deps);
  const ops = snap?.ops ?? (c.NODE_OPS_ADDRESS ? getAddress(c.NODE_OPS_ADDRESS) : null);
  return {
    enabled: true,
    sale: c.NODE_SALE_ADDRESS && c.NODE_LICENCE_ADDRESS
      ? {
          address: getAddress(c.NODE_SALE_ADDRESS), licence: getAddress(c.NODE_LICENCE_ADDRESS), chainId: c.NODE_SALE_CHAIN_ID, usdt: snap?.usdt ?? BSC_USD,
          mirror: c.NODE_MIRROR_ADDRESS ? getAddress(c.NODE_MIRROR_ADDRESS) : null,
        }
      : null,
    seasons: (snap ? shownSeasons(deps, snap.seasons) : []).map(({ season: s, n, fullPriceUsd }) => ({
      id: s.id, n, start: Number(s.start), end: Number(s.end), cap: s.cap, sold: s.sold, priceUsd: s.priceUsd.toString(),
      fullPriceUsd: fullPriceUsd?.toString() ?? null, open: seasonOpen(s, now, snap!.paused),
    })),
    free: { cap: snap?.freeCap ?? c.NODE_FREE_COUNT, claimed: snap?.freeClaimed ?? count(db.free) },
    licences: snap?.totalSupply ?? count(db.licences),
    online: count(db.online),
    vault: snap ? { address: snap.vault, bnb: snap.vaultBnb.toString(), usdt: snap.vaultUsdt.toString() } : null,
    ops: ops ? { address: ops } : null,
    ...rewards,
  };
}

// --------------------------------------------------------------- an account

interface LicenceRow {
  token_id: bigint;
  wallet: string;
  user_id: string | null;
  season: number;
  kind: "free" | "paid";
  discount_bps: number;
  tx_hash: string;
  mirror_tx: string | null;
}

/** The Nodes an account holds: recorded against it, or in its wallet. */
async function licencesOf(q: Queryable, userId: string, wallet: string): Promise<LicenceRow[]> {
  return (await q.query<LicenceRow>(
    "SELECT token_id, wallet, user_id, season, kind, discount_bps, tx_hash, mirror_tx FROM node_licenses WHERE user_id = $1 OR wallet = $2 ORDER BY token_id",
    [userId, wallet],
  )).rows;
}

async function walletOf(q: Queryable, userId: string): Promise<Address> {
  const w = (await q.query<{ address: string }>("SELECT address FROM wallets WHERE user_id = $1", [userId])).rows[0];
  if (!w) throw forbidden("wallet_required");
  return getAddress(w.address);
}

type Blocked = null | "sale_off" | "banned" | "restricted" | "not_checked" | "wallet_full";

function blockedOf(deps: Deps, user: UserRow, snap: SaleSnapshot | null, room: number): Blocked {
  if (!passesConfigured(deps) || !snap || snap.paused) return "sale_off";
  if (user.banned) return "banned";
  if (isRestricted(deps, user)) return "restricted";
  if (user.tier < 1) return "not_checked";
  if (room <= 0) return "wallet_full";
  return null;
}

/**
 * The account's places on the approved free and discount lists still to use: a free Node (one an account, while
 * the free ones last and its wallet has not claimed one), and a discount on one Node.
 */
async function placesOf(deps: Deps, userId: string, licences: LicenceRow[], snap: SaleSnapshot, walletClaimedFree: boolean): Promise<{ free: boolean; discountBps: number }> {
  const rows = (await deps.db.query<{ kind: "free" | "discount"; discount_bps: number }>(
    `SELECT a.kind, a.discount_bps FROM node_allocations a JOIN node_allocation_batches b ON b.id = a.batch_id
     WHERE b.status = 'approved' AND a.user_id = $1 AND a.used_at IS NULL`,
    [userId],
  )).rows;
  const hadFree = licences.some((l) => l.kind === "free");
  const free = rows.some((r) => r.kind === "free") && !hadFree && !walletClaimedFree && snap.freeClaimed < snap.freeCap;
  const discount = rows.find((r) => r.kind === "discount" && r.discount_bps > 0);
  return { free, discountBps: discount?.discount_bps ?? 0 };
}

const offerOf = (p: { free: boolean; discountBps: number }): { kind: "free" | "discount" | "full"; discountBps: number } =>
  p.free ? { kind: "free", discountBps: 0 } : p.discountBps > 0 ? { kind: "discount", discountBps: p.discountBps } : { kind: "full", discountBps: 0 };

const openSeason = (snap: SaleSnapshot, now: bigint): SaleSeason | undefined => snap.seasons.find((s) => seasonOpen(s, now, snap.paused));

/** A server's uptime so far today, 0..1: its accepted or alive slots over the day's slots begun. */
async function uptimeToday(deps: Deps, nodes: string[]): Promise<Map<string, number>> {
  const day = dayOfSlot(deps.config, slotAt(deps, deps.clock.now()));
  const first = firstSlotOf(deps.config, day);
  const counted = slotsCounted(deps, day);
  const rows = nodes.length
    ? (await deps.db.query<{ node: string; up: number }>(
        `SELECT node, count(*)::int AS up FROM node_challenges
         WHERE node = ANY($1::text[]) AND slot >= $2 AND slot < $3 AND outcome IN ('accepted', 'alive') GROUP BY node`,
        [nodes, first, first + slotsPerDay(deps.config)],
      )).rows
    : [];
  const up = new Map(rows.map((r) => [r.node, r.up]));
  return new Map(nodes.map((n) => [n, ratio(up.get(n) ?? 0, counted)]));
}

/** up of counted, 0..1, to four places. */
const ratio = (up: number, counted: number): number => (counted ? Math.round((Math.min(up, counted) / counted) * 10_000) / 10_000 : 0);

interface ServerRow {
  address: string;
  owner_wallet: string;
  user_id: string | null;
  status: "pending" | "active" | "revoked";
  hosting: boolean;
  hosting_name: string | null;
}

const serverRow = async (q: Queryable, address: string): Promise<ServerRow | undefined> =>
  (await q.query<ServerRow>("SELECT address, owner_wallet, user_id, status, hosting, hosting_name FROM nodes WHERE address = $1", [getAddress(address)])).rows[0];

// --------------------------------------------------------------- the servers

const agentCounters = new WeakMap<Deps, Map<string, number>>();

/** Per-server limits, counted only once a request's signature is good, so nobody can use up another server's. */
function limitAgent(deps: Deps, kind: AgentKind, node: Address): void {
  const l = AGENT_LIMITS[kind];
  let m = agentCounters.get(deps);
  if (!m) agentCounters.set(deps, (m = new Map()));
  if (m.size > 50_000) m.clear();
  const key = `${kind}:${node}:${deps.clock.now() / l.window}`;
  const n = (m.get(key) ?? 0) + 1;
  m.set(key, n);
  if (n > l.max) throw tooMany("node_rate_limited", "Too many requests from this server");
}

/**
 * A server's request: dated within a minute of the API's clock and signed by the node key it names,
 * over the hash of its body without the signature (EIP-191). Returns the node address and the body.
 */
async function agentRequest(deps: Deps, req: FastifyRequest, kind: AgentKind): Promise<{ node: Address; body: Record<string, unknown> }> {
  if (!deps.config.NODES_ENABLED) throw forbidden("nodes_off");
  const proofs = deps.nodeProof;
  if (!proofs || !deps.nodes) throw new HttpError(503, "nodes_unavailable");
  const raw = req.body;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw badRequest("invalid_request");
  const base = z.object({ node: z.string().regex(ADDRESS), ts: z.number().int().nonnegative(), sig: z.string().regex(/^0x[0-9a-fA-F]{130}$/) }).parse(raw);
  const skew = deps.clock.now() - BigInt(base.ts);
  if (skew > AGENT_CLOCK_SKEW || skew < -AGENT_CLOCK_SKEW) throw unauthorized("node_ts_invalid");
  const { sig: _sig, ...body } = raw as Record<string, unknown>;
  const node = getAddress(base.node);
  let signer: Address;
  try {
    signer = await recoverMessageAddress({ message: { raw: proofs.agentMessageHash(kind, body) }, signature: base.sig as Hex });
  } catch {
    throw unauthorized("node_signature_invalid");
  }
  if (signer !== node) throw unauthorized("node_signature_invalid");
  limitAgent(deps, kind, node);
  return { node, body };
}

async function activeNode(deps: Deps, address: Address): Promise<void> {
  const n = (await deps.db.query<{ status: string }>("SELECT status FROM nodes WHERE address = $1", [address])).rows[0];
  if (!n) throw notFound("node_not_found");
  if (n.status !== "active") {
    throw forbidden("node_not_active", n.status === "pending" ? "This server is waiting for its owner's approval in LONGYU MINE" : "Its owner removed this server");
  }
}

interface ChallengeRow {
  id: string;
  slot: bigint;
  nonce: string;
  address: string;
  expires_at: bigint;
  outcome: string | null;
}

/** The node's view sent with a proof, kept for display when it is small. */
function syncOf(v: unknown): string | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const s = JSON.stringify(v);
  return s.length <= 2_000 ? s : null;
}

// ------------------------------------------------------------ operators

const operatorLists = new WeakMap<Deps, { at: bigint; value: unknown }>();

/** The listed operators: approved servers with hosting on and three days in a row at the full uptime. */
async function operators(deps: Deps) {
  const hit = operatorLists.get(deps);
  if (hit && deps.clock.now() - hit.at < 60n) return hit.value;
  const rows = deps.config.NODES_ENABLED
    ? (await deps.db.query<{ address: string; hosting_name: string; version: string | null; hosting_since: bigint; first_seen: bigint }>(
        "SELECT address, hosting_name, version, hosting_since, first_seen FROM nodes WHERE hosting AND status = 'active'",
      )).rows
    : [];
  const listed = await listedOf(deps.db, deps, rows.map((r) => r.address));
  const shown = rows.filter((r) => listed.has(r.address));
  const [load, uptime] = await Promise.all([
    serverLoad(deps.db, shown.map((r) => r.address)),
    uptime7d(deps.db, deps, shown.map((r) => ({ address: r.address, firstSeen: toBig(r.first_seen) }))),
  ]);
  const value = {
    operators: shown
      .map((r) => ({
        server: r.address, name: r.hosting_name, hosted: load.get(r.address)!.hosted, capacity: deps.config.NODE_OPERATOR_MAX,
        uptime7d: uptime.get(r.address) ?? 0, version: r.version, since: Number(r.hosting_since),
      }))
      // The most reliable first; between equals, the emptier, so Nodes spread out.
      .sort((a, b) => b.uptime7d - a.uptime7d || a.hosted - b.hosted || (a.server < b.server ? -1 : 1)),
  };
  operatorLists.set(deps, { at: deps.clock.now(), value });
  return value;
}

export function registerNodes(app: FastifyInstance, deps: Deps): void {
  app.get("/v1/nodes/stats", async () => publicStats(deps));

  app.get("/v1/nodes/operators", async () => operators(deps));

  // A released Android app in the same bucket (android/<file>), for the mine image's build
  // (site/fetch-apk.mjs, APK_URL): too large to upload with the code. It checks the SHA-256 itself.
  app.get<{ Params: { name: string } }>("/v1/release/:name", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const c = deps.config;
    const name = req.params.name;
    if (!/^longyu-mine-\d{1,3}\.\d{1,3}\.\d{1,3}-\d{1,6}\.apk$/.test(name)) throw notFound("no_release");
    if (!c.SNAPSHOT_S3_ENDPOINT || !c.SNAPSHOT_S3_KEY_ID || !c.SNAPSHOT_S3_SECRET) throw notFound("no_release");
    const url = presignGet({
      endpoint: c.SNAPSHOT_S3_ENDPOINT, bucket: c.SNAPSHOT_S3_BUCKET, key: `android/${name}`,
      accessKeyId: c.SNAPSHOT_S3_KEY_ID, secretAccessKey: c.SNAPSHOT_S3_SECRET, expiresSeconds: 3600, now: new Date(Number(deps.clock.now()) * 1000),
    });
    return reply.code(302).header("location", url).header("cache-control", "no-store").send();
  });

  // The chain snapshot a new Node server starts from (chain/node, SNAPSHOT_URL): a redirect to the
  // object, signed for an hour, so the download goes straight to the bucket.
  app.get("/v1/node-snapshot", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (_req, reply) => {
    const c = deps.config;
    if (!c.SNAPSHOT_S3_ENDPOINT || !c.SNAPSHOT_S3_KEY_ID || !c.SNAPSHOT_S3_SECRET) throw notFound("no_snapshot");
    const url = presignGet({
      endpoint: c.SNAPSHOT_S3_ENDPOINT, bucket: c.SNAPSHOT_S3_BUCKET, key: c.SNAPSHOT_OBJECT,
      accessKeyId: c.SNAPSHOT_S3_KEY_ID, secretAccessKey: c.SNAPSHOT_S3_SECRET, expiresSeconds: 3600, now: new Date(Number(deps.clock.now()) * 1000),
    });
    return reply.code(302).header("location", url).header("cache-control", "no-store").send();
  });

  app.get("/v1/nodes", async (req) => {
    const auth = await authenticate(deps, req);
    const user = await loadUser(deps.db, auth.userId);
    const wallet = await walletOf(deps.db, user.id);
    const stats = await publicStats(deps);
    const licences = await licencesOf(deps.db, user.id, wallet);
    const snap = deps.config.NODES_ENABLED ? await saleNow(deps) : null;
    const now = deps.clock.now();
    // The sale holds a wallet to maxPerWallet Nodes minted to it, the free one included. While BSC
    // cannot be read, the Nodes recorded here in the wallet stand in for the sale's count.
    const onChain = snap ? await walletNow(deps, wallet) : null;
    const held = onChain?.bought ?? licences.filter((l) => getAddress(l.wallet) === wallet).length;
    const room = snap ? Math.max(0, snap.maxPerWallet - held) : 0;
    const blocked = blockedOf(deps, user, snap, room);
    const places = blocked === null && snap ? await placesOf(deps, user.id, licences, snap, onChain?.freeClaimed ?? false) : null;
    const season = snap ? openSeason(snap, now) : undefined;
    const owners = [...new Set([wallet, ...licences.map((l) => getAddress(l.wallet))])];
    const nodes = (await deps.db.query<{
      address: string; status: "pending" | "active" | "revoked"; version: string | null; first_seen: bigint; last_seen: bigint | null; last_proof_at: bigint | null;
      hosting: boolean; hosting_name: string | null; sync: unknown;
    }>(
      `SELECT address, status, version, first_seen, last_seen, last_proof_at, hosting, hosting_name, sync FROM nodes
       WHERE user_id = $1 OR owner_wallet = ANY($2::text[]) ORDER BY first_seen DESC LIMIT 20`,
      [user.id, owners],
    )).rows;
    const addresses = nodes.map((n) => n.address);
    const tokens = licences.map((l) => toBig(l.token_id));
    const day = currentDay(deps);
    const [uptime, load, listed, runs, today, totals, terms] = await Promise.all([
      uptimeToday(deps, addresses),
      serverLoad(deps.db, addresses),
      listedOf(deps.db, deps, nodes.filter((n) => n.hosting).map((n) => n.address)),
      tokens.length
        ? deps.db.query<{ token_id: bigint; server: string; mode: "own" | "operator"; hosting_name: string | null }>(
            `SELECT r.token_id, r.server, r.mode, n.hosting_name FROM node_runs r JOIN nodes n ON n.address = r.server
             WHERE r.token_id = ANY($1::bigint[]) AND r.to_slot IS NULL`,
            [tokens],
          ).then((r) => new Map(r.rows.map((x) => [toBig(x.token_id), x])))
        : new Map<bigint, { server: string; mode: "own" | "operator"; hosting_name: string | null }>(),
      licencesOn(deps.db, deps, tokens, day),
      ownerRewardsByToken(deps.db, user.id, tokens),
      termStarts(deps.db, deps, tokens, day),
    ]);
    const figures = [...today.byToken.values()];
    return {
      ...stats,
      offer: places ? offerOf(places) : null,
      blocked,
      canBuy: blocked === null && season ? Math.min(room, Math.max(0, season.cap - season.sold)) : 0,
      wallet,
      licences: licences.map((l) => {
        const tokenId = toBig(l.token_id);
        const run = runs.get(tokenId);
        const f = today.byToken.get(tokenId);
        return {
          tokenId: Number(tokenId), season: seasonNumber(deps, snap, l.season), kind: l.kind, txHash: l.tx_hash, mirrorTxHash: l.mirror_tx,
          runBy: run ? { mode: run.mode, server: run.server, operatorName: run.mode === "operator" ? run.hosting_name : null } : null,
          uptimeToday: ratio(f?.slotsUp ?? 0, today.counted),
          // today: what its uptime so far gives the account today; total: the days already settled.
          rewards: { today: (f?.ownerReward ?? 0n).toString(), total: (totals.get(tokenId) ?? 0n).toString() },
          // Its Node term: the day it started, the end of its last day (unix seconds), the days left with today.
          term: termOf(deps, terms.get(tokenId) ?? null, day, (f?.reward ?? 0n) > 0n),
        };
      }),
      nodes: nodes.map((n) => ({
        address: n.address, status: n.status, version: n.version, firstSeen: Number(n.first_seen), lastSeen: num(n.last_seen),
        lastProofAt: num(n.last_proof_at), uptimeToday: uptime.get(n.address) ?? 0,
        hosting: n.hosting, hostingName: n.hosting_name, hosted: load.get(n.address)!.hosted, capacity: deps.config.NODE_OPERATOR_MAX,
        // JSONB comes back parsed; a string only from a driver that leaves it as text.
        listed: listed.has(n.address), sync: typeof n.sync === "string" ? JSON.parse(n.sync) : (n.sync ?? null),
      })),
      // Double mining is one for the account, however many of its Nodes are up: the best of them. It
      // ends with mining.
      boostTodayBps: deps.config.NODES_ENABLED && !seasonOver(deps) ? figures.reduce((m, f) => Math.max(m, f.boostBps), 0) : 0,
      rewards: { today: figures.reduce((s, f) => s + f.ownerReward, 0n).toString(), total: (await ownerRewardsOf(deps.db, user.id)).toString() },
      operatorRewards: { today: (await operatorDayOf(deps.db, deps, user.id, day)).toString(), total: (await operatorRewardsOf(deps.db, user.id)).toString() },
    };
  });

  app.post("/v1/nodes/pass", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req) => {
    const auth = await authenticate(deps, req);
    assertCountryAllowed(deps, req);
    const body = z.object({ kind: z.enum(["buy", "free"]), quantity: z.number().int().min(1).max(1_000).optional() }).parse(req.body);
    if (body.kind === "free" && (body.quantity ?? 1) !== 1) throw badRequest("quantity_too_large", "A free Node is one Node");
    if (!passesConfigured(deps)) throw forbidden("nodes_off", "Nodes are not on sale right now");
    const sale = getAddress(deps.config.NODE_SALE_ADDRESS!);
    const user = await loadUser(deps.db, auth.userId);
    const wallet = await walletOf(deps.db, user.id);
    if (user.banned || isRestricted(deps, user) || user.tier < 1) throw forbidden("not_eligible", "This account cannot get a LONGYU Node");
    const device = (await loadDevice(deps.db, user.id, auth.deviceId)) as Awaited<ReturnType<typeof loadDevice>> & { install_id: string };
    if (!device.attested_at) throw forbidden("not_eligible", "Pass the device check in LONGYU MINE first");

    const snap = (await saleNow(deps, true))!;
    if (snap.paused) throw forbidden("nodes_off", "The Node sale is paused");
    const licences = await licencesOf(deps.db, user.id, wallet);
    const onChain = await deps.nodes!.walletState(wallet).catch(() => {
      throw bscDown();
    });
    // As the sale counts it: the Nodes minted to the wallet, the free one included.
    const room = Math.max(0, snap.maxPerWallet - onChain.bought);
    if (room === 0) throw conflict("wallet_full", `One wallet may hold ${snap.maxPerWallet} Nodes`);

    const now = deps.clock.now();
    const ip = clientIp(deps, req);
    const since = now - 86_400n;
    const seen = (await deps.db.query<{ other_account: boolean; this_account: bigint; other_accounts: bigint; free_elsewhere: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM node_passes WHERE install_id = $1 AND user_id <> $2) AS other_account,
              (SELECT count(*) FROM node_passes WHERE user_id = $2 AND created_at > $3)::bigint AS this_account,
              (SELECT count(DISTINCT user_id) FROM node_passes WHERE ip = $4 AND created_at > $3 AND user_id <> $2)::bigint AS other_accounts,
              EXISTS (SELECT 1 FROM node_passes WHERE user_id = $2 AND kind = 1 AND wallet <> $5) AS free_elsewhere`,
      [device.install_id, user.id, since, ip, wallet],
    )).rows[0]!;
    const places = await placesOf(deps, user.id, licences, snap, onChain.freeClaimed);
    // The device and daily checks guard only what is given away: a free Node, or the one discounted
    // Node. A Node bought at the season's price has no limit here beyond the wallet's own.
    // One account per device: a phone that got a pass for one account gets none for another.
    const refusal = seen.other_account
      ? forbidden("not_eligible", "This device was already used to get a Node for another account")
      : seen.this_account >= BigInt(PASSES_PER_ACCOUNT_PER_DAY)
        ? tooMany("node_pass_limit", "Too many passes for this account today")
        : seen.other_accounts >= BigInt(PASS_ACCOUNTS_PER_NETWORK_PER_DAY)
          ? tooMany("node_pass_ip_limit", "Daily limit reached for this network")
          : null;
    // A buy those checks would refuse goes ahead at the full price, without the discount.
    if (refusal && body.kind === "free") throw refusal;
    const discountAllowed = refusal === null;
    let passKind: 0 | 1 = 0;
    let quantity = 1;
    let discountBps = 0;
    let seasonId: number | null = null;
    let price: { usdt: string; bnbWei: string } | null = null;
    if (body.kind === "free") {
      // One free Node an account: a free pass given for another wallet of the account counts too.
      if (!places.free || seen.free_elsewhere) throw forbidden("not_eligible", "This account has no free Node");
      passKind = 1;
    } else {
      const season = openSeason(snap, now);
      if (!season) throw conflict("no_open_season", "No season is open right now");
      quantity = body.quantity ?? 1;
      const most = Math.min(room, season.cap - season.sold);
      if (quantity > most) throw badRequest("quantity_too_large", `At most ${most} now`);
      // The discount is for one Node: a pass for several carries none, and the discount waits for a single one.
      discountBps = quantity === 1 && discountAllowed ? places.discountBps : 0;
      seasonId = season.id;
      const q = await deps.nodes!.quote(season.id, discountBps, quantity).catch(() => {
        throw bscDown();
      });
      price = { usdt: q.usdt.toString(), bnbWei: q.bnbWei.toString() };
    }
    const deadline = now + PASS_SECONDS;
    // A fresh 256-bit nonce, recorded before it is signed: the unique index keeps any nonce from being signed twice.
    let nonce = 0n;
    for (let tries = 0; ; tries++) {
      nonce = BigInt(`0x${randomBytes(32).toString("hex")}`);
      try {
        await deps.db.query(
          "INSERT INTO node_passes (id, user_id, install_id, wallet, kind, discount_bps, quantity, nonce, ip, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
          [uuid(), user.id, device.install_id, wallet, passKind, discountBps, quantity, nonce.toString(), ip, now],
        );
        break;
      } catch (e) {
        if (!isUniqueViolation(e) || tries >= 2) throw e;
      }
    }
    const signature = await signNodePass(deps.nodePassSigner!, sale, { wallet, kind: passKind, discountBps, quantity, nonce, deadline }, deps.config.NODE_SALE_CHAIN_ID);
    return {
      pass: { wallet, kind: passKind, discountBps, quantity, nonce: nonce.toString(), deadline: Number(deadline) },
      signature,
      sale,
      chainId: deps.config.NODE_SALE_CHAIN_ID,
      seasonId,
      price,
    };
  });

  /** The signed-in account, its wallet and its Nodes, for the routes that change servers and runs. */
  const account = async (req: FastifyRequest) => {
    const auth = await authenticate(deps, req);
    if (!deps.config.NODES_ENABLED) throw forbidden("nodes_off");
    const user = await loadUser(deps.db, auth.userId);
    const wallet = await walletOf(deps.db, user.id);
    const licences = await licencesOf(deps.db, user.id, wallet);
    return { user, wallet, licences };
  };
  type Account = Awaited<ReturnType<typeof account>>;
  /** A server set up for this account's wallet (or a wallet holding one of its Nodes). */
  const setUpFor = (a: Account, s: ServerRow): boolean => s.owner_wallet === a.wallet || a.licences.some((l) => getAddress(l.wallet) === s.owner_wallet);
  /** The account's own approved server, or the refusal. */
  const ownServer = async (a: Account, server: string): Promise<ServerRow> => {
    const s = await serverRow(deps.db, server);
    if (!s) throw notFound("node_not_found");
    if (s.status !== "active" || s.user_id !== a.user.id) throw forbidden("not_your_server", "Approve this server in LONGYU MINE first");
    return s;
  };
  /** The account's Nodes a request names (all of them when it names none). */
  const chosen = (a: Account, tokenIds: number[] | undefined): bigint[] => {
    if (!a.licences.length) throw forbidden("licence_needed", "Get a LONGYU Node first");
    const mine = new Set(a.licences.map((l) => toBig(l.token_id)));
    if (!tokenIds) return [...mine];
    for (const t of tokenIds) if (!mine.has(BigInt(t))) throw forbidden("licence_needed", `Node #${t} is not this account's`);
    return [...new Set(tokenIds.map((t) => BigInt(t)))];
  };
  /**
   * Moves Nodes to a server from the next slot, if it has room for them all. The server's row is
   * locked while its Nodes are counted, so two holders moving at once cannot overfill it.
   */
  const runOnServer = (tokens: bigint[], to: { server: string; mode: "own" | "operator"; ownerUser: string; operatorUser: string | null }) =>
    deps.db.tx(async (q) => {
      await q.query("SELECT address FROM nodes WHERE address = $1 FOR UPDATE", [to.server]);
      const coming = [];
      for (const t of tokens) if ((await currentRun(q, t))?.server !== to.server) coming.push(t);
      if ((await serverLoad(q, [to.server])).get(to.server)!.total + coming.length > deps.config.NODE_OPERATOR_MAX) {
        throw conflict("operator_full", `This server can run ${deps.config.NODE_OPERATOR_MAX} Nodes`);
      }
      for (const t of tokens) await setRun(q, deps, t, to);
    });
  const TokensBody = z.object({ server: z.string().regex(ADDRESS), tokenIds: z.array(z.number().int().positive()).min(1).max(100).optional() });

  /**
   * Makes a waiting server the account's (no Node needed). The account's Nodes that no server runs
   * run on it from the next slot, as many as it has room for.
   */
  app.post("/v1/nodes/approve", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req) => {
    const a = await account(req);
    const { node } = NodeBody.parse(req.body);
    const s = await serverRow(deps.db, node);
    if (!s) throw notFound("node_not_found");
    if (!setUpFor(a, s)) throw forbidden("not_your_node", "This server was set up for another wallet");
    const now = deps.clock.now();
    await deps.db.tx(async (q) => {
      await q.query(
        `UPDATE nodes SET status = 'active', user_id = $2, approved_at = CASE WHEN status = 'active' THEN approved_at ELSE $3 END, revoked_at = NULL
         WHERE address = $1 RETURNING address`,
        [s.address, a.user.id, now],
      );
      let room = deps.config.NODE_OPERATOR_MAX - (await serverLoad(q, [s.address])).get(s.address)!.total;
      for (const l of a.licences) {
        const tokenId = toBig(l.token_id);
        if (room <= 0) break;
        if (await currentRun(q, tokenId)) continue;
        await setRun(q, deps, tokenId, { server: s.address, mode: "own", ownerUser: a.user.id, operatorUser: null });
        room--;
      }
    });
    return { ok: true };
  });

  /** Drops one of the account's servers: from the next slot it runs no Node and hosts nobody. */
  app.post("/v1/nodes/revoke", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req) => {
    const a = await account(req);
    const { node } = NodeBody.parse(req.body);
    const s = await serverRow(deps.db, node);
    if (!s) throw notFound("node_not_found");
    if (!setUpFor(a, s) && s.user_id !== a.user.id) throw forbidden("not_your_node", "This server was set up for another wallet");
    await deps.db.tx(async (q) => {
      await q.query("UPDATE nodes SET status = 'revoked', revoked_at = $2, hosting = FALSE WHERE address = $1 AND status <> 'revoked'", [s.address, deps.clock.now()]);
      await stopServer(q, deps, s.address);
    });
    operatorLists.delete(deps);
    return { ok: true };
  });

  /** Runs the account's Nodes (those named, or all) on one of its own approved servers, from the next slot. */
  app.post("/v1/nodes/run-own", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req) => {
    const a = await account(req);
    const body = TokensBody.parse(req.body);
    const tokens = chosen(a, body.tokenIds);
    const s = await ownServer(a, body.server);
    await runOnServer(tokens, { server: s.address, mode: "own", ownerUser: a.user.id, operatorUser: null });
    return { ok: true };
  });

  /** Runs the account's Nodes (those named, or all) on a listed operator's server, from the next slot. On its own server, it is run-own. */
  app.post("/v1/nodes/delegate", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req) => {
    const a = await account(req);
    const body = TokensBody.parse(req.body);
    const tokens = chosen(a, body.tokenIds);
    const s = await serverRow(deps.db, body.server);
    if (!s) throw notFound("node_not_found");
    if (s.status === "active" && s.user_id === a.user.id) {
      await runOnServer(tokens, { server: s.address, mode: "own", ownerUser: a.user.id, operatorUser: null });
      return { ok: true };
    }
    if (s.status !== "active" || !s.hosting || s.user_id === null || !(await listedOf(deps.db, deps, [s.address])).has(s.address)) {
      throw forbidden("not_listed", "This server does not host Nodes");
    }
    await runOnServer(tokens, { server: s.address, mode: "operator", ownerUser: a.user.id, operatorUser: s.user_id });
    operatorLists.delete(deps);
    return { ok: true };
  });

  /**
   * Hosting on one of the account's approved servers, under a public name, or off: then the Nodes it
   * runs for others stop from the next slot, and their holders choose again. No Node is needed to host.
   */
  app.post("/v1/nodes/hosting", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req) => {
    const a = await account(req);
    const body = z.object({ server: z.string().regex(ADDRESS), on: z.boolean(), name: z.string().max(200).optional() }).parse(req.body);
    const s = await ownServer(a, body.server);
    if (body.on) {
      const name = (body.name ?? "").trim().replace(/\s+/g, " ");
      if (!HOSTING_NAME.test(name)) throw badRequest("invalid_name", "A name of 3 to 32 letters, numbers, spaces, dots, dashes or underscores");
      // One server a name, whatever its case; and none that passes for LONGYU itself.
      const taken = /longyu/i.test(name) || (await deps.db.query(
        "SELECT 1 FROM nodes WHERE hosting AND lower(hosting_name) = lower($1) AND address <> $2",
        [name, s.address],
      )).rows.length > 0;
      if (taken) throw conflict("name_taken", "Another server has this name");
      try {
        await deps.db.query(
          "UPDATE nodes SET hosting = TRUE, hosting_name = $2, hosting_since = CASE WHEN hosting THEN hosting_since ELSE $3 END WHERE address = $1",
          [s.address, name, deps.clock.now()],
        );
      } catch (e) {
        if (isUniqueViolation(e)) throw conflict("name_taken", "Another server has this name");
        throw e;
      }
    } else {
      await deps.db.tx(async (q) => {
        await q.query("UPDATE nodes SET hosting = FALSE WHERE address = $1", [s.address]);
        await stopServer(q, deps, s.address, true);
      });
    }
    operatorLists.delete(deps);
    return { ok: true };
  });

  /**
   * An admin turns hosting off for a server that does not run (an operator that stopped proving): the
   * Nodes it runs for others stop from the next slot and their holders choose again, as when its owner
   * turns hosting off. Its own Nodes are not touched.
   */
  app.post("/v1/admin/nodes/hosting-off", async (req) => {
    const admin = adminName(deps, req);
    const { server } = ServerBody.parse(req.body);
    const address = getAddress(server);
    const s = (await deps.db.query<{ hosting: boolean }>("SELECT hosting FROM nodes WHERE address = $1", [address])).rows[0];
    if (!s) throw notFound("node_not_found");
    if (!s.hosting) return { ok: true, changed: false };
    await deps.db.tx(async (q) => {
      await q.query("UPDATE nodes SET hosting = FALSE WHERE address = $1", [address]);
      await stopServer(q, deps, address, true);
    });
    operatorLists.delete(deps);
    req.log.info({ admin, server: address }, "hosting turned off by an admin");
    return { ok: true, changed: true };
  });

  // ------------------------------------------------------------ the servers' endpoints

  app.post("/v1/node-agent/hello", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    const { node, body } = await agentRequest(deps, req, "hello");
    const b = z.object({
      owner: z.string().regex(ADDRESS), version: z.string().trim().min(1).max(64),
      sync: z.object({ l1Head: z.number(), safeL2: z.number(), unsafeL2: z.number() }).optional(),
    }).parse(body);
    const helloSync = syncOf(b.sync);
    const owner = getAddress(b.owner);
    const now = deps.clock.now();
    const accountId = (await deps.db.query<{ user_id: string }>("SELECT user_id FROM wallets WHERE address = $1", [owner])).rows[0]?.user_id ?? null;
    const existing = (await deps.db.query<{ owner_wallet: string }>("SELECT owner_wallet FROM nodes WHERE address = $1", [node])).rows[0];
    if (!existing || existing.owner_wallet !== owner) {
      if (!accountId) throw new HttpError(404, "owner_unknown", "No LONGYU account uses this wallet: check OWNER_WALLET");
      const waiting = (await deps.db.query<{ n: bigint }>(
        "SELECT count(*)::bigint AS n FROM nodes WHERE owner_wallet = $1 AND status <> 'revoked' AND address <> $2",
        [owner, node],
      )).rows[0]!.n;
      if (waiting >= BigInt(NODES_PER_OWNER)) throw tooMany("too_many_nodes", "This wallet has too many servers already");
    }
    if (!existing) {
      await deps.db.query(
        `INSERT INTO nodes (address, owner_wallet, user_id, status, version, first_seen, last_seen, sync) VALUES ($1,$2,$3,'pending',$4,$5,$5,$6::jsonb)
         ON CONFLICT (address) DO UPDATE SET version = $4, last_seen = $5, sync = COALESCE($6::jsonb, nodes.sync)`,
        [node, owner, accountId, b.version, now, helloSync],
      );
    } else if (existing.owner_wallet !== owner) {
      // The server now names another owner: it stops running Nodes and waits for the new one's approval.
      await deps.db.tx(async (q) => {
        await q.query(
          `UPDATE nodes SET owner_wallet = $2, user_id = $3, status = 'pending', approved_at = NULL, hosting = FALSE, version = $4, last_seen = $5, sync = COALESCE($6::jsonb, sync)
           WHERE address = $1`,
          [node, owner, accountId, b.version, now, helloSync],
        );
        await stopServer(q, deps, node);
      });
    } else {
      await deps.db.query("UPDATE nodes SET version = $2, last_seen = $3, sync = COALESCE($4::jsonb, sync) WHERE address = $1", [node, b.version, now, helloSync]);
    }
    const row = (await deps.db.query<{ status: "pending" | "active" | "revoked"; token_id: bigint | null; season: number | null }>(
      `SELECT n.status, r.token_id, l.season FROM nodes n
       LEFT JOIN node_runs r ON r.server = n.address AND r.to_slot IS NULL AND r.mode = 'own'
       LEFT JOIN node_licenses l ON l.token_id = r.token_id
       WHERE n.address = $1 ORDER BY r.token_id LIMIT 1`,
      [node],
    )).rows[0]!;
    // licence: the owner's own Node, when this server runs it; hosted: the Nodes it runs this slot, that one included.
    const hosted = await runningNow(deps.db, deps, node);
    // An active server that sent a hello marks recent slots as alive: it earns uptime while syncing.
    if (row.status === "active") {
      const curSlot = slotAt(deps, now);
      const prevSlot = curSlot - 1n;
      const ALIVE_NONCE = "0x" + "0".repeat(64);
      const ALIVE_ADDR = "0x" + "0".repeat(40);
      for (const s of [curSlot, prevSlot]) {
        const d = dayOfSlot(deps.config, s);
        await deps.db.query(
          `INSERT INTO node_challenges (id, node, slot, day, nonce, address, created_at, expires_at, outcome)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$7,'alive') ON CONFLICT (node, slot) DO NOTHING`,
          [uuid(), node, s, d, ALIVE_NONCE, ALIVE_ADDR, now],
        );
      }
    }
    return row.status === "active" && row.token_id !== null
      ? { status: row.status, licence: { tokenId: Number(row.token_id), season: row.season === null ? 0 : seasonNumber(deps, snapshots.get(deps)?.value ?? null, row.season) }, hosted }
      : { status: row.status, hosted };
  });

  app.post("/v1/node-agent/challenge", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    const { node } = await agentRequest(deps, req, "challenge");
    await activeNode(deps, node);
    const now = deps.clock.now();
    const slot = slotAt(deps, now);
    const find = async () =>
      (await deps.db.query<ChallengeRow>("SELECT id, slot, nonce, address, expires_at, outcome FROM node_challenges WHERE node = $1 AND slot = $2", [node, slot])).rows[0];
    let c = await find();
    // An alive placeholder (from a hello during sync) is replaced with a real challenge.
    if (c?.outcome === "alive") {
      const nonce = `0x${randomBytes(32).toString("hex")}`;
      const addr = getAddress(`0x${randomBytes(20).toString("hex")}`);
      c = (await deps.db.query<ChallengeRow>(
        `UPDATE node_challenges SET nonce = $2, address = $3, created_at = $4, expires_at = $5, outcome = NULL
         WHERE id = $1 AND outcome = 'alive' RETURNING id, slot, nonce, address, expires_at, outcome`,
        [c.id, nonce, addr, now, now + CHALLENGE_SECONDS],
      )).rows[0] ?? (await find());
    } else if (!c) {
      c = (await deps.db.query<ChallengeRow>(
        `INSERT INTO node_challenges (id, node, slot, day, nonce, address, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (node, slot) DO NOTHING RETURNING id, slot, nonce, address, expires_at, outcome`,
        [uuid(), node, slot, dayOfSlot(deps.config, slot), `0x${randomBytes(32).toString("hex")}`,
          getAddress(`0x${randomBytes(20).toString("hex")}`), now, now + CHALLENGE_SECONDS],
      )).rows[0] ?? (await find());
    }
    await deps.db.query("UPDATE nodes SET last_seen = $2 WHERE address = $1", [node, now]);
    // One challenge a slot: asked again, the open one is given again; once answered or expired, the next slot's.
    if (c!.outcome !== null || toBig(c!.expires_at) < now) {
      throw conflict("slot_used", `The next challenge opens at ${slotStart(deps, slot + 1n)}`);
    }
    return { slot: Number(c!.slot), nonce: c!.nonce, address: c!.address, expiresAt: Number(c!.expires_at) };
  });

  app.post("/v1/node-agent/proof", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    const { node, body } = await agentRequest(deps, req, "proof");
    const p = z.object({
      nonce: z.string().regex(HEX32),
      blockNumber: z.union([z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), z.string().regex(/^(0x[0-9a-fA-F]{1,16}|\d{1,19})$/)]),
      blockHash: z.string().regex(HEX32),
      accountProof: z.array(z.string().regex(/^0x([0-9a-fA-F]{2})*$/).max(20_000)).min(1).max(64),
    }).parse(body);
    await activeNode(deps, node);
    const chain = deps.nodes!;
    const now = deps.clock.now();
    const slot = slotAt(deps, now);
    const answer = async (ok: boolean, reason?: string) => ({
      ok,
      ...(reason ? { reason } : {}),
      uptimeToday: (await uptimeToday(deps, [node])).get(node) ?? 0,
      hosted: await runningNow(deps.db, deps, node),
    });
    // A challenge lasts a minute, so it is this slot's or the one before.
    const c = (await deps.db.query<ChallengeRow>(
      "SELECT id, slot, nonce, address, expires_at, outcome FROM node_challenges WHERE node = $1 AND slot >= $2 AND slot <= $3 AND nonce = $4",
      [node, slot - 1n, slot, p.nonce.toLowerCase()],
    )).rows[0];
    if (!c) return answer(false, "wrong_nonce");
    // Already answered: the same answer again (a server repeating a request it did not hear back from).
    if (c.outcome !== null) return answer(c.outcome === "accepted", c.outcome === "accepted" ? undefined : c.outcome);
    const blockNumber = BigInt(p.blockNumber);
    const close = async (outcome: string) => {
      await deps.db.query(
        "UPDATE node_challenges SET outcome = $2, answered_at = $3, block_number = $4 WHERE id = $1 AND outcome IS NULL",
        [c.id, outcome, now, outcome === "expired" ? null : blockNumber],
      );
      return answer(false, outcome);
    };
    if (now > toBig(c.expires_at)) return close("expired");
    const block = await chain.l2Block(blockNumber);
    if (!block) return close("unknown_block");
    if (block.hash.toLowerCase() !== p.blockHash.toLowerCase()) return close("not_canonical");
    const safe = await chain.l2SafeHead();
    if (safe - blockNumber > BigInt(deps.config.NODE_MAX_LAG_BLOCKS)) return close("too_old");
    try {
      await deps.nodeProof!.verifyAccountProof(block.stateRoot, getAddress(c.address), p.accountProof as Hex[]);
    } catch {
      return close("bad_proof");
    }
    const won = (await deps.db.query(
      "UPDATE node_challenges SET outcome = 'accepted', answered_at = $2, block_number = $3 WHERE id = $1 AND outcome IS NULL RETURNING id",
      [c.id, now, blockNumber],
    )).rows[0];
    if (!won) {
      const again = (await deps.db.query<{ outcome: string | null }>("SELECT outcome FROM node_challenges WHERE id = $1", [c.id])).rows[0];
      return answer(again?.outcome === "accepted", again?.outcome === "accepted" ? undefined : (again?.outcome ?? "wrong_nonce"));
    }
    await deps.db.query("UPDATE nodes SET last_proof_at = $2, last_seen = $2, sync = COALESCE($3::jsonb, sync) WHERE address = $1", [
      node, now, syncOf(body.sync),
    ]);
    return answer(true);
  });

  // ------------------------------------------------------------------- admin

  /** Plain account facts, a page at a time, for the admins' own review. Holds wallets: an admin session where the second factor is on. */
  app.get("/v1/admin/nodes/candidates", async (req) => {
    adminName(deps, req);
    const { after, limit } = z.object({ after: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(5_000).default(5_000) }).parse(req.query);
    return candidates(deps.db, { after: after ?? null, limit });
  });

  /**
   * The free and discount lists the approved ones and this one may hold at most, and what the approved
   * ones hold already. Read under a lock that every change to the lists takes, so two approvals at
   * once cannot pass the caps between them.
   */
  const listRoom = async (q: Queryable) => {
    await q.query("SELECT pg_advisory_xact_lock(727001)");
    const t = (await q.query<{ free: bigint; discount: bigint }>(
      "SELECT COALESCE(sum(free_count), 0)::bigint AS free, COALESCE(sum(discount_count), 0)::bigint AS discount FROM node_allocation_batches WHERE status = 'approved'",
    )).rows[0]!;
    return { free: deps.config.NODE_FREE_COUNT - count(t.free), discount: deps.config.NODE_DISCOUNT_COUNT - count(t.discount) };
  };
  /** The ids already on an approved list of the same kind. */
  const alreadyListed = async (q: Queryable, kind: "free" | "discount", ids: string[], except?: string) =>
    ids.length
      ? (await q.query<{ user_id: string }>(
          `SELECT DISTINCT a.user_id FROM node_allocations a JOIN node_allocation_batches b ON b.id = a.batch_id
           WHERE b.status = 'approved' AND a.kind = $1 AND a.user_id = ANY($2::uuid[]) AND ($3::uuid IS NULL OR b.id <> $3::uuid)`,
          [kind, ids, except ?? null],
        )).rows.map((r) => r.user_id)
      : [];

  /**
   * A free list and a discount list of account ids, which count once another admin approves them. Ids
   * that are unknown, banned, restricted, not past the device check, or already on an approved list of
   * the same kind are refused (and named), as is an id on both lists or lists past their caps.
   */
  app.post("/v1/admin/nodes/allocations", async (req, reply) => {
    const admin = adminName(deps, req);
    const body = z.object({ free: z.array(z.uuid()).max(10_000), discount: z.array(z.uuid()).max(10_000) }).parse(req.body);
    const free = [...new Set(body.free.map((x) => x.toLowerCase()))];
    const discount = [...new Set(body.discount.map((x) => x.toLowerCase()))];
    if (!free.length && !discount.length) throw badRequest("allocation_empty", "Both lists are empty");
    const both = free.filter((x) => discount.includes(x));
    if (both.length) return reply.code(400).send({ error: "allocation_overlap", ids: both });
    const ids = [...free, ...discount];
    const users = new Map((await deps.db.query<{ id: string; banned: boolean; restricted_at: bigint | null; tier: number }>(
      "SELECT id, banned, restricted_at, tier FROM users WHERE id = ANY($1::uuid[])",
      [ids],
    )).rows.map((u) => [u.id, u]));
    const listed = [...(await alreadyListed(deps.db, "free", free)), ...(await alreadyListed(deps.db, "discount", discount))];
    const refused = {
      unknown: ids.filter((x) => !users.has(x)),
      banned: ids.filter((x) => users.get(x)?.banned),
      restricted: ids.filter((x) => users.get(x) && users.get(x)!.restricted_at !== null),
      notChecked: ids.filter((x) => users.get(x) && !users.get(x)!.banned && users.get(x)!.tier < 1),
      listed,
    };
    if (Object.values(refused).some((l) => l.length)) return reply.code(400).send({ error: "allocation_refused", ...refused });
    const id = uuid();
    const tooLarge = await deps.db.tx(async (q) => {
      const room = await listRoom(q);
      if (free.length > room.free || discount.length > room.discount) return { free: { asked: free.length, room: room.free }, discount: { asked: discount.length, room: room.discount } };
      await q.query(
        `INSERT INTO node_allocation_batches (id, status, free_count, discount_count, discount_bps, requested_by, created_at)
         VALUES ($1,'pending',$2,$3,$4,$5,$6)`,
        [id, free.length, discount.length, deps.config.NODE_DISCOUNT_BPS, admin, deps.clock.now()],
      );
      const rows = [...free.map((u) => [u, "free", 0] as const), ...discount.map((u) => [u, "discount", deps.config.NODE_DISCOUNT_BPS] as const)];
      for (let i = 0; i < rows.length; i += 500) {
        const params: unknown[] = [];
        const values = rows.slice(i, i + 500).map(([user, kind, bps], j) => {
          params.push(id, user, kind, bps);
          return `($${j * 4 + 1},$${j * 4 + 2},$${j * 4 + 3},$${j * 4 + 4})`;
        });
        await q.query(`INSERT INTO node_allocations (batch_id, user_id, kind, discount_bps) VALUES ${values.join(",")}`, params);
      }
      return null;
    });
    if (tooLarge) return reply.code(400).send({ error: "allocation_too_large", ...tooLarge });
    return { id, status: "pending" as const, free: free.length, discount: discount.length };
  });

  app.post("/v1/admin/nodes/allocations/:id/approve", async (req, reply) => {
    const admin = adminName(deps, req);
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const out = await deps.db.tx(async (q) => {
      const b = (await q.query<{ requested_by: string; status: string; free_count: number; discount_count: number }>(
        "SELECT requested_by, status, free_count, discount_count FROM node_allocation_batches WHERE id = $1 FOR UPDATE",
        [id],
      )).rows[0];
      if (!b || b.status !== "pending") throw notFound("allocation_not_pending");
      if (b.requested_by === admin) throw forbidden("second_admin_required", "Another admin must approve");
      // Lists approved since this one was made count against the caps, and may already hold some of its ids.
      const room = await listRoom(q);
      if (b.free_count > room.free || b.discount_count > room.discount) {
        return { error: "allocation_too_large", free: { asked: b.free_count, room: room.free }, discount: { asked: b.discount_count, room: room.discount } };
      }
      const members = (await q.query<{ user_id: string; kind: "free" | "discount" }>("SELECT user_id, kind FROM node_allocations WHERE batch_id = $1", [id])).rows;
      const listed = [
        ...(await alreadyListed(q, "free", members.filter((m) => m.kind === "free").map((m) => m.user_id), id)),
        ...(await alreadyListed(q, "discount", members.filter((m) => m.kind === "discount").map((m) => m.user_id), id)),
      ];
      if (listed.length) return { error: "allocation_refused", listed };
      const now = deps.clock.now();
      await q.query("UPDATE node_allocation_batches SET status = 'approved', approved_by = $2, approved_at = $3 WHERE id = $1", [id, admin, now]);
      // A free Node, or a discounted one, the account got since the list was made has used its place.
      await q.query(
        `UPDATE node_allocations a SET used_token_id = l.token_id, used_at = $2
         FROM node_licenses l WHERE a.batch_id = $1 AND l.user_id = a.user_id AND a.used_at IS NULL
           AND ((a.kind = 'free' AND l.kind = 'free') OR (a.kind = 'discount' AND l.kind = 'paid' AND l.discount_bps > 0))`,
        [id, now],
      );
      return null;
    });
    if (out) return reply.code(409).send(out);
    return { id, status: "approved" as const };
  });

  app.get("/v1/admin/nodes", async (req) => {
    adminName(deps, req, { keyOk: true });
    const now = deps.clock.now();
    const t = (await deps.db.query<Record<string, bigint>>(
      `SELECT (SELECT count(*) FROM node_licenses)::bigint AS licences,
              (SELECT count(*) FROM node_licenses WHERE kind = 'free')::bigint AS free,
              (SELECT count(*) FROM nodes WHERE status = 'active')::bigint AS active,
              (SELECT count(*) FROM nodes WHERE status = 'pending')::bigint AS pending,
              (SELECT count(*) FROM nodes WHERE status = 'active' AND (last_proof_at > $1 OR last_seen > $1))::bigint AS online`,
      [now - ONLINE_SECONDS],
    )).rows[0]!;
    // Where each Node stands: set up on a server or not, and whether that server proves, only says hello,
    // or is silent (the same window as "online").
    const r = (await deps.db.query<Record<string, bigint>>(
      `SELECT count(*)::bigint AS total,
              count(*) FILTER (WHERE l.kind = 'paid')::bigint AS paid,
              count(r.token_id)::bigint AS set_up,
              count(*) FILTER (WHERE r.token_id IS NULL)::bigint AS not_set_up,
              count(*) FILTER (WHERE r.token_id IS NULL AND l.kind = 'paid')::bigint AS paid_not_set_up,
              count(*) FILTER (WHERE r.mode = 'own')::bigint AS own,
              count(*) FILTER (WHERE r.mode = 'operator')::bigint AS operator,
              count(*) FILTER (WHERE r.token_id IS NOT NULL AND n.last_proof_at > $1)::bigint AS proving,
              count(*) FILTER (WHERE r.token_id IS NOT NULL AND NOT COALESCE(n.last_proof_at > $1, false) AND n.last_seen > $1)::bigint AS hello_only,
              count(*) FILTER (WHERE r.token_id IS NOT NULL AND NOT COALESCE(n.last_proof_at > $1, false) AND NOT COALESCE(n.last_seen > $1, false))::bigint AS silent
       FROM node_licenses l
       LEFT JOIN node_runs r ON r.token_id = l.token_id AND r.to_slot IS NULL
       LEFT JOIN nodes n ON n.address = r.server`,
      [now - ONLINE_SECONDS],
    )).rows[0]!;
    const s = (await deps.db.query<Record<string, bigint>>(
      `SELECT count(*) FILTER (WHERE last_proof_at > $1)::bigint AS proving,
              count(*) FILTER (WHERE NOT COALESCE(last_proof_at > $1, false) AND last_seen > $1)::bigint AS hello_only,
              count(*) FILTER (WHERE NOT COALESCE(last_proof_at > $1, false) AND NOT COALESCE(last_seen > $1, false))::bigint AS silent
       FROM nodes WHERE status = 'active'`,
      [now - ONLINE_SECONDS],
    )).rows[0]!;
    // Why the approved servers that do not prove do not: their agent's version, how far their node is
    // behind the proving ones, and how long ago the silent ones were last heard. Counts only.
    const idle = (await deps.db.query<{ version: string | null; sync: unknown; last_seen: bigint | null; last_proof_at: bigint | null }>(
      "SELECT version, sync, last_seen, last_proof_at FROM nodes WHERE status = 'active' ORDER BY last_seen DESC NULLS LAST LIMIT 5000",
    )).rows.map((n) => {
      const v = (typeof n.sync === "string" ? JSON.parse(n.sync) : n.sync) as { l1Head?: unknown; unsafeL2?: unknown } | null;
      const seen = n.last_seen === null ? null : toBig(n.last_seen);
      return {
        version: n.version ?? "unknown", seen, proving: n.last_proof_at !== null && toBig(n.last_proof_at) > now - ONLINE_SECONDS,
        l1: typeof v?.l1Head === "number" ? v.l1Head : null, l2: typeof v?.unsafeL2 === "number" ? v.unsafeL2 : null,
      };
    });
    const tally = (keys: string[]) => keys.reduce<Record<string, number>>((m, k) => ({ ...m, [k]: (m[k] ?? 0) + 1 }), {});
    const provers = idle.filter((n) => n.proving);
    const [l1Top, l2Top] = [Math.max(0, ...provers.map((n) => n.l1 ?? 0)), Math.max(0, ...provers.map((n) => n.l2 ?? 0))];
    const connected = idle.filter((n) => !n.proving && n.seen !== null && n.seen > now - ONLINE_SECONDS);
    const quiet = idle.filter((n) => !n.proving && !(n.seen !== null && n.seen > now - ONLINE_SECONDS));
    const snap = deps.config.NODES_ENABLED ? await saleNow(deps) : null;
    const batches = (await deps.db.query<{
      id: string; status: "pending" | "approved"; requested_by: string; approved_by: string | null; created_at: bigint; free_count: number; discount_count: number;
    }>("SELECT id, status, requested_by, approved_by, created_at, free_count, discount_count FROM node_allocation_batches ORDER BY created_at DESC LIMIT 50")).rows;
    return {
      licences: count(t.licences),
      free: { cap: snap?.freeCap ?? deps.config.NODE_FREE_COUNT, claimed: count(t.free) },
      nodes: { active: count(t.active), pending: count(t.pending), online: count(t.online) },
      runs: {
        total: count(r.total), paid: count(r.paid), setUp: count(r.set_up), notSetUp: count(r.not_set_up), paidNotSetUp: count(r.paid_not_set_up),
        own: count(r.own), operator: count(r.operator), proving: count(r.proving), helloOnly: count(r.hello_only), silent: count(r.silent),
      },
      servers: { proving: count(s.proving), helloOnly: count(s.hello_only), silent: count(s.silent) },
      notProving: {
        provingVersions: tally(provers.map((n) => n.version)),
        helloOnly: {
          versions: tally(connected.map((n) => n.version)),
          // Behind the proving servers' newest block: LONGYU makes 14,400 blocks an hour.
          behind: tally(connected.map((n) => (n.l2 === null ? "notReported" : l2Top - n.l2 < BLOCKS_PER_HOUR ? "underAnHour" : l2Top - n.l2 < 24 * BLOCKS_PER_HOUR ? "underADay" : "overADay"))),
          // Their node's newest BSC block is well behind the proving servers': it is not reading BSC.
          bscBehind: connected.filter((n) => n.l1 !== null && l1Top - n.l1 > BSC_BEHIND_BLOCKS).length,
        },
        silent: {
          versions: tally(quiet.map((n) => n.version)),
          lastSeen: tally(quiet.map((n) => (n.seen === null ? "never" : now - n.seen < 86_400n ? "underADay" : now - n.seen < 7n * 86_400n ? "underAWeek" : "overAWeek"))),
        },
      },
      allocations: batches.map((b) => ({
        id: b.id, status: b.status, requestedBy: b.requested_by, approvedBy: b.approved_by, createdAt: Number(b.created_at), free: b.free_count, discount: b.discount_count,
      })),
      rewardsTotal: (await nodeRewardsTotal(deps.db)).toString(),
      rewardPool: deps.config.NODE_REWARD_POOL.toString(),
    };
  });
}
