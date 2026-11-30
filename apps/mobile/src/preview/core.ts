/**
 * Design preview only (see metro.config.js): stands in for the web device layer, with sample
 * data instead of the API, secure storage and device checks. Pick a state with ?s=:
 *   mining (default): a session running, with a boost
 *   ready:   a session can start, no boost
 *   resting: between sessions
 *   new:     an account made today, with identity checks open
 *   posted:  nothing to claim, yesterday's rewards in a settlement that opens later today
 *   unsettled: nothing to claim, the running day's rewards due after its settlement
 *   claiming: a claim on its way to the wallet
 *   wallet:  the wallet with BNB on both chains and mined LONG on LONGYU
 *   bridged: BNB moving from BNB Smart Chain to LONGYU, on its way
 *   sendconfirm: the send sheet open at its confirmation
 *   sent:    a send from the wallet on its way
 *   bridge:  the bridge sheet open, BNB Smart Chain to LONGYU
 *   bridgeout: the bridge sheet open, LONGYU to BNB Smart Chain
 *   receive: the receive sheet open
 *   withdrawn: a withdrawal to BNB Smart Chain landed on LONGYU, still to finish on the bridge page
 *   node:    the account's LONGYU Node, with its server online (the Node screen, /node)
 * Pressing the claim button walks a claim through its states: queued, sent, then confirmed.
 * "Move to LONGYU" and "Send" walk theirs: on their way, then landed.
 * The wallet is /wallet. On the Node screen (/node) a buy walks its steps and the Node appears a few seconds later.
 */
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { Hex } from "viem";
import { checkRecipient, feeTotal, maxAfterFee, MAX_BRIDGE, PayError, type ChainKey, type SendQuote, type SentTx, type WalletChains } from "../lib/wallet-tx";
import type { WalletOwner } from "../lib/wallet-key";
import type { XProof } from "../lib/x-auth";
import type { NodeSaleChain } from "../lib/chains";
import { priceAfter, type NodePassAnswer } from "../lib/node-core";
import type { NodePay, NodeQuote, NodeStage } from "../lib/node-tx";

export const config = { apiUrl: "preview", turnstileSiteKey: "", devAttestation: true };

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message?: string) {
    super(message ?? code);
  }
}

const SCENARIOS = [
  "mining", "ready", "resting", "new", "posted", "unsettled", "claiming",
  "wallet", "bridged", "sendconfirm", "sent", "bridge", "bridgeout", "receive", "withdrawn", "node",
] as const;
type Scenario = (typeof SCENARIOS)[number];
const scenario = (): Scenario => {
  const s = new URLSearchParams(globalThis.location?.search ?? "").get("s");
  return (SCENARIOS as readonly string[]).includes(s ?? "") ? (s as Scenario) : "mining";
};

const E18 = 10n ** 18n;
const now = () => Math.floor(Date.now() / 1000);
const wei = (whole: number) => (BigInt(Math.round(whole * 10_000)) * E18 / 10_000n).toString();
// A throwaway key that exists only in the preview; it never signs anything.
const account = privateKeyToAccount(`0x${"5a".repeat(32)}`);

// When the claim button was pressed (ms), and how far the claim it made has got.
let claimAt: number | null = null;
const claimStage = (s: Scenario): "queued" | "sent" | "confirmed" | null => {
  if (claimAt === null) return s === "claiming" ? "queued" : null;
  const age = Date.now() - claimAt;
  return age < 5000 ? "queued" : age < 9000 ? "sent" : "confirmed";
};

