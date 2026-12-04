/**
 * The LONGYU Node screen's pure parts: the API's answers (docs/NODES.md, "Shapes"), the open season and
 * what is left of it, what the account can do (claim a free Node, buy some, or why not), its Nodes and
 * their totals, how its servers stand, the explorer links of each Node, and the pass the API signs,
 * checked against this build before anything is sent. No native imports and no viem, so the screens load
 * it at once and the unit tests run it.
 */
import { boostPercent, formatToken } from "./format";
import type { StringKey } from "./i18n";

// ------------------------------------------------------------------ the API

export interface NodeSeason {
  id: number;
  start: number;
  end: number;
  cap: number;
  sold: number;
  /** In USDT units (18 decimals), for one Node. */
  priceUsd: string;
  open: boolean;
  /** The season's number as shown: a season carrying another on at a lower price shows that one's. */
  n?: number;
  /** The price before it was lowered, when it was. */
  fullPriceUsd?: string | null;
}

/** The number a season is shown with. */
export const seasonNo = (s: Pick<NodeSeason, "id" | "n">): number => s.n ?? s.id;

/** How much lower the season's price is than before, in whole percent; 0 when it never was. */
export function percentOff(s: Pick<NodeSeason, "priceUsd" | "fullPriceUsd">): number {
  const big = (v: string | null | undefined) => BigInt(v && /^\d+$/.test(v) ? v : "0");
  const full = big(s.fullPriceUsd), price = big(s.priceUsd);
  return full > price && price > 0n ? Number(((full - price) * 100n + full / 2n) / full) : 0;
}

/** GET /v1/nodes/stats, which GET /v1/nodes carries too. */
export interface NodesStats {
  enabled: boolean;
  /** `mirror`: the Nodes' mirror collection on LONGYU, once the API names it. */
  sale: { address: string; licence: string; chainId: number; usdt: string; mirror?: string | null } | null;
  seasons: NodeSeason[];
  free: { cap: number; claimed: number };
  licences: number;
  online: number;
  vault: { address: string; bnb: string; usdt: string } | null;
  ops: { address: string } | null;
  /** LONG wei: Node rewards counted so far, and the pool they are paid from. Absent from an older API. */
  rewardsTotal?: string;
  rewardPool?: string;
}

export type NodeBlocked = "sale_off" | "banned" | "restricted" | "not_checked" | "wallet_full";

/** A server the account's Nodes may run on, as the API lists it. */
export interface NodeServer {
  address: string;
  status: "pending" | "active" | "revoked";
  version: string | null;
  firstSeen: number;
  lastSeen: number | null;
  lastProofAt: number | null;
  /** 0..1 */
  uptimeToday: number;
  /** Community hosting: on for other owners' Nodes, under a public name; how many it runs of how many it may. Absent from an older API. */
  hosting?: boolean;
  hostingName?: string | null;
  hosted?: number;
  capacity?: number;
  /** Shown to other owners: after three days at 90% uptime or more. */
  listed?: boolean;
  /** The agent's last sync report: safeL2 and unsafeL2 block numbers. Null before the first proof. */
  sync?: { safeL2?: number; unsafeL2?: number; l1Head?: number } | null;
}

/** How a Node runs: on one of the account's own servers, or on a community operator's. */
export interface NodeRunBy {
  mode: "own" | "operator";
  server: string;
  operatorName: string | null;
}

/** GET /v1/nodes/operators: a server that hosts other owners' Nodes. */
export interface NodeOperator {
  server: string;
  name: string;
  hosted: number;
  capacity: number;
  /** 0..1 */
  uptime7d: number;
  version: string | null;
  since: number;
}

/** One of the account's Nodes. */
export interface NodeLicence {
  tokenId: number;
  season: number;
  kind: "free" | "paid";
  txHash: string;
  /** The transaction that put the same Node in the same wallet on LONGYU; null until it has. */
  mirrorTxHash: string | null;
  /** Null until the owner has chosen. */
  runBy: NodeRunBy | null;
  /** 0..1 */
  uptimeToday: number;
  /** In LONG wei: today's, projected from the uptime so far, and all so far. */
  rewards: { today: string; total: string };
}

/**
 * GET /v1/nodes, signed in: the stats, with `licences` as the account's own Nodes in place of the count
 * (the page reads the network's count from GET /v1/nodes/stats).
 */
