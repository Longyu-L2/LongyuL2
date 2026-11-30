import assert from "node:assert/strict";
import { test } from "node:test";
import { getAddress, type Address, type Hex } from "viem";
import { finishWithdrawals } from "../src/jobs/withdrawals.ts";
import type { FinishStatus, Initiated, WithdrawalChain } from "../src/services/withdrawals.ts";
import { makeEnv } from "./helpers.ts";

const FEE_TO = getAddress("0x8c0a6e6827ba2bd65d35366ee734cd69f02bf463");
const ALICE = getAddress("0xa911000000000000000000000000000000005e08");
const BOB = getAddress("0xb0b0000000000000000000000000000000000b0b");
const FEE = 10n ** 14n;
const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;

/** A LONGYU and a BSC in memory: withdrawals, fee transfers, and where each withdrawal stands. */
class FakeChains implements WithdrawalChain {
  finisher: Address = "0xF1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1F1";
  l1ChainId = 56;
  safe = 200n;
  logs: Initiated[] = [];
  transfers = new Map<Hex, { from: Address; to: Address | null; value: bigint; block: bigint; ok: boolean }>();
  statuses = new Map<Hex, FinishStatus>();
  receipts = new Map<Hex, boolean | null>();
  sent: { kind: "prove" | "finalize"; tx: Hex }[] = [];
  balance = 10n ** 16n;
  failing = new Set<Hex>();

  async safeL2Block() {
    return this.safe;
  }
  async initiated(from: bigint, to: bigint) {
    return this.logs.filter((l) => l.block >= from && l.block <= to);
  }
  async l2Transfer(hash: Hex) {
    return this.transfers.get(hash) ?? null;
  }
  async status(tx: Hex) {
    if (this.failing.has(tx)) throw new Error("rpc down");
    return this.statuses.get(tx) ?? "waiting-to-prove";
  }
  async prove(tx: Hex) {
    this.sent.push({ kind: "prove", tx });
    return h(9000 + this.sent.length);
  }
  async finalize(tx: Hex) {
    this.sent.push({ kind: "finalize", tx });
    return h(9000 + this.sent.length);
  }
  async l1Receipt(hash: Hex) {
    return this.receipts.get(hash) ?? null;
  }
  async gasBalance() {
    return this.balance;
  }

  /** A withdrawal of `amount` from `from` in `block`, naming `fee` in its extraData. */
  withdraw(n: number, from: Address, block: bigint, fee: Hex | "0x", amount = 10n ** 16n) {
    this.logs.push({ txHash: h(n), block, from, to: from, amount, extraData: fee });
    return h(n);
  }
  pay(n: number, from: Address, block: bigint, value = FEE, to: Address = FEE_TO, ok = true) {
    this.transfers.set(h(n), { from, to, value, block, ok });
    return h(n);
  }
}

async function setup(extra: Record<string, string> = {}) {
  const env = await makeEnv({ env: { WITHDRAW_FEE_TO: FEE_TO, WITHDRAW_START_BLOCK: "100", ...extra } });
  const chains = new FakeChains();
  env.deps.withdrawals = chains;
  const stage = async (tx: Hex) =>
    (await env.deps.db.query<{ stage: string; fee_tx: string | null; prove_tx: string | null; finalize_tx: string | null }>("SELECT stage, fee_tx, prove_tx, finalize_tx FROM withdrawals WHERE tx_hash = $1", [tx])).rows[0];
  return { env, chains, stage };
}

