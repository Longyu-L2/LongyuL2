import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { checkNodePass, checkTransaction, checkVoucher, DailyBudget, NodePassSchema, PolicyError, TransactionSchema } from "../src/policy.ts";
import {
  claimMany, DISTRIBUTOR, drip, FAUCET, finalize, finisherLimits, limits, mirror, NODE_MIRROR, NODE_SALE, nodeLimits, OTHER, pause, PORTAL, proposeRoot, prove, tx, unpause, veto,
} from "./fixtures.ts";

const refused = (fn: () => unknown, code: string, status = 403) =>
  assert.throws(fn, (e) => e instanceof PolicyError && e.code === code && e.status === status, `expected ${code}`);

test("the publisher may only propose a root on the distributor", () => {
  assert.deepEqual(checkTransaction("publisher", tx(), limits), { call: "proposeRoot", maxFee: 600_000_000_000n });
  refused(() => checkTransaction("publisher", tx({ data: claimMany }), limits), "call_not_allowed");
  refused(() => checkTransaction("publisher", tx({ data: pause }), limits), "call_not_allowed");
  refused(() => checkTransaction("publisher", tx({ data: "0x" }), limits), "call_not_allowed");
  refused(() => checkTransaction("publisher", tx({ to: FAUCET, data: drip }), limits), "target_not_allowed");
  refused(() => checkTransaction("publisher", tx({ to: OTHER }), limits), "target_not_allowed");
});

test("the relayer may only relay claims and faucet drips", () => {
  assert.equal(checkTransaction("relayer", tx({ data: claimMany }), limits).call, "claimMany");
  assert.equal(checkTransaction("relayer", tx({ to: FAUCET, data: drip }), limits).call, "drip");
  refused(() => checkTransaction("relayer", tx(), limits), "call_not_allowed");
  refused(() => checkTransaction("relayer", tx({ to: FAUCET, data: claimMany }), limits), "call_not_allowed");
  refused(() => checkTransaction("relayer", tx({ to: DISTRIBUTOR, data: drip }), limits), "call_not_allowed");
  refused(() => checkTransaction("relayer", tx({ to: OTHER, data: claimMany }), limits), "target_not_allowed");
  // Without a faucet, its address is not a target.
  refused(() => checkTransaction("relayer", tx({ to: FAUCET, data: drip }), { ...limits, faucet: undefined }), "target_not_allowed");
});

test("the watch may only veto a waiting root and pause the distributor", () => {
  assert.equal(checkTransaction("watch", tx({ data: veto }), limits).call, "vetoPendingRoot");
  assert.equal(checkTransaction("watch", tx({ data: pause }), limits).call, "pause");
  for (const data of [proposeRoot, claimMany, unpause, "0x", `${pause}00`, `${veto}${"00".repeat(32)}`]) {
    refused(() => checkTransaction("watch", tx({ data: data as `0x${string}` }), limits), "call_not_allowed");
  }
  refused(() => checkTransaction("watch", tx({ to: FAUCET, data: pause }), limits), "target_not_allowed");
  refused(() => checkTransaction("watch", tx({ to: OTHER, data: veto }), limits), "target_not_allowed");
  refused(() => checkTransaction("watch", tx({ data: veto, value: 1n }), limits), "value_not_allowed");
  // The other keys cannot stop roots or claims.
  refused(() => checkTransaction("publisher", tx({ data: veto }), limits), "call_not_allowed");
  refused(() => checkTransaction("relayer", tx({ data: pause }), limits), "call_not_allowed");
});

test("the address check ignores letter case", () => {
  const upper = `0x${DISTRIBUTOR.slice(2).toUpperCase()}`;
  assert.equal(checkTransaction("publisher", tx({ to: upper }), { ...limits, distributor: "0x1111111111111111111111111111111111111111" }).call, "proposeRoot");
});

test("call data with anything after the call is refused", () => {
  refused(() => checkTransaction("publisher", tx({ data: `${proposeRoot}00` }), limits), "call_not_allowed");
  refused(() => checkTransaction("publisher", tx({ data: `${proposeRoot}${"00".repeat(32)}` }), limits), "call_not_allowed");
  refused(() => checkTransaction("publisher", tx({ data: proposeRoot.slice(0, -64) }), limits), "call_not_allowed");
});

