/**
 * Live numbers from LONGYU's public RPC: LONG mined so far, Genesis NFTs minted and the latest block.
 * Read-only calls with a short timeout, each kept for a while so a busy chat does not hammer the RPC.
 */
import { CONTRACTS } from "./texts.ts";

/** totalSupply(): the same selector for the ERC-20 and the ERC-721. */
const TOTAL_SUPPLY = "0x18160ddd";
const SUPPLY_MS = 60_000;
const BLOCK_MS = 30_000;

export interface ChainOptions {
  rpcUrl: string;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

export type Chain = ReturnType<typeof createChain>;

export function createChain(options: ChainOptions) {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 5000;
  const values = new Map<string, { value: bigint; until: number }>();
  const running = new Map<string, Promise<bigint>>();

  async function rpc(method: string, params: unknown[]): Promise<bigint> {
    const res = await doFetch(options.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
    const body = (await res.json()) as { result?: unknown };
    if (typeof body.result !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(body.result)) throw new Error(`${method}: no result`);
    return BigInt(body.result);
  }

  /** A value from the cache while fresh; one call at a time otherwise. Failures are not kept. */
  function cached(key: string, ms: number, read: () => Promise<bigint>): Promise<bigint> {
    const hit = values.get(key);
    if (hit && hit.until > now()) return Promise.resolve(hit.value);
    const inFlight = running.get(key);
    if (inFlight) return inFlight;
    const p = read()
      .then((value) => {
        values.set(key, { value, until: now() + ms });
        return value;
      })
      .finally(() => running.delete(key));
    running.set(key, p);
    return p;
  }

  const totalSupply = (address: string) => cached(`supply:${address}`, SUPPLY_MS, () => rpc("eth_call", [{ to: address, data: TOTAL_SUPPLY }, "latest"]));

  return {
    /** LONG's totalSupply in wei: LONG is created only by mining. */
    longMined: () => totalSupply(CONTRACTS.long),
    genesisMinted: () => totalSupply(CONTRACTS.genesis),
    blockNumber: () => cached("block", BLOCK_MS, () => rpc("eth_blockNumber", [])),
  };
}

const group = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** "1,234" */
export const formatCount = (value: bigint) => group(value.toString());

/** A token amount with its decimals: "1,234,567.89", at most two decimals, trailing zeros dropped. */
export function formatToken(value: bigint, decimals = 18): string {
  const unit = 10n ** BigInt(decimals);
  const whole = value / unit;
  const cents = ((value % unit) * 100n) / unit;
  const fraction = cents === 0n ? "" : `.${cents.toString().padStart(2, "0").replace(/0$/, "")}`;
  return `${group(whole.toString())}${fraction}`;
}
