/**
 * Pure helpers for the LONGYU Genesis page (tested under Node): its settings, the mint window as the page
 * tells it, the API's mint pass and what its refusals mean, the contract's refusals, and the token a mint
 * made, read back from the receipt.
 *
 * LONGYU Genesis is LongyuGenesis (contracts/src/LongyuGenesis.sol), an ERC-721 that is free to mint: one
 * token per wallet, at most `cap` mints a UTC day, from mintStart until mintEnd, while any are left. Every
 * mint needs a pass that LONGYU's API signs for one wallet after Cloudflare's human check
 * (POST /v1/genesis/pass). The contract checks the pass and its own limits, so nothing the API answers can
 * mint for another wallet, or mint more.
 */
import { parseEventLogs, parseTransaction, recoverTransactionAddress, zeroAddress, type Address, type Hex, type Log, type TransactionSerialized } from "viem";
import { longyuGenesisAbi } from "@longyu/abis";
import { CANCELLED, NATIVE, errorMessage, formatAmount, formatDuration, parseAddress, parseUrl } from "./bridge-core.ts";
import { PROFILE } from "./profile.ts";

/** The least a wallet holds on LONGYU to be given a pass: the API's GENESIS_MIN_BALANCE_WEI. A balance, not a price. */
export const MIN_BALANCE = 10n ** 15n;
/** A UTC day, as the contract counts its daily cap. */
export const DAY = 86_400n;
/** How often the page reads the collection and the connected wallet again. */
export const REFRESH_MS = 15_000;

// ------------------------------------------------------------------ configuration

/** Build-time values (build.mjs); empty strings when unset. */
export interface RawGenesisConfig {
  contract?: string | null;
  rpcUrl?: string | null;
  explorerUrl?: string | null;
  /** LONGYU's API, which gives the mint passes. */
  apiUrl?: string | null;
  /** false when the API gives passes without Cloudflare's human check (HUMAN_CHECK_OFF=true on both). */
  humanCheck?: boolean | null;
}

export interface GenesisConfig {
  contract: Address;
  rpcUrl: string;
  /** LONGYU explorer base URL without a trailing slash; null when not configured. */
  explorerUrl: string | null;
  /** LONGYU's API without a trailing slash. */
  apiUrl: string;
  /** Whether a pass needs Cloudflare's human check first. */
  humanCheck: boolean;
}

export type GenesisConfigResult = { ok: true; config: GenesisConfig } | { ok: false; problems: string[] };

/** Checks every build-time value. The collection's address is never guessed: a missing or bad one closes the page. */
export function parseGenesisConfig(raw: RawGenesisConfig | null | undefined): GenesisConfigResult {
  const r = raw ?? {};
  const problems: string[] = [];
  const contract = parseAddress(r.contract);
  if (!(r.contract ?? "").trim()) problems.push("GENESIS_ADDRESS is missing");
  else if (!contract) problems.push("GENESIS_ADDRESS is not a valid address");
  const rpcUrl = parseUrl(r.rpcUrl);
  if (!(r.rpcUrl ?? "").trim()) problems.push("L2_RPC_URL is missing");
  else if (!rpcUrl) problems.push("L2_RPC_URL is not an https URL");
  const apiUrl = parseUrl(r.apiUrl)?.replace(/\/+$/, "") ?? null;
  if (!(r.apiUrl ?? "").trim()) problems.push("API_URL is missing");
  else if (!apiUrl) problems.push("API_URL is not an https URL");
  let explorerUrl: string | null = null;
  if ((r.explorerUrl ?? "").trim()) {
    explorerUrl = parseUrl(r.explorerUrl)?.replace(/\/+$/, "") ?? null;
    if (!explorerUrl) problems.push("EXPLORER_URL is not an https URL");
  }
  if (problems.length || !contract || !rpcUrl || !apiUrl) return { ok: false, problems };
  return { ok: true, config: { contract, rpcUrl, explorerUrl, apiUrl, humanCheck: r.humanCheck !== false } };
}

// ------------------------------------------------------------------ the window

/** What status() answers: everything the page shows about the mint, in one call. */
export interface GenesisStatus {
  minted: bigint;
  max: bigint;
  /** The window, in unix seconds: open from start, closed from end. */
  start: bigint;
  end: bigint;
  /** Mints a UTC day, and how many the day the status was read had. */
  cap: bigint;
  mintedToday: bigint;
}

