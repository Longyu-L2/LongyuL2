import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, getAddress, keccak256, parseAbi, parseTransaction, recoverTransactionAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { BRIDGE, CHAINS, FEE_TO, fakeNet, memoryStore } from "./chain-fake.ts";
import { bnbText, BRIDGE_MIN_GAS, checkRecipient, feeTotal, L2_BRIDGE, LEGACY_ERC20_ETH, maxAfterFee, MAX_BRIDGE, parseBnb, walletChains, walletTransfers, type WalletChains } from "./wallet-tx.ts";

const wallet = privateKeyToAccount(`0x${"22".repeat(32)}`);
const owner = { id: "u1", wallet: wallet.address };
const TO = getAddress("0x8c0a6e6827ba2bd65d35366ee734cd69f02bf463");
const E18 = 10n ** 18n;
const bridgeAbi = parseAbi(["function depositETH(uint32 _minGasLimit, bytes _extraData) payable"]);
const withdrawAbi = parseAbi(["function withdrawTo(address _l2Token, address _to, uint256 _amount, uint32 _minGasLimit, bytes _extraData) payable"]);
const refused = (code: string) => (e: unknown) => (e as { code?: string }).code === code;

function transfers(net: ReturnType<typeof fakeNet>, chains: WalletChains = CHAINS, store = memoryStore()) {
  return { ...walletTransfers({ wallet: async () => wallet, ...store, fetcher: net.fetcher, now: () => 1_800_000_000_000, chains }), kept: store.kept };
}

test("a recipient is a well-formed address, with a right checksum when it has one, and never the zero address", () => {
  assert.equal(checkRecipient(TO), TO);
  assert.equal(checkRecipient(TO.toLowerCase()), TO, "all lower case has no checksum to check");
  assert.equal(checkRecipient(`  ${TO}\n`), TO, "pasted with spaces");
  const wrongSum = TO.replace("C", "c");
  assert.notEqual(wrongSum, TO);
  for (const bad of [wrongSum, TO.slice(0, 41), `${TO}0`, TO.slice(2), "0xZZ0a6E6827BA2bd65D35366ee734cD69f02bF463", "", "longyu.bnb"]) {
    assert.throws(() => checkRecipient(bad), refused("bad_address"), bad);
  }
  assert.throws(() => checkRecipient("0x0000000000000000000000000000000000000000"), refused("zero_address"));
});

test("amounts are read as typed, and the most that can be sent keeps the fee and a tenth more in hand", () => {
  assert.equal(parseBnb("0.05"), 5n * 10n ** 16n);
  assert.equal(parseBnb("1,5"), 15n * 10n ** 17n);
  assert.equal(parseBnb(".2"), 2n * 10n ** 17n);
  assert.equal(parseBnb("3"), 3n * E18);
  assert.equal(parseBnb("0.000000000000000001"), 1n);
  for (const bad of ["", "0", "0.0", ".", "-1", "1e3", "abc", "0.0000000000000000001", "1.2.3", "1 000"]) assert.equal(parseBnb(bad), null, bad);
  assert.equal(bnbText(15n * 10n ** 17n), "1.5");
  assert.equal(bnbText(3n * E18), "3");
  assert.equal(parseBnb(bnbText(123_456_789_012_345_678n)), 123_456_789_012_345_678n);
  assert.equal(feeTotal(21_000n, 1_000_000n, 40_000_000_000n), 21_000n * 1_000_000n + 60_000_000_000n);
  assert.equal(maxAfterFee(E18, 10n ** 15n), E18 - 11n * 10n ** 14n);
  assert.equal(maxAfterFee(10n ** 15n, 10n ** 15n), 0n);
  assert.equal(maxAfterFee(0n, 1n), 0n);
});

test("this run is the testnet app: no bridge built in", () => {
  assert.equal(walletChains.bridge, null);
  assert.equal(walletChains.bsc.chainId, 97);
  assert.equal(walletChains.longyu.chainId, 668801);
});

test("balances are read on both chains; one that cannot be read is unknown, not zero", async () => {
  const net = fakeNet({ bsc: { balance: 3n * 10n ** 16n }, longyu: { balance: 2n * 10n ** 16n, token: 5n * E18 } });
  const t = transfers(net);
  assert.deepEqual(await t.balances(wallet.address), { bsc: 3n * 10n ** 16n, longyu: 2n * 10n ** 16n });
  assert.equal(await t.tokenBalance("0x00000000000000000000000000000000000071c0", wallet.address), 5n * E18);
  net.state.longyu.down = true;
  assert.deepEqual(await transfers(net).balances(wallet.address), { bsc: 3n * 10n ** 16n, longyu: null });
  // A node on another chain is not read as this one.
  assert.deepEqual(await transfers(fakeNet({ bsc: { chainId: "0x1" } })).balances(wallet.address), { bsc: null, longyu: 10n ** 17n });
});