export interface NodesAccount extends Omit<NodesStats, "licences"> {
  /** Null: the account may not buy. */
  offer: { kind: "free" | "discount" | "full"; discountBps: number } | null;
  blocked: NodeBlocked | null;
  /** How many more Nodes the account may buy now (the wallet's limit, what the season has left). */
  canBuy: number;
  /** The account's wallet, the only one that may buy. */
  wallet: string;
  licences: NodeLicence[];
  nodes: NodeServer[];
  /** Double mining today: once per account, however many Nodes are online. */
  boostTodayBps: number;
  /** What its servers earned hosting other owners' Nodes, in LONG wei. */
  operatorRewards?: { today: string; total: string };
}

/** POST /v1/nodes/pass. `nonce` is a uint256, as a decimal string. */
export interface NodePassAnswer {
  pass: { wallet: string; kind: 0 | 1; discountBps: number; quantity: number; nonce: string; deadline: number };
  signature: string;
  sale: string;
  chainId: number;
  /** The open season, for a buy. */
  seasonId: number | null;
  /** For the whole quantity. */
  price: { usdt: string; bnbWei: string } | null;
}

export const NODES_PATH = "/v1/nodes";
export const OPERATORS_PATH = "/v1/nodes/operators";
/** What an operator keeps of the Node rewards of each Node it hosts (the API's NODE_OPERATOR_FEE_BPS). */
export const OPERATOR_FEE_BPS = 1_000;
/** The most a Node earns in a day (the API's NODE_DAILY_REWARD), in whole LONG: it depends on uptime and on the pool. */
export const NODE_DAILY_REWARD = 500;
/**
 * The most Nodes one purchase buys (the signer's NODE_PASS_MAX_QUANTITY): a wallet has no limit of its
 * own and buys again for more. 50 mints, with the estimate's margin, stay under the 16,777,216 gas a
 * transaction may use. The API's canBuy says what is left.
 */
export const MAX_PER_PASS = 50;
/** A server is online while its last accepted proof is at most this old (the API's own window). */
export const ONLINE_SECONDS = 15 * 60;
/** The most a pass takes off the price: the sale's maxDiscountBps. */
export const MAX_DISCOUNT_BPS = 3_000;
/** A pass this close to its deadline is asked for again rather than sent. */
export const PASS_MARGIN = 60;
/** The gas a buy or a claim is counted at while it cannot be estimated (one mint, and each further one), and a USDT approval's. */
export const BUY_GAS = 350_000n;
export const MORE_GAS = 120_000n;
export const APPROVE_GAS = 60_000n;
/** The gas a buy of `quantity` Nodes is counted at, and the most it may take. */
export const buyGas = (quantity: number): bigint => BUY_GAS + MORE_GAS * BigInt(Math.max(0, quantity - 1));
export const maxBuyGas = (quantity: number): bigint => 900_000n + 200_000n * BigInt(Math.max(0, quantity - 1));
/** The gas a buy is shown at before it is made: a USDT buy may need its approval too. */
export const feeGas = (pay: "usdt" | "bnb" | "free", quantity = 1): bigint => buyGas(quantity) + (pay === "usdt" ? APPROVE_GAS : 0n);

/** The commands that set up a server (chain/node/install.sh or install.ps1), and the guide beside them. */
export const INSTALL_COMMAND = "git clone https://github.com/Longyu-L2/LongyuL2.git 2>/dev/null; cd LongyuL2 && git pull && sh chain/node/install.sh";
// Through cmd, so the same line works pasted into PowerShell or Command Prompt; from the home folder, wherever it is pasted.
export const INSTALL_COMMAND_WIN = "cmd /c \"cd /d %USERPROFILE% & git clone https://github.com/Longyu-L2/LongyuL2.git 2>nul & cd LongyuL2 & git pull & chain\\node\\install.bat\"";
export const GUIDE_URL = "https://github.com/Longyu-L2/LongyuL2/blob/main/chain/node/README.md";

/** The node software that keeps reporting through any trouble and updates itself. */
export const AGENT_LATEST = "0.2.0";
/** A server on node software older than AGENT_LATEST (or that never said which). */
export function agentOutdated(version: string | null): boolean {
  const parts = (v: string) => v.split(".").map((x) => Number.parseInt(x, 10) || 0);
  if (!version) return true;
  const [a, b] = [parts(version), parts(AGENT_LATEST)];
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  return false;
}