/** The build's chains as the mainnet app has them, so the preview shows sending and moving from the wallet. */
export const walletChains: WalletChains = {
  bsc: { key: "bsc", chainId: 56, rpcUrl: "https://bsc-rpc.publicnode.com", explorer: "https://bscscan.com", l1Fee: false },
  longyu: { key: "longyu", chainId: 668800, rpcUrl: "https://rpc.longyu.network", explorer: "https://explorer.longyu.network", l1Fee: true },
  bridge: "0xA44A484bfDBfB97951A172fC798389Dd37599a5a",
  bridgePage: "https://bridge.longyu.network",
  withdrawFee: { to: "0x8C0a6E6827BA2bd65D35366ee734cD69f02bF463", amount: 10n ** 14n },
};
/** The wallet's sheet a scenario opens at once. */
export const previewOpen: string | null =
  ({ sendconfirm: "send-confirm", bridge: "move", bridgeout: "move-out", receive: "receive" } as Partial<Record<Scenario, string>>)[scenario()] ?? null;

const startedAt = (s: Scenario) =>
  s === "mining" || s === "unsettled" || s === "claiming" ? now() - 6 * 3600 - 18 * 60 : s === "resting" || s === "posted" ? now() - 20 * 3600 : null;

/** The account's balances, as both the mining status and the rewards answer carry them. */
function balances(s: Scenario) {
  const started = startedAt(s);
  const fresh = s === "new";
  // Nothing to claim: what the other states show as claimable is already claimed here.
  const landed = claimStage(s) === "confirmed";
  const waiting = s === "posted" || s === "unsettled" || landed;
  return {
    earned: wei(fresh ? 0 : 1286.4521), claimed: wei(fresh ? 0 : waiting ? 1241.5081 : 1198.73), claimable: wei(fresh || waiting ? 0 : 42.7781), pending: wei(fresh ? 0 : 44.944),
    entitled: wei(fresh ? 0 : 1286.4521),
    accrual: started === null ? null : { perHour: wei(s === "mining" ? 1.7825 : 1.1883), until: String(started + 86_400) },
    unlock: s === "posted" ? { at: String(now() + 2 * 3600 + 31 * 60), exact: true } : s === "unsettled" ? { at: String(now() + 26 * 3600), exact: false } : landed ? { at: String(Math.floor(claimAt! / 60_000) * 60 + 26 * 3600), exact: false } : null,
    at: String(now()),
  };
}