test("value, chain, gas, fee and size limits", () => {
  refused(() => checkTransaction("publisher", tx({ value: 1n }), limits), "value_not_allowed");
  refused(() => checkTransaction("publisher", tx({ chainId: 97 }), limits), "wrong_chain");
  refused(() => checkTransaction("publisher", tx({ gas: 0n }), limits), "gas_out_of_range");
  refused(() => checkTransaction("publisher", tx({ gas: 5_000_001n }), limits), "gas_out_of_range");
  refused(() => checkTransaction("publisher", tx({ maxFeePerGas: 1_000_000_001n }), limits), "fee_too_high");
  refused(() => checkTransaction("publisher", tx({ maxPriorityFeePerGas: 2_000_001n }), limits), "fee_fields_invalid", 400);
  refused(() => checkTransaction("publisher", tx({ gasPrice: 1n }), limits), "fee_fields_invalid", 400);
  refused(() => checkTransaction("publisher", tx({ maxFeePerGas: undefined }), limits), "fee_fields_invalid", 400);
  refused(() => checkTransaction("publisher", tx(), { ...limits, maxDataBytes: 100 }), "data_too_large");
  refused(() => checkTransaction("publisher", tx(), { ...limits, distributor: undefined }), "not_configured", 503);
});

test("a legacy transaction is priced by its gas price", () => {
  const legacy = tx({ type: "legacy", gasPrice: 1_000_000n, maxFeePerGas: undefined, maxPriorityFeePerGas: undefined });
  assert.equal(checkTransaction("publisher", legacy, limits).maxFee, 300_000_000_000n);
  refused(() => checkTransaction("publisher", { ...legacy, gasPrice: 1_000_000_001n }, limits), "fee_too_high");
  refused(() => checkTransaction("publisher", { ...legacy, gasPrice: undefined }, limits), "fee_fields_invalid", 400);
  refused(() => checkTransaction("publisher", { ...legacy, maxFeePerGas: 1n }, limits), "fee_fields_invalid", 400);
});

test("the request schema refuses fields it does not know", () => {
  const wire = { type: "eip1559", chainId: 668801, to: DISTRIBUTOR, data: proposeRoot, value: "0", nonce: 1, gas: "21000", maxFeePerGas: "1", maxPriorityFeePerGas: "1" };
  assert.equal(TransactionSchema.safeParse(wire).success, true);
  for (const extra of [{ accessList: [] }, { authorizationList: [] }, { blobVersionedHashes: [] }, { from: OTHER }, { type: "eip7702" }, { type: "eip4844" }, { type: "eip2930" }]) {
    assert.equal(TransactionSchema.safeParse({ ...wire, ...extra }).success, false, JSON.stringify(extra));
  }
  for (const bad of [{ value: "0x0" }, { value: "-1" }, { value: "01" }, { gas: 21000 }, { nonce: -1 }, { nonce: 1.5 }, { to: "0x1234" }, { data: "0x123" }, { chainId: "668801" }]) {
    assert.equal(TransactionSchema.safeParse({ ...wire, ...bad }).success, false, JSON.stringify(bad));
  }
  const { to: _to, ...noTarget } = wire;
  assert.equal(TransactionSchema.safeParse(noTarget).success, false, "a contract creation has no target");
});

test("voucher limits", () => {
  const v = { recipient: OTHER, amount: 1_000_000_000_000_000n, nonce: 9n, deadline: 1_600n };
  checkVoucher(v, limits, 1_000n);
  checkVoucher({ ...v, deadline: 1_900n }, limits, 1_000n);
  refused(() => checkVoucher({ ...v, deadline: 1_901n }, limits, 1_000n), "deadline_out_of_range");
  refused(() => checkVoucher({ ...v, deadline: 1_000n }, limits, 1_000n), "deadline_out_of_range");
  refused(() => checkVoucher({ ...v, amount: 1_000_000_000_000_001n }, limits, 1_000n), "amount_out_of_range");
  refused(() => checkVoucher({ ...v, amount: 0n }, limits, 1_000n), "amount_out_of_range");
  refused(() => checkVoucher({ ...v, recipient: `0x${"0".repeat(40)}` }, limits, 1_000n), "recipient_not_allowed");
  refused(() => checkVoucher(v, { ...limits, faucet: undefined }, 1_000n), "not_configured", 503);
});