export function statusFrom([minted, max, start, end, cap, mintedToday]: readonly [bigint, bigint, bigint, bigint, bigint, bigint]): GenesisStatus {
  return { minted, max, start, end, cap, mintedToday };
}

export type Phase = "soon" | "open" | "closed" | "soldout";

/** Where the mint stands at `now` (unix seconds), as the contract decides it: open from start until end, while any are left. */
export function phaseAt(s: GenesisStatus, now: bigint): Phase {
  if (s.minted >= s.max) return "soldout";
  if (now < s.start) return "soon";
  if (now >= s.end) return "closed";
  return "open";
}

/** Whether today's mints are all taken: only while it is still the UTC day the status was read on. */
export function todayFull(s: GenesisStatus, readAt: bigint, now: bigint): boolean {
  return readAt / DAY === now / DAY && s.mintedToday >= s.cap;
}

/** The next 00:00 UTC after `now`, when the daily cap starts again. */
export function nextDay(now: bigint): bigint {
  return (now / DAY + 1n) * DAY;
}

/** Whole numbers grouped in threes: 12,345. */
export function formatCount(n: bigint): string {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** The last moment a Date can hold, in seconds. */
const LAST_SECOND = 8_640_000_000_000n;

/** A moment's day and time in a time zone (the visitor's own when none is given). */
function partsAt(seconds: bigint, timeZone?: string): { day: string; year: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(Number(seconds) * 1000));
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return { day: `${Number(part("day"))} ${MONTHS[Number(part("month")) - 1] ?? ""}`, year: part("year"), time: `${part("hour")}:${part("minute")}` };
}

/**
 * A moment in the visitor's time with UTC in brackets: "4 Dec 2026, 18:00 (10:00 UTC)", the UTC day
 * named too when it is another one: "5 Dec 2026, 02:00 (4 Dec, 18:00 UTC)". A visitor on UTC sees it once.
 */
export function whenText(seconds: bigint, timeZone?: string): string {
  if (seconds < 0n || seconds > LAST_SECOND) return "–";
  const local = partsAt(seconds, timeZone);
  const utc = partsAt(seconds, "UTC");
  const day = `${local.day} ${local.year}, ${local.time}`;
  if (local.day === utc.day && local.year === utc.year && local.time === utc.time) return `${day} UTC`;
  return `${day} (${local.day === utc.day ? "" : `${utc.day}, `}${utc.time} UTC)`;
}

/** A moment's day in the visitor's time: "11 Dec 2026". */
export function dayText(seconds: bigint, timeZone?: string): string {
  if (seconds < 0n || seconds > LAST_SECOND) return "–";
  const local = partsAt(seconds, timeZone);
  return `${local.day} ${local.year}`;
}

/** How long until a moment, as the page counts it down: "2 d 4 h", "4 h 12 min", "12 min", "45 s". */
export function timeLeft(seconds: bigint): string {
  if (seconds <= 0n) return "0 s";
  if (seconds < 60n) return `${seconds} s`;
  return formatDuration(Number(seconds > LAST_SECOND ? LAST_SECOND : seconds));
}

/** "12,345 minted". */
export function mintedText(minted: bigint): string {
  return minted === 0n ? "None minted yet" : `${formatCount(minted)} minted`;
}

/** The window's two lines: when it opens or closes, and how long until then. */
export function windowText(s: GenesisStatus, phase: Phase, now: bigint, timeZone?: string): { when: string; left: string } {
  switch (phase) {
    case "soon":
      return { when: `Opens ${whenText(s.start, timeZone)}`, left: `In ${timeLeft(s.start - now)}` };
    case "open":
      return { when: `Closes ${whenText(s.end, timeZone)}`, left: `${timeLeft(s.end - now)} left` };
    case "soldout":
      return { when: "The mint has closed", left: `All ${formatCount(s.max)} have been minted.` };
    case "closed":
      return { when: "The mint has closed", left: `Closed ${whenText(s.end, timeZone)}` };
  }
}

const NO_PROMISES = "It comes with no utility and no promises: just a record that you were here early.";

/** The line under the title, with the window's end once it is known. */
export function ledeText(s: GenesisStatus | null, phase: Phase | null, timeZone?: string): string {
  const first = `The first collection on ${PROFILE.l2.name}.`;
  if (!s || !phase) return `${first} Free to mint, one per wallet, for a short window. ${NO_PROMISES}`;
  if (phase === "soldout") return `${first} It was free to mint, one per wallet, until every one was minted. ${NO_PROMISES}`;
  if (phase === "closed") return `${first} It was free to mint, one per wallet, until ${dayText(s.end, timeZone)}. ${NO_PROMISES}`;
  return `${first} Free to mint, one per wallet, until ${dayText(s.end, timeZone)}. ${NO_PROMISES}`;
}

