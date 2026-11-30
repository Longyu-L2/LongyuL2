/**
 * The wallet's parts that need no cryptography: whose key a device keeps and under which name, BNB
 * amounts as typed and shown, the fee sums, and why a transaction was not made. The screens and the
 * web app's first load use them without loading viem (load-crypto.ts); wallet-key.ts and
 * wallet-tx.ts build on them and export them too. No native imports, so the unit tests run it.
 */
import type { Hex } from "viem";

// ------------------------------------------------------------------ the key

/** The account a key is kept for: its id names the stored key, its linked wallet says which key belongs. */
export interface WalletOwner {
  id: string;
  wallet: string | null;
}

/** Where a device keeps keys. `set` fails when the value was not kept. */
export interface KeyStore {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  remove(name: string): Promise<void>;
}

/** A typed or stored private key without the space around it; null when it is not one. */
export function readKey(text: string | null | undefined): Hex | null {
  const key = (text ?? "").trim();
  return /^0x[0-9a-fA-F]{64}$/.test(key) ? (key as Hex) : null;
}

/** The storage name of an account's key: two accounts on one device never share one. */
export function walletKeyName(base: string, owner: WalletOwner): string {
  return `${base}.${owner.id.replace(/[^A-Za-z0-9._-]/g, "_")}`;
}

export const isWalletOf = (owner: WalletOwner, address: string): boolean => owner.wallet?.toLowerCase() === address.toLowerCase();

/** A clipboard, as far as taking a copied key out of it again needs one. */
export interface Clipboard {
  getStringAsync(): Promise<string>;
  setStringAsync(text: string): Promise<unknown>;
}

/** Empties the clipboard when it still holds the key, and leaves anything copied since alone. */
export async function clearCopiedKey(clipboard: Clipboard, key: string): Promise<void> {
  try {
    if ((await clipboard.getStringAsync()) === key) await clipboard.setStringAsync("");
  } catch {
    // The clipboard could not be read (a browser may refuse): it is left as it is.
  }
}

// ------------------------------------------------------------ amounts and fees

/** The most a bridge deposit may be from here, whatever is typed. */
export const MAX_BRIDGE = 10n ** 18n;

export type PayCode =
  | "no_wallet_key"
  | "insufficient_funds"
  | "fee_too_high"
  | "pay_refused"
  | "wrong_chain"
  | "rpc_failed"
  | "bad_address"
  | "zero_address"
  | "contract_address"
  | "bad_amount"
  | "over_limit"
  | "bridge_unavailable"
  | "tx_pending"
  // buying a LONGYU Node (node-tx.ts)
  | "low_usdt"
  | "node_unavailable"
  | "pass_mismatch"
  | "bnb_unavailable"
  // the sale's own refusals (node-tx.ts saleRefusal)
  | "node_wallet_full"
  | "node_not_enough_left"
  | "node_free_claimed"
  | "node_pass_used"
  | "node_sold_out"
  | "node_season_closed"
  | "node_pass_expired"
  | "node_free_done"
  | "node_price_moved"
  | "node_paused";

/** Why a transaction was not made. Screens show it through errorKeyOf, as any other coded error. */
export class PayError extends Error {
  readonly status = 0;
  constructor(readonly code: PayCode) {
    super(code);
    this.name = "PayError";
  }
}

/** An amount of BNB as typed ("0.05", "1,5", ".2"), in wei; null when it is not a positive amount with at most 18 decimals. */
export function parseBnb(text: string): bigint | null {
  const v = text.trim().replace(",", ".");
  const m = /^(\d{0,12})(?:\.(\d{0,18}))?$/.exec(v);
  if (!m || (!m[1] && !m[2])) return null;
  const wei = BigInt(m[1] || "0") * 10n ** 18n + BigInt((m[2] ?? "").padEnd(18, "0") || "0");
  return wei > 0n ? wei : null;
}

/** Wei as a plain decimal for an amount field: no grouping, no trailing zeros. */
export function bnbText(wei: bigint): string {
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** The most that can be sent from a balance once the fee is paid, with a tenth more fee in hand for a gas price that moves; never below zero. */
export function maxAfterFee(balance: bigint, fee: bigint): bigint {
  const keep = fee + fee / 10n;
  return balance > keep ? balance - keep : 0n;
}

/** The most a transaction can cost: gas × gas price, and LONGYU's L1 data fee with half again on top. */
export const feeTotal = (gas: bigint, gasPrice: bigint, l1Fee: bigint): bigint => gas * gasPrice + l1Fee + l1Fee / 2n;
