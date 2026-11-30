/**
 * This server's own node: op-geth (blocks, state and proofs) and op-node (how far it has derived the
 * chain from BSC). Nothing here talks to anything outside the server.
 */
import type { Address, Hex } from "viem";

/** Which of the two programs a problem is with, so the log can say which one to look at. */
export type Program = "op-geth" | "op-node";

export class RpcError extends Error {
  override name = "RpcError";
  constructor(
    readonly program: Program,
    readonly method: string,
    message: string,
    /** True when the program did not answer at all (not started yet, or stopped). */
    readonly unreachable: boolean,
  ) {
    super(message);
  }
}

export type SyncStatus = { l1Head: number; safeL2: number; unsafeL2: number };
export type Block = { number: number; hash: Hex; stateRoot: Hex; timestamp: number };
export type AccountProof = { accountProof: Hex[]; balance: Hex; nonce: Hex; codeHash: Hex; storageHash: Hex };

export type LocalNode = {
  chainId(): Promise<number>;
  syncStatus(): Promise<SyncStatus>;
  blockNumber(): Promise<number>;
  block(number: number): Promise<Block>;
  proof(address: Address, block: number): Promise<AccountProof>;
};

const HEX = /^0x[0-9a-fA-F]+$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const quantity = (v: unknown, what: string): number => {
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return v;
  if (typeof v === "string" && HEX.test(v) && v.length <= 18) return Number(BigInt(v));
  throw new Error(`${what} is not a block number`);
};

async function call<T>(program: Program, url: string, method: string, params: unknown[], timeoutMs: number, fetchFn: typeof fetch): Promise<T> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    throw new RpcError(program, method, timedOut ? `${program} did not answer ${method} within ${timeoutMs / 1000} seconds` : `cannot reach ${program} at ${url}`, !timedOut);
  }
  let body: { result?: T; error?: { message?: string } };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    throw new RpcError(program, method, `${program} gave an answer to ${method} that is not JSON (HTTP ${res.status})`, false);
  }
  if (body.error || body.result === undefined || body.result === null) {
    throw new RpcError(program, method, `${program} refused ${method}: ${String(body.error?.message ?? `HTTP ${res.status}, no result`).slice(0, 200)}`, false);
  }
  return body.result;
}

export function localNode(urls: { geth: string; opNode: string }, fetchFn: typeof fetch = fetch): LocalNode {
  const geth = <T>(method: string, params: unknown[], timeoutMs = 15_000) => call<T>("op-geth", urls.geth, method, params, timeoutMs, fetchFn);
  const opNode = <T>(method: string, params: unknown[]) => call<T>("op-node", urls.opNode, method, params, 15_000, fetchFn);
  return {
    async chainId() {
      return quantity(await geth<unknown>("eth_chainId", []), "eth_chainId");
    },
    async syncStatus() {
      const s = await opNode<{ head_l1?: { number?: unknown }; safe_l2?: { number?: unknown }; unsafe_l2?: { number?: unknown } }>("optimism_syncStatus", []);
      return {
        l1Head: quantity(s.head_l1?.number, "head_l1"),
        safeL2: quantity(s.safe_l2?.number, "safe_l2"),
        unsafeL2: quantity(s.unsafe_l2?.number, "unsafe_l2"),
      };
    },
    async blockNumber() {
      return quantity(await geth<unknown>("eth_blockNumber", []), "eth_blockNumber");
    },
    async block(number) {
      const b = await geth<{ number?: unknown; hash?: unknown; stateRoot?: unknown; timestamp?: unknown }>("eth_getBlockByNumber", [`0x${number.toString(16)}`, false]);
      if (typeof b.hash !== "string" || !HASH.test(b.hash) || typeof b.stateRoot !== "string" || !HASH.test(b.stateRoot)) {
        throw new RpcError("op-geth", "eth_getBlockByNumber", `op-geth gave block ${number} without a hash or state root`, false);
      }
      const got = quantity(b.number, "block number");
      if (got !== number) throw new RpcError("op-geth", "eth_getBlockByNumber", `op-geth gave block ${got} when asked for ${number}`, false);
      return { number: got, hash: b.hash as Hex, stateRoot: b.stateRoot as Hex, timestamp: quantity(b.timestamp, "block time") };
    },
    async proof(address, block) {
      // A proof walks the state from disk; a busy node can take a few seconds.
      const p = await geth<Partial<AccountProof>>("eth_getProof", [address, [], `0x${block.toString(16)}`], 30_000);
      if (!Array.isArray(p.accountProof) || p.accountProof.some((n) => typeof n !== "string")) {
        throw new RpcError("op-geth", "eth_getProof", "op-geth gave a proof without its account nodes", false);
      }
      return {
        accountProof: p.accountProof,
        balance: (p.balance ?? "0x0") as Hex,
        nonce: (p.nonce ?? "0x0") as Hex,
        codeHash: (p.codeHash ?? "0x") as Hex,
        storageHash: (p.storageHash ?? "0x") as Hex,
      };
    },
  };
}