/** Today's mints are all taken: when the next ones can be. */
export function todayText(now: bigint, timeZone?: string): string {
  return `Today's mints have all been taken. The next ones open ${whenText(nextDay(now), timeZone)}.`;
}

// ------------------------------------------------------------------ the mint panel

/** Why a wallet with too little BNB on LONGYU gets no pass, and what it is not. */
export const LOW_BALANCE = `You need at least ${formatAmount(MIN_BALANCE)} ${NATIVE} on ${PROFILE.l2.name} in this wallet. It's not a price: the mint is free, the ${NATIVE} stays in your wallet, and you pay only a tiny network fee.`;

/**
 * What the mint panel offers: "connect" a wallet, "checking" it, "minted" (it holds one), "low" (too little
 * BNB), "soon" (not open yet), "today" (today's mints are taken), "ready" (human check, then Mint), or
 * "closed" (the window is over or none are left).
 */
export type Step = "connect" | "checking" | "minted" | "low" | "soon" | "today" | "ready" | "closed";

export function stepFor(s: { phase: Phase; account: boolean; balance: bigint | null; mintedId: bigint | null; todayFull: boolean }): Step {
  if (s.account && s.mintedId !== null && s.mintedId > 0n) return "minted";
  if (s.phase === "closed" || s.phase === "soldout") return "closed";
  if (!s.account) return "connect";
  if (s.balance === null || s.mintedId === null) return "checking";
  if (s.balance < MIN_BALANCE) return "low";
  if (s.phase === "soon") return "soon";
  if (s.todayFull) return "today";
  return "ready";
}

// ------------------------------------------------------------------ the pass

export interface Pass {
  deadline: bigint;
  /** The pass signer's signature over Pass(wallet, deadline): 65 bytes, as the contract recovers it. */
  signature: Hex;
}

/** A pass is used again only while it has this long left, time enough to confirm in the wallet. */
export const PASS_MARGIN = 60n;

/**
 * Whether a pass held from an earlier try is still good for another one: a mint cancelled in the wallet
 * needs no new pass while this one lasts, and the API gives a wallet only a few a day.
 */
export function passUsable(pass: Pass, now: bigint): boolean {
  return pass.deadline > now + PASS_MARGIN;
}

export const PASS_OTHER_CONTRACT = "The pass is for another contract, so nothing was sent to your wallet.";
export const PASS_OTHER_WALLET = "The pass is for another wallet, so nothing was sent to your wallet.";
export const PASS_UNREADABLE = "The pass could not be read. Try again.";

/**
 * The pass in the API's answer, taken only for `wallet` on `contract`: the page sends a mint to the
 * collection it was built with and to no other, so an answer that names another contract or another
 * wallet is refused, and so is one whose deadline or signature is not what the contract takes.
 */
export function passFrom(body: unknown, contract: Address, wallet: Address): { ok: true; pass: Pass } | { ok: false; error: string } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const same = (value: unknown, address: Address) => typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value) && value.toLowerCase() === address.toLowerCase();
  if (!same(b.contract, contract)) return { ok: false, error: PASS_OTHER_CONTRACT };
  if (!same(b.wallet, wallet)) return { ok: false, error: PASS_OTHER_WALLET };
  if (typeof b.deadline !== "string" || !/^[1-9][0-9]{0,19}$/.test(b.deadline)) return { ok: false, error: PASS_UNREADABLE };
  if (typeof b.signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(b.signature)) return { ok: false, error: PASS_UNREADABLE };
  return { ok: true, pass: { deadline: BigInt(b.deadline), signature: b.signature.toLowerCase() as Hex } };
}

/** What each of the API's refusals of a pass means to the person asking. */
export const PASS_MESSAGES: Readonly<Record<string, string>> = {
  address_invalid: "Your wallet's address was not accepted. Connect it again and try once more.",
  genesis_unavailable: "Mint passes are not available right now. Try again later.",
  genesis_paused: "Mint passes are paused for now. Try again later.",
  captcha_failed: "The human check did not pass. Try it again.",
  genesis_ip_limit: "This network already had today's passes. Come back tomorrow.",
  genesis_wallet_limit: "This wallet asked for a pass too many times today. Come back tomorrow.",
  genesis_closed: "The mint is not open right now.",
  genesis_minted: "This wallet has already minted LONGYU Genesis.",
  genesis_low_balance: LOW_BALANCE,
  region_blocked: "LONGYU Genesis is not available in your region.",
  region_unknown: "LONGYU Genesis is not available in your region.",
};

