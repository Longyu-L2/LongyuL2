import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { parseTransaction, recoverTransactionAddress, recoverTypedDataAddress, type Hex, type TransactionSerialized } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { createApp, NODE_PASS_TYPES, PASS_TYPES, VOUCHER_TYPES } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { claimMany, DISTRIBUTOR, drip, FAUCET, finalize, mirror, NODE_MIRROR, NODE_SALE, pause, PORTAL, proposeRoot, prove, unpause, veto } from "./fixtures.ts";

const key = (n: string) => `0x${n.repeat(64)}` as Hex;
const TOKEN = "signer-test-token-0123456789abcdef";
const env = {
  SIGNER_TOKEN: TOKEN,
  CHAIN_ID: "668801",
  DISTRIBUTOR_ADDRESS: DISTRIBUTOR,
  FAUCET_ADDRESS: FAUCET,
  PUBLISHER_KEY: key("1"),
  RELAYER_KEY: key("2"),
  FAUCET_SIGNER_KEY: key("3"),
  WATCH_KEY: key("4"),
};
const NOW = 1_800_000_000_000;
const GENESIS = "0x5555555555555555555555555555555555555555";

const servers: Server[] = [];
const logs: Record<string, unknown>[] = [];
let clock = NOW;

async function start(extra: Record<string, string> = {}): Promise<string> {
  const server = createServer(createApp(loadConfig({ ...env, ...extra }), { now: () => clock, log: (entry) => logs.push(entry) }));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

let base: string;
before(async () => {
  base = await start();
});
after(() => {
  for (const server of servers) server.close();
});

const call = (url: string, path: string, body?: unknown, token: string | null = TOKEN, headers: Record<string, string> = {}) =>
  fetch(`${url}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });

const wire = (over: Record<string, unknown> = {}) => ({
  type: "eip1559",
  chainId: 668801,
  to: DISTRIBUTOR,
  data: proposeRoot,
  value: "0",
  nonce: 7,
  gas: "300000",
  maxFeePerGas: "2000000",
  maxPriorityFeePerGas: "1000000",
  ...over,
});

test("health needs no token; everything else does", async () => {
  assert.deepEqual(await (await call(base, "/health", undefined, null)).json(), { ok: true });
  for (const token of [null, "wrong", `${TOKEN}x`, TOKEN.slice(0, -1)]) {
    assert.equal((await call(base, "/v1/accounts", undefined, token)).status, 401);
    assert.equal((await call(base, "/v1/sign/transaction", { role: "publisher", transaction: wire() }, token)).status, 401);
    assert.equal((await call(base, "/v1/sign/voucher", {}, token)).status, 401);
    assert.equal((await call(base, "/nothing", undefined, token)).status, 401);
  }
  assert.equal((await call(base, "/nothing")).status, 404);
  assert.equal((await call(base, "/v1/accounts", {})).status, 404, "accounts is read with GET");
});

test("accounts lists the addresses and what the policy is bound to", async () => {
  const r = await call(base, "/v1/accounts");
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.deepEqual(await r.json(), {
    chainId: 668801,
    distributor: DISTRIBUTOR,
    faucet: FAUCET,
    genesis: null,
    genesisSigner: null,
    publisher: privateKeyToAddress(key("1")),
    relayer: privateKeyToAddress(key("2")),
    faucetSigner: privateKeyToAddress(key("3")),
    watch: privateKeyToAddress(key("4")),
    finisher: null,
    finisherChainId: 56,
    portal: null,
    nodeSale: null,
    nodeSaleChainId: 56,
    nodePassSigner: null,
    nodeMirror: null,
    mirrorMinter: null,
  });
});

test("the watch key signs a veto and a pause, and nothing else", async () => {
  for (const data of [veto, pause]) {
    const r = await call(base, "/v1/sign/transaction", { role: "watch", transaction: wire({ data, gas: "100000" }) });
    assert.equal(r.status, 200);
    const { signedTransaction } = (await r.json()) as { signedTransaction: TransactionSerialized };
    assert.equal(await recoverTransactionAddress({ serializedTransaction: signedTransaction }), privateKeyToAddress(key("4")));
    assert.equal(parseTransaction(signedTransaction).data, data);
  }
  for (const data of [proposeRoot, unpause]) {
    const r = await call(base, "/v1/sign/transaction", { role: "watch", transaction: wire({ data }) });
    assert.deepEqual([r.status, await r.json()], [403, { error: "call_not_allowed" }]);
  }
});

test("the watch has its own caps and no daily allowance to use up", async () => {
  // Far more requests than the publisher's daily fee allowance would take: every one is still signed.
  for (let i = 0; i < 25; i++) {
    const r = await call(base, "/v1/sign/transaction", { role: "watch", transaction: wire({ data: pause, gas: "200000", maxFeePerGas: "100000000", maxPriorityFeePerGas: "1000000", nonce: i }) });
    assert.equal(r.status, 200, `request ${i}`);
  }
  for (const [over, error] of [[{ gas: "200001" }, "gas_out_of_range"], [{ gas: "100000", maxFeePerGas: "100000001" }, "fee_too_high"]] as const) {
    const r = await call(base, "/v1/sign/transaction", { role: "watch", transaction: wire({ data: veto, ...over }) });
    assert.deepEqual([r.status, await r.json()], [403, { error }]);
  }
});

test("the publisher signs a root proposal exactly as asked", async () => {
  const r = await call(base, "/v1/sign/transaction", { role: "publisher", transaction: wire() });
  assert.equal(r.status, 200);
  const { signedTransaction, hash } = (await r.json()) as { signedTransaction: TransactionSerialized; hash: Hex };
  assert.match(hash, /^0x[0-9a-f]{64}$/);
  assert.equal(await recoverTransactionAddress({ serializedTransaction: signedTransaction }), privateKeyToAddress(key("1")));
  const parsed = parseTransaction(signedTransaction);
  assert.equal(parsed.type, "eip1559");
  assert.equal(parsed.chainId, 668801);
  assert.equal(parsed.to?.toLowerCase(), DISTRIBUTOR);
  assert.equal(parsed.data, proposeRoot);
  assert.equal(parsed.value ?? 0n, 0n);
  assert.equal(parsed.nonce, 7);
  assert.equal(parsed.gas, 300_000n);
  assert.equal(parsed.maxFeePerGas, 2_000_000n);
  assert.equal(parsed.maxPriorityFeePerGas, 1_000_000n);
});

test("the relayer signs claims and drips, legacy or not, with its own key", async () => {
  for (const transaction of [wire({ data: claimMany }), wire({ to: FAUCET, data: drip }), wire({ data: claimMany, type: "legacy", gasPrice: "1000000", maxFeePerGas: undefined, maxPriorityFeePerGas: undefined })]) {
    const r = await call(base, "/v1/sign/transaction", { role: "relayer", transaction });
    assert.equal(r.status, 200);
    const { signedTransaction } = (await r.json()) as { signedTransaction: TransactionSerialized };
    assert.equal(await recoverTransactionAddress({ serializedTransaction: signedTransaction }), privateKeyToAddress(key("2")));
    assert.equal(parseTransaction(signedTransaction).chainId, 668801);
  }
});

test("requests outside the policy are refused and logged", async () => {
  const refuse = async (body: unknown, status: number, error: string) => {
    const r = await call(base, "/v1/sign/transaction", body);
    assert.deepEqual([r.status, await r.json()], [status, { error }], JSON.stringify(body).slice(0, 120));
  };
  logs.length = 0;
  await refuse({ role: "publisher", transaction: wire({ data: claimMany }) }, 403, "call_not_allowed");
  await refuse({ role: "relayer", transaction: wire() }, 403, "call_not_allowed");
  await refuse({ role: "publisher", transaction: wire({ to: FAUCET, data: drip }) }, 403, "target_not_allowed");
  await refuse({ role: "publisher", transaction: wire({ value: "1" }) }, 403, "value_not_allowed");
  await refuse({ role: "publisher", transaction: wire({ chainId: 97 }) }, 403, "wrong_chain");
  await refuse({ role: "publisher", transaction: wire({ gas: "5000001" }) }, 403, "gas_out_of_range");
  await refuse({ role: "publisher", transaction: wire({ maxFeePerGas: "1000000001" }) }, 403, "fee_too_high");
  assert.equal(logs.filter((l) => l.event === "refused").length, 7);
  await refuse({ role: "publisher", transaction: wire({ accessList: [] }) }, 400, "invalid_request");
  await refuse({ role: "publisher", transaction: wire({ authorizationList: [] }) }, 400, "invalid_request");
  await refuse({ role: "faucetSigner", transaction: wire() }, 400, "invalid_request");
  await refuse({ role: "publisher", transaction: wire(), extra: 1 }, 400, "invalid_request");
  await refuse({ role: "publisher" }, 400, "invalid_request");
  await refuse([], 400, "invalid_request");
  await refuse("{not json", 400, "invalid_json");
});

test("only JSON of a sane size is read", async () => {
  const text = await call(base, "/v1/sign/transaction", JSON.stringify({ role: "publisher", transaction: wire() }), TOKEN, { "content-type": "text/plain" });
  assert.deepEqual([text.status, await text.json()], [415, { error: "json_required" }]);
  const big = await call(base, "/v1/sign/transaction", { role: "publisher", transaction: wire({ data: `0x${"00".repeat(160_000)}` }) });
  assert.deepEqual([big.status, await big.json()], [413, { error: "body_too_large" }]);
});

test("the faucet signer signs vouchers the contract will accept, within limits", async () => {
  const voucher = { recipient: "0x4444444444444444444444444444444444444444", amount: "1000000000000000", nonce: "12345", deadline: String(NOW / 1000 + 600) };
  const r = await call(base, "/v1/sign/voucher", voucher);
  assert.equal(r.status, 200);
  const { signature } = (await r.json()) as { signature: Hex };
  const signer = await recoverTypedDataAddress({
    domain: { name: "LONGYU Faucet", version: "1", chainId: 668801, verifyingContract: FAUCET },
    types: VOUCHER_TYPES,
    primaryType: "Voucher",
    message: { recipient: voucher.recipient as Hex, amount: 1_000_000_000_000_000n, nonce: 12345n, deadline: BigInt(voucher.deadline) },
    signature,
  });
  assert.equal(signer, privateKeyToAddress(key("3")));

  const refuse = async (body: unknown, status: number, error: string) => {
    const res = await call(base, "/v1/sign/voucher", body);
    assert.deepEqual([res.status, await res.json()], [status, { error }]);
  };
  await refuse({ ...voucher, amount: "1000000000000001" }, 403, "amount_out_of_range");
  await refuse({ ...voucher, deadline: String(NOW / 1000 + 901) }, 403, "deadline_out_of_range");
  await refuse({ ...voucher, deadline: String(NOW / 1000) }, 403, "deadline_out_of_range");
  await refuse({ ...voucher, recipient: `0x${"0".repeat(40)}` }, 403, "recipient_not_allowed");
  await refuse({ ...voucher, verifyingContract: DISTRIBUTOR }, 400, "invalid_request");
  await refuse({ ...voucher, amount: 1 }, 400, "invalid_request");
});

test("the Genesis signer signs one wallet's mint pass for its one collection, within limits", async () => {
  const url = await start({ GENESIS_ADDRESS: GENESIS, GENESIS_SIGNER_KEY: key("6"), GENESIS_MAX_DAILY_PASSES: "2" });
  clock = NOW;
  const pass = { wallet: "0x4444444444444444444444444444444444444444", deadline: String(NOW / 1000 + 600) };
  const r = await call(url, "/v1/sign/pass", pass);
  assert.equal(r.status, 200);
  const { signature } = (await r.json()) as { signature: Hex };
  const signer = await recoverTypedDataAddress({
    domain: { name: "LONGYU Genesis", version: "1", chainId: 668801, verifyingContract: GENESIS },
    types: PASS_TYPES,
    primaryType: "Pass",
    message: { wallet: pass.wallet as Hex, deadline: BigInt(pass.deadline) },
    signature,
  });
  assert.equal(signer, privateKeyToAddress(key("6")));
  const accounts = (await (await call(url, "/v1/accounts")).json()) as Record<string, unknown>;
  assert.deepEqual([accounts.genesis, accounts.genesisSigner], [GENESIS, privateKeyToAddress(key("6"))]);

  const refuse = async (body: unknown, status: number, error: string) => {
    const res = await call(url, "/v1/sign/pass", body);
    assert.deepEqual([res.status, await res.json()], [status, { error }]);
  };
  await refuse({ ...pass, deadline: String(NOW / 1000 + 901) }, 403, "deadline_out_of_range");
  await refuse({ ...pass, deadline: String(NOW / 1000) }, 403, "deadline_out_of_range");
  await refuse({ ...pass, wallet: `0x${"0".repeat(40)}` }, 403, "wallet_not_allowed");
  await refuse({ ...pass, verifyingContract: DISTRIBUTOR }, 400, "invalid_request");
  // Two a day here: the first above and one more.
  assert.equal((await call(url, "/v1/sign/pass", pass)).status, 200);
  await refuse(pass, 429, "daily_limit_reached");
  clock = NOW + 86_400_000;
  assert.equal((await call(url, "/v1/sign/pass", { ...pass, deadline: String(clock / 1000 + 600) })).status, 200);
  clock = NOW;

  // Without its key or its collection it signs nothing, and its key is its own.
  assert.equal((await call(base, "/v1/sign/pass", pass)).status, 503);
  assert.equal((await call(await start({ GENESIS_SIGNER_KEY: key("6") }), "/v1/sign/pass", pass)).status, 503);
  assert.throws(() => loadConfig({ ...env, GENESIS_ADDRESS: GENESIS, GENESIS_SIGNER_KEY: key("3") }), /its own key/);
  assert.throws(() => loadConfig({ ...env, GENESIS_ADDRESS: FAUCET }), /must differ/);
});

test("daily limits: fees per transaction key, and the faucet's total", async () => {
  // Room for two transactions of 300,000 gas at 2,000,000 wei, and two full vouchers.
  const url = await start({ MAX_DAILY_FEE_WEI: "1200000000000", FAUCET_MAX_DAILY_WEI: "2000000000000000" });
  clock = NOW;
  const sign = async (role: string, transaction: unknown) => (await call(url, "/v1/sign/transaction", { role, transaction })).status;
  assert.deepEqual([await sign("publisher", wire()), await sign("publisher", wire({ nonce: 8 })), await sign("publisher", wire({ nonce: 9 }))], [200, 200, 429]);
  // A refused request takes nothing, and each key has its own allowance.
  assert.equal(await sign("publisher", wire({ value: "1" })), 403);
  assert.equal(await sign("relayer", wire({ data: claimMany })), 200);

  const voucher = (nonce: number) => ({ recipient: "0x4444444444444444444444444444444444444444", amount: "1000000000000000", nonce: String(nonce), deadline: String(clock / 1000 + 600) });
  const drips = [];
  for (const n of [1, 2, 3]) drips.push((await call(url, "/v1/sign/voucher", voucher(n))).status);
  assert.deepEqual(drips, [200, 200, 429]);

  clock = NOW + 86_400_000;
  assert.equal(await sign("publisher", wire({ nonce: 9 })), 200);
  assert.equal((await call(url, "/v1/sign/voucher", voucher(4))).status, 200);
  clock = NOW;
});

test("a role without a key, or a policy without an address, signs nothing", async () => {
  const noKeys = await start({ PUBLISHER_KEY: "", FAUCET_SIGNER_KEY: "" });
  assert.equal((await call(noKeys, "/v1/sign/transaction", { role: "publisher", transaction: wire() })).status, 503);
  assert.equal((await call(noKeys, "/v1/sign/transaction", { role: "relayer", transaction: wire({ data: claimMany }) })).status, 200);
  assert.equal((await call(noKeys, "/v1/sign/voucher", { recipient: FAUCET, amount: "1", nonce: "1", deadline: String(NOW / 1000 + 60) })).status, 503);
  const accounts = (await (await call(noKeys, "/v1/accounts")).json()) as Record<string, unknown>;
  assert.deepEqual([accounts.publisher, accounts.faucetSigner], [null, null]);

  const noAddresses = await start({ DISTRIBUTOR_ADDRESS: "", FAUCET_ADDRESS: "" });
  assert.equal((await call(noAddresses, "/v1/sign/transaction", { role: "publisher", transaction: wire() })).status, 503);
  assert.equal((await call(noAddresses, "/v1/sign/voucher", { recipient: DISTRIBUTOR, amount: "1", nonce: "1", deadline: String(NOW / 1000 + 60) })).status, 503);
  assert.equal(((await (await call(noAddresses, "/v1/accounts")).json()) as Record<string, unknown>).distributor, null);
});

test("no key or token is ever logged or returned", () => {
  const text = JSON.stringify(logs);
  assert.ok(logs.some((l) => l.event === "signed_transaction") && logs.some((l) => l.event === "signed_voucher"));
  for (const secret of [key("1"), key("2"), key("3"), TOKEN]) assert.equal(text.includes(secret.replace(/^0x/, "")), false);
});

test("the finisher signs proofs and finalizations for the L1 with its own key and allowance", async () => {
  const url = await start({ FINISHER_KEY: key("5"), PORTAL_ADDRESS: PORTAL, FINISHER_MAX_DAILY_FEE_WEI: "1000000000000000" });
  const accounts = (await (await call(url, "/v1/accounts")).json()) as Record<string, unknown>;
  assert.deepEqual([accounts.finisher, accounts.finisherChainId, accounts.portal], [privateKeyToAddress(key("5")), 56, PORTAL]);
  const l1 = (over: Record<string, unknown> = {}) => wire({ chainId: 56, to: PORTAL, data: prove(), gas: "400000", maxFeePerGas: "1000000000", ...over });
  for (const data of [prove(), finalize()]) {
    const r = await call(url, "/v1/sign/transaction", { role: "finisher", transaction: l1({ data }) });
    assert.equal(r.status, 200);
    const { signedTransaction } = (await r.json()) as { signedTransaction: TransactionSerialized };
    assert.equal(await recoverTransactionAddress({ serializedTransaction: signedTransaction }), privateKeyToAddress(key("5")));
    assert.equal(parseTransaction(signedTransaction).chainId, 56);
  }
  // LONGYU's chain, the distributor, or anything past today's allowance (0.001 BNB, so 0.0008 spent above) is refused.
  for (const [over, status, error] of [
    [{ chainId: 668801 }, 403, "wrong_chain"],
    [{ to: DISTRIBUTOR, data: veto }, 403, "target_not_allowed"],
    [{}, 429, "daily_limit_reached"],
  ] as const) {
    const r = await call(url, "/v1/sign/transaction", { role: "finisher", transaction: l1(over) });
    assert.deepEqual([r.status, await r.json()], [status, { error }]);
  }
  // The other roles keep their own chain: none of them signs for the portal.
  const r = await call(url, "/v1/sign/transaction", { role: "relayer", transaction: l1() });
  assert.equal(r.status, 403);
});

test("the Node pass signer signs the sale's pass for its one sale and chain, within limits", async () => {
  const url = await start({ NODE_SALE_ADDRESS: NODE_SALE, NODE_PASS_SIGNER_KEY: key("7"), NODE_PASS_MAX_DAILY: "3", NODE_PASS_MAX_DAILY_DISCOUNTED: "1" });
  clock = NOW;
  const pass = { wallet: "0x4444444444444444444444444444444444444444", kind: 0, discountBps: 0, quantity: 3, nonce: String(2n ** 200n), deadline: String(NOW / 1000 + 900) };
  const r = await call(url, "/v1/sign/node-pass", pass);
  assert.equal(r.status, 200);
  const { signature } = (await r.json()) as { signature: Hex };
  const message = { wallet: pass.wallet as Hex, kind: 0, discountBps: 0, quantity: 3, nonce: 2n ** 200n, deadline: BigInt(pass.deadline) };
  // BNB Smart Chain and the configured sale, whatever the signer's own CHAIN_ID is.
  const domain = { name: "LONGYU Node Sale", version: "1", chainId: 56, verifyingContract: NODE_SALE } as const;
  assert.equal(await recoverTypedDataAddress({ domain, types: NODE_PASS_TYPES, primaryType: "Pass", message, signature }), privateKeyToAddress(key("7")));
  const accounts = (await (await call(url, "/v1/accounts")).json()) as Record<string, unknown>;
  assert.deepEqual([accounts.nodeSale, accounts.nodeSaleChainId, accounts.nodePassSigner], [NODE_SALE, 56, privateKeyToAddress(key("7"))]);

  const refuse = async (body: unknown, status: number, error: string) => {
    const res = await call(url, "/v1/sign/node-pass", body);
    assert.deepEqual([res.status, await res.json()], [status, { error }], JSON.stringify(body));
  };
  await refuse({ ...pass, deadline: String(NOW / 1000 + 1201) }, 403, "deadline_out_of_range");
  await refuse({ ...pass, quantity: 11 }, 403, "quantity_out_of_range");
  await refuse({ ...pass, kind: 1 }, 403, "quantity_out_of_range");
  await refuse({ ...pass, discountBps: 3000 }, 403, "discount_out_of_range");
  await refuse({ ...pass, quantity: 1, discountBps: 3001 }, 403, "discount_out_of_range");
  await refuse({ ...pass, wallet: `0x${"0".repeat(40)}` }, 403, "wallet_not_allowed");
  await refuse({ ...pass, verifyingContract: DISTRIBUTOR }, 400, "invalid_request");
  await refuse({ ...pass, chainId: 97 }, 400, "invalid_request");
  await refuse({ ...pass, kind: 2 }, 400, "invalid_request");
  // Three a day here, one of them with a discount: the first above, then a discounted one, a second
  // discounted one refused, a free one, and nothing more until the next UTC day.
  assert.equal((await call(url, "/v1/sign/node-pass", { ...pass, quantity: 1, discountBps: 3000 })).status, 200);
  await refuse({ ...pass, quantity: 1, discountBps: 3000 }, 429, "daily_limit_reached");
  assert.equal((await call(url, "/v1/sign/node-pass", { ...pass, kind: 1, quantity: 1 })).status, 200);
  await refuse(pass, 429, "daily_limit_reached");
  clock = NOW + 86_400_000;
  assert.equal((await call(url, "/v1/sign/node-pass", { ...pass, deadline: String(clock / 1000 + 900) })).status, 200);
  clock = NOW;

  // A test chain for the sale, by the signer's own setting.
  const local = await start({ NODE_SALE_ADDRESS: NODE_SALE, NODE_PASS_SIGNER_KEY: key("7"), NODE_SALE_CHAIN_ID: "31337" });
  const signed = (await (await call(local, "/v1/sign/node-pass", pass)).json()) as { signature: Hex };
  assert.equal(
    await recoverTypedDataAddress({ domain: { ...domain, chainId: 31337 }, types: NODE_PASS_TYPES, primaryType: "Pass", message, signature: signed.signature }),
    privateKeyToAddress(key("7")),
  );

  // Without its key or its sale it signs nothing; other keys sign no Node pass, and it signs no Genesis pass.
  assert.equal((await call(base, "/v1/sign/node-pass", pass)).status, 503);
  assert.equal((await call(await start({ NODE_PASS_SIGNER_KEY: key("7") }), "/v1/sign/node-pass", pass)).status, 503);
  assert.equal((await call(await start({ GENESIS_ADDRESS: NODE_SALE, GENESIS_SIGNER_KEY: key("6") }), "/v1/sign/node-pass", pass)).status, 503);
  assert.equal((await call(url, "/v1/sign/pass", { wallet: pass.wallet, deadline: pass.deadline })).status, 503);
});

test("the mirror minter signs mirror transactions on this chain with its own key, within its daily number", async () => {
  const url = await start({ NODE_MIRROR_ADDRESS: NODE_MIRROR, NODE_MIRROR_KEY: key("8"), NODE_MIRROR_MAX_DAILY_TXS: "2" });
  clock = NOW;
  const accounts = (await (await call(url, "/v1/accounts")).json()) as Record<string, unknown>;
  assert.deepEqual([accounts.nodeMirror, accounts.mirrorMinter], [NODE_MIRROR, privateKeyToAddress(key("8"))]);
  const onMirror = (over: Record<string, unknown> = {}) => wire({ to: NODE_MIRROR, data: mirror(), gas: "200000", ...over });
  const r = await call(url, "/v1/sign/transaction", { role: "mirror", transaction: onMirror() });
  assert.equal(r.status, 200);
  const { signedTransaction } = (await r.json()) as { signedTransaction: TransactionSerialized };
  assert.equal(await recoverTransactionAddress({ serializedTransaction: signedTransaction }), privateKeyToAddress(key("8")));
  const parsed = parseTransaction(signedTransaction);
  assert.deepEqual([parsed.chainId, parsed.to?.toLowerCase(), parsed.data], [668801, NODE_MIRROR, mirror()]);

  for (const [over, status, error] of [
    [{ to: DISTRIBUTOR, data: proposeRoot }, 403, "target_not_allowed"],
    [{ data: proposeRoot }, 403, "call_not_allowed"],
    [{ data: mirror(`0x${"0".repeat(40)}`) }, 403, "mirror_not_allowed"],
    [{ chainId: 56 }, 403, "wrong_chain"],
    [{ value: "1" }, 403, "value_not_allowed"],
  ] as const) {
    const res = await call(url, "/v1/sign/transaction", { role: "mirror", transaction: onMirror(over) });
    assert.deepEqual([res.status, await res.json()], [status, { error }], JSON.stringify(over));
  }
  // Two a day: the first above and one more; a refused request took none.
  assert.equal((await call(url, "/v1/sign/transaction", { role: "mirror", transaction: onMirror({ nonce: 8 }) })).status, 200);
  const third = await call(url, "/v1/sign/transaction", { role: "mirror", transaction: onMirror({ nonce: 9 }) });
  assert.deepEqual([third.status, await third.json()], [429, { error: "daily_limit_reached" }]);
  clock = NOW + 86_400_000;
  assert.equal((await call(url, "/v1/sign/transaction", { role: "mirror", transaction: onMirror({ nonce: 9 }) })).status, 200);
  clock = NOW;

  // The other keys cannot mirror, and the mirror key signs nothing else.
  for (const role of ["publisher", "relayer", "watch"]) {
    assert.equal((await call(url, "/v1/sign/transaction", { role, transaction: onMirror() })).status, 403, role);
  }
  assert.equal((await call(url, "/v1/sign/transaction", { role: "mirror", transaction: wire({ data: claimMany }) })).status, 403);
  // Without its key or its contract it signs nothing.
  assert.equal((await call(base, "/v1/sign/transaction", { role: "mirror", transaction: onMirror() })).status, 503);
  assert.equal((await call(await start({ NODE_MIRROR_KEY: key("8") }), "/v1/sign/transaction", { role: "mirror", transaction: onMirror() })).status, 503);
  // No Node key is logged.
  const text = JSON.stringify(logs);
  for (const secret of [key("7"), key("8")]) assert.equal(text.includes(secret.slice(2)), false);
});