test("a send on LONGYU: the fee counts the L1 data fee, Max leaves it in hand, and the transaction is the person's own", async () => {
  const net = fakeNet({ longyu: { balance: 10n ** 16n } });
  const t = transfers(net);
  const q = await t.quoteSend(owner, "longyu", TO, null);
  const fee = 25_200n * 1_000_000n + 60_000_000_000n;
  assert.equal(q.fee.total, fee, "21,000 gas and a fifth, at the gas price, and the L1 fee with half again");
  assert.equal(q.max, 10n ** 16n - fee - fee / 10n);
  const hash = await t.sendBnb(owner, "longyu", TO, q.max);
  const tx = net.tx("longyu");
  assert.deepEqual([tx.chainId, tx.to, tx.value, tx.data ?? "0x"], [668800, TO.toLowerCase(), q.max, "0x"]);
  assert.equal(keccak256(net.sent.longyu[0]!), hash);
  assert.equal(await recoverTransactionAddress({ serializedTransaction: net.sent.longyu[0]! as never }), wallet.address);
  assert.equal(net.sent.bsc.length, 0);
  assert.equal((await t.sentSend(owner, "longyu"))?.state, "pending");
  // More than the balance less the fee is refused before anything is signed.
  await assert.rejects(transfers(fakeNet({ longyu: { balance: 10n ** 16n } })).sendBnb(owner, "longyu", TO, 10n ** 16n), refused("insufficient_funds"));
});

test("a send is refused to the zero address, to a bad address and to a contract; a delegated account is a person's", async () => {
  const t = transfers(fakeNet());
  await assert.rejects(t.sendBnb(owner, "bsc", "0x0000000000000000000000000000000000000000", E18 / 100n), refused("zero_address"));
  await assert.rejects(t.sendBnb(owner, "bsc", TO.replace("C", "c"), E18 / 100n), refused("bad_address"));
  await assert.rejects(t.sendBnb(owner, "bsc", TO, 0n), refused("bad_amount"));
  const contract = fakeNet({ bsc: { code: "0x6080604052" } });
  await assert.rejects(transfers(contract).quoteSend(owner, "bsc", TO, E18 / 100n), refused("contract_address"));
  await assert.rejects(transfers(contract).sendBnb(owner, "bsc", TO, E18 / 100n), refused("contract_address"));
  assert.equal(contract.sent.bsc.length, 0);
  const delegated = fakeNet({ bsc: { code: `0xef0100${"ab".repeat(20)}` } });
  assert.ok(await transfers(delegated).sendBnb(owner, "bsc", TO, E18 / 100n));
  await assert.rejects(transfers(fakeNet()).sendBnb({ id: "u1", wallet: "0x000000000000000000000000000000000000bEEF" }, "bsc", TO, 1n), refused("no_wallet_key"));
});

test("a send whose answer was lost is sent again as it was, never as a second send", async () => {
  const net = fakeNet({ bsc: { send: "lost" } });
  const t = transfers(net);
  await assert.rejects(t.sendBnb(owner, "bsc", TO, E18 / 100n), refused("rpc_failed"));
  net.state.bsc.send = "ok";
  const kept = JSON.parse([...t.kept.values()][0]!) as { hash: string };
  assert.equal(await t.sendBnb(owner, "bsc", TO, E18 / 100n), kept.hash);
  assert.equal(net.sent.bsc.length, 1);
  // Waiting in the pool: another send waits for it.
  net.state.bsc.known = true;
  await assert.rejects(t.sendBnb(owner, "bsc", TO, E18 / 50n), refused("tx_pending"));
  assert.equal(net.sent.bsc.length, 1);
});

test("a different send after a lost one takes its nonce, so at most one of them lands", async () => {
  const net = fakeNet({ bsc: { send: "lost" } });
  const t = transfers(net);
  await assert.rejects(t.sendBnb(owner, "bsc", TO, E18 / 100n), refused("rpc_failed"));
  net.state.bsc.send = "ok";
  await t.sendBnb(owner, "bsc", TO, E18 / 50n);
  assert.equal(net.sent.bsc.length, 1);
  assert.deepEqual([net.tx("bsc").value, net.tx("bsc").nonce], [E18 / 50n, 5]);
});

