import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, encodeErrorResult, encodeFunctionResult, getAddress, keccak256, parseTransaction, recoverTransactionAddress, toHex, type AbiParameter, type Hex } from "viem";
import { nodeSaleAbi as generatedSaleAbi } from "../../../../packages/abis/src/index.ts";
import { privateKeyToAccount } from "viem/accounts";
import { BSC, memoryStore } from "./chain-fake.ts";
import { nodeSaleAbi, usdtAbi } from "./node-abi.ts";
import { maxWeiFor, type NodePassAnswer } from "./node-core.ts";
import { nodeTransfers, type NodeStage } from "./node-tx.ts";

const wallet = privateKeyToAccount(`0x${"22".repeat(32)}`);
const owner = { id: "u1", wallet: wallet.address };
const SALE: Hex = getAddress("0x5a1e000000000000000000000000000000000de5");
const USDT: Hex = "0x55d398326f99059fF775485246999027B3197955";
const E18 = 10n ** 18n;
const NOW_MS = 1_800_000_000_000;
// 30% off a 15 USDT season, and the same in BNB at 620 USD.
const PRICE = 105n * 10n ** 17n;
const BNB_PRICE = 16_935_483_870_967_741n;
const refused = (code: string) => (e: unknown) => (e as { code?: string }).code === code;

/** BNB Smart Chain as the sale's buyer sees it over JSON-RPC: the sale, USDT, and every transaction sent. */
function fakeBsc(over: { usdt?: bigint; allowance?: bigint; bnb?: bigint; revert?: boolean | unknown; send?: "ok" | "lost"; saleCode?: boolean; bnbPrice?: bigint } = {}) {
  const state = { usdt: over.usdt ?? 50n * E18, allowance: over.allowance ?? 0n, bnb: over.bnb ?? E18 / 10n, revert: over.revert ?? false, send: over.send ?? "ok", saleCode: over.saleCode ?? true, bnbPrice: over.bnbPrice ?? BNB_PRICE };
  const sent: Hex[] = [];
  const landed = new Set<string>();
  let nonce = 0n;
  const fetcher = async (_url: RequestInfo | URL, init?: RequestInit) => {
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
    const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    const fail = (message: string, data?: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: 3, message, data } }));
    switch (method) {
      case "eth_chainId": return ok(toHex(BSC.chainId));
      case "eth_getBalance": return ok(toHex(state.bnb));
      case "eth_gasPrice": return ok(toHex(50_000_000n));
      case "eth_getTransactionCount": return ok(toHex(nonce));
      case "eth_estimateGas": {
        const call = params[0] as { to: string; data: Hex };
        const toSale = call.to.toLowerCase() === SALE.toLowerCase();
        // `revert` true: a bare revert; anything else is the revert data the node hands back with it.
        if (state.revert && toSale) return fail("execution reverted", state.revert === true ? undefined : state.revert);
        // A buy mints and pays out twice; an approval only sets a number.
        return ok(toHex(toSale ? 230_000n : 46_000n));
      }
      case "eth_call": {
        const call = params[0] as { to: string; data: Hex };
        if (call.to.toLowerCase() === SALE.toLowerCase()) {
          if (!state.saleCode) return ok("0x");
          // quote() answers totals for the quantity asked.
          const [, , quantity] = decodeFunctionData({ abi: nodeSaleAbi, data: call.data }).args as readonly [bigint, number, number];
          return ok(encodeFunctionResult({ abi: nodeSaleAbi, functionName: "quote", result: [PRICE * BigInt(quantity), state.bnbPrice * BigInt(quantity)] }));
        }
        const { functionName } = decodeFunctionData({ abi: usdtAbi, data: call.data });
        return ok(encodeFunctionResult({ abi: usdtAbi, functionName: functionName as "balanceOf", result: functionName === "allowance" ? state.allowance : state.usdt }));
      }
      case "eth_sendRawTransaction": {
        const raw = params[0] as Hex;
        if (state.send === "lost") throw new TypeError("network down");
        sent.push(raw);
        nonce++;
        const tx = parseTransaction(raw);
        // An approval takes effect when it lands, which here is at once.
        if (tx.to?.toLowerCase() === USDT.toLowerCase()) state.allowance = (decodeFunctionData({ abi: usdtAbi, data: tx.data! }).args as [Hex, bigint])[1];
        landed.add(keccak256(raw));
        return ok(keccak256(raw));
      }
      case "eth_getTransactionReceipt": return ok(landed.has(params[0] as string) ? { status: "0x1" } : null);
      case "eth_getTransactionByHash": return ok(null);
      default: return fail(`no ${method}`);
    }
  };
  return { state, sent, fetcher, txs: () => sent.map((raw) => parseTransaction(raw)) };
}

