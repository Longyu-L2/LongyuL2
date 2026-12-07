/**
 * The app wallet's own transactions on BNB Smart Chain and on LONGYU: balances, network fees,
 * sending BNB, and moving BNB both ways through the standard bridge. Signed on this device;
 * no native imports, so the unit tests run it. core.ts and core.web.ts hand it the key, which goes
 * no further than viem's signer and is never logged.
 *
 * The chains and the bridge are the build's own, never the API's. LONGYU charges an
 * L1 data fee on top of gas × gas price; it is read from the GasPriceOracle before anything is
 * sent, with a margin, so a balance check never comes up short.
 *
 * A signed transaction is kept until it has landed, failed, or can no longer land (another
 * transaction took its nonce). Sending again sends that same transaction, so a lost answer never
 * leads to a second payment, send or deposit.
 *
 * The web app reaches this file through load-crypto.ts only. The chains are in chains.ts and the
 * parts that need no viem in wallet-base.ts, for the screens; both are exported from here too.
 */
import { encodeFunctionData, getAddress, isAddress, keccak256, numberToHex, parseAbi, parseTransaction, serializeTransaction, type Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { walletChains, type ChainKey, type WalletChain, type WalletChains } from "./chains";
import { feeTotal, isWalletOf, maxAfterFee, MAX_BRIDGE, PayError, type PayCode, type WalletOwner } from "./wallet-base";

export { walletChains, type ChainKey, type WalletChain, type WalletChains } from "./chains";
export { bnbText, feeTotal, maxAfterFee, MAX_BRIDGE, parseBnb, PayError, type PayCode } from "./wallet-base";

const ZERO: Hex = "0x0000000000000000000000000000000000000000";
/** LONGYU's GasPriceOracle predeploy. */
export const GAS_PRICE_ORACLE: Hex = "0x420000000000000000000000000000000000000F";
/** L2StandardBridge predeploy: withdrawTo starts moving BNB back to BSC, finished there on the bridge page. */
export const L2_BRIDGE: Hex = "0x4200000000000000000000000000000000000010";
/** The bridge's name for the native coin (BNB on LONGYU) in withdrawTo. */
export const LEGACY_ERC20_ETH: Hex = "0xDeadDeAddeAddEAddeadDEaDDEAdDeaDDeAD0000";
/** Gas the bridge's message is given on LONGYU: the web bridge page's MIN_GAS_LIMIT. */
export const BRIDGE_MIN_GAS = 200_000;
/** Both chains charge a fraction of a gwei: more than this is a broken or hostile RPC, and nothing is sent. */
const MAX_GAS_PRICE = 10_000_000_000n;
/** An L1 data fee above this (0.001 BNB) is not one LONGYU charges a plain transaction. */
const MAX_L1_FEE = 10n ** 15n;
/** A sent transaction the chain has not seen this long after it was sent was dropped. */
export const DROPPED_MS = 10 * 60_000;

const oracleAbi = parseAbi(["function getL1Fee(bytes _data) view returns (uint256)"]);
const bridgeAbi = parseAbi(["function depositETH(uint32 _minGasLimit, bytes _extraData) payable"]);
// The bridge has no withdrawETH: BNB leaves through withdrawTo with LEGACY_ERC20_ETH, the amount sent as value, as the web bridge page does.
const withdrawAbi = parseAbi(["function withdrawTo(address _l2Token, address _to, uint256 _amount, uint32 _minGasLimit, bytes _extraData) payable"]);
const erc20Abi = parseAbi(["function balanceOf(address) view returns (uint256)"]);

// ------------------------------------------------------------- pure parts

/** The address someone typed or pasted, checked: 0x and 40 hex digits, its checksum right when it has one, never the zero address. */
export function checkRecipient(text: string): Hex {
  const v = text.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(v) || !isAddress(v, { strict: true })) throw new PayError("bad_address");
  if (v.toLowerCase() === ZERO) throw new PayError("zero_address");
  return getAddress(v);
}

// --------------------------------------------------------------------- RPC

export type Fetch = typeof fetch;

/** The node answered with an error: it refused the call (a revert, too little BNB, a bad transaction). */
export class Refused extends Error {
  constructor(message: string, readonly data: unknown) {
    super(message);
  }
}

export const quantity = (v: unknown): bigint => {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw new PayError("rpc_failed");
  return BigInt(v);
};