test("only a withdrawal that paid its own, real, big enough, unused fee is finished", async () => {
  const { env, chains, stage } = await setup();
  try {
    const paid = chains.withdraw(1, ALICE, 120n, chains.pay(101, ALICE, 119n));
    const noFee = chains.withdraw(2, ALICE, 121n, "0x");
    const someoneElses = chains.withdraw(3, ALICE, 122n, chains.pay(103, BOB, 120n));
    const reused = chains.withdraw(4, ALICE, 123n, h(101));
    const tooSmall = chains.withdraw(5, ALICE, 124n, chains.pay(105, ALICE, 120n, FEE - 1n));
    const elsewhere = chains.withdraw(6, ALICE, 125n, chains.pay(106, ALICE, 120n, FEE, BOB));
    const failed = chains.withdraw(7, ALICE, 126n, chains.pay(107, ALICE, 120n, FEE, FEE_TO, false));
    const later = chains.withdraw(8, ALICE, 127n, chains.pay(108, ALICE, 130n));
    const unknown = chains.withdraw(9, ALICE, 128n, h(109));
    // Before the start block, and past the final block: not read.
    chains.withdraw(10, ALICE, 99n, chains.pay(110, ALICE, 98n));
    chains.withdraw(11, ALICE, 201n, chains.pay(111, ALICE, 200n));

    const r = await finishWithdrawals(env.deps);
    assert.equal(r.found, 9);
    assert.deepEqual(await stage(paid), { stage: "open", fee_tx: h(101), prove_tx: null, finalize_tx: null });
    for (const tx of [noFee, someoneElses, reused, tooSmall, elsewhere, failed, later, unknown]) assert.equal((await stage(tx))?.stage, "unpaid", tx);
    assert.equal(await stage(h(10)), undefined);
    assert.equal(await stage(h(11)), undefined);
    const cursor = (await env.deps.db.query<{ last_block: bigint }>("SELECT last_block FROM withdrawal_cursor")).rows[0];
    assert.equal(BigInt(cursor!.last_block), 200n);

    // Read again: nothing is recorded twice.
    assert.equal((await finishWithdrawals(env.deps)).found, 0);
  } finally {
    await env.close();
  }
});

test("a paid withdrawal is proven, then finalized, once each, and reported when delivered", async () => {
  const { env, chains, stage } = await setup();
  try {
    const tx = chains.withdraw(1, ALICE, 150n, chains.pay(101, ALICE, 149n));
    await finishWithdrawals(env.deps);
    assert.equal(chains.sent.length, 0, "no output covers it yet");

    chains.statuses.set(tx, "ready-to-prove");
    env.clock.advance(301n);
    await finishWithdrawals(env.deps);
    assert.deepEqual(chains.sent, [{ kind: "prove", tx }]);
    const proof = (await stage(tx))!.prove_tx as Hex;

    // The proof is on its way: no second one while it may still land.
    env.clock.advance(61n);
    await finishWithdrawals(env.deps);
    assert.equal(chains.sent.length, 1);
    // Fifteen minutes without a receipt: it was dropped, and is sent again.
    env.clock.advance(15n * 60n);
    await finishWithdrawals(env.deps);
    assert.deepEqual(chains.sent.map((s) => s.kind), ["prove", "prove"]);
    assert.notEqual((await stage(tx))!.prove_tx, proof);

    chains.statuses.set(tx, "waiting-to-finalize");
    env.clock.advance(61n);
    await finishWithdrawals(env.deps);
    assert.equal(chains.sent.length, 2);

    chains.statuses.set(tx, "ready-to-finalize");
    env.clock.advance(301n);
    await finishWithdrawals(env.deps);
    assert.deepEqual(chains.sent.map((s) => s.kind), ["prove", "prove", "finalize"]);
    const finalization = (await stage(tx))!.finalize_tx;

    chains.statuses.set(tx, "finalized");
    env.clock.advance(61n);
    const r = await finishWithdrawals(env.deps);
    assert.equal(r.done, 1);
    assert.equal((await stage(tx))!.stage, "done");
    const notice = env.notices.find((n) => n.subject.startsWith("Withdrawal delivered"));
    assert.ok(notice);
    assert.match(notice.subject, /0\.01 BNB/);
    assert.ok(notice.text.includes(`https://bscscan.com/tx/${finalization}`));

    // Done: never touched again.
    env.clock.advance(3600n);
    await finishWithdrawals(env.deps);
    assert.equal(chains.sent.length, 3);
  } finally {
    await env.close();
  }
});