function fixture(method: string, path: string): unknown {
  const s = scenario();
  const day = 142;
  if (path === "/v1/me") {
    return {
      id: "preview", xUsername: "meilin_x", avatarUrl: null, handle: "meilin", tier: s === "new" ? 1 : 2,
      referralCode: "LY7K2Q", banned: false, createdAt: String(now() - (s === "new" ? 0 : 143 * 86_400)),
      miningDays: s === "new" ? "0" : "118", invites: s === "new" ? "0" : "7",
      wallet: account.address, deviceAttested: true,
    };
  }
  if (path === "/v1/network") {
    return {
      chainId: "668801", chainName: "LONGYU Testnet", explorerUrl: "https://scan-testnet.longyu.network",
      nativeCurrency: { name: "BNB", symbol: "tBNB", decimals: 18 },
      rewardToken: { address: "0x00000000000000000000000000000000000071c0", name: "LONGYU Testnet Token", symbol: "tLONG", decimals: 18 },
      verificationOpen: s === "new",
    };
  }
  if (path === "/v1/mining/status") {
    const started = startedAt(s);
    return {
      day, tier: s === "new" ? 1 : 2, streakDays: s === "new" ? 0 : 23, graceDays: s === "new" ? 0 : 2,
      session: started === null ? null : { startedAt: String(started), endsAt: String(started + 86_400), creditedDay: String(day), chainChecks: 3, lastCheckedOutput: "278" },
      canStart: s === "ready" || s === "new",
      nextAllowedAt: s === "resting" ? String(now() + 4 * 3600 + 12 * 60) : null,
      estimatedPerHour: wei(s === "mining" ? 1.7825 : 1.1883),
      boostBps: s === "mining" ? 8500 : 0,
      invites: s === "new" ? { active: 0, bps: 0, bpsEach: 500, capBps: 2500 } : { active: 3, bps: 1500, bpsEach: 500, capBps: 2500 },
      // The free bonuses: a running session with three chain checks so far, in a browser.
      bonuses: { checks: started === null ? 0 : 3, checkBps: started === null ? 0 : 600, perCheckBps: 200, checkCapBps: 2000, androidBps: 0, androidOfferBps: 1000, capBps: 12_400 },
      balances: balances(s),
    };
  }
  if (path.split("?")[0] === "/v1/tasks") {
    const done = s === "mining";
    const ends = String(now() + 4 * 3600 + 25 * 60);
    const task = (id: string, kind: string, d: boolean, opened = d) => ({ id, kind, url: "https://x.com/LongyuNetwork", opened, done: d, boostEndsAt: d ? ends : null });
    return {
      eligible: s !== "new", reason: s === "new" ? "device_not_attested" : null, boostBps: 500, hours: 6,
      tasks: [task("follow", "follow", done), task("repost-1", "repost", done), task("like-1", "like", false, done), task(`share-${day}`, "share", false)],
    };
  }
  if (path.startsWith("/v1/tasks/")) return path.endsWith("/verify") ? { done: true, boostEndsAt: String(now() + 6 * 3600) } : { ok: true };
  if (path === "/v1/rewards") {
    const fresh = s === "new";
    const stage = claimStage(s);
    const made = Math.floor((claimAt ?? Date.now() - 4000) / 1000);
    return {
      address: account.address, activeRootDay: String(day - 1),
      ...balances(s),
      claims: fresh ? [] : [
        ...(stage ? [{ id: "c4", status: stage, cumulative: stage === "queued" ? null : wei(1241.5081), tx_hash: stage === "queued" ? null : `0x${"b4".repeat(32)}`, created_at: String(made) }] : []),
        { id: "c3", status: "confirmed", cumulative: wei(1198.73), tx_hash: `0x${"7e".repeat(32)}`, created_at: String(now() - 86_400) },
        { id: "c2", status: "confirmed", cumulative: wei(1154.2), tx_hash: `0x${"3c".repeat(32)}`, created_at: String(now() - 3 * 86_400) },
        { id: "c1", status: "confirmed", cumulative: wei(1009.5), tx_hash: `0x${"9d".repeat(32)}`, created_at: String(now() - 7 * 86_400) },
      ],
    };
  }
  if (path.split("?")[0] === "/v1/invites") {
    const names = ["jadewave", "orbit88", "qingshan", "nova_k", "lumen", "tidecaller", "zhaoyun"];
    const date = (d: number) => new Date((now() - (day - d) * 86_400) * 1000).toISOString().slice(0, 10);
    const last = [day, day, day, day - 1, day - 6, null, null];
    return {
      total: s === "new" ? 0 : names.length, miningToday: s === "new" ? 0 : 4,
      bonus: s === "new" ? { active: 0, bps: 0, bpsEach: 500, capBps: 2500 } : { active: 3, bps: 1500, bpsEach: 500, capBps: 2500 },
      page: 1, pageSize: 50,
      invites: s === "new" ? [] : names.map((handle, i) => ({
        handle, avatarUrl: null, joinedAt: String(now() - (i * 9 + 2) * 86_400 - i * 3700),
        lastMinedDay: last[i] === null ? null : String(last[i]), lastMinedDate: last[i] === null ? null : date(last[i]!), minedToday: last[i] === day,
      })),
    };
  }
  if (path.split("?")[0] === "/v1/activity") {
    if (s === "new") return { events: [], next: null };
    const at = (h: number) => String(now() - Math.round(h * 3600));
    return {
      events: [
        { type: "session", at: at(6.3), day: String(day) },
        { type: "invite", at: at(9.1), handle: "jadewave" },
        { type: "task", at: at(10), task: "repost-1", kind: "repost" },
        { type: "reward", at: at(12.2), day: String(day - 1), amount: wei(44.944) },
        { type: "claim", at: at(13), status: "confirmed", amount: wei(43.2), txHash: `0x${"7e".repeat(32)}` },
        { type: "session", at: at(30.4), day: String(day - 1) },
        { type: "reward", at: at(36.2), day: String(day - 2), amount: wei(43.512) },
        { type: "wallet", at: at(70), address: account.address, change: "linked" },
      ],
      next: null,
    };
  }
  if (path === "/v1/nodes/stats") return nodesStats();
  if (path === "/v1/nodes") return nodesFixture(s);
  if (path === "/v1/nodes/pass") return nodePass();
  if (path === "/v1/nodes/operators") return operatorsFixture();
  if (path === "/v1/stats") return { day: String(day), miners: "61907", verifiedMiners: "48213", totalClaimed: wei(318_442_915), latestSettlement: { day: String(day - 1) } };
  if (path === "/v1/leaderboard") {
    const names = ["dragonfly", "jadewave", "meilin", "orbit88", "qingshan", "nova_k", "lumen", "tidecaller", "zhaoyun", "starling"];
    return { entries: names.map((handle, i) => ({ rank: i + 1, handle, streakDays: 142 - i * 9, miningDays30: String(30 - Math.min(i, 6)) })) };
  }
  if (path === "/v1/mining/challenge") return { challengeId: "preview", nonce: "00", pulseRequired: false };
  if (path === "/v1/mining/check") return { match: true, counted: false, checks: 3 };
  if (path === "/v1/rewards/claim") {
    if (claimStage(s) === null || claimStage(s) === "confirmed") claimAt = Date.now();
    return { claimId: "c4", status: "queued" };
  }
  if (method === "POST") return {};
  throw new ApiError(404, "not_found", `no preview data for ${path}`);
}