test("the daily allowance refuses what does not fit and starts again each UTC day", () => {
  const budget = new DailyBudget(10n);
  const day = 86_400_000;
  budget.spend(6n, 5 * day);
  refused(() => budget.spend(5n, 5 * day + 1), "daily_limit_reached", 429);
  budget.spend(4n, 5 * day + 2);
  refused(() => budget.spend(1n, 6 * day - 1), "daily_limit_reached", 429);
  budget.spend(10n, 6 * day);
});

test("configuration refuses shared keys, a key used as the token and a short token", () => {
  const key = (n: string) => `0x${n.repeat(64)}`;
  const env = { SIGNER_TOKEN: "t".repeat(32), CHAIN_ID: "668801", PUBLISHER_KEY: key("1"), RELAYER_KEY: key("2"), FAUCET_SIGNER_KEY: key("3") };
  const config = loadConfig(env);
  assert.equal(config.HOST, "::");
  assert.equal(config.MAX_FEE_PER_GAS_WEI, 1_000_000_000n);
  assert.equal(config.DISTRIBUTOR_ADDRESS, undefined);
  assert.throws(() => loadConfig({ ...env, RELAYER_KEY: key("1") }), /its own key/);
  assert.throws(() => loadConfig({ ...env, WATCH_KEY: key("2") }), /its own key/);
  assert.throws(() => loadConfig({ ...env, SIGNER_TOKEN: key("3") }), /must not be a signing key/);
  assert.throws(() => loadConfig({ ...env, SIGNER_TOKEN: "3".repeat(64) }), /must not be a signing key/);
  assert.throws(() => loadConfig({ ...env, SIGNER_TOKEN: "short" }));
  assert.throws(() => loadConfig({ ...env, PUBLISHER_KEY: "0x1234" }));
  assert.throws(() => loadConfig({ ...env, DISTRIBUTOR_ADDRESS: DISTRIBUTOR, FAUCET_ADDRESS: DISTRIBUTOR }), /must differ/);
  // A blank value is "not set".
  assert.equal(loadConfig({ ...env, FAUCET_SIGNER_KEY: " " }).FAUCET_SIGNER_KEY, undefined);
});

test("the finisher may only prove and finalize standard-bridge withdrawals on the portal, on its own chain", () => {
  const onL1 = (over: Parameters<typeof tx>[0] = {}) => tx({ chainId: 56, to: PORTAL, data: prove(), gas: 400_000n, ...over });
  assert.deepEqual(checkTransaction("finisher", onL1(), finisherLimits), { call: "proveWithdrawalTransaction", maxFee: 800_000_000_000n });
  assert.equal(checkTransaction("finisher", onL1({ data: finalize() }), finisherLimits).call, "finalizeWithdrawalTransaction");
  // A withdrawal not sent by LONGYU's messenger (a bare message-passer withdrawal) is not finished.
  refused(() => checkTransaction("finisher", onL1({ data: prove(OTHER) }), finisherLimits), "withdrawal_not_allowed");
  refused(() => checkTransaction("finisher", onL1({ data: finalize(OTHER) }), finisherLimits), "withdrawal_not_allowed");
  for (const data of [pause, proposeRoot, "0x", `${finalize()}00`]) {
    refused(() => checkTransaction("finisher", onL1({ data: data as `0x${string}` }), finisherLimits), "call_not_allowed");
  }
  refused(() => checkTransaction("finisher", onL1({ to: OTHER }), finisherLimits), "target_not_allowed");
  refused(() => checkTransaction("finisher", onL1({ to: DISTRIBUTOR, data: veto }), finisherLimits), "target_not_allowed");
  refused(() => checkTransaction("finisher", onL1({ value: 1n }), finisherLimits), "value_not_allowed");
  refused(() => checkTransaction("finisher", onL1({ chainId: 668801 }), finisherLimits), "wrong_chain");
  refused(() => checkTransaction("finisher", onL1({ gas: 1_000_001n }), finisherLimits), "gas_out_of_range");
  refused(() => checkTransaction("finisher", onL1(), { ...finisherLimits, portal: undefined }), "not_configured", 503);
  // The other keys cannot touch the portal.
  refused(() => checkTransaction("relayer", tx({ to: PORTAL, data: prove() }), limits), "target_not_allowed");
  refused(() => checkTransaction("watch", tx({ to: PORTAL, data: finalize() }), limits), "target_not_allowed");
});