function nodes(net: ReturnType<typeof fakeBsc>, sale: { sale: Hex; usdt: Hex } | null = { sale: SALE, usdt: USDT }, store = memoryStore()) {
  return nodeTransfers({ wallet: async () => wallet, ...store, fetcher: net.fetcher as typeof fetch, now: () => NOW_MS, sleep: async () => undefined, bsc: BSC, sale });
}

const pass = (kind: 0 | 1 = 0, over: Partial<NodePassAnswer> = {}, quantity = 1): NodePassAnswer => ({
  pass: { wallet: wallet.address, kind, discountBps: kind === 0 && quantity === 1 ? 3000 : 0, quantity, nonce: "7", deadline: NOW_MS / 1000 + 600 },
  signature: `0x${"ab".repeat(65)}`,
  sale: SALE,
  chainId: BSC.chainId,
  seasonId: kind === 0 ? 1 : null,
  price: null,
  ...over,
});

test("a USDT buy approves exactly the sale's price, then buys with the pass, both from the account's wallet", async () => {
  const net = fakeBsc();
  const stages: NodeStage[] = [];
  const hash = await nodes(net).buy(owner, "usdt", 1, pass(), (s) => stages.push(s));
  assert.deepEqual(stages, ["approve", "buy"]);
  const [approve, buy] = net.txs();
  assert.equal(net.sent.length, 2);
  assert.equal(approve!.to?.toLowerCase(), USDT.toLowerCase());
  assert.deepEqual(decodeFunctionData({ abi: usdtAbi, data: approve!.data! }).args, [SALE, PRICE], "exactly the price, to the sale");
  assert.equal(buy!.to?.toLowerCase(), SALE.toLowerCase());
  assert.equal(buy!.value ?? 0n, 0n);
  const call = decodeFunctionData({ abi: nodeSaleAbi, data: buy!.data! });
  assert.equal(call.functionName, "buyWithUsdt");
  assert.deepEqual(call.args, [1n, { wallet: wallet.address, kind: 0, discountBps: 3000, quantity: 1, nonce: 7n, deadline: BigInt(NOW_MS / 1000 + 600) }, `0x${"ab".repeat(65)}`]);
  assert.equal(hash, keccak256(net.sent[1]!));
  for (const raw of net.sent) assert.equal(await recoverTransactionAddress({ serializedTransaction: raw as never }), wallet.address);
  assert.equal(buy!.chainId, BSC.chainId);
});

test("several Nodes in one buy: USDT approved for exactly the total, BNB capped at the total and 1%, and a pass for another quantity refused", async () => {
  const net = fakeBsc({ usdt: 100n * E18 });
  await nodes(net).buy(owner, "usdt", 3, pass(0, {}, 3));
  const [approve, buy] = net.txs();
  assert.deepEqual(decodeFunctionData({ abi: usdtAbi, data: approve!.data! }).args, [SALE, PRICE * 3n], "exactly the total");
  const call = decodeFunctionData({ abi: nodeSaleAbi, data: buy!.data! });
  assert.equal((call.args as readonly [bigint, { quantity: number; discountBps: number }])[1].quantity, 3);
  assert.equal((call.args as readonly [bigint, { quantity: number; discountBps: number }])[1].discountBps, 0);
  // The buy is counted at more gas than a buy of one.
  assert.ok(buy!.gas! > 230_000n);
  const bnb = fakeBsc();
  await nodes(bnb).buy(owner, "bnb", 3, pass(0, {}, 3));
  assert.equal(bnb.txs()[0]!.value, maxWeiFor(BNB_PRICE * 3n));
  const other = fakeBsc();
  await assert.rejects(nodes(other).buy(owner, "usdt", 2, pass(0, {}, 3)), refused("pass_mismatch"));
  await assert.rejects(nodes(other).buy(owner, "usdt", 3, pass(0, { pass: { ...pass(0, {}, 3).pass, discountBps: 3000 } }, 3)), refused("pass_mismatch"), "a discount is for one Node");
  assert.equal(other.sent.length, 0);
});