// ------------------------------------------------------------------ seasons and prices

/** The season on sale now, as the API says: the first one open. */
export function openSeason(seasons: readonly NodeSeason[]): NodeSeason | null {
  return [...seasons].sort((a, b) => a.id - b.id).find((s) => s.open) ?? null;
}

/** The next season that has not started yet, for "opens on" while none is open. */
export function nextSeason(seasons: readonly NodeSeason[], now: number): NodeSeason | null {
  return [...seasons].filter((s) => s.start > now).sort((a, b) => a.start - b.start)[0] ?? null;
}

export const seasonLeft = (s: NodeSeason): number => Math.max(0, s.cap - s.sold);
/** Days, hours, minutes and seconds from `nowMs` until `end` (the chain's seconds), each at least 0. */
export function countdownParts(end: number, nowMs: number): { d: number; h: number; m: number; s: number } {
  const left = Number.isFinite(end) && Number.isFinite(nowMs) ? Math.max(0, Math.floor(end - nowMs / 1000)) : 0;
  return { d: Math.floor(left / 86_400), h: Math.floor((left % 86_400) / 3600), m: Math.floor((left % 3600) / 60), s: left % 60 };
}
/** How much of the season is sold, 0..1, for its progress line. */
export const soldShare = (s: { cap: number; sold?: number; claimed?: number }): number => {
  const done = s.sold ?? s.claimed ?? 0;
  return s.cap > 0 ? Math.min(1, Math.max(0, done / s.cap)) : 0;
};

/** A price less a discount in basis points, at most the sale's own cap. */
export function priceAfter(priceUsd: string | bigint, discountBps: number): bigint {
  const price = typeof priceUsd === "bigint" ? priceUsd : BigInt(/^\d+$/.test(priceUsd) ? priceUsd : "0");
  const bps = BigInt(Math.min(MAX_DISCOUNT_BPS, Math.max(0, Math.floor(discountBps))));
  return (price * (10_000n - bps)) / 10_000n;
}

/** USDT units as a price: "15 USDT", "10.5 USDT". */
export const usdtText = (units: string | bigint): string => `${formatToken(units, 2)} USDT`;

/** What a buy in BNB sends at most: the quoted price and 1% on top, for a price feed that moves. The sale returns the rest. */
export const maxWeiFor = (bnbWei: bigint): bigint => bnbWei + (bnbWei + 99n) / 100n;

/** Whole numbers as the app prints counts: "1,000". */
export const countText = (n: number): string => (Number.isFinite(n) ? Math.max(0, Math.floor(n)).toLocaleString("en-US") : "–");

/** A season's name, season 0 too: "Season {n}". */
export const seasonKey = (_season: number): StringKey => "nodeSeasonN";

/** "1 Node", "3 Nodes". */
export const nodesKey = (n: number): StringKey => (n === 1 ? "nodeCountOne" : "nodeCount");

// ------------------------------------------------------------------ what the account can do

const BLOCKED: Record<NodeBlocked, StringKey> = {
  sale_off: "nodeSaleOff",
  banned: "nodeBlockedBanned",
  restricted: "nodeBlockedRestricted",
  not_checked: "nodeBlockedNotChecked",
  wallet_full: "nodeWalletFull",
};

/** Why the account cannot buy, in the app's words. */
export function blockedKey(code: string | null): StringKey {
  return code !== null && Object.prototype.hasOwnProperty.call(BLOCKED, code) ? BLOCKED[code as NodeBlocked] : "nodeNotEligible";
}

export type NodeStep =
  | { kind: "off" }
  | { kind: "blocked"; key: StringKey }
  | { kind: "claim" }
  /** `price` is for one Node; `max` is the most one buy may take: 1 with a discount, else what the account may buy now. */
  | { kind: "buy"; season: NodeSeason; price: bigint; discountBps: number; max: number }
  /** Nothing to buy right now: no season open, or the open one is sold out. */
  | { kind: "wait"; key: StringKey; season: NodeSeason | null };