test("the finisher needs the portal's address and a key of its own", () => {
  const base = { SIGNER_TOKEN: "signer-test-token-0123456789abcdef", CHAIN_ID: "668801" };
  assert.throws(() => loadConfig({ ...base, FINISHER_KEY: `0x${"5".repeat(64)}` }), /PORTAL_ADDRESS/);
  assert.throws(() => loadConfig({ ...base, PORTAL_ADDRESS: PORTAL, WATCH_KEY: `0x${"5".repeat(64)}`, FINISHER_KEY: `0x${"5".repeat(64)}` }), /own key/);
  const c = loadConfig({ ...base, PORTAL_ADDRESS: PORTAL, FINISHER_KEY: `0x${"5".repeat(64)}` });
  assert.equal(c.FINISHER_CHAIN_ID, 56);
});

test("the mirror minter may only mirror a Node on the mirror contract, on this chain", () => {
  const onMirror = (over: Parameters<typeof tx>[0] = {}) => tx({ to: NODE_MIRROR, data: mirror(), gas: 200_000n, ...over });
  assert.deepEqual(checkTransaction("mirror", onMirror(), nodeLimits), { call: "mirror", maxFee: 400_000_000_000n });
  // Moving a mirror to a new holder is the same call.
  assert.equal(checkTransaction("mirror", onMirror({ data: mirror(DISTRIBUTOR, 6_200n, 4) }), nodeLimits).call, "mirror");
  for (const data of [proposeRoot, claimMany, pause, drip, "0x", `${mirror()}00`, mirror().slice(0, -64)]) {
    refused(() => checkTransaction("mirror", onMirror({ data: data as `0x${string}` }), nodeLimits), "call_not_allowed");
  }
  refused(() => checkTransaction("mirror", onMirror({ data: mirror(`0x${"0".repeat(40)}`) }), nodeLimits), "mirror_not_allowed");
  refused(() => checkTransaction("mirror", onMirror({ data: mirror(OTHER, 0n) }), nodeLimits), "mirror_not_allowed");
  for (const to of [DISTRIBUTOR, FAUCET, NODE_SALE, OTHER]) refused(() => checkTransaction("mirror", onMirror({ to }), nodeLimits), "target_not_allowed");
  refused(() => checkTransaction("mirror", onMirror({ value: 1n }), nodeLimits), "value_not_allowed");
  refused(() => checkTransaction("mirror", onMirror({ chainId: 56 }), nodeLimits), "wrong_chain");
  refused(() => checkTransaction("mirror", onMirror({ gas: 5_000_001n }), nodeLimits), "gas_out_of_range");
  refused(() => checkTransaction("mirror", onMirror({ maxFeePerGas: 1_000_000_001n }), nodeLimits), "fee_too_high");
  // Without the mirror's address it signs nothing, even with the distributor set.
  refused(() => checkTransaction("mirror", onMirror(), limits), "not_configured", 503);
  // The other keys cannot mirror.
  for (const role of ["publisher", "relayer", "watch"] as const) refused(() => checkTransaction(role, onMirror(), nodeLimits), "target_not_allowed");
  refused(() => checkTransaction("finisher", onMirror({ chainId: 56 }), { ...finisherLimits, nodeMirror: NODE_MIRROR }), "target_not_allowed");
});