test("a USDT buy skips the approval the wallet already gave", async () => {
  const net = fakeBsc({ allowance: PRICE });
  await nodes(net).buy(owner, "usdt", 1, pass());
  assert.equal(net.sent.length, 1);
  assert.equal(decodeFunctionData({ abi: nodeSaleAbi, data: net.txs()[0]!.data! }).functionName, "buyWithUsdt");
});

test("a BNB buy sends the sale's quote and 1% at most, and says so in the call", async () => {
  const net = fakeBsc();
  await nodes(net).buy(owner, "bnb", 1, pass());
  const [tx] = net.txs();
  assert.equal(net.sent.length, 1);
  assert.equal(tx!.value, maxWeiFor(BNB_PRICE));
  const call = decodeFunctionData({ abi: nodeSaleAbi, data: tx!.data! });
  assert.equal(call.functionName, "buyWithBnb");
  assert.equal((call.args as readonly unknown[])[3], maxWeiFor(BNB_PRICE));
});

test("a free claim calls claimFree with its pass and pays only the network fee", async () => {
  const net = fakeBsc();
  await nodes(net).claimFree(owner, pass(1));
  const [tx] = net.txs();
  assert.equal(tx!.value ?? 0n, 0n);
  const call = decodeFunctionData({ abi: nodeSaleAbi, data: tx!.data! });
  assert.equal(call.functionName, "claimFree");
  assert.equal((call.args as readonly [{ kind: number }])[0].kind, 1);
});

test("nothing is signed for a pass that is not this build's, a sale it does not have, or a buy the wallet cannot pay", async () => {
  const cases: [string, Partial<Parameters<typeof fakeBsc>[0]>, (t: ReturnType<typeof nodeTransfers>) => Promise<unknown>, string][] = [
    ["another wallet's pass", {}, (t) => t.buy(owner, "usdt", 1, { ...pass(), pass: { ...pass().pass, wallet: "0x000000000000000000000000000000000000bEEF" } }), "pass_mismatch"],
    ["another sale's pass", {}, (t) => t.buy(owner, "bnb", 1, pass(0, { sale: "0x000000000000000000000000000000000000dEaD" })), "pass_mismatch"],
    ["another chain's pass", {}, (t) => t.buy(owner, "bnb", 1, pass(0, { chainId: 97 })), "pass_mismatch"],
    ["a free pass sent as a buy", {}, (t) => t.buy(owner, "usdt", 1, pass(1)), "pass_mismatch"],
    ["too little USDT", { usdt: PRICE - 1n }, (t) => t.buy(owner, "usdt", 1, pass()), "low_usdt"],
    ["too little BNB", { bnb: BNB_PRICE }, (t) => t.buy(owner, "bnb", 1, pass()), "insufficient_funds"],
    ["a buy the sale refuses", { revert: true, allowance: PRICE }, (t) => t.buy(owner, "usdt", 1, pass()), "pay_refused"],
    ["no sale at the address", { saleCode: false }, (t) => t.buy(owner, "bnb", 1, pass()), "node_unavailable"],
  ];
  for (const [why, over, act, code] of cases) {
    const net = fakeBsc(over);
    await assert.rejects(act(nodes(net)), refused(code), why);
    assert.equal(net.sent.length, 0, why);
  }
  const net = fakeBsc();
  await assert.rejects(nodes(net, null).buy(owner, "bnb", 1, pass()), refused("node_unavailable"));
  await assert.rejects(nodes(net).buy({ id: "u1", wallet: "0x000000000000000000000000000000000000bEEF" }, "bnb", 1, pass()), refused("pass_mismatch"));
  assert.equal(net.sent.length, 0);
});

test("a buy whose answer was lost is sent again as it was, never as a second buy", async () => {
  const net = fakeBsc({ send: "lost" });
  const store = memoryStore();
  const t = nodes(net, { sale: SALE, usdt: USDT }, store);
  await assert.rejects(t.buy(owner, "bnb", 1, pass()), refused("rpc_failed"));
  net.state.send = "ok";
  const kept = JSON.parse([...store.kept.values()][0]!) as { hash: Hex; raw: Hex };
  assert.equal(await t.buy(owner, "bnb", 1, pass()), kept.hash);
  assert.deepEqual(net.sent, [kept.raw]);
  assert.equal((await t.sent(owner))?.state, "success");
});