export async function api<T = Record<string, unknown>>(method: "GET" | "POST", path: string): Promise<T> {
  await new Promise((r) => setTimeout(r, 120));
  return fixture(method, path) as T;
}

const kept = new Map<string, string>();
export const remember = async (name: string, value: string | null) => void (value === null ? kept.delete(name) : kept.set(name, value));
export const recall = async (name: string): Promise<string | null> => kept.get(name) ?? null;

export const installId = async () => "preview";
export const loadTokens = async () => true;
export const saveTokens = async () => undefined;
export const setSignedOutHandler = (_fn: () => void) => undefined;
export const loadWallet = async (_owner: WalletOwner): Promise<PrivateKeyAccount | null> => account;
export const createWallet = async (_owner: WalletOwner): Promise<PrivateKeyAccount> => account;
export const importWallet = async (_owner: WalletOwner, _key: string): Promise<PrivateKeyAccount> => account;
export const exportWalletKey = async (_owner: WalletOwner): Promise<string | null> => `0x${"5a".repeat(32)}`;
export const signInWithX = async (_purpose: "sign-in" | "wallet-change"): Promise<XProof | null> => ({ ticket: "preview", appVerifier: "preview" });
export const signIn = async (_referralCode?: string) => true;
export const signInFailure = (): { code: string; status?: number } | null => null;
export const walletChangeReturned = () => false;
export const linkWallet = async (_a: PrivateKeyAccount, _reauth?: { reauthTicket: string; appVerifier: string }) => undefined;
export const deviceWallets = async (): Promise<{ id: string; address: string }[]> => [{ id: "preview", address: account.address }];
export const signInWithDeviceWallet = async (_address: string) => true;
export const signInWithKey = async (_text: string) => true;
export const signInWithBrowserWallet = async () => true;
export const linkXAccount = async (_owner: WalletOwner): Promise<{ changed: boolean; xUsername: string; avatarUrl: string | null } | null> =>
  ({ changed: true, xUsername: "meilin_new", avatarUrl: null });
export const devicePlatform = () => "android" as const;
export const attestDevice = async () => undefined;
export const proveSession = async (_nonce: string) => "dev:preview";
export const signOut = async () => undefined;

// ------------------------------------------------------------------ the wallet