test("moving to LONGYU is the bridge's depositETH on BSC, at the web bridge page's gas limit, up to 1 BNB", async () => {
  const net = fakeNet({ bsc: { balance: 2n * E18 } });
  const t = transfers(net);
  const q = await t.quoteBridge(owner, null);
  assert.equal(q.max, MAX_BRIDGE, "at most 1 BNB at a time");
  const amount = 5n * 10n ** 16n;
  const hash = await t.bridgeToLongyu(owner, amount);
  const tx = net.tx("bsc");
  assert.deepEqual([tx.chainId, tx.to, tx.value], [56, BRIDGE.toLowerCase(), amount]);
  assert.deepEqual(decodeFunctionData({ abi: bridgeAbi, data: tx.data! }), { functionName: "depositETH", args: [BRIDGE_MIN_GAS, "0x"] });
  assert.equal(BRIDGE_MIN_GAS, 200_000);
  assert.equal(keccak256(net.sent.bsc[0]!), hash);
  assert.equal(net.sent.longyu.length, 0);
  assert.deepEqual(await t.sentBridge(owner), { hash, state: "pending", at: 1_800_000_000_000, chain: "bsc" });
  // Waiting: a second move waits for it.
  net.state.bsc.known = true;
  await assert.rejects(t.bridgeToLongyu(owner, amount), refused("tx_pending"));
  await assert.rejects(transfers(fakeNet({ bsc: { balance: 3n * E18 } })).bridgeToLongyu(owner, MAX_BRIDGE + 1n), refused("over_limit"));
  await assert.rejects(transfers(fakeNet({ bsc: { balance: 10n ** 15n } })).bridgeToLongyu(owner, 10n ** 15n), refused("insufficient_funds"));
  await assert.rejects(transfers(fakeNet({ bsc: { chainId: "0x61" } })).bridgeToLongyu(owner, amount), refused("wrong_chain"));
  await assert.rejects(transfers(fakeNet(), { ...CHAINS, bridge: null }).bridgeToLongyu(owner, amount), refused("bridge_unavailable"));
  await assert.rejects(transfers(fakeNet(), { ...CHAINS, bridge: null }).quoteBridge(owner, amount), refused("bridge_unavailable"));
});

test("moving to BNB Smart Chain: the bridge fee to the Safe, then withdrawTo naming it, BNB to the same address", async () => {
  const net = fakeNet({ longyu: { balance: 10n ** 16n } });
  const t = transfers(net);
  const q = await t.quoteWithdraw(owner, null);
  assert.equal(q.service, 10n ** 14n);
  assert.ok(q.max > 0n && q.max < 10n ** 16n - 10n ** 14n, "the fee is kept in hand");
  assert.equal(q.enough, false, "no amount yet");
  const amount = 5n * 10n ** 15n;
  const hash = await t.withdrawToL1(owner, amount);
  assert.equal(net.sent.longyu.length, 2);
  const [feeRaw, withdrawRaw] = net.sent.longyu as [Hex, Hex];
  const fee = parseTransaction(feeRaw);
  assert.deepEqual([fee.to, fee.value, fee.data ?? "0x"], [FEE_TO.toLowerCase(), 10n ** 14n, "0x"]);
  const tx = parseTransaction(withdrawRaw);
  assert.deepEqual([tx.chainId, tx.to, tx.value, tx.nonce], [668800, L2_BRIDGE.toLowerCase(), amount, (fee.nonce ?? 0) + 1]);
  assert.deepEqual(decodeFunctionData({ abi: withdrawAbi, data: tx.data! }), {
    functionName: "withdrawTo",
    args: [LEGACY_ERC20_ETH, wallet.address, amount, BRIDGE_MIN_GAS, keccak256(feeRaw)],
  });
  assert.equal(keccak256(withdrawRaw), hash);
  assert.equal(net.sent.bsc.length, 0);
  assert.equal((await t.sentWithdraw(owner))?.state, "pending");
  // Waiting: a second withdrawal waits for it, and pays nothing.
  net.state.longyu.known = true;
  await assert.rejects(t.withdrawToL1(owner, amount), refused("tx_pending"));
  assert.equal(net.sent.longyu.length, 2);
  await assert.rejects(t.withdrawToL1(owner, 0n), refused("bad_amount"));
  // The amount, the fee and both network fees must all be there before the fee is paid.
  const short = fakeNet({ longyu: { balance: 10n ** 15n + 5n * 10n ** 13n } });
  await assert.rejects(transfers(short).withdrawToL1(owner, 10n ** 15n), refused("insufficient_funds"));
  assert.equal(short.sent.longyu.length, 0);
  // An empty wallet is quoted, not refused.
  assert.equal((await transfers(fakeNet({ longyu: { balance: 0n } })).quoteWithdraw(owner, null)).max, 0n);
});