test("Node pass limits: kind, discount, quantity, lifetime and wallet", () => {
  const pass = { wallet: OTHER, kind: 0 as const, discountBps: 0, quantity: 3, nonce: 2n ** 255n, deadline: 1_900n };
  checkNodePass(pass, nodeLimits, 1_000n);
  checkNodePass({ ...pass, quantity: 10, deadline: 2_200n }, nodeLimits, 1_000n);
  // A discount (up to the sale's 30%) is for one Node; a free Node is one Node at no discount.
  checkNodePass({ ...pass, quantity: 1, discountBps: 3_000 }, nodeLimits, 1_000n);
  checkNodePass({ ...pass, kind: 1, quantity: 1 }, nodeLimits, 1_000n);
  refused(() => checkNodePass({ ...pass, quantity: 1, discountBps: 3_001 }, nodeLimits, 1_000n), "discount_out_of_range");
  refused(() => checkNodePass({ ...pass, quantity: 2, discountBps: 3_000 }, nodeLimits, 1_000n), "discount_out_of_range");
  refused(() => checkNodePass({ ...pass, kind: 1, quantity: 1, discountBps: 1 }, nodeLimits, 1_000n), "discount_out_of_range");
  refused(() => checkNodePass({ ...pass, kind: 1, quantity: 2 }, nodeLimits, 1_000n), "quantity_out_of_range");
  refused(() => checkNodePass({ ...pass, quantity: 0 }, nodeLimits, 1_000n), "quantity_out_of_range");
  refused(() => checkNodePass({ ...pass, quantity: 11 }, nodeLimits, 1_000n), "quantity_out_of_range");
  refused(() => checkNodePass({ ...pass, deadline: 2_201n }, nodeLimits, 1_000n), "deadline_out_of_range");
  refused(() => checkNodePass({ ...pass, deadline: 1_000n }, nodeLimits, 1_000n), "deadline_out_of_range");
  refused(() => checkNodePass({ ...pass, wallet: `0x${"0".repeat(40)}` }, nodeLimits, 1_000n), "wallet_not_allowed");
  refused(() => checkNodePass({ ...pass, nonce: 2n ** 256n }, nodeLimits, 1_000n), "invalid_request", 400);
  refused(() => checkNodePass(pass, limits, 1_000n), "not_configured", 503);
  // The request carries the pass's fields and nothing else: no domain, no other kind.
  const wire = { wallet: OTHER, kind: 0, discountBps: 0, quantity: 1, nonce: "5", deadline: "1600" };
  assert.equal(NodePassSchema.safeParse(wire).success, true);
  for (const bad of [{ kind: 2 }, { kind: "0" }, { quantity: 1.5 }, { quantity: 70_000 }, { discountBps: -1 }, { nonce: 5 }, { nonce: "0x5" }, { verifyingContract: NODE_SALE }, { chainId: 56 }]) {
    assert.equal(NodePassSchema.safeParse({ ...wire, ...bad }).success, false, JSON.stringify(bad));
  }
});

test("configuration: the Node keys are keys of their own, and the mirror is a contract of its own", () => {
  const key = (n: string) => `0x${n.repeat(64)}`;
  const env = { SIGNER_TOKEN: "t".repeat(32), CHAIN_ID: "668800", PUBLISHER_KEY: key("1"), RELAYER_KEY: key("2") };
  const c = loadConfig({ ...env, NODE_SALE_ADDRESS: NODE_SALE, NODE_PASS_SIGNER_KEY: key("7"), NODE_MIRROR_ADDRESS: NODE_MIRROR, NODE_MIRROR_KEY: key("8") });
  assert.deepEqual([c.NODE_SALE_CHAIN_ID, c.NODE_PASS_MAX_TTL_SECONDS, c.NODE_PASS_MAX_QUANTITY, c.NODE_PASS_MAX_DAILY, c.NODE_PASS_MAX_DAILY_DISCOUNTED, c.NODE_MIRROR_MAX_DAILY_TXS], [56, 1200, 50, 50_000, 5_000, 10_000]);
  for (const k of ["NODE_PASS_SIGNER_KEY", "NODE_MIRROR_KEY"]) {
    assert.throws(() => loadConfig({ ...env, [k]: key("1") }), /its own key/, k);
  }
  assert.throws(() => loadConfig({ ...env, NODE_PASS_SIGNER_KEY: key("7"), NODE_MIRROR_KEY: key("7") }), /its own key/);
  assert.throws(() => loadConfig({ ...env, SIGNER_TOKEN: "7".repeat(64), NODE_MIRROR_KEY: key("7") }), /must not be a signing key/);
  assert.throws(() => loadConfig({ ...env, DISTRIBUTOR_ADDRESS: DISTRIBUTOR, NODE_MIRROR_ADDRESS: DISTRIBUTOR }), /must differ/);
  assert.throws(() => loadConfig({ ...env, NODE_PASS_MAX_TTL_SECONDS: "3601" }));
  assert.throws(() => loadConfig({ ...env, NODE_PASS_MAX_QUANTITY: "0" }));
});