/** What the screen offers the account, whether it holds Nodes already or not. */
export function nodeStep(a: NodesAccount): NodeStep {
  if (!a.enabled) return { kind: "off" };
  if (a.blocked) return { kind: "blocked", key: blockedKey(a.blocked) };
  if (!a.offer) return { kind: "blocked", key: "nodeNotEligible" };
  if (a.offer.kind === "free") return a.free.claimed >= a.free.cap ? { kind: "wait", key: "nodeFreeGone", season: null } : { kind: "claim" };
  const season = openSeason(a.seasons);
  if (!season) return { kind: "wait", key: "nodeNoSeason", season: null };
  if (seasonLeft(season) === 0) return { kind: "wait", key: "nodeSoldOut", season };
  const canBuy = Math.min(MAX_PER_PASS, Math.max(0, Math.floor(Number(a.canBuy) || 0)), seasonLeft(season));
  if (canBuy === 0) return { kind: "blocked", key: "nodeWalletFull" };
  const discountBps = a.offer.kind === "discount" ? Math.min(MAX_DISCOUNT_BPS, Math.max(0, a.offer.discountBps)) : 0;
  return { kind: "buy", season, price: priceAfter(season.priceUsd, discountBps), discountBps, max: discountBps > 0 ? 1 : canBuy };
}

/** The account's price, as its label says it: free, a discount, or the full price. */
export function offerKey(offer: NodesAccount["offer"]): StringKey | null {
  if (!offer) return null;
  return offer.kind === "free" ? "nodeOfferFree" : offer.kind === "discount" ? "nodeOfferDiscount" : "nodeOfferFull";
}

/** A discount as the label shows it: 3000 -> "30%". */
export const discountText = (bps: number): string => `${Math.round(Math.max(0, bps) / 100)}%`;

/** A quantity kept within 1..max. */
export const clampQuantity = (n: number, max: number): number => Math.max(1, Math.min(Math.max(1, Math.floor(max)), Math.floor(Number.isFinite(n) ? n : 1)));

// ------------------------------------------------------------------ the account's Nodes

const units = (v: unknown): bigint => (typeof v === "string" && /^\d{1,78}$/.test(v) ? BigInt(v) : 0n);

/** The account's Nodes together: how many, their rewards today and so far, and their uptime today on average. */
export function nodeTotals(licences: readonly NodeLicence[]): { count: number; today: bigint; total: bigint; uptime: number } {
  let today = 0n;
  let total = 0n;
  let uptime = 0;
  for (const l of licences) {
    today += units(l.rewards?.today);
    total += units(l.rewards?.total);
    uptime += Number.isFinite(l.uptimeToday) ? Math.min(1, Math.max(0, l.uptimeToday)) : 0;
  }
  return { count: licences.length, today, total, uptime: licences.length ? uptime / licences.length : 0 };
}

/** The Nodes newest first. */
export const licencesShown = (licences: readonly NodeLicence[]): NodeLicence[] => [...licences].sort((a, b) => b.tokenId - a.tokenId);

/** How the Nodes run, grouped: own servers, each operator, and those not running yet; each with its Node numbers. */
export function runGroups(licences: readonly NodeLicence[]): { key: StringKey; vars?: Record<string, string>; server: string | null; ids: number[] }[] {
  const groups = new Map<string, { key: StringKey; vars?: Record<string, string>; server: string | null; ids: number[] }>();
  for (const l of [...licences].sort((a, b) => a.tokenId - b.tokenId)) {
    const at = l.runBy ? `${l.runBy.mode}:${l.runBy.server.toLowerCase()}` : "none";
    const said = runByText(l.runBy);
    const g = groups.get(at) ?? { ...said, server: l.runBy?.server ?? null, ids: [] };
    g.ids.push(l.tokenId);
    groups.set(at, g);
  }
  return [...groups.values()];
}

/** Node numbers as a list: "#318, #412 and #501". */
export function idsText(ids: readonly number[], and: string): string {
  const list = ids.map((id) => `#${id}`);
  return list.length <= 1 ? list.join("") : `${list.slice(0, -1).join(", ")} ${and} ${list[list.length - 1]}`;
}

// ------------------------------------------------------------------ servers

export type ServerState = "pending" | "online" | "syncing" | "offline" | "revoked";

export function serverState(n: NodeServer, now: number): ServerState {
  if (n.status !== "active") return n.status;
  if (n.lastProofAt !== null && now - n.lastProofAt <= ONLINE_SECONDS) return "online";
  if (n.lastSeen !== null && now - n.lastSeen <= ONLINE_SECONDS) return n.lastProofAt === null ? "syncing" : "online";
  return "offline";
}