test("the quote is the sale's own, with the wallet's USDT and BNB on BNB Smart Chain", async () => {
  const q = await nodes(fakeBsc({ usdt: 7n * E18 })).quote(owner, 1, 3000);
  assert.deepEqual(q, { usdt: PRICE, bnbWei: BNB_PRICE, usdtBalance: 7n * E18, bnbBalance: E18 / 10n, gasPrice: 50_000_000n });
  assert.equal((await nodes(fakeBsc()).quote(owner, 1, 0, 4)).usdt, PRICE * 4n, "the total for the quantity");
});

test("the sale's own refusals are said in the app's words, and nothing is signed", async () => {
  const data = (errorName: string, args?: readonly unknown[]) => encodeErrorResult({ abi: nodeSaleAbi, errorName: errorName as "PassUsed", args: args as never });
  const cases: [string, unknown, string][] = [
    ["WalletLimit", data("WalletLimit", [10n, 10]), "node_wallet_full"],
    ["NotEnoughLeft", data("NotEnoughLeft", [1n, 2n]), "node_not_enough_left"],
    ["PassUsed", data("PassUsed"), "node_pass_used"],
    ["DiscountForOneOnly", data("DiscountForOneOnly"), "pass_mismatch"],
    ["SeasonSoldOut", data("SeasonSoldOut", [1n]), "node_sold_out"],
    ["SeasonNotOpen", data("SeasonNotOpen", [1n]), "node_season_closed"],
    ["PassExpired", inner(data("PassExpired")), "node_pass_expired"],
    ["EnforcedPause", data("EnforcedPause"), "node_paused"],
    ["an error the app does not know", "0xdeadbeef", "pay_refused"],
    ["no data at all", true, "pay_refused"],
  ];
  function inner(d: Hex) {
    // Some nodes wrap the revert data in an object.
    return { data: d, message: "execution reverted" };
  }
  for (const [why, revert, code] of cases) {
    const net = fakeBsc({ revert, allowance: PRICE });
    await assert.rejects(nodes(net).buy(owner, "usdt", 1, pass()), refused(code), why);
    assert.equal(net.sent.length, 0, why);
  }
});

test("while the sale cannot price BNB (its quote is 0), a BNB buy is refused before anything is signed, and USDT goes on", async () => {
  const net = fakeBsc({ bnbPrice: 0n });
  assert.equal((await nodes(net).quote(owner, 1, 3000)).bnbWei, 0n);
  await assert.rejects(nodes(net).buy(owner, "bnb", 1, pass()), refused("bnb_unavailable"));
  assert.equal(net.sent.length, 0);
  await nodes(net).buy(owner, "usdt", 1, pass());
  assert.equal(net.sent.length, 2);
});

// The generated ABI follows contracts/src; until the sale there sells quantities, this check waits for it.
const generatedHasQuantities = (generatedSaleAbi as readonly { type: string; name?: string; inputs?: readonly unknown[] }[]).some((g) => g.type === "function" && g.name === "quote" && g.inputs?.length === 3);

test("the app's Node sale items are the generated ABI's: the same calls, answers and refusals", { skip: generatedHasQuantities ? false : "the generated nodeSaleAbi predates quantities (regenerate packages/abis)" }, () => {
  const kind = (p: AbiParameter): string => (p.type.startsWith("tuple") ? `(${((p as { components: AbiParameter[] }).components).map(kind).join(",")})${p.type.slice(5)}` : p.type);
  const sig = (item: { name: string; inputs: readonly AbiParameter[] }) => `${item.name}(${item.inputs.map(kind).join(",")})`;
  for (const item of nodeSaleAbi) {
    const twin = (generatedSaleAbi as readonly { type: string; name?: string; inputs?: readonly AbiParameter[]; outputs?: readonly AbiParameter[]; stateMutability?: string }[])
      .find((g) => g.type === item.type && g.name === item.name);
    // A refusal the sale no longer has is only never decoded; every call must be there.
    if (!twin && item.type === "error") continue;
    assert.ok(twin, `${item.type} ${item.name} is in the generated ABI`);
    assert.equal(sig(twin as never), sig(item), item.name);
    if (item.type === "function") {
      assert.deepEqual(twin!.outputs!.map((o) => [o.name, kind(o)]), item.outputs.map((o) => [o.name, kind(o)]), item.name);
      assert.equal(twin!.stateMutability, item.stateMutability, item.name);
    }
  }
});