/** The API's error code in an answer ({ error, message }), or null. */
export function passErrorCode(body: unknown): string | null {
  const code = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  return typeof code === "string" ? code : null;
}

/** A short message for a refused pass. A 429 that is not the mint's own limit is the API's rate limit. */
export function passErrorMessage(status: number, body: unknown): string {
  const code = passErrorCode(body);
  if (status === 429 && !code?.startsWith("genesis_")) return "Too many requests. Wait a minute and try again.";
  if (code !== null && Object.hasOwn(PASS_MESSAGES, code)) return PASS_MESSAGES[code]!;
  if (status >= 500) return "The mint service is busy. Try again in a minute.";
  return "No pass this time. Try again in a minute.";
}

// ------------------------------------------------------------------ the mint

const REVERTS: [RegExp, string][] = [
  [/\bMintNotOpen\b/, "The mint is not open right now."],
  [/\bPassExpired\b/, "The pass ran out before the mint went through. Do the human check again."],
  [/\bBadPass\b/, "The pass was not accepted for this wallet. Do the human check again."],
  [/\bAlreadyMinted\b/, PASS_MESSAGES.genesis_minted!],
  [/\bSoldOut\b/, "Every LONGYU Genesis has been minted."],
  [/\bDailyCapReached\b/, "Today's mints have all been taken. Come back after 00:00 UTC."],
];

/**
 * Whether a wallet refused because this site is not authorized for the account or the request (EIP-1193
 * code 4100). Some wallets connect a site per network, and refuse a transaction on a network it was not
 * connected on until they are asked for the account again.
 */
export function isUnauthorized(e: unknown): boolean {
  for (let cur = e as { code?: unknown; name?: unknown; cause?: unknown } | undefined, i = 0; cur && typeof cur === "object" && i < 8; cur = cur.cause as typeof cur, i++) {
    if (cur.code === 4100 || cur.name === "UnauthorizedProviderError") return true;
  }
  return false;
}

/** The gas sent with a mint: LONGYU's own estimate and a quarter more. */
export const sendGas = (estimate: bigint): bigint => (estimate * 5n) / 4n;

/** The gas price sent with a mint: twice the node's suggestion, and never under 0.002 gwei (still a fraction of a cent). */
export const sendGasPrice = (node: bigint): bigint => (node * 2n > 2_000_000n ? node * 2n : 2_000_000n);

/**
 * Whether the wallet itself failed while preparing or sending (its node's error, wrapped by the wallet
 * as -32603 "Internal JSON-RPC error"), rather than the collection refusing the mint.
 */
export function walletFailed(e: unknown): boolean {
  for (let cur = e as { code?: unknown; message?: unknown; shortMessage?: unknown; cause?: unknown } | undefined, i = 0; cur && typeof cur === "object" && i < 8; cur = cur.cause as typeof cur, i++) {
    if (cur.code === -32603 || /internal json-rpc error|public address|failed to fetch|network error/i.test(`${String(cur.message ?? "")} ${String(cur.shortMessage ?? "")}`)) return true;
  }
  return false;
}

/**
 * Whether the wallet would not send the transaction itself: it handed the request to the network's node
 * (which holds no keys and refuses it) or said it does not know the method. Some wallet apps read added
 * networks but sign only on their own list of chains.
 */
export function sendUnsupported(e: unknown): boolean {
  for (let cur = e as { code?: unknown; message?: unknown; shortMessage?: unknown; details?: unknown; cause?: unknown } | undefined, i = 0; cur && typeof cur === "object" && i < 8; cur = cur.cause as typeof cur, i++) {
    if (cur.code === -32601 || cur.code === 4200) return true;
    if (/not available on this endpoint|wallet_sendTransaction|eth_sendTransaction|method not (found|supported)|does not support/i.test(`${String(cur.message ?? "")} ${String(cur.shortMessage ?? "")} ${String(cur.details ?? "")}`)) return true;
  }
  return false;
}

/** When the wallet app can neither send nor sign on LONGYU. */
export const WALLET_CANNOT_SEND =
  "This wallet app can read LONGYU but won't sign transactions on it. Open this page in MetaMask, OKX Wallet or Trust Wallet (import the same wallet there), then press Mint again.";