test("a withdrawal whose answer was lost after its fee was paid reuses that fee, never pays twice", async () => {
  const net = fakeNet({ longyu: { balance: 10n ** 16n } });
  const store = memoryStore();
  const amount = 5n * 10n ** 15n;
  const real = net.fetcher as unknown as (url: string, init: { body: string }) => Promise<unknown>;
  // The fee goes through; the withdrawal's answer is lost on the way, both times it is asked.
  let sends = 0;
  net.fetcher = (async (url: string, init: { body: string }) => {
    if ((JSON.parse(init.body) as { method: string }).method === "eth_sendRawTransaction" && ++sends >= 2) throw new TypeError("Network request failed");
    return real(url, init);
  }) as unknown as typeof fetch;
  await assert.rejects(transfers(net, CHAINS, store).withdrawToL1(owner, amount), refused("rpc_failed"));
  // Tried again: the kept withdrawal is sent as it was, naming the fee already paid.
  net.fetcher = real as unknown as typeof fetch;
  await transfers(net, CHAINS, store).withdrawToL1(owner, amount);
  const fees = net.sent.longyu.filter((raw) => parseTransaction(raw).to === FEE_TO.toLowerCase());
  assert.equal(fees.length, 1);
  assert.equal(net.sent.longyu.length, 2, "the fee, then the withdrawal once it could be sent");
});

test("a fee no node of either chain asks is refused", async () => {
  await assert.rejects(transfers(fakeNet({ bsc: { gasPrice: 50_000_000_000n } })).quoteSend(owner, "bsc", TO, 1n), refused("fee_too_high"));
  await assert.rejects(transfers(fakeNet({ longyu: { l1Fee: 10n ** 16n } })).quoteSend(owner, "longyu", TO, 1n), refused("fee_too_high"));
});

test("a node that is busy or limits its callers is not the chain refusing: the build's other nodes are asked", async () => {
  const { busyNode, chainClient, Refused } = await import("./wallet-tx.ts");
  assert.equal(busyNode(-32005, "limit exceeded"), true);
  assert.equal(busyNode(-32000, "Too many requests, try again later"), true);
  assert.equal(busyNode(-32603, "Internal error"), true);
  assert.equal(busyNode(3, "execution reverted"), false);
  assert.equal(busyNode(-32000, "execution reverted: rate limit"), false, "a revert is the chain's answer, whatever its words");
  assert.equal(busyNode(-32000, "nonce too low"), false);
  assert.equal(busyNode(-32000, "insufficient funds for gas * price + value"), false);

  const chain = { key: "bsc" as const, chainId: 56, rpcUrl: "https://one.example", fallbackRpcUrls: ["https://two.example", "https://three.example"], explorer: "", l1Fee: false };
  const asked: string[] = [];
  const answers: Record<string, () => unknown> = {};
  const fetcher = (async (url: string) => {
    asked.push(url);
    return answers[url]!();
  }) as unknown as typeof fetch;
  const json = (body: unknown, status = 200) => ({ status, json: async () => body });
  const c = chainClient(chain, fetcher);

  // The first limits its callers, the second is down: the third answers.
  answers["https://one.example"] = () => json({ error: { code: -32005, message: "rate limit exceeded" } });
  answers["https://two.example"] = () => { throw new TypeError("Network request failed"); };
  answers["https://three.example"] = () => json({ result: "0x2faf080" });
  assert.equal(await c.call("eth_gasPrice", []), "0x2faf080");
  assert.deepEqual(asked, ["https://one.example", "https://two.example", "https://three.example"]);

  // A status that says busy counts the same, whatever its body.
  asked.length = 0;
  answers["https://one.example"] = () => json({ result: "0x1" }, 429);
  answers["https://two.example"] = () => json({ result: "0x2" });
  assert.equal(await c.call("eth_gasPrice", []), "0x2");

  // The chain's own refusal is final: no other node is asked.
  asked.length = 0;
  answers["https://one.example"] = () => json({ error: { code: 3, message: "execution reverted", data: "0x12345678" } });
  await assert.rejects(c.call("eth_estimateGas", [{}]), (e) => e instanceof Refused && e.data === "0x12345678");
  assert.deepEqual(asked, ["https://one.example"]);

  // No node answers: the network did not respond, after each was asked twice. Nothing is called refused.
  asked.length = 0;
  for (const u of Object.keys(answers)) answers[u] = () => json({ error: { code: -32005, message: "limit exceeded" } });
  await assert.rejects(c.call("eth_gasPrice", []), refused("rpc_failed"));
  assert.equal(asked.length, 6);
});
