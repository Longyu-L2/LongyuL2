/**
 * The gas tracker's numbers, from what the explorer has indexed and what the node suggests.
 *
 * On LONGYU a fee has two parts: the gas the transaction uses times its gas price (the execution
 * fee), and the L1 data fee, which pays for posting the transaction to BNB Smart Chain. Both are
 * tiny while blocks are far from full. Every figure here is measured from recent transactions.
 */
import type { FeeRow, GasAction } from "./queries.ts";
import { GAS_ACTIONS } from "./queries.ts";

export const TRANSFER_GAS = 21_000n;

export interface Tier {
  name: "Economy" | "Standard" | "Priority";
  /** Gas price in wei. */
  gasPrice: bigint;
  /** What a plain BNB transfer costs at this price, the L1 data fee included, in wei. */
  transferFee: bigint;
}

export interface GasTracker {
  /** Seconds since 1970. */
  at: number;
  block: bigint | null;
  baseFee: bigint | null;
  /** The node's own suggestion (eth_gasPrice), in wei. */
  suggested: bigint | null;
  tiers: Tier[];
  /** A typical transfer's fee in its two parts, in wei. */
  anatomy: { execution: bigint; l1: bigint };
  /** How many plain transfers 1 BNB pays for at the standard price. */
  transfersPerBnb: bigint | null;
  /** How many recent transactions the tiers were read from. */
  sample: number;
}

const ONE_BNB = 10n ** 18n;
const big = (v: string | null | undefined) => (v && /^\d+$/.test(v) ? BigInt(v) : null);

/** The value at quantile `p` (0 to 1) of sorted values, or null for none. */
export function quantile(sorted: bigint[], p: number): bigint | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1) + 0.5)))]!;
}

const sortBig = (v: bigint[]) => [...v].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

export function gasTracker(o: { at: number; block: bigint | null; baseFee: bigint | null; suggested: bigint | null; recent: FeeRow[] }): GasTracker {
  const prices = sortBig(o.recent.map((r) => big(r.gas_price)).filter((v): v is bigint => v !== null && v > 0n));
  // A plain transfer's L1 data fee: the median of the recent ones, or of every recent transaction when there were none.
  const l1Of = (rows: FeeRow[]) => sortBig(rows.map((r) => big(r.l1_fee)).filter((v): v is bigint => v !== null));
  const plain = l1Of(o.recent.filter((r) => r.method_id === null && r.contract_address === null));
  const l1 = quantile(plain.length ? plain : l1Of(o.recent), 0.5) ?? 0n;
  // Nobody pays less than the node asks: its suggestion is the floor of the standard and priority prices.
  const floor = o.suggested ?? 0n;
  const economy = quantile(prices, 0.1) ?? floor;
  const standard = [quantile(prices, 0.5) ?? 0n, floor, economy].reduce((a, b) => (a > b ? a : b));
  const priority = [quantile(prices, 0.9) ?? 0n, standard].reduce((a, b) => (a > b ? a : b));
  const tier = (name: Tier["name"], gasPrice: bigint): Tier => ({ name, gasPrice, transferFee: TRANSFER_GAS * gasPrice + l1 });
  const tiers = [tier("Economy", economy), tier("Standard", standard), tier("Priority", priority)];
  const fee = tiers[1]!.transferFee;
  return {
    at: o.at,
    block: o.block,
    baseFee: o.baseFee,
    suggested: o.suggested,
    tiers,
    anatomy: { execution: TRANSFER_GAS * standard, l1 },
    transfersPerBnb: fee > 0n ? ONE_BNB / fee : null,
    sample: o.recent.length,
  };
}

/** The tracker in Etherscan's gas oracle shape (prices in gwei, as decimal strings). */
export function gasOracle(g: GasTracker, usedRatio: number | null) {
  const gwei = (wei: bigint) => {
    const whole = wei / 1_000_000_000n;
    const frac = (wei % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : whole.toString();
  };
  return {
    LastBlock: g.block === null ? "" : g.block.toString(),
    SafeGasPrice: gwei(g.tiers[0]!.gasPrice),
    ProposeGasPrice: gwei(g.tiers[1]!.gasPrice),
    FastGasPrice: gwei(g.tiers[2]!.gasPrice),
    suggestBaseFee: gwei(g.baseFee ?? 0n),
    gasUsedRatio: usedRatio === null ? "" : usedRatio.toFixed(6),
  };
}

/** The labels of the priced actions, in the order the page shows them. */
export const ACTION_ORDER = Object.keys(GAS_ACTIONS) as GasAction[];