/**
 * A transaction the wallet only signed, checked before this page sends it: the mint itself, to the
 * collection, on LONGYU, signed by the wallet that holds the pass. Throws when it is anything else.
 */
export async function checkSignedMint(signed: unknown, want: { to: Address; data: Hex; chainId: number; from: Address }): Promise<TransactionSerialized> {
  const raw = typeof signed === "string" ? signed : (signed as { raw?: unknown } | null)?.raw;
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]+$/.test(raw)) throw new Error(WALLET_CANNOT_SEND);
  const tx = parseTransaction(raw as TransactionSerialized);
  const same = tx.to?.toLowerCase() === want.to.toLowerCase() && (tx.data ?? "0x").toLowerCase() === want.data.toLowerCase() && tx.chainId === want.chainId && (tx.value ?? 0n) === 0n;
  if (!same) throw new Error("The wallet signed something other than the mint. Nothing was sent.");
  const signer = await recoverTransactionAddress({ serializedTransaction: raw as TransactionSerialized });
  if (signer.toLowerCase() !== want.from.toLowerCase()) throw new Error("The wallet signed with another account. Nothing was sent.");
  return raw as TransactionSerialized;
}

/** What to do when the wallet's own LONGYU network does not answer. */
export const walletNodeHelp = (rpcUrl: string): string =>
  `Your wallet can't reach LONGYU. Open your wallet's network settings, edit LONGYU and set its RPC address to ${rpcUrl} (or delete the network and add it again from this page), then press Mint again.`;

/** A short message for the page; the collection's refusals are put in plain words, a rejection in the wallet as on every page. */
export function mintErrorMessage(e: unknown): string {
  let text = "";
  for (let cur = e as { shortMessage?: unknown; message?: unknown; data?: { errorName?: unknown }; cause?: unknown } | undefined, i = 0; cur && typeof cur === "object" && i < 8; cur = cur.cause as typeof cur, i++) {
    text += ` ${String(cur.shortMessage ?? "")} ${String(cur.message ?? "")} ${String(cur.data?.errorName ?? "")}`;
  }
  const short = errorMessage(e);
  if (short === CANCELLED) return short;
  for (const [pattern, message] of REVERTS) if (pattern.test(text)) return message;
  if (sendUnsupported(e)) return WALLET_CANNOT_SEND;
  if (/insufficient funds/i.test(text)) return "Your wallet says the balance doesn't cover the network fee it picked. Set the fee (gas price) in your wallet to the lowest it allows, or bridge a little more BNB, then press Mint again.";
  // The wallet's wrapper hides its node's answer: what it said is shown with it when there is more.
  if (/internal json-rpc error/i.test(text)) {
    const inner = text.replace(/\s+/g, " ").match(/(?:details|reason):\s*([^.]{4,160})/i)?.[1];
    return `Your wallet could not send the mint${inner ? ` (${inner.trim()})` : ""}. Make sure it is on LONGYU, then press Mint again.`;
  }
  return short;
}

/** Whether the collection itself refused the call (a revert), as opposed to the network or the wallet. */
export function refusedOnChain(e: unknown): boolean {
  for (let cur = e as { name?: unknown; cause?: unknown } | undefined, i = 0; cur && typeof cur === "object" && i < 8; cur = cur.cause as typeof cur, i++) {
    if (cur.name === "ContractFunctionRevertedError") return true;
  }
  return false;
}

/** The token a mint made for `wallet`, from the collection's Transfer out of the zero address; null when the receipt has none. */
export function mintedToken(logs: readonly Log[], contract: Address, wallet: Address): bigint | null {
  const own = logs.filter((l) => l.address.toLowerCase() === contract.toLowerCase());
  const events = parseEventLogs({ abi: longyuGenesisAbi, eventName: "Transfer", logs: own as Log[] });
  const mine = events.find((e) => e.args.from === zeroAddress && e.args.to.toLowerCase() === wallet.toLowerCase());
  return mine && mine.args.tokenId > 0n ? mine.args.tokenId : null;
}

/** Where the collection, the tokens and a transaction are shown, or null without an explorer. */
export function genesisLinks(explorerUrl: string | null, contract: Address): { contract: string | null; token: string | null; tx: (hash: Hex) => string | null } {
  return {
    contract: explorerUrl ? `${explorerUrl}/address/${contract}` : null,
    token: explorerUrl ? `${explorerUrl}/token/${contract}` : null,
    tx: (hash) => (explorerUrl ? `${explorerUrl}/tx/${hash}` : null),
  };
}