/** The servers worth showing: the active ones first, then those waiting, newest first. Revoked ones are gone. */
export function shownServers(nodes: readonly NodeServer[]): NodeServer[] {
  const rank = (n: NodeServer) => (n.status === "active" ? 0 : 1);
  return nodes.filter((n) => n.status !== "revoked").sort((a, b) => rank(a) - rank(b) || (b.lastSeen ?? b.firstSeen) - (a.lastSeen ?? a.firstSeen));
}

/** A share of the day as a whole percentage, never rounded up: 0.899 is 89%, short of the 90% that counts in full. */
export function percentText(share: number): string {
  const v = Number.isFinite(share) ? Math.min(1, Math.max(0, share)) : 0;
  return `${Math.floor(v * 100 + 1e-9)}%`;
}

/** How long ago a moment was: "5m", "2h 10m", "3d"; null under a minute. */
export function agoText(now: number, at: number): string | null {
  const s = Math.max(0, Math.floor(now - at));
  if (s < 60) return null;
  if (s >= 86_400) return `${Math.floor(s / 86_400)}d`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

// ------------------------------------------------------------------ community operators

/** How a Node runs now, in the app's words. */
export function runByText(runBy: NodeRunBy | null | undefined): { key: StringKey; vars?: Record<string, string> } {
  if (!runBy) return { key: "nodeRunsNone" };
  if (runBy.mode === "own") return { key: "nodeRunsOwn" };
  return { key: "nodeRunsOperator", vars: { name: runBy.operatorName?.trim() || shortHex(runBy.server) } };
}

/** An operator with no room left takes no more Nodes. */
export const operatorFull = (o: { hosted: number; capacity: number }): boolean => o.capacity <= 0 || o.hosted >= o.capacity;

/** Operators to choose from: those with room first, then the steadiest, then the longest listed. */
export function operatorsShown(list: readonly NodeOperator[]): NodeOperator[] {
  return [...list].sort((a, b) => Number(operatorFull(a)) - Number(operatorFull(b)) || b.uptime7d - a.uptime7d || a.since - b.since);
}

/** A public hosting name as typed, its runs of spaces made one: 3 to 32 letters, numbers, spaces, dots, dashes and underscores (the API's own rule); null otherwise. */
export function hostingName(text: string): string | null {
  const v = text.trim().replace(/\s+/g, " ");
  return /^[A-Za-z0-9 ._-]{3,32}$/.test(v) ? v : null;
}

const shortHex = (h: string) => (h.length > 12 ? `${h.slice(0, 6)}…${h.slice(-4)}` : h);

/** The Mine tab's one line about the account's Nodes. */
export function nodeSummary(a: NodesAccount, now: number): { key: StringKey; vars?: Record<string, string> } {
  const licences = a.licences ?? [];
  if (licences.length > 1) return { key: "nodeCardMany", vars: { n: String(licences.length), pct: percentText(nodeTotals(licences).uptime) } };
  const one = licences[0];
  if (one) {
    if (one.runBy?.mode === "operator") return { key: "nodeCardOperator", vars: { name: runByText(one.runBy).vars!.name! } };
    const servers = shownServers(a.nodes);
    const active = servers.find((n) => n.status === "active" && (!one.runBy || n.address.toLowerCase() === one.runBy.server.toLowerCase())) ?? servers.find((n) => n.status === "active");
    if (active) {
      const st = serverState(active, now);
      const blockText = active.sync?.safeL2 ? ` · block ${active.sync.safeL2.toLocaleString()}` : "";
      return st === "online" ? { key: "nodeCardOnline", vars: { pct: percentText(active.uptimeToday) } }
        : st === "syncing" ? { key: "nodeCardSyncing", vars: { block: blockText } }
        : { key: "nodeCardOffline" };
    }
    if (servers.length > 0) return { key: "nodeCardPending" };
    return { key: "nodeCardSetUp", vars: { n: String(one.tokenId) } };
  }
  const step = nodeStep(a);
  if (step.kind === "claim") return { key: "nodeCardFree" };
  if (step.kind === "buy") return { key: "nodeCardSeason", vars: { n: String(step.season.id), price: usdtText(step.price), left: countText(seasonLeft(step.season)) } };
  return { key: "nodeCardIntro" };
}

/** Double mining today, once per account, or a dash for none. */
export const boostText = (bps: number): string => (bps > 0 ? boostPercent(bps) : "–");

// ------------------------------------------------------------------ links

const TX = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * Where to see a Node: BscScan's page for it (or its transaction, when the API names no Node contract),
 * and on LONGYU Scan the mirror collection's page when the API names it, else the mirror's transaction.
 * The LONGYU link is null until the mirror is made.
 */
export function nodeLinks(licence: NodeLicence, contracts: { licence?: string | null; mirror?: string | null } | null | undefined, explorers: { bsc: string; longyu: string }): { bsc: string | null; longyu: string | null } {
  const owned = contracts?.licence;
  const bsc = owned && ADDRESS.test(owned)
    ? `${explorers.bsc}/nft/${owned}/${licence.tokenId}`
    : TX.test(licence.txHash) ? `${explorers.bsc}/tx/${licence.txHash}` : null;
  const made = licence.mirrorTxHash ?? null;
  if (!made || !TX.test(made)) return { bsc, longyu: null };
  const mirror = contracts?.mirror;
  return { bsc, longyu: mirror && ADDRESS.test(mirror) ? `${explorers.longyu}/token/${mirror}` : `${explorers.longyu}/tx/${made}` };
}

// ------------------------------------------------------------------ the pass

export interface PassWanted {
  /** The account's wallet, which signs the transaction. */
  wallet: string;
  /** This build's sale, and its chain. */
  sale: string;
  chainId: number;
  kind: "buy" | "free";
  /** How many Nodes were asked for: always 1 for a free claim. */
  quantity: number;
  /** Unix seconds. */
  now: number;
}

const same = (a: unknown, b: string) => typeof a === "string" && ADDRESS.test(a) && a.toLowerCase() === b.toLowerCase();
const whole = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
/** A uint256 as the API may write it: a decimal string, or a whole number JSON holds exactly. */
const nonceOf = (v: unknown): string | null => (typeof v === "string" && /^\d{1,78}$/.test(v) ? BigInt(v).toString() : whole(v, 0) ? String(v) : null);

/**
 * The API's pass when every part of it is what this build expects: for the account's own wallet, the
 * kind and quantity asked for (one for a free claim and with any discount), a discount the sale allows,
 * a nonce, time left to use it, the build's own sale on its own chain, and a season for a buy. Null
 * otherwise, and nothing is sent.
 */
export function checkPass(answer: unknown, want: PassWanted): NodePassAnswer | null {
  if (typeof answer !== "object" || answer === null) return null;
  const a = answer as Partial<Omit<NodePassAnswer, "pass">> & { pass?: Record<string, unknown> };
  const p = a.pass;
  if (!p || typeof p !== "object") return null;
  if (!same(p.wallet, want.wallet) || !same(a.sale, want.sale) || a.chainId !== want.chainId) return null;
  const kind = want.kind === "buy" ? 0 : 1;
  if (p.kind !== kind) return null;
  if (!whole(p.discountBps, 0, MAX_DISCOUNT_BPS) || (want.kind === "free" && p.discountBps !== 0)) return null;
  const wanted = want.kind === "free" ? 1 : want.quantity;
  if (!whole(p.quantity, 1, MAX_PER_PASS) || p.quantity !== wanted || (p.discountBps > 0 && p.quantity !== 1)) return null;
  const nonce = nonceOf(p.nonce);
  if (nonce === null) return null;
  if (!whole(p.deadline, want.now + PASS_MARGIN)) return null;
  if (typeof a.signature !== "string" || !/^0x(?:[0-9a-fA-F]{128}|[0-9a-fA-F]{130})$/.test(a.signature)) return null;
  if (want.kind === "buy" && !whole(a.seasonId, 1, 65_535)) return null;
  return {
    pass: { wallet: p.wallet as string, kind: kind as 0 | 1, discountBps: p.discountBps, quantity: p.quantity, nonce, deadline: p.deadline },
    signature: a.signature,
    sale: a.sale as string,
    chainId: a.chainId as number,
    seasonId: want.kind === "buy" ? (a.seasonId as number) : null,
    price: a.price ?? null,
  };
}
