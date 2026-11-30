/**
 * Buying a LONGYU Node from the app's wallet on BNB Smart Chain, and claiming a free one. The sale is
 * the build's own (nodeSale in chains.ts), never one the API names: every pass the API signs is checked
 * against it first (checkPass in node-core.ts), and the price is the sale's own quote, read from BSC.
 *
 * USDT is approved for exactly that price and then spent; BNB goes with at most 1% over the price, and
 * the sale sends back what is over. Every call is estimated before it is signed, so a buy the sale would
 * refuse is never sent. Built on the wallet's chain client and kept transactions (wallet-tx.ts): a buy
 * whose answer was lost is sent again as it was, never as a second buy. No native imports, so the unit
 * tests run it; the web app reaches it through load-crypto.ts only.
 */
import { decodeErrorResult, decodeFunctionResult, encodeFunctionData, getAddress, isAddressEqual, parseTransaction, type Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { nodeSale as buildSale, walletChains, type NodeSaleChain, type WalletChain } from "./chains";
import { nodeSaleAbi, usdtAbi } from "./node-abi";
import { APPROVE_GAS, buyGas, checkPass, maxBuyGas, maxWeiFor, type NodePassAnswer } from "./node-core";
import { isWalletOf, PayError, type PayCode, type WalletOwner } from "./wallet-base";
import { chainClient, followKept, quantity as quantityOf, readKept, Refused, refusal, resumeKept, signKeepSend, writeKept, type Fetch, type KeptStore, type SentTx, type TxFields } from "./wallet-tx";

export interface NodeDeps extends KeptStore {
  /** The wallet this device keeps for the account, or null. */
  wallet(owner: WalletOwner): Promise<PrivateKeyAccount | null>;
  fetcher?: Fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** BNB Smart Chain as the build has it, and the build's sale (null: none). */
  bsc?: WalletChain;
  sale?: NodeSaleChain | null;
}

/** The sale's price for the account, and what its wallet holds on BNB Smart Chain. */
export interface NodeQuote {
  /** In USDT units (18 decimals). */
  usdt: bigint;
  bnbWei: bigint;
  usdtBalance: bigint;
  bnbBalance: bigint;
  gasPrice: bigint;
}

export type NodePay = "usdt" | "bnb";
/** Where a buy is: approving USDT, then the buy itself. */
export type NodeStage = "approve" | "buy";

/** The most gas a USDT approval may take; a buy's grows with its quantity (buyGas and maxBuyGas in node-core.ts). */
const MAX_APPROVE_GAS = 200_000n;
/** How often, and how many times, the app looks for its USDT approval on chain before the buy. */
const LOOK_MS = 1500;
const LOOKS = 80;

/** The sale's refusals the app explains, by the sale's own error names (NodeSale.sol). */
const SALE_ERRORS: Record<string, PayCode> = {
  WalletLimit: "node_wallet_full",
  NotEnoughLeft: "node_not_enough_left",
  FreeAlreadyClaimed: "node_free_claimed",
  PassUsed: "node_pass_used",
  BadQuantity: "pass_mismatch",
  DiscountForOneOnly: "pass_mismatch",
  SeasonSoldOut: "node_sold_out",
  SeasonNotOpen: "node_season_closed",
  SeasonOver: "node_season_closed",
  UnknownSeason: "node_season_closed",
  PassExpired: "node_pass_expired",
  FreeClaimsDone: "node_free_done",
  NotYourPass: "pass_mismatch",
  WrongPassKind: "pass_mismatch",
  BadPass: "pass_mismatch",
  DiscountTooHigh: "pass_mismatch",
  BadFeed: "bnb_unavailable",
  BadPrice: "bnb_unavailable",
  StalePrice: "bnb_unavailable",
  PriceAboveMax: "node_price_moved",
  NotEnoughBnb: "node_price_moved",
  EnforcedPause: "node_paused",
};

/**
 * Why the sale refused a call, when its node said: the revert data a node gives with "execution
 * reverted", as a string or inside an object. Null for any other failure, which refusal() words.
 */
export function saleRefusal(e: unknown): PayError | null {
  if (!(e instanceof Refused)) return null;
  const raw = e.data;
  const data = typeof raw === "string" ? raw : typeof raw === "object" && raw !== null && typeof (raw as { data?: unknown }).data === "string" ? (raw as { data: string }).data : null;
  if (!data || !/^0x[0-9a-fA-F]{8,}$/.test(data)) return null;
  try {
    const { errorName } = decodeErrorResult({ abi: nodeSaleAbi, data: data as Hex });
    return Object.prototype.hasOwnProperty.call(SALE_ERRORS, errorName) ? new PayError(SALE_ERRORS[errorName]!) : null;
  } catch {
    return null;
  }
}

/** Whether a signed transaction calls `to`. */
function calls(raw: Hex, to: Hex): boolean {
  try {
    const tx = parseTransaction(raw);
    return Boolean(tx.to) && isAddressEqual(tx.to!, to);
  } catch {
    return false;
  }
}

export function nodeTransfers(deps: NodeDeps) {
  const fetcher: Fetch = deps.fetcher ?? ((input, init) => fetch(input, init));
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const sale = deps.sale === undefined ? buildSale : deps.sale;
  const c = chainClient(deps.bsc ?? walletChains.bsc, fetcher);
  const busy = new Set<string>();
  const buyName = (from: string) => `node.${from.toLowerCase()}`;
  const approveName = (from: string) => `nodeapprove.${from.toLowerCase()}`;

  const fromOf = (owner: WalletOwner): Hex => {
    if (!owner.wallet || !/^0x[0-9a-fA-F]{40}$/.test(owner.wallet)) throw new PayError("no_wallet_key");
    return owner.wallet as Hex;
  };
  /** The build's sale, its addresses checked: one with a wrong checksum is no sale, and nothing is paid to it. */
  const saleOf = (): NodeSaleChain => {
    if (!sale) throw new PayError("node_unavailable");
    try {
      return { sale: getAddress(sale.sale), usdt: getAddress(sale.usdt) };
    } catch {
      throw new PayError("node_unavailable");
    }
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
      throw saleRefusal(e) ?? refusal(e);
    } finally {
      busy.delete(key);
    }
  }

  /** The pass, when it is for this wallet, this kind and quantity and this build's sale on its chain; nothing is sent otherwise. */
  function checked(answer: NodePassAnswer, from: Hex, kind: "buy" | "free", quantity: number, s: NodeSaleChain): NodePassAnswer {
    const ok = checkPass(answer, { wallet: from, sale: s.sale, chainId: c.chain.chainId, kind, quantity, now: Math.floor(now() / 1000) });
    if (!ok) throw new PayError("pass_mismatch");
    return ok;
  }
  // The pass's wallet is the account's (checked above), written as the signer's address.
  const passArg = (a: NodePassAnswer) => ({
    wallet: getAddress(a.pass.wallet),
    kind: a.pass.kind,
    discountBps: a.pass.discountBps,
    quantity: a.pass.quantity,
    nonce: BigInt(a.pass.nonce),
    deadline: BigInt(a.pass.deadline),
  });

  const read = (to: Hex, data: Hex) => c.call<Hex>("eth_call", [{ to, data }, "latest"]);
  /** The sale's price for `quantity` Nodes of a season, less a discount: in USDT, and in BNB (0 while BNB cannot be priced). */
  async function saleQuote(s: NodeSaleChain, seasonId: number, discountBps: number, quantity: number): Promise<{ usdt: bigint; bnbWei: bigint }> {
    const r = await read(s.sale, encodeFunctionData({ abi: nodeSaleAbi, functionName: "quote", args: [BigInt(seasonId), discountBps, quantity] }));
    // No code at the address answers "0x": not a sale this build can pay.
    if (r === "0x") throw new PayError("node_unavailable");
    const [usdt, bnbWei] = decodeFunctionResult({ abi: nodeSaleAbi, functionName: "quote", data: r });
    return { usdt, bnbWei };
  }
  const usdtHeld = async (s: NodeSaleChain, who: Hex) => quantityOf(await read(s.usdt, encodeFunctionData({ abi: usdtAbi, functionName: "balanceOf", args: [who] })));
  const allowance = async (s: NodeSaleChain, who: Hex) => quantityOf(await read(s.usdt, encodeFunctionData({ abi: usdtAbi, functionName: "allowance", args: [who, s.sale] })));

  /** The sale's price for `quantity` Nodes of a season less a discount (bnbWei 0: BNB cannot be priced now), the wallet's USDT and BNB, and the gas price, as BSC has them now. */
  async function quote(owner: WalletOwner, seasonId: number, discountBps: number, quantity = 1): Promise<NodeQuote> {
    const from = fromOf(owner);
    const s = saleOf();
    try {
      await c.ensureChain();
      const [q, usdtBalance, bnbBalance, gasPrice] = await Promise.all([saleQuote(s, seasonId, discountBps, quantity), usdtHeld(s, from), c.balance(from), c.call("eth_gasPrice", []).then(quantityOf)]);
      return { ...q, usdtBalance, bnbBalance, gasPrice };
    } catch (e) {
      throw saleRefusal(e) ?? refusal(e);
    }
  }

  /** Waits for the transaction kept under `name` to land. One that failed, or can no longer land, refuses the buy. */
  async function landed(name: string, from: Hex): Promise<void> {
    for (let look = 0; ; look++) {
      const kept = await readKept(deps, name);
      if (!kept) return;
      const at = await c.standing(kept.hash, kept.raw, from).catch(() => "pending" as const);
      if (at === "success") return;
      if (at === "failed" || at === "replaced") {
        await writeKept(deps, name, null);
        throw new PayError("pay_refused");
      }
      // Still on its way after two minutes: the next try finds it, waits for it, and buys.
      if (look >= LOOKS) throw new PayError("tx_pending");
      await sleep(LOOK_MS);
    }
  }

  /**
   * Lets the sale take exactly `amount` of the wallet's USDT, and waits until BSC has it. An approval
   * still on its way from an earlier try is waited for first, and is enough when it covers the price.
   * `buyGasNeeded` is what the buy after it is counted at, for the BNB both need.
   */
  async function approve(s: NodeSaleChain, account: PrivateKeyAccount, from: Hex, amount: bigint, buyGasNeeded: bigint): Promise<void> {
    const name = approveName(from);
    const earlier = await readKept(deps, name);
    if (earlier) {
      const at = await c.standing(earlier.hash, earlier.raw, from).catch(() => "unknown" as const);
      if (at === "pending") await landed(name, from).catch(() => undefined);
      await writeKept(deps, name, null);
      if ((await allowance(s, from)) >= amount) return;
    }
    const tx: TxFields = { to: s.usdt, value: 0n, data: encodeFunctionData({ abi: usdtAbi, functionName: "approve", args: [s.sale, amount] }) };
    const f = await c.fee(from, tx, APPROVE_GAS, MAX_APPROVE_GAS);
    // The buy pays its own fee after this one: the BNB for both is there before anything is signed.
    if ((await c.balance(from)) < f.total + f.gasPrice * buyGasNeeded) throw new PayError("insufficient_funds");
    await signKeepSend(c, deps, name, account, tx, f, now());
    await landed(name, from);
    await writeKept(deps, name, null);
  }

  /**
   * Buys `quantity` Nodes with the pass the API signed for the account (kind "buy", for that quantity):
   * in USDT, approving exactly the sale's total first when the wallet has not, or in BNB. `onStage`
   * hears where it is. Returns the buy's hash; the Nodes are the account's once BSC has them and
   * LONGYU's API has read them.
   */
  async function buy(owner: WalletOwner, pay: NodePay, quantity: number, answer: NodePassAnswer, onStage?: (stage: NodeStage) => void): Promise<Hex> {
    const from = fromOf(owner);
    return once(buyName(from), async () => {
      const s = saleOf();
      const order = checked(answer, from, "buy", quantity, s);
      const account = await signer(owner);
      await c.ensureChain();
      // A buy whose answer was lost is settled first: the same one is sent again, never a second.
      const again = await resumeKept(c, deps, buyName(from), from, "tx_pending", { same: (raw) => calls(raw, s.sale) });
      if (again) return again;
      const seasonId = BigInt(order.seasonId!);
      const q = await saleQuote(s, order.seasonId!, order.pass.discountBps, order.pass.quantity);
      const gas = buyGas(order.pass.quantity);
      const sig = order.signature as Hex;
      let tx: TxFields;
      if (pay === "usdt") {
        if ((await usdtHeld(s, from)) < q.usdt) throw new PayError("low_usdt");
        if ((await allowance(s, from)) < q.usdt) {
          onStage?.("approve");
          await approve(s, account, from, q.usdt, gas);
        }
        tx = { to: s.sale, value: 0n, data: encodeFunctionData({ abi: nodeSaleAbi, functionName: "buyWithUsdt", args: [seasonId, passArg(order), sig] }) };
      } else {
        // The sale quotes 0 while its price feed cannot be used, and refuses BNB until it can.
        if (q.bnbWei === 0n) throw new PayError("bnb_unavailable");
        const maxWei = maxWeiFor(q.bnbWei);
        tx = { to: s.sale, value: maxWei, data: encodeFunctionData({ abi: nodeSaleAbi, functionName: "buyWithBnb", args: [seasonId, passArg(order), sig, maxWei] }) };
      }
      onStage?.("buy");
      const f = await c.fee(from, tx, gas, maxBuyGas(order.pass.quantity));
      if ((await c.balance(from)) < tx.value + f.total) throw new PayError("insufficient_funds");
      return signKeepSend(c, deps, buyName(from), account, tx, f, now());
    });
  }

  /** Claims the account's free Node with its pass (kind "free"). Only the network fee is paid, in BNB. */
  async function claimFree(owner: WalletOwner, answer: NodePassAnswer): Promise<Hex> {
    const from = fromOf(owner);
    return once(buyName(from), async () => {
      const s = saleOf();
      const order = checked(answer, from, "free", 1, s);
      const account = await signer(owner);
      await c.ensureChain();
      const again = await resumeKept(c, deps, buyName(from), from, "tx_pending", { same: (raw) => calls(raw, s.sale) });
      if (again) return again;
      const tx: TxFields = { to: s.sale, value: 0n, data: encodeFunctionData({ abi: nodeSaleAbi, functionName: "claimFree", args: [passArg(order), order.signature as Hex] }) };
      const f = await c.fee(from, tx, buyGas(1), maxBuyGas(1));
      if ((await c.balance(from)) < f.total) throw new PayError("insufficient_funds");
      return signKeepSend(c, deps, buyName(from), account, tx, f, now());
    });
  }

  /** The buy or claim this device made last, as BSC shows it now. */
  const sent = (owner: WalletOwner): Promise<SentTx | null> => followKept(c, deps, buyName(fromOf(owner)), fromOf(owner), now());

  return { quote, buy, claimFree, sent };
}