/** What a refused call means to the person. */
export function refusal(e: unknown): PayError {
  if (e instanceof PayError) return e;
  if (!(e instanceof Refused)) return new PayError("rpc_failed");
  if (/insufficient funds/i.test(e.message)) return new PayError("insufficient_funds");
  return new PayError("pay_refused");
}

/** A transaction as it is signed: legacy (a fixed gas price), on one chain. */
export interface TxFields {
  to: Hex;
  value: bigint;
  data?: Hex;
}

export interface Fee {
  gas: bigint;
  gasPrice: bigint;
  /** LONGYU's L1 data fee as the oracle reads it now; 0 on BSC. */
  l1Fee: bigint;
  /** The most it can cost (feeTotal). */
  total: bigint;
}

export type Standing = "success" | "failed" | "pending" | "unknown" | "replaced";

/**
 * Whether a node's error says the node itself could not serve the call (its limits, its load, its
 * own faults), as public nodes word it, and not that the chain refuses the call.
 */
export function busyNode(code: unknown, message: string): boolean {
  // A revert is the chain's own answer, whatever its words.
  if (code === 3 || /revert/i.test(message)) return false;
  if (code === -32005 || code === -32029 || code === -32097 || code === 429) return true;
  return /rate.?limit|too many|limit exceeded|exceeded.*(limit|quota)|quota|capacity|overload|timed? ?out|unavailable|try again|internal error|header not found|missing trie node|forbidden|not allowed|unauthori[sz]ed|method not (found|supported|available)/i.test(message);
}

/** One chain's node, read and written through JSON-RPC. */
export function chainClient(chain: WalletChain, fetcher: Fetch) {
  const urls = [chain.rpcUrl, ...(chain.fallbackRpcUrls ?? [])];
  /** One address asked once. Null: it did not answer the question (unreachable, busy, limiting), and another may. */
  async function ask<T>(url: string, method: string, params: unknown[]): Promise<{ result: T } | { refused: Refused } | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    let body: { result?: T; error?: { code?: unknown; message?: unknown; data?: unknown } } | null;
    try {
      const res = await fetcher(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: controller.signal,
      });
      if (res.status === 429 || res.status >= 500) return null;
      body = (await res.json()) as typeof body;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
    if (body?.error) {
      const message = String(body.error.message ?? "");
      return busyNode(body.error.code, message) ? null : { refused: new Refused(message, body.error.data) };
    }
    if (!body || body.result === undefined) return null;
    return { result: body.result };
  }

  /**
   * Asks the chain's node, and the build's other nodes of the same chain when it does not answer: a
   * public node that is busy or limits its callers says so with an error, which is not the chain
   * refusing the call. Every address is asked twice before the network counts as not responding.
   */
  async function call<T>(method: string, params: unknown[]): Promise<T> {
    for (let round = 0; round < 2; round++) {
      for (const url of urls) {
        const answer = await ask<T>(url, method, params);
        if (!answer) continue;
        if ("refused" in answer) throw answer.refused;
        return answer.result;
      }
    }
    throw new PayError("rpc_failed");
  }

  let checked = false;
  async function ensureChain(): Promise<void> {
    if (checked) return;
    if (quantity(await call("eth_chainId", [])) !== BigInt(chain.chainId)) throw new PayError("wrong_chain");
    checked = true;
  }

  const balance = (address: string) => call("eth_getBalance", [address, "latest"]).then(quantity);
  const nonce = (address: string, tag: "pending" | "latest") => call("eth_getTransactionCount", [address, tag]).then(quantity);

  /** What sending `tx` from `from` costs. Short of the value, the gas cannot be estimated and `fallbackGas` is counted. */
  async function fee(from: Hex, tx: TxFields, fallbackGas: bigint, maxGas: bigint): Promise<Fee & { nonce: bigint }> {
    const [held, gasPrice, next] = await Promise.all([balance(from), call("eth_gasPrice", []).then(quantity), nonce(from, "pending")]);
    let gas = fallbackGas;
    if (held >= tx.value) {
      try {
        const estimate = quantity(await call("eth_estimateGas", [{ from, to: tx.to, data: tx.data ?? "0x", value: numberToHex(tx.value) }]));
        gas = estimate + estimate / 5n;
      } catch (e) {
        // A node that counts the fee in the estimate says the balance is short: the usual gas is counted.
        if (refusal(e).code !== "insufficient_funds") throw e;
      }
    }
    if (gasPrice === 0n) throw new PayError("rpc_failed");
    if (gas > maxGas || gasPrice > MAX_GAS_PRICE) throw new PayError("fee_too_high");
    let l1Fee = 0n;
    if (chain.l1Fee) {
      // The oracle prices the transaction as it will be sent, less the signature it allows for itself.
      const unsigned = serializeTransaction({ type: "legacy", chainId: chain.chainId, nonce: Number(next), gas, gasPrice, to: tx.to, value: tx.value, data: tx.data });
      const r = await call<Hex>("eth_call", [{ to: GAS_PRICE_ORACLE, data: encodeFunctionData({ abi: oracleAbi, functionName: "getL1Fee", args: [unsigned] }) }, "latest"]);
      // LONGYU always has the oracle: an empty answer is a node that is not LONGYU's, not a free transaction.
      if (r === "0x") throw new PayError("rpc_failed");
      l1Fee = quantity(r);
      if (l1Fee > MAX_L1_FEE) throw new PayError("fee_too_high");
    }
    return { gas, gasPrice, l1Fee, total: feeTotal(gas, gasPrice, l1Fee), nonce: next };
  }

  /**
   * Where a sent transaction stands. "replaced": unknown to the node, and its sender's nonce was
   * taken by another, so it can never land (known only when the sender is given).
   */
  async function standing(hash: Hex, raw: Hex, from: Hex | null): Promise<Standing> {
    const receipt = await call<{ status?: string } | null>("eth_getTransactionReceipt", [hash]);
    if (receipt) return receipt.status === "0x1" ? "success" : "failed";
    if (await call<unknown>("eth_getTransactionByHash", [hash])) return "pending";
    if (!from) return "unknown";
    const used = await nonce(from, "latest");
    if (used <= BigInt(parseTransaction(raw).nonce ?? 0)) return "unknown";
    // Its nonce is taken. Asked once more, in case it was this one that just landed.
    const late = await call<{ status?: string } | null>("eth_getTransactionReceipt", [hash]);
    return late ? (late.status === "0x1" ? "success" : "failed") : "replaced";
  }

  /** Sends a signed transaction. Resolves when the node took it, or holds it already. */
  async function broadcast(raw: Hex): Promise<void> {
    try {
      await call("eth_sendRawTransaction", [raw]);
    } catch (e) {
      if (e instanceof Refused && /already known|known transaction/i.test(e.message)) return;
      throw e;
    }
  }

  return { chain, call, ensureChain, balance, fee, standing, broadcast };
}