const ms = (sec: number) => sec * 1000;
// When a move to LONGYU and a send were made here (ms), and what they carried.
let moveAt: number | null = scenario() === "bridged" ? Date.now() - ms(20) : null;
let moveAmount = BigInt(wei(0.02));
let sendAt: number | null = scenario() === "sent" ? Date.now() - ms(5) : null;
let sendAmount = BigInt(wei(0.01));
let sendChain: ChainKey = "longyu";
const MOVE_HASH: Hex = `0x${"d8".repeat(32)}`;
const WITHDRAW_HASH: Hex = `0x${"b7".repeat(32)}`;
let withdrawAt: number | null = scenario() === "withdrawn" ? Date.now() - 40 * 60_000 : null;
let withdrawAmount = BigInt(wei(0.015));
const SEND_HASH: Hex = `0x${"a9".repeat(32)}`;
/** On its way for a while after it was made, then landed; the scenarios that show one on its way keep it there. */
const landed = (at: number | null, forMs: number) => at !== null && Date.now() - at >= forMs;
const MOVE_MS = scenario() === "bridged" ? 30 * 60_000 : 9000;
const SEND_MS = scenario() === "sent" ? 30 * 60_000 : 6000;

/** The wallet's BNB on each chain, less what was sent or moved here. */
function bnbHeld(chain: ChainKey): bigint {
  let held = BigInt(wei(chain === "longyu" ? 0.0412 : 0.0523));
  if (landed(moveAt, MOVE_MS)) held += chain === "longyu" ? moveAmount : -moveAmount;
  if (landed(sendAt, SEND_MS) && sendChain === chain) held -= sendAmount;
  if (landed(withdrawAt, 6000) && chain === "longyu") held -= withdrawAmount;
  return held > 0n ? held : 0n;
}
const pause = (n: number) => new Promise((r) => setTimeout(r, n));
/** Fees as the chains charge them: BSC at 0.05 gwei, LONGYU at 0.001 gwei with its L1 data fee. */
const feeOf = (chain: ChainKey, gas: bigint) => {
  const gasPrice = chain === "bsc" ? 50_000_000n : 1_000_000n;
  const l1Fee = chain === "longyu" ? 38_000_000_000n : 0n;
  return { gas, gasPrice, l1Fee, total: feeTotal(gas, gasPrice, l1Fee) };
};

export const walletBalances = async (_address: string): Promise<Record<ChainKey, bigint | null>> => {
  await pause(300);
  return { bsc: bnbHeld("bsc"), longyu: bnbHeld("longyu") };
};
export const walletTokenBalance = async (_token: string, _address: string): Promise<bigint | null> => BigInt(wei(1241.5081));

export const quoteSend = async (_owner: WalletOwner, chain: ChainKey, to: string, amount: bigint | null): Promise<SendQuote> => {
  checkRecipient(to);
  await pause(400);
  const balance = bnbHeld(chain);
  const fee = feeOf(chain, 21_000n);
  return { chain, balance, fee, max: maxAfterFee(balance, fee.total), enough: amount !== null && amount > 0n && balance >= amount + fee.total };
};
export const sendBnb = async (_owner: WalletOwner, chain: ChainKey, _to: string, amount: bigint): Promise<Hex> => {
  await pause(1400);
  sendAt = Date.now();
  sendAmount = amount;
  sendChain = chain;
  return SEND_HASH;
};
export const sentSend = async (_owner: WalletOwner, chain: ChainKey): Promise<SentTx | null> =>
  sendAt === null || chain !== sendChain ? null : { hash: SEND_HASH, state: landed(sendAt, SEND_MS) ? "success" : "pending", at: sendAt, chain };

export const quoteBridge = async (_owner: WalletOwner, amount: bigint | null): Promise<SendQuote> => {
  await pause(400);
  const balance = bnbHeld("bsc");
  const fee = feeOf("bsc", 144_000n);
  const max = maxAfterFee(balance, fee.total);
  return { chain: "bsc", balance, fee, max: max > MAX_BRIDGE ? MAX_BRIDGE : max, enough: amount !== null && amount > 0n && amount <= MAX_BRIDGE && balance >= amount + fee.total };
};
export const bridgeToLongyu = async (_owner: WalletOwner, amount: bigint): Promise<Hex> => {
  if (amount > MAX_BRIDGE) throw new PayError("over_limit");
  await pause(1400);
  moveAt = Date.now();
  moveAmount = amount;
  return MOVE_HASH;
};
export const sentBridge = async (_owner: WalletOwner): Promise<SentTx | null> =>
  moveAt === null ? null : { hash: MOVE_HASH, state: landed(moveAt, MOVE_MS) ? "success" : "pending", at: moveAt, chain: "bsc" };

