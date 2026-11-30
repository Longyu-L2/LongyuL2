/**
 * For the unit tests only (wallet-tx.test.ts): BNB Smart Chain and LONGYU as the wallet sees them
 * over JSON-RPC, with what each call returns and every transaction sent.
 */
import { decodeFunctionData, encodeFunctionResult, keccak256, parseAbi, parseTransaction, toHex, type Hex } from "viem";
import { GAS_PRICE_ORACLE, type ChainKey, type WalletChain, type WalletChains } from "./wallet-tx";

export const BRIDGE: Hex = "0xA44A484bfDBfB97951A172fC798389Dd37599a5a";
export const BSC: WalletChain = { key: "bsc", chainId: 56, rpcUrl: "https://bsc.example", explorer: "https://bscscan.com", l1Fee: false };
export const LONGYU: WalletChain = { key: "longyu", chainId: 668800, rpcUrl: "https://longyu.example", explorer: "https://explorer.longyu.network", l1Fee: true };
export const FEE_TO = "0x8C0a6E6827BA2bd65D35366ee734cD69f02bF463";
export const CHAINS: WalletChains = { bsc: BSC, longyu: LONGYU, bridge: BRIDGE, bridgePage: "https://bridge.longyu.network", withdrawFee: { to: FEE_TO, amount: 10n ** 14n } };

const abi = parseAbi([
  "function getL1Fee(bytes _data) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
]);

export interface ChainState {
  chainId: string;
  balance: bigint;
  gasPrice: bigint;
  /** "lost": the request fails on the way; "refused": the node answers with an error. */
  send: "ok" | "lost" | "refused";
  receipt: { status: string } | null;
  /** The node holds the transaction asked for. */
  known: boolean;
  latestNonce: bigint;
  pendingNonce: bigint;
  /** What the GasPriceOracle charges. */
  l1Fee: bigint;
  /** Code at every address eth_getCode is asked for. */
  code: Hex;
  token: bigint;
  /** Every request fails, as an unreachable node does. */
  down: boolean;
}

/** Both chains, each from `over` and its own overrides. */
export function fakeNet(over: Partial<Record<ChainKey, Partial<ChainState>>> = {}) {
  const base = (id: string): ChainState => ({
    chainId: id, balance: 10n ** 17n, gasPrice: 50_000_000n, send: "ok", receipt: null, known: false,
    latestNonce: 5n, pendingNonce: 5n, l1Fee: 0n, code: "0x", token: 0n, down: false,
  });
  const state: Record<ChainKey, ChainState> = {
    bsc: { ...base("0x38"), ...over.bsc },
    longyu: { ...base("0xa3480"), gasPrice: 1_000_000n, l1Fee: 40_000_000_000n, ...over.longyu },
  };
  const sent: Record<ChainKey, Hex[]> = { bsc: [], longyu: [] };
  const calls: Record<ChainKey, string[]> = { bsc: [], longyu: [] };
  /** The unsigned transactions the oracle was asked to price. */
  const priced: Hex[] = [];
  const fetcher = (async (url: string, init: { body: string }) => {
    const chain: ChainKey = url === BSC.rpcUrl ? "bsc" : url === LONGYU.rpcUrl ? "longyu" : (() => { throw new Error(`unexpected RPC ${url}`); })();
    const s = state[chain];
    const { method, params } = JSON.parse(init.body) as { method: string; params: unknown[] };
    calls[chain].push(method === "eth_getTransactionCount" ? `${method}:${String(params[1])}` : method);
    if (s.down) throw new TypeError("Network request failed");
    const ok = (result: unknown) => ({ json: async () => ({ jsonrpc: "2.0", id: 1, result }) });
    const no = (message: string) => ({ json: async () => ({ jsonrpc: "2.0", id: 1, error: { code: -32000, message } }) });
    switch (method) {
      case "eth_chainId": return ok(s.chainId);
      case "eth_getBalance": return ok(toHex(s.balance));
      case "eth_gasPrice": return ok(toHex(s.gasPrice));
      case "eth_getCode": return ok(s.code);
      case "eth_call": {
        const call = params[0] as { to: string; data: Hex };
        const f = decodeFunctionData({ abi, data: call.data });
        if (f.functionName === "getL1Fee") {
          if (chain !== "longyu" || call.to.toLowerCase() !== GAS_PRICE_ORACLE.toLowerCase()) throw new Error("the L1 fee is LONGYU's oracle's");
          priced.push(f.args[0] as Hex);
          return ok(encodeFunctionResult({ abi, functionName: "getL1Fee", result: s.l1Fee }));
        }
        return ok(encodeFunctionResult({ abi, functionName: "balanceOf", result: s.token }));
      }
      // A plain transfer takes 21,000; a contract call, 70,000 here.
      case "eth_estimateGas": return ok(toHex(((params[0] as { data?: string }).data ?? "0x") === "0x" ? 21_000n : 70_000n));
      case "eth_getTransactionCount": return ok(toHex(params[1] === "latest" ? s.latestNonce : s.pendingNonce));
      case "eth_sendRawTransaction":
        if (s.send === "lost") throw new TypeError("Network request failed");
        if (s.send === "refused") return no("insufficient funds for gas * price + value");
        sent[chain].push(params[0] as Hex);
        // As a node does: the next transaction from the sender takes the next nonce.
        s.pendingNonce += 1n;
        return ok(keccak256(params[0] as Hex));
      case "eth_getTransactionReceipt": return ok(s.receipt);
      case "eth_getTransactionByHash": return ok(s.known ? { hash: params[0] } : null);
    }
    throw new Error(`unexpected ${method}`);
  }) as unknown as typeof fetch;
  return { state, sent, calls, priced, fetcher, tx: (chain: ChainKey, i = 0) => parseTransaction(sent[chain][i]!) };
}

/** A key-value store, as a device keeps one. */
export function memoryStore() {
  const kept = new Map<string, string>();
  return {
    kept,
    remember: async (name: string, value: string | null) => void (value === null ? kept.delete(name) : kept.set(name, value)),
    recall: async (name: string) => kept.get(name) ?? null,
  };
}