export type ChainClient = ReturnType<typeof chainClient>;

// ------------------------------------------------------- kept transactions

/**
 * A transaction as it was signed, kept until it is settled. Sending it again is safe: it is the
 * same transaction, with the same nonce, so it lands once at most. Not a secret: it goes on chain.
 */
export interface Kept {
  hash: Hex;
  raw: Hex;
  at: number;
  /** The node took it. False while that is not known (the request failed on the way). */
  sent: boolean;
}

export interface KeptStore {
  remember(name: string, value: string | null): Promise<void>;
  recall(name: string): Promise<string | null>;
}

const WORD = /^0x[0-9a-fA-F]{64}$/;

export async function readKept(store: KeptStore, name: string): Promise<Kept | null> {
  try {
    const v = JSON.parse((await store.recall(name)) ?? "null") as Partial<Kept> | null;
    return v && typeof v.hash === "string" && WORD.test(v.hash) && typeof v.raw === "string" && /^0x[0-9a-fA-F]+$/.test(v.raw) && typeof v.at === "number"
      ? { hash: v.hash as Hex, raw: v.raw as Hex, at: v.at, sent: v.sent === true }
      : null;
  } catch {
    return null;
  }
}
export const writeKept = (store: KeptStore, name: string, k: Kept | null) => store.remember(name, k ? JSON.stringify(k) : null);

/** A transaction this device sent, and how far it has got on chain. */
export interface SentTx {
  hash: Hex;
  state: "pending" | "success" | "failed";
  /** When it was sent (ms, device clock). */
  at: number;
  chain: ChainKey;
}

/**
 * Signs `tx` with the fee quoted for it, keeps it, then sends it. Kept before it is sent: if the
 * answer is lost on the way, the next try sends this same one again.
 */