export const quoteWithdraw = async (_owner: WalletOwner, amount: bigint | null): Promise<SendQuote> => {
  await pause(400);
  const balance = bnbHeld("longyu");
  const fee = feeOf("longyu", 172_000n + 30_000n);
  const service = walletChains.withdrawFee!.amount;
  return { chain: "longyu", balance, fee, max: maxAfterFee(balance - service, fee.total), enough: amount !== null && amount > 0n && balance >= amount + fee.total + service, service };
};
export const withdrawToL1 = async (_owner: WalletOwner, amount: bigint): Promise<Hex> => {
  await pause(1400);
  withdrawAt = Date.now();
  withdrawAmount = amount;
  return WITHDRAW_HASH;
};
export const sentWithdraw = async (_owner: WalletOwner): Promise<SentTx | null> =>
  withdrawAt === null ? null : { hash: WITHDRAW_HASH, state: landed(withdrawAt, 6000) ? "success" : "pending", at: withdrawAt, chain: "longyu" };

// ------------------------------------------------------------------ LONGYU Node

/** A sale that exists only in the preview; nothing is ever sent to it. */
export const nodeSale: NodeSaleChain | null = { sale: "0x5a1e000000000000000000000000000000000de5", usdt: "0x55d398326f99059fF775485246999027B3197955" };
const NODE_HASH: Hex = `0x${"c3".repeat(32)}`;
// When Nodes were bought here (ms): they show as the account's a few seconds later.
let nodeAt: number | null = null;

const SERVER = "0x7f3c1b2a9d4e5f60718293a4b5c6d7e8f9012345";
const OPERATOR = "0x1111111111111111111111111111111111111111";
// How many Nodes a buy here made, for the Nodes that show afterwards.
let bought = 1;

/** One of the sample account's Nodes. */
const sampleNode = (tokenId: number, runBy: { mode: "own" | "operator"; server: string; operatorName: string | null } | null, uptimeToday: number, mirrored = true) => ({
  tokenId, season: 1, kind: "paid", txHash: NODE_HASH, mirrorTxHash: mirrored ? `0x${"e4".repeat(32)}` : null, runBy, uptimeToday,
  rewards: { today: wei(Math.round(500 * Math.min(1, uptimeToday / 0.9) * 10) / 10 * 0.6), total: wei(2_141.3 - tokenId) },
});

/** GET /v1/nodes/stats: the network's Nodes. */
const nodesStats = () => ({
  enabled: true,
  sale: { address: nodeSale!.sale, licence: "0x10de000000000000000000000000000000000001", chainId: 56, usdt: nodeSale!.usdt, mirror: "0x10de000000000000000000000000000000000002" },
  seasons: [
    { id: 1, start: now() - 5 * 86_400, end: now() + 16 * 86_400, cap: 1000, sold: 312, priceUsd: wei(15), open: true },
    { id: 2, start: now() + 20 * 86_400, end: now() + 41 * 86_400, cap: 1500, sold: 0, priceUsd: wei(19), open: false },
  ],
  free: { cap: 200, claimed: 164 },
  licences: 476,
  online: 388,
  vault: { address: "0x7a01000000000000000000000000000000000a17", bnb: wei(4.82), usdt: wei(9_744.1) },
  ops: { address: "0x0950000000000000000000000000000000000009" },
  rewardsTotal: wei(1_284_400),
  rewardPool: wei(1_000_000_000),
});