test("a withdrawal that keeps failing backs off and is reported once; low gas is reported twice a day at most", async () => {
  const { env, chains } = await setup();
  try {
    const tx = chains.withdraw(1, ALICE, 150n, chains.pay(101, ALICE, 149n));
    chains.failing.add(tx);
    for (let i = 0; i < 8; i++) {
      await finishWithdrawals(env.deps);
      env.clock.advance(3600n);
    }
    assert.equal(env.notices.filter((n) => n.subject === "A withdrawal is not finishing").length, 1);
    assert.equal(chains.sent.length, 0);

    chains.balance = 10n ** 15n;
    await finishWithdrawals(env.deps);
    await finishWithdrawals(env.deps);
    const low = env.notices.filter((n) => n.subject.includes("low on gas"));
    assert.equal(low.length, 1);
    assert.match(low[0]!.subject, /^URGENT/, "a withdrawal is waiting");
    env.clock.advance(12n * 3600n);
    await finishWithdrawals(env.deps);
    assert.equal(env.notices.filter((n) => n.subject.includes("low on gas")).length, 2);
  } finally {
    await env.close();
  }
});

test("without a finisher nothing is read or sent", async () => {
  const env = await makeEnv({ env: { WITHDRAW_FEE_TO: FEE_TO, WITHDRAW_START_BLOCK: "100" } });
  try {
    assert.deepEqual(await finishWithdrawals(env.deps), { found: 0, sent: 0, done: 0 });
  } finally {
    await env.close();
  }
});

test("finishing all: unpaid withdrawals are finished too, from before the start block on, dust left out", async () => {
  const { env, chains, stage } = await setup({ WITHDRAW_FINISH_ALL: "true" });
  try {
    const old = chains.withdraw(1, ALICE, 40n, "0x");
    const recorded = chains.withdraw(2, BOB, 120n, "0x");
    const paid = chains.withdraw(3, ALICE, 140n, chains.pay(103, ALICE, 139n));
    const dust = chains.withdraw(4, BOB, 160n, "0x", 10n ** 13n - 1n);
    const delivered = chains.withdraw(5, ALICE, 60n, "0x");
    chains.statuses.set(delivered, "finalized");
    chains.statuses.set(old, "ready-to-prove");
    chains.statuses.set(paid, "ready-to-prove");

    const r = await finishWithdrawals(env.deps);
    assert.equal(r.found, 5);
    assert.equal((await stage(old))!.stage, "open");
    assert.equal((await stage(recorded))!.stage, "open");
    assert.deepEqual(await stage(paid), { stage: "open", fee_tx: h(103), prove_tx: h(9001), finalize_tx: null });
    assert.equal((await stage(dust))!.stage, "unpaid", "dust stays with its owner");
    assert.equal((await stage(delivered))!.stage, "done");
    // The paid one goes first.
    assert.deepEqual(chains.sent, [{ kind: "prove", tx: paid }, { kind: "prove", tx: old }]);
    // Already delivered by its owner and free: no notice.
    assert.equal(env.notices.filter((n) => n.subject.startsWith("Withdrawal delivered")).length, 0);

    // The earlier blocks are read once per process.
    chains.withdraw(6, ALICE, 50n, "0x");
    env.clock.advance(61n);
    assert.equal((await finishWithdrawals(env.deps)).found, 0);
  } finally {
    await env.close();
  }
});

test("finishing all opens withdrawals recorded unpaid before, and takes on a daily number of free ones at most", async () => {
  const { env, chains, stage } = await setup();
  try {
    const a = chains.withdraw(1, BOB, 120n, "0x");
    const b = chains.withdraw(2, BOB, 121n, "0x");
    await finishWithdrawals(env.deps);
    assert.equal((await stage(a))!.stage, "unpaid");
    Object.assign(env.deps.config, { WITHDRAW_FINISH_ALL: true, WITHDRAW_FREE_PER_DAY: 1 });
    chains.statuses.set(a, "ready-to-finalize");
    chains.statuses.set(b, "ready-to-finalize");
    await finishWithdrawals(env.deps);
    assert.equal((await stage(a))!.stage, "open");
    assert.deepEqual(chains.sent, [{ kind: "finalize", tx: a }], "one free withdrawal a day");
    // The next UTC day the other is taken on.
    chains.statuses.set(a, "finalized");
    env.clock.advance(86_400n);
    await finishWithdrawals(env.deps);
    assert.equal((await stage(a))!.stage, "done");
    assert.deepEqual(chains.sent, [{ kind: "finalize", tx: a }, { kind: "finalize", tx: b }]);
  } finally {
    await env.close();
  }
});