export async function signKeepSend(client: ChainClient, store: KeptStore, name: string, account: PrivateKeyAccount, tx: TxFields, f: Fee & { nonce: bigint }, now: number): Promise<Hex> {
  const raw = await account.signTransaction({
    type: "legacy",
    chainId: client.chain.chainId,
    nonce: Number(f.nonce),
    to: tx.to,
    value: tx.value,
    data: tx.data,
    gas: f.gas,
    gasPrice: f.gasPrice,
  });
  const signed: Kept = { hash: keccak256(raw), raw, at: now, sent: false };
  await writeKept(store, name, signed);
  try {
    await client.broadcast(raw);
  } catch (e) {
    if (e instanceof Refused) await writeKept(store, name, null);
    throw refusal(e);
  }
  await writeKept(store, name, { ...signed, sent: true });
  return signed.hash;
}

/**
 * Settles the transaction kept under `name` before a new one is made: one that waits in the pool
 * stops the new one (`busy`); one the node does not know is sent again and its hash returned when
 * it is the one asked for (`same`); otherwise it is forgotten: the new one takes the next nonce the
 * node gives, which is its nonce, so at most one of the two can land. Null: a new one may be made.
 */
export async function resumeKept(client: ChainClient, store: KeptStore, name: string, from: Hex, busy: PayCode, opts: { same?: (raw: Hex) => boolean } = {}): Promise<Hex | null> {
  const kept = await readKept(store, name);
  if (!kept) return null;
  const at = await client.standing(kept.hash, kept.raw, from).catch((e) => {
    throw refusal(e);
  });
  if (at === "pending") throw new PayError(busy);
  if (at === "unknown" && (!opts.same || opts.same(kept.raw))) {
    try {
      await client.broadcast(kept.raw);
      await writeKept(store, name, { ...kept, sent: true });
      return kept.hash;
    } catch (e) {
      if (!(e instanceof Refused)) throw refusal(e);
      // Refused: it can no longer be sent as it is. A new one is made.
    }
  }
  await writeKept(store, name, null);
  return null;
}

/**
 * The transaction kept under `name`, as the chain shows it now, or null. One that failed is
 * reported once as failed and then forgotten; one that can no longer land is forgotten.
 */
export async function followKept(client: ChainClient, store: KeptStore, name: string, from: Hex | null, now: number): Promise<SentTx | null> {
  const kept = await readKept(store, name);
  if (!kept) return null;
  const chain = client.chain.key;
  let at: Standing;
  try {
    at = await client.standing(kept.hash, kept.raw, from);
  } catch {
    // The chain cannot be read now: a transaction the node took is still on its way.
    return kept.sent ? { hash: kept.hash, state: "pending", at: kept.at, chain } : null;
  }
  if (at === "failed") {
    await writeKept(store, name, null);
    return { hash: kept.hash, state: "failed", at: kept.at, chain };
  }
  if (at === "success") return { hash: kept.hash, state: "success", at: kept.at, chain };
  if (at === "replaced") {
    await writeKept(store, name, null);
    return null;
  }
  if (at === "pending" || (kept.sent && now - kept.at < DROPPED_MS)) return { hash: kept.hash, state: "pending", at: kept.at, chain };
  // Never seen on chain: trying again sends this same transaction.
  return null;
}

// ----------------------------------------------------- sending and bridging

/** What the wallet needs from a device: its key, and a little storage. */
export interface WalletDeps extends KeptStore {
  /** The wallet this device keeps for the account, or null. */
  wallet(owner: WalletOwner): Promise<PrivateKeyAccount | null>;
  fetcher?: Fetch;
  now?: () => number;
  chains?: WalletChains;
}

export interface SendQuote {
  chain: ChainKey;
  balance: bigint;
  fee: Fee;
  /** The most that can be sent now: the balance less the fee. */
  max: bigint;
  /** The balance covers the amount and the fee. */
  enough: boolean;
  /** What LONGYU charges on top of the network fee (a withdrawal's bridge fee); counted in max and enough. */
  service?: bigint;
}

/** Whether a signed transaction goes to `to` with `value`. */
function sameTx(raw: Hex, to: Hex, value: bigint): boolean {
  try {
    const tx = parseTransaction(raw);
    return tx.to?.toLowerCase() === to.toLowerCase() && tx.value === value;
  } catch {
    return false;
  }
}