function nodesFixture(s: Scenario) {
  const many = s === "node";
  const licences = many
    ? [sampleNode(318, { mode: "own", server: SERVER, operatorName: null }, 0.94), sampleNode(412, { mode: "own", server: SERVER, operatorName: null }, 0.94), sampleNode(501, { mode: "operator", server: OPERATOR, operatorName: "Harbour Lights" }, 0.99, false)]
    : landed(nodeAt, 8000) ? Array.from({ length: bought }, (_, i) => sampleNode(620 + i, null, 0, false)) : [];
  const { licences: _count, ...stats } = nodesStats();
  return {
    ...stats,
    offer: { kind: licences.length ? "full" : "discount", discountBps: licences.length ? 0 : 3000 },
    blocked: null,
    canBuy: 10 - licences.length,
    wallet: account.address,
    licences,
    nodes: many ? [{
      address: SERVER, status: "active", version: "0.1.0", firstSeen: now() - 3 * 86_400, lastSeen: now() - 120, lastProofAt: now() - 140, uptimeToday: 0.94,
      hosting: true, hostingName: "Harbour Lights", hosted: 12, capacity: 100, listed: true,
    }] : [],
    boostTodayBps: licences.length ? 10_000 : 0,
    operatorRewards: many ? { today: wei(169.2), total: wei(812.4) } : { today: "0", total: "0" },
  };
}

const operatorsFixture = () => ({
  operators: [
    { server: OPERATOR, name: "Harbour Lights", hosted: 12, capacity: 100, uptime7d: 0.998, version: "0.1.0", since: now() - 20 * 86_400 },
    { server: "0x2222222222222222222222222222222222222222", name: "Kowloon Rack 3", hosted: 100, capacity: 100, uptime7d: 0.991, version: "0.1.0", since: now() - 18 * 86_400 },
    { server: "0x3333333333333333333333333333333333333333", name: "nodes.by.mei", hosted: 41, capacity: 100, uptime7d: 0.962, version: "0.1.0", since: now() - 9 * 86_400 },
  ],
});

let asked = 1;
function nodePass(): NodePassAnswer {
  const discountBps = asked === 1 && !owned() ? 3000 : 0;
  const usdt = priceAfter(BigInt(wei(15)), discountBps) * BigInt(asked);
  return {
    pass: { wallet: account.address, kind: 0, discountBps, quantity: asked, nonce: "7", deadline: now() + 600 },
    signature: `0x${"ab".repeat(65)}`,
    sale: nodeSale!.sale,
    chainId: 56,
    seasonId: 1,
    price: { usdt: usdt.toString(), bnbWei: (usdt / 620n).toString() },
  };
}
const owned = () => scenario() === "node" || landed(nodeAt, 8000);

export const quoteNode = async (_owner: WalletOwner, _seasonId: number, discountBps: number, quantity = 1): Promise<NodeQuote> => {
  await pause(300);
  asked = quantity;
  const usdt = priceAfter(BigInt(wei(15)), discountBps) * BigInt(quantity);
  // BNB at 620 USD, as the sale's price feed would have it.
  return { usdt, bnbWei: usdt / 620n, usdtBalance: BigInt(wei(48.5)), bnbBalance: bnbHeld("bsc"), gasPrice: 50_000_000n };
};
export const buyNode = async (_owner: WalletOwner, pay: NodePay, quantity: number, _answer: NodePassAnswer, onStage?: (stage: NodeStage) => void): Promise<Hex> => {
  if (pay === "usdt") {
    onStage?.("approve");
    await pause(1600);
  }
  onStage?.("buy");
  await pause(1400);
  nodeAt = Date.now();
  bought = quantity;
  return NODE_HASH;
};
export const claimFreeNode = async (_owner: WalletOwner, _answer: NodePassAnswer): Promise<Hex> => {
  await pause(1400);
  nodeAt = Date.now();
  bought = 1;
  return NODE_HASH;
};
export const sentNode = async (_owner: WalletOwner): Promise<SentTx | null> =>
  nodeAt === null ? null : { hash: NODE_HASH, state: landed(nodeAt, 8000) ? "success" : "pending", at: nodeAt, chain: "bsc" };