/** The gas a plain transfer takes; an account with code takes more, and is estimated. */
const TRANSFER_GAS = 21_000n;
/** depositETH through the messenger and the portal takes about 120,000. */
const BRIDGE_GAS = 200_000n;
/** withdrawTo on L2StandardBridge takes about 143,000. */
const WITHDRAW_GAS = 200_000n;
/** BNB to a Safe runs its fallback, a little more than a plain transfer. */
const FEE_GAS = 60_000n;
/** A withdrawal's extraData when it names no fee, and the size one that does is priced at. */
const NO_FEE: Hex = "0x";
const FEE_SIZED: Hex = `0x${"00".repeat(32)}`;

export function walletTransfers(deps: WalletDeps) {
  const fetcher: Fetch = deps.fetcher ?? ((input, init) => fetch(input, init));
  const now = deps.now ?? Date.now;
  const chains = deps.chains ?? walletChains;
  const clients = { bsc: chainClient(chains.bsc, fetcher), longyu: chainClient(chains.longyu, fetcher) };
  const busy = new Set<string>();
  const sendName = (chain: ChainKey, from: string) => `send.${chain}.${from.toLowerCase()}`;
  const bridgeName = (from: string) => `bridge.${from.toLowerCase()}`;
  const withdrawName = (from: string) => `withdraw.${from.toLowerCase()}`;
  const withdrawFeeName = (from: string) => `withdrawfee.${from.toLowerCase()}`;

  const fromOf = (owner: WalletOwner): Hex => {
    if (!owner.wallet || !/^0x[0-9a-fA-F]{40}$/.test(owner.wallet)) throw new PayError("no_wallet_key");
    return owner.wallet as Hex;
  };
  async function signer(owner: WalletOwner): Promise<PrivateKeyAccount> {
    const account = await deps.wallet(owner);
    if (!account || !isWalletOf(owner, account.address)) throw new PayError("no_wallet_key");
    return account;
  }
  async function once<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if (busy.has(key)) throw new PayError("tx_pending");
    busy.add(key);
    try {
      return await fn();
    } catch (e) {
      throw refusal(e);
    } finally {
      busy.delete(key);
    }
  }

  /** BNB the address holds on each chain, in wei; null for a chain that could not be read. */
  async function balances(address: string): Promise<Record<ChainKey, bigint | null>> {
    const read = async (c: ChainClient) => {
      try {
        await c.ensureChain();
        return await c.balance(address);
      } catch {
        return null;
      }
    };
    const [bsc, longyu] = await Promise.all([read(clients.bsc), read(clients.longyu)]);
    return { bsc, longyu };
  }

  /** A token's balance on LONGYU (the mined LONG), in its smallest unit; null when it could not be read. */
  async function tokenBalance(token: string, address: string): Promise<bigint | null> {
    if (!/^0x[0-9a-fA-F]{40}$/.test(token) || !/^0x[0-9a-fA-F]{40}$/.test(address)) return null;
    try {
      const c = clients.longyu;
      await c.ensureChain();
      const r = await c.call<Hex>("eth_call", [{ to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [address as Hex] }) }, "latest"]);
      return quantity(r);
    } catch {
      return null;
    }
  }

  /** A recipient that is a contract is refused: BNB sent to one may be lost. An account delegated under EIP-7702 is a person's. */
  async function checkNotContract(c: ChainClient, to: Hex): Promise<void> {
    const code = await c.call<Hex>("eth_getCode", [to, "latest"]);
    if (typeof code === "string" && code !== "0x" && !/^0xef0100[0-9a-fA-F]{40}$/.test(code)) throw new PayError("contract_address");
  }

  /** What sending `amount` (or as much as possible) to `to` on `chain` costs, and the most that can go. */
  async function quoteSend(owner: WalletOwner, chain: ChainKey, to: string, amount: bigint | null): Promise<SendQuote> {
    const from = fromOf(owner);
    const recipient = checkRecipient(to);
    const c = clients[chain];
    try {
      await c.ensureChain();
      await checkNotContract(c, recipient);
      const balance = await c.balance(from);
      const fee = await c.fee(from, { to: recipient, value: amount ?? 0n }, TRANSFER_GAS, 300_000n);
      return { chain, balance, fee, max: maxAfterFee(balance, fee.total), enough: amount !== null && amount > 0n && balance >= amount + fee.total };
    } catch (e) {
      throw refusal(e);
    }
  }

  /** Sends `amount` of BNB to `to` on `chain` from the account's wallet, and returns its hash. */
  async function sendBnb(owner: WalletOwner, chain: ChainKey, to: string, amount: bigint): Promise<Hex> {
    const from = fromOf(owner);
    return once(sendName(chain, from), async () => {
      const recipient = checkRecipient(to);
      if (amount <= 0n) throw new PayError("bad_amount");
      const account = await signer(owner);
      const c = clients[chain];
      await c.ensureChain();
      await checkNotContract(c, recipient);
      // A send whose answer was lost is settled first: the same one is sent again, never a second.
      const again = await resumeKept(c, deps, sendName(chain, from), from, "tx_pending", { same: (raw) => sameTx(raw, recipient, amount) });
      if (again) return again;
      const tx = { to: recipient, value: amount };
      const f = await c.fee(from, tx, TRANSFER_GAS, 300_000n);
      if ((await c.balance(from)) < amount + f.total) throw new PayError("insufficient_funds");
      return signKeepSend(c, deps, sendName(chain, from), account, tx, f, now());
    });
  }

  const bridgeTx = (bridge: Hex, amount: bigint): TxFields => ({
    to: bridge,
    value: amount,
    data: encodeFunctionData({ abi: bridgeAbi, functionName: "depositETH", args: [BRIDGE_MIN_GAS, "0x"] }),
  });

  /** What moving `amount` (or as much as possible) of BNB from BSC to LONGYU costs, and the most that can go. */
  async function quoteBridge(owner: WalletOwner, amount: bigint | null): Promise<SendQuote> {
    const from = fromOf(owner);
    if (!chains.bridge) throw new PayError("bridge_unavailable");
    const c = clients.bsc;
    try {
      await c.ensureChain();
      const balance = await c.balance(from);
      const fee = await c.fee(from, bridgeTx(chains.bridge, amount ?? 0n), BRIDGE_GAS, 600_000n);
      const max = maxAfterFee(balance, fee.total);
      return { chain: "bsc", balance, fee, max: max > MAX_BRIDGE ? MAX_BRIDGE : max, enough: amount !== null && amount > 0n && amount <= MAX_BRIDGE && balance >= amount + fee.total };
    } catch (e) {
      throw refusal(e);
    }
  }

  /**
   * Moves `amount` of BNB from the wallet on BSC to the same address on LONGYU: the standard
   * bridge's depositETH, as the web bridge page's gas limit. It arrives on LONGYU in a few minutes.
   */
  async function bridgeToLongyu(owner: WalletOwner, amount: bigint): Promise<Hex> {
    const from = fromOf(owner);
    return once(bridgeName(from), async () => {
      const bridge = chains.bridge;
      if (!bridge) throw new PayError("bridge_unavailable");
      if (amount <= 0n) throw new PayError("bad_amount");
      if (amount > MAX_BRIDGE) throw new PayError("over_limit");
      const account = await signer(owner);
      const c = clients.bsc;
      await c.ensureChain();
      const again = await resumeKept(c, deps, bridgeName(from), from, "tx_pending", { same: (raw) => sameTx(raw, bridge, amount) });
      if (again) return again;
      const tx = bridgeTx(bridge, amount);
      const f = await c.fee(from, tx, BRIDGE_GAS, 600_000n);
      if ((await c.balance(from)) < amount + f.total) throw new PayError("insufficient_funds");
      return signKeepSend(c, deps, bridgeName(from), account, tx, f, now());
    });
  }

  const withdrawTx = (to: Hex, amount: bigint, extraData: Hex = NO_FEE): TxFields => ({
    to: L2_BRIDGE,
    value: amount,
    data: encodeFunctionData({ abi: withdrawAbi, functionName: "withdrawTo", args: [LEGACY_ERC20_ETH, to, amount, BRIDGE_MIN_GAS, extraData] }),
  });

  /** What withdrawing `amount` (or as much as possible) from LONGYU to BSC costs, and the most that can go. */
  async function quoteWithdraw(owner: WalletOwner, amount: bigint | null): Promise<SendQuote> {
    const from = fromOf(owner);
    const c = clients.longyu;
    try {
      await c.ensureChain();
      const balance = await c.balance(from);
      // Without an amount the fee is priced on one wei, which takes the same path as any amount.
      const charge = chains.withdrawFee;
      const w = await c.fee(from, withdrawTx(from, amount ?? (balance > 0n ? 1n : 0n), charge ? FEE_SIZED : NO_FEE), WITHDRAW_GAS, 400_000n);
      const paying = charge ? await c.fee(from, { to: charge.to, value: charge.amount }, FEE_GAS, 200_000n) : null;
      const service = charge?.amount ?? 0n;
      const fee: Fee = { ...w, total: w.total + (paying?.total ?? 0n) };
      const max = maxAfterFee(balance > service ? balance - service : 0n, fee.total);
      return { chain: "longyu", balance, fee, max, enough: amount !== null && amount > 0n && balance >= amount + fee.total + service, ...(charge ? { service } : null) };
    } catch (e) {
      throw refusal(e);
    }
  }

  /**
   * Starts moving `amount` of BNB from LONGYU to the same address on BSC: the standard bridge's
   * withdrawTo. It is proven and finalized on BSC from the bridge page once LONGYU's output covering
   * it is proposed and the finalization period has passed (about two hours on mainnet).
   */
  async function withdrawToL1(owner: WalletOwner, amount: bigint): Promise<Hex> {
    const from = fromOf(owner);
    return once(withdrawName(from), async () => {
      if (amount <= 0n) throw new PayError("bad_amount");
      const account = await signer(owner);
      const c = clients.longyu;
      await c.ensureChain();
      // A withdrawal whose answer was lost is sent again as it was, with the fee it already names.
      const again = await resumeKept(c, deps, withdrawName(from), from, "tx_pending", { same: (raw) => sameTx(raw, L2_BRIDGE, amount) });
      if (again) return again;
      const extra = chains.withdrawFee ? await payWithdrawFee(c, account, from, chains.withdrawFee, amount) : NO_FEE;
      const tx = withdrawTx(from, amount, extra);
      const f = await c.fee(from, tx, WITHDRAW_GAS, 400_000n);
      if ((await c.balance(from)) < amount + f.total) throw new PayError("insufficient_funds");
      const hash = await signKeepSend(c, deps, withdrawName(from), account, tx, f, now());
      // The fee is spent: the next withdrawal pays its own.
      await writeKept(deps, withdrawFeeName(from), null);
      return hash;
    });
  }

  /**
   * The fee a withdrawal names: one paid before that no withdrawal has used yet (landed, on its way,
   * or sent again as it was), or a new one. The balance must cover the fee, the amount and both
   * network fees before anything is paid.
   */
  async function payWithdrawFee(c: ChainClient, account: PrivateKeyAccount, from: Hex, charge: { to: Hex; amount: bigint }, amount: bigint): Promise<Hex> {
    const kept = await readKept(deps, withdrawFeeName(from));
    if (kept) {
      const at = await c.standing(kept.hash, kept.raw, from);
      if (at === "success" || at === "pending") return kept.hash;
      if (at === "unknown") {
        try {
          await c.broadcast(kept.raw);
          return kept.hash;
        } catch (e) {
          if (!(e instanceof Refused)) throw refusal(e);
        }
      }
      await writeKept(deps, withdrawFeeName(from), null);
    }
    const tx = { to: charge.to, value: charge.amount };
    const f = await c.fee(from, tx, FEE_GAS, 200_000n);
    const w = await c.fee(from, withdrawTx(from, amount, FEE_SIZED), WITHDRAW_GAS, 400_000n);
    if ((await c.balance(from)) < amount + charge.amount + f.total + w.total) throw new PayError("insufficient_funds");
    return signKeepSend(c, deps, withdrawFeeName(from), account, tx, f, now());
  }

  /** The send or the move this device made last from the wallet, as the chain shows it now. */
  const sentSend = (owner: WalletOwner, chain: ChainKey) => followKept(clients[chain], deps, sendName(chain, fromOf(owner)), fromOf(owner), now());
  const sentBridge = (owner: WalletOwner) => followKept(clients.bsc, deps, bridgeName(fromOf(owner)), fromOf(owner), now());
  const sentWithdraw = (owner: WalletOwner) => followKept(clients.longyu, deps, withdrawName(fromOf(owner)), fromOf(owner), now());

  return { balances, tokenBalance, quoteSend, sendBnb, quoteBridge, bridgeToLongyu, sentSend, sentBridge, quoteWithdraw, withdrawToL1, sentWithdraw };
}
