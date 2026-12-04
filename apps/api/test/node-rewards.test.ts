/** LONGYU Nodes: uptime into the mining boost and the Node reward, operators' fees, the indexer, the mirror and health. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { getAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { computeHealth } from "../src/jobs/health.ts";
import { runNodes } from "../src/jobs/nodes.ts";
import { settleNextDay } from "../src/jobs/settlement.ts";
import { nodeDaysOn, recordNodeDays } from "../src/nodes.ts";
import { BSC_USD, type SaleLog } from "../src/services/node-chain.ts";
import { E18, NODE_MIRROR, NODE_MIRROR_KEY, auth, call, makeEnv, mine, readyUser, type TestEnv, type TestUser } from "./helpers.ts";
import { PER_DAY, approvedServer, giveNode, member, nodesEnv, ownerOf, prove, runOn, serverOf, upSlots, userIdOf } from "./node-helpers.ts";

const cumulative = async (env: TestEnv, u: TestUser) =>
  (await env.deps.db.query<{ c: string }>("SELECT cumulative::text AS c FROM ledger_accounts WHERE address = $1", [u.wallet.address])).rows[0]?.c;
type Day = { token_id: bigint; slots_up: number; uptime_bps: number; boost_bps: number; credited: boolean; reward: string; owner_reward: string };
const nodeDays = async (env: TestEnv, day: bigint) =>
  (await env.deps.db.query<Day>("SELECT token_id, slots_up, uptime_bps, boost_bps, credited, reward::text, owner_reward::text FROM node_days WHERE day = $1 ORDER BY token_id", [day])).rows;
type Licence = { tokenId: number; season: number; kind: string; txHash: string; mirrorTxHash: string | null; runBy: unknown; uptimeToday: number; rewards: { today: string; total: string } };
type View = { licences: Licence[];
  boostTodayBps: number; rewards: { today: string; total: string }; operatorRewards: { today: string; total: string } };
const view = async (env: TestEnv, u: TestUser) => (await call<View>(env, "GET", "/v1/nodes", undefined, auth(u))).json;
/** What `up` slots of 288 earn of `full`: the same arithmetic as src/nodes.ts. */
const DAILY = 500n * E18;
const share = (full: bigint, up: bigint) => (full * up) / PER_DAY;

test("rewards: a Node doubles its holder's mining proportionally to uptime; the Node reward alike", async () => {
  const { env } = await nodesEnv();
  try {
    const [a, b, c, d] = [await readyUser(env, "a"), await readyUser(env, "b"), await readyUser(env, "c"), await readyUser(env, "d")];
    for (const u of [a, b, c, d]) assert.equal((await mine(env, u)).status, 200);
    const ups: [TestUser, bigint, bigint][] = [[a, 1n, PER_DAY], [b, 2n, 202n], [c, 3n, 115n]];
    for (const [u, token, up] of ups) {
      const owner = await ownerOf(env, u);
      const server = await serverOf(env, owner);
      await giveNode(env, owner, token);
      await runOn(env, token, server, { owner: owner.userId, from: 0n });
      await upSlots(env, server, 0n, up);
    }
    // While the day runs: the slots so far (all of a's 13) give the whole boost.
    const status = (await call<{ nodeBps: number; estimatedPerHour: string }>(env, "GET", "/v1/mining/status", undefined, auth(a))).json;
    assert.deepEqual([status.nodeBps, BigInt(status.estimatedPerHour)], [10_000, 2n * E18]);
    assert.equal((await view(env, a)).boostTodayBps, 10_000);
    assert.equal((await view(env, a)).rewards.today, DAILY.toString());
    assert.deepEqual((await view(env, a)).licences.map((l) => [l.tokenId, l.uptimeToday, l.rewards]), [[1, 1, { today: DAILY.toString(), total: "0" }]]);
    assert.equal((await call<{ nodeBps: number }>(env, "GET", "/v1/mining/status", undefined, auth(d))).json.nodeBps, 0);

    const computed = await nodeDaysOn(env.deps.db, env.deps, 0n);
    env.clock.at(1n, 16n * 60n);
    assert.equal(await settleNextDay(env.deps), 0n);
    const bBoost = Number((10_000n * 202n * 10_000n) / (10_000n * PER_DAY));
    const cBoost = Number((10_000n * 115n * 10_000n) / (10_000n * PER_DAY));
    assert.equal(bBoost, 7_013);
    assert.equal(cBoost, 3_993);
    assert.equal(await cumulative(env, a), (48n * E18).toString(), "twice 24");
    assert.equal(await cumulative(env, b), ((24n * E18 * BigInt(10_000 + bBoost)) / 10_000n).toString(), "70% uptime: proportional");
    assert.equal(await cumulative(env, c), ((24n * E18 * BigInt(10_000 + cBoost)) / 10_000n).toString(), "40% uptime: proportional");
    assert.equal(await cumulative(env, d), (24n * E18).toString(), "no Node");
    const rows = await nodeDays(env, 0n);
    assert.deepEqual(rows.map((r) => [r.token_id, r.slots_up, r.uptime_bps, r.boost_bps, r.credited, r.reward, r.owner_reward]), [
      [1n, 288, 10_000, 10_000, true, DAILY.toString(), DAILY.toString()],
      [2n, 202, 7_013, bBoost, true, share(DAILY, 202n).toString(), share(DAILY, 202n).toString()],
      [3n, 115, 3_993, cBoost, true, share(DAILY, 115n).toString(), share(DAILY, 115n).toString()],
    ]);
    // Settled again, the day comes out the same.
    const again = await nodeDaysOn(env.deps.db, env.deps, 0n);
    assert.deepEqual(again, computed);
    await recordNodeDays(env.deps.db, 0n, again.licences, new Set(await Promise.all([a, b, c, d].map((u) => userIdOf(env, u)))));
    assert.deepEqual(await nodeDays(env, 0n), rows);
    assert.equal((await view(env, b)).rewards.total, share(DAILY, 202n).toString());
    assert.equal((await view(env, b)).licences[0]!.rewards.total, share(DAILY, 202n).toString());
    const stats = (await call<{ rewardsTotal: string }>(env, "GET", "/v1/nodes/stats")).json;
    assert.equal(stats.rewardsTotal, (DAILY + share(DAILY, 202n) + share(DAILY, 115n)).toString());
  } finally {
    await env.close();
  }
});

test("rewards: the Node reward does not need the holder to mine, and stops exactly when the pool is used up", async () => {
  const { env } = await nodesEnv({ NODE_REWARD_POOL: (700n * E18).toString() });
  try {
    const x = await readyUser(env, "x");
    const y = await readyUser(env, "y");
    for (const [u, token] of [[x, 1n], [y, 2n]] as const) {
      const owner = await ownerOf(env, u);
      const server = await serverOf(env, owner);
      await giveNode(env, owner, token);
      await runOn(env, token, server, { owner: owner.userId, from: 0n });
      await upSlots(env, server, 0n, 3n * PER_DAY);
    }
    env.clock.at(1n, 16n * 60n);
    assert.equal(await settleNextDay(env.deps), 0n);
    // In token order: Node #1 its whole 500, Node #2 the 200 left.
    assert.deepEqual((await nodeDays(env, 0n)).map((r) => [r.token_id, r.reward, r.credited, r.boost_bps]), [
      [1n, DAILY.toString(), false, 10_000], [2n, (200n * E18).toString(), false, 10_000],
    ]);
    env.clock.at(2n, 16n * 60n);
    assert.equal(await settleNextDay(env.deps), 1n);
    assert.deepEqual((await nodeDays(env, 1n)).map((r) => [r.token_id, r.reward, r.boost_bps]), [[1n, "0", 10_000], [2n, "0", 10_000]]);
    const s = (await call<{ rewardsTotal: string; rewardPool: string }>(env, "GET", "/v1/nodes/stats")).json;
    assert.deepEqual([s.rewardsTotal, s.rewardPool], [(700n * E18).toString(), (700n * E18).toString()]);
    // Double mining goes on; the reward is used up, today too.
    const yv = await view(env, y);
    assert.deepEqual([yv.rewards, yv.boostTodayBps], [{ today: "0", total: (200n * E18).toString() }, 10_000]);
    const overview = (await call<{ rewardsTotal: string; rewardPool: string }>(env, "GET", "/v1/admin/nodes", undefined, { "x-admin-key": "alice-admin-key-0001-0123456789abcd" })).json;
    assert.deepEqual([overview.rewardsTotal, overview.rewardPool], [(700n * E18).toString(), (700n * E18).toString()]);
  } finally {
    await env.close();
  }
});

test("rewards: an operator keeps its fee for the slots its server ran a Node; the holder keeps the rest and the whole boost", async () => {
  const { env } = await nodesEnv();
  try {
    const h = await readyUser(env, "h");
    const op = await readyUser(env, "op");
    assert.equal((await mine(env, h)).status, 200);
    const [ho, oo] = [await ownerOf(env, h), await ownerOf(env, op)];
    const own = await serverOf(env, ho);
    const rack = await serverOf(env, oo, { hosting: "Rack One" });
    await giveNode(env, ho, 1n);
    // Its own server ran it in the first half of the day and was up then; the operator's ran it in the
    // second half and was up all day, but only the slots it ran the Node in count for the Node.
    await runOn(env, 1n, own, { owner: ho.userId, from: 0n, to: 144n });
    await runOn(env, 1n, rack, { mode: "operator", owner: ho.userId, operator: oo.userId, from: 144n });
    await upSlots(env, own, 0n, 144n);
    await upSlots(env, rack, 0n, PER_DAY + 13n);
    env.clock.at(1n, 16n * 60n);
    assert.equal(await settleNextDay(env.deps), 0n);
    assert.deepEqual((await nodeDays(env, 0n)).map((r) => [r.slots_up, r.boost_bps, r.reward, r.owner_reward]), [
      [288, 10_000, DAILY.toString(), (475n * E18).toString()],
    ]);
    const fees = (await env.deps.db.query<{ server: string; user_id: string; slots_up: number; reward: string }>(
      "SELECT server, user_id, slots_up, reward::text FROM node_day_operators WHERE day = 0",
    )).rows;
    assert.deepEqual(fees, [{ server: rack, user_id: oo.userId, slots_up: 144, reward: (25n * E18).toString() }]);
    assert.equal(await cumulative(env, h), (48n * E18).toString(), "the boost is the holder's");
    // Day 1, an hour in: the operator ran all 13 slots so far.
    env.clock.at(1n, 3_600n);
    const hv = await view(env, h);
    const ov = await view(env, op);
    assert.deepEqual(hv.rewards, { today: (450n * E18).toString(), total: (475n * E18).toString() });
    assert.deepEqual(hv.operatorRewards, { today: "0", total: "0" });
    assert.deepEqual(ov.operatorRewards, { today: (50n * E18).toString(), total: (25n * E18).toString() });
    assert.deepEqual(ov.rewards, { today: "0", total: "0" });
  } finally {
    await env.close();
  }
});

test("rewards: each of an account's Nodes earns its own reward; double mining is one for the account", async () => {
  const { env } = await nodesEnv();
  try {
    const u = await readyUser(env, "u");
    assert.equal((await mine(env, u)).status, 200);
    const owner = await ownerOf(env, u);
    const server = await serverOf(env, owner);
    for (const t of [1n, 2n, 3n]) {
      await giveNode(env, owner, t);
      await runOn(env, t, server, { owner: owner.userId, from: 0n });
    }
    await upSlots(env, server, 0n, PER_DAY);
    const v = await view(env, u);
    assert.deepEqual([v.boostTodayBps, v.rewards.today, v.licences.map((l) => l.rewards.today)], [10_000, (3n * DAILY).toString(), [DAILY, DAILY, DAILY].map(String)]);
    env.clock.at(1n, 16n * 60n);
    assert.equal(await settleNextDay(env.deps), 0n);
    assert.deepEqual((await nodeDays(env, 0n)).map((r) => [r.token_id, r.reward, r.boost_bps]), [[1n, DAILY.toString(), 10_000], [2n, DAILY.toString(), 10_000], [3n, DAILY.toString(), 10_000]]);
    // Three Nodes up all day: the account's mining doubles once.
    assert.equal(await cumulative(env, u), (48n * E18).toString());
    assert.equal((await view(env, u)).rewards.total, (3n * DAILY).toString());
  } finally {
    await env.close();
  }
});

test("rewards: once claimable, Node rewards join the mining root, with each earlier day's exactly once", async () => {
  const { env } = await nodesEnv();
  try {
    const u = await readyUser(env, "u");
    const owner = await ownerOf(env, u);
    const server = await serverOf(env, owner);
    await giveNode(env, owner, 1n);
    await runOn(env, 1n, server, { owner: owner.userId, from: 0n });
    // The replacement distributor's per-user bound: 10,100 LONG a day.
    const chain = env.deps.chain as { readDistributorConfig: () => Promise<{ maxRewardPerDay: bigint; maxDailyIncrease: bigint; challengeDelay: bigint }> };
    const read = chain.readDistributorConfig.bind(chain);
    chain.readDistributorConfig = async () => ({ ...(await read()), maxRewardPerDay: 10_100n * E18 });
    const settle = async (day: bigint) => {
      await upSlots(env, server, day * PER_DAY, (day + 1n) * PER_DAY);
      env.clock.at(day + 1n, 16n * 60n);
      assert.equal(await settleNextDay(env.deps), day);
    };

    // Day 0, before Node rewards are claimable: the Node doubles the mining, its reward is only recorded.
    assert.equal((await mine(env, u)).status, 200);
    await settle(0n);
    assert.equal(await cumulative(env, u), (48n * E18).toString());
    assert.equal((await nodeDays(env, 0n))[0]!.owner_reward, DAILY.toString());

    // Claimable from day 1: day 1's reward and day 0's, which never entered a root.
    (env.deps.config as { NODE_REWARDS_CLAIMABLE: boolean }).NODE_REWARDS_CLAIMABLE = true;
    await settle(1n);
    assert.equal(await cumulative(env, u), (48n * E18 + 2n * DAILY).toString());
    // Day 2: its own only.
    await settle(2n);
    assert.equal(await cumulative(env, u), (48n * E18 + 3n * DAILY).toString());
    const days = (await env.deps.db.query<{ day: bigint; settled_day: bigint }>("SELECT day, settled_day FROM node_reward_roots ORDER BY day")).rows;
    assert.deepEqual(days.map((r) => [r.day, r.settled_day]), [[0n, 1n], [1n, 1n], [2n, 2n]]);
    // The Mine screen's split: all of it from Nodes after the first day's mining.
    const rewards = (await call<{ nodeRewards?: { settled: string } }>(env, "GET", "/v1/rewards", undefined, auth(u))).json;
    assert.equal(rewards.nodeRewards?.settled, (3n * DAILY).toString());
  } finally {
    await env.close();
  }
});

test("rewards: proofs through the API count for the Node from the slot after approval", async () => {
  const { env, chain } = await nodesEnv();
  try {
    const u = await readyUser(env, "u");
    assert.equal((await mine(env, u)).status, 200);
    await giveNode(env, await ownerOf(env, u), 1n);
    const a = await approvedServer(env, u);
    // Slot 12: approved now, so this slot's proof is the server's, not yet the Node's.
    assert.equal((await prove(env, chain, a)).json.ok, true);
    assert.equal((await view(env, u)).boostTodayBps, 0);
    env.clock.advance(300n);
    assert.equal((await prove(env, chain, a)).json.ok, true);
    // 1 slot of the 14 begun: the boost follows the uptime, with no minimum (1/14 of double mining).
    assert.equal((await view(env, u)).boostTodayBps, Math.floor(10_000 / 14));
    const uptime = (await env.deps.db.query<{ n: number }>("SELECT count(*)::int AS n FROM node_challenges WHERE outcome = 'accepted'")).rows[0]!.n;
    assert.equal(uptime, 2);
    // The whole day, as settlement will count it: the one slot the server ran the Node in.
    const day = (await nodeDaysOn(env.deps.db, env.deps, 0n)).licences;
    // Proportional to the uptime: 1 slot of the day's 288.
    assert.deepEqual(day.map((l) => [l.tokenId, l.slotsUp, l.boostBps, l.reward]), [[1n, 1, Math.floor(10_000 / 288), BigInt(DAILY) / 288n]]);
  } finally {
    await env.close();
  }
});

const sold = (wallet: Address, tokenId: bigint, block: bigint, o: Partial<{ season: number; payToken: Address; paid: bigint; discountBps: number; logIndex: number }> = {}): SaleLog => ({
  kind: "bought", wallet, tokenId, season: o.season ?? 1, payToken: o.payToken ?? BSC_USD, paid: o.paid ?? 15n * E18, discountBps: o.discountBps ?? 0,
  block, logIndex: o.logIndex ?? 0, txHash: `0x${"AB".repeat(31)}${tokenId.toString(16).padStart(2, "0")}` as Hex,
});

test("indexer: each Node is recorded once against the buyer's account, 15 blocks deep, from its cursor", async () => {
  const { env, chain } = await nodesEnv();
  try {
    const [u, u2, w] = [await readyUser(env, "u"), await readyUser(env, "u2"), await readyUser(env, "w")];
    const stranger = privateKeyToAccount(generatePrivateKey()).address;
    // u2 is on the approved free list.
    await env.deps.db.query("INSERT INTO node_allocation_batches (id, status, free_count, discount_count, discount_bps, requested_by, approved_by, created_at) VALUES ('00000000-0000-4000-8000-000000000001','approved',1,0,3000,'alice','bob',0)");
    await env.deps.db.query("INSERT INTO node_allocations (batch_id, user_id, kind) VALUES ('00000000-0000-4000-8000-000000000001', $1, 'free')", [await userIdOf(env, u2)]);
    chain.logs.push(
      sold(u.wallet.address, 1n, 200n, { logIndex: 3 }),
      { kind: "free", wallet: u2.wallet.address, tokenId: 2n, block: 300n, logIndex: 0, txHash: `0x${"cd".repeat(32)}` },
      sold(stranger, 3n, 400n, { payToken: "0x0000000000000000000000000000000000000000", paid: 25n * 10n ** 15n, discountBps: 3_000 }),
      sold(w.wallet.address, 4n, 9_990n),
      // One pass for three Nodes: three events in one transaction.
      { ...sold(u2.wallet.address, 5n, 500n, { logIndex: 1 }), txHash: `0x${"5a".repeat(32)}` },
      { ...sold(u2.wallet.address, 6n, 500n, { logIndex: 2 }), txHash: `0x${"5a".repeat(32)}` },
      { ...sold(u2.wallet.address, 7n, 500n, { logIndex: 3, discountBps: 3_000 }), txHash: `0x${"5a".repeat(32)}` },
    );
    assert.deepEqual(await runNodes(env.deps), { recorded: 6, mirrored: 0 });
    const all = (await env.deps.db.query<{ token_id: bigint; wallet: string; user_id: string | null; season: number; kind: string; pay_token: string | null; paid: string; discount_bps: number; tx_hash: string }>(
      "SELECT token_id, wallet, user_id, season, kind, pay_token, paid::text, discount_bps, tx_hash FROM node_licenses ORDER BY token_id",
    )).rows;
    assert.deepEqual(all.slice(3).map((r) => [r.token_id, r.user_id, r.tx_hash, r.discount_bps]), [
      [5n, await userIdOf(env, u2), `0x${"5a".repeat(32)}`, 0], [6n, await userIdOf(env, u2), `0x${"5a".repeat(32)}`, 0], [7n, await userIdOf(env, u2), `0x${"5a".repeat(32)}`, 3_000],
    ]);
    const rows = all.slice(0, 3);
    assert.deepEqual(rows.map((r) => [r.token_id, r.wallet, r.user_id, r.season, r.kind, r.pay_token, r.paid, r.discount_bps]), [
      [1n, u.wallet.address, await userIdOf(env, u), 1, "paid", BSC_USD, (15n * E18).toString(), 0],
      [2n, u2.wallet.address, await userIdOf(env, u2), 0, "free", null, "0", 0],
      [3n, stranger, null, 1, "paid", "0x0000000000000000000000000000000000000000", (25n * 10n ** 15n).toString(), 3_000],
    ]);
    assert.equal(rows[0]!.tx_hash, `0x${"ab".repeat(31)}01`);
    const cursor = async () => (await env.deps.db.query<{ block: bigint }>("SELECT block FROM chain_cursor WHERE name = 'node_sale'")).rows[0]?.block;
    assert.equal(await cursor(), 9_985n);
    assert.deepEqual(chain.ranges[0], [100n, 1_099n]);
    const used = (await env.deps.db.query<{ used_token_id: bigint }>("SELECT used_token_id FROM node_allocations")).rows[0];
    assert.equal(used?.used_token_id, 2n);
    // Nothing twice: again, and again from the start.
    const reads = chain.ranges.length;
    assert.deepEqual(await runNodes(env.deps), { recorded: 0, mirrored: 0 });
    assert.equal(chain.ranges.length, reads);
    await env.deps.db.query("DELETE FROM chain_cursor WHERE name = 'node_sale'");
    assert.deepEqual(await runNodes(env.deps), { recorded: 0, mirrored: 0 });
    assert.equal((await env.deps.db.query<{ n: number }>("SELECT count(*)::int AS n FROM node_licenses")).rows[0]!.n, 6);
    // 15 blocks on top of block 9,990.
    chain.head = 10_005n;
    assert.deepEqual(await runNodes(env.deps), { recorded: 1, mirrored: 0 });
    assert.deepEqual((await view(env, u)).licences, [
      { tokenId: 1, season: 1, kind: "paid", txHash: `0x${"ab".repeat(31)}01`, mirrorTxHash: null, runBy: null, uptimeToday: 0, rewards: { today: "0", total: "0" },
        term: { startDay: null, endsAt: null, daysLeft: null } },
    ]);

    // Once transfers are unlocked: a Node that changes hands follows its new wallet, and stops on the old holder's server.
    const server = await approvedServer(env, u);
    await call(env, "POST", "/v1/nodes/run-own", { server: server.address }, auth(u));
    const next = privateKeyToAccount(generatePrivateKey()).address;
    const wid = await userIdOf(env, w);
    await env.deps.db.query("UPDATE wallets SET address = $2 WHERE user_id = $1", [wid, next]);
    chain.logs.push({ kind: "transfer", from: u.wallet.address, to: next, tokenId: 1n, block: 9_995n, logIndex: 0, txHash: `0x${"ef".repeat(32)}` });
    chain.head = 10_015n;
    await runNodes(env.deps);
    const moved = (await env.deps.db.query<{ wallet: string; user_id: string }>("SELECT wallet, user_id FROM node_licenses WHERE token_id = 1")).rows[0]!;
    assert.deepEqual([moved.wallet, moved.user_id], [next, wid]);
    assert.deepEqual((await view(env, u)).licences, []);
    assert.equal((await env.deps.db.query("SELECT 1 FROM node_runs WHERE token_id = 1 AND to_slot IS NULL")).rows.length, 0);
  } finally {
    await env.close();
  }
});

test("mirror: each recorded Node is mirrored once, in its wallet; failures are tried again and none is dropped", async () => {
  const { env, chain } = await nodesEnv({ NODE_MIRROR_ADDRESS: NODE_MIRROR, NODE_MIRROR_KEY });
  try {
    const u = await readyUser(env, "u");
    const other = privateKeyToAccount(generatePrivateKey()).address;
    chain.logs.push(sold(u.wallet.address, 1n, 200n), sold(other, 2n, 201n, { season: 2 }), { kind: "free", wallet: other, tokenId: 3n, block: 202n, logIndex: 0, txHash: `0x${"cd".repeat(32)}` });
    type Row = { token_id: bigint; mirrored_at: bigint | null; mirror_tx: string | null; mirror_attempts: number; mirror_next_at: bigint; mirror_error: string | null };
    const rows = async () => (await env.deps.db.query<Row>("SELECT token_id, mirrored_at, mirror_tx, mirror_attempts, mirror_next_at, mirror_error FROM node_licenses ORDER BY token_id")).rows;
    const health = async (name: string) => (await computeHealth(env.deps)).checks.find((c) => c.name === name);

    // The key has no gas: nothing goes out, nothing is given up, and the Nodes are recorded all the same.
    chain.mirrorFaults.push("broke");
    assert.deepEqual(await runNodes(env.deps), { recorded: 3, mirrored: 0 });
    let r = await rows();
    assert.deepEqual(r.map((x) => [x.mirrored_at, x.mirror_attempts]), [[null, 0], [null, 0], [null, 0]]);
    assert.match(r[0]!.mirror_error!, /^waiting for gas: insufficient funds/);
    assert.equal(r[0]!.mirror_next_at, env.clock.now() + 300n);
    assert.equal(r[1]!.mirror_error, null);
    assert.deepEqual([(await health("node mirror"))?.status, (await health("node mirror"))?.detail], ["ok", "3 Node(s) being mirrored on LONGYU"]);
    env.clock.advance(301n);
    assert.deepEqual(await runNodes(env.deps), { recorded: 0, mirrored: 3 });
    assert.deepEqual(chain.mirrorSends, [{ to: u.wallet.address, tokenId: 1n, season: 1 }, { to: other, tokenId: 2n, season: 2 }, { to: other, tokenId: 3n, season: 0 }]);
    r = await rows();
    assert.ok(r.every((x) => x.mirrored_at !== null && x.mirror_tx !== null && x.mirror_error === null));
    assert.equal((await view(env, u)).licences[0]!.mirrorTxHash, r[0]!.mirror_tx);
    assert.equal((await health("node mirror"))?.detail, "every Node is mirrored on LONGYU");
    await runNodes(env.deps);
    assert.equal(chain.mirrorSends.length, 3);

    // A mirror that already matches is not sent again.
    chain.mirrors.set(4n, { owner: other, season: 1 });
    chain.logs.push(sold(other, 4n, 9_986n));
    // The contract refuses one; another is sent but not seen to confirm; one more is lost on the way.
    chain.logs.push(sold(other, 5n, 9_987n), sold(other, 6n, 9_988n), sold(other, 7n, 9_989n));
    chain.mirrorFaults.push("refused", "unconfirmed", "lost");
    chain.head = 10_010n;
    await runNodes(env.deps);
    r = await rows();
    const by = (t: bigint) => r.find((x) => x.token_id === t)!;
    assert.deepEqual([by(4n).mirrored_at !== null, by(4n).mirror_tx], [true, null]);
    assert.deepEqual([by(5n).mirrored_at, by(5n).mirror_attempts, by(5n).mirror_error, by(5n).mirror_next_at], [null, 1, "NotMinter", env.clock.now() + 120n]);
    assert.deepEqual([by(6n).mirrored_at, by(6n).mirror_tx !== null], [null, true]);
    assert.deepEqual([by(7n).mirrored_at, by(7n).mirror_tx !== null], [null, true]);
    const sends = chain.mirrorSends.length;
    // A minute on: #6 landed and is found by its receipt; #7 is still waited for; #5 waits its turn.
    env.clock.advance(61n);
    await runNodes(env.deps);
    r = await rows();
    assert.deepEqual([by(6n).mirrored_at !== null, by(7n).mirrored_at, by(5n).mirrored_at], [true, null, null]);
    assert.equal(chain.mirrorSends.length, sends);
    // Past the 15 minutes: #7 was dropped, so it is sent again; #5 goes through.
    env.clock.advance(15n * 60n);
    await runNodes(env.deps);
    r = await rows();
    assert.ok(r.every((x) => x.mirrored_at !== null));
    assert.deepEqual(chain.mirrorSends.slice(sends).map((s) => s.tokenId).sort(), [5n, 7n]);

    // LONGYU out of reach: Nodes are still recorded; their mirror waits, and the health check says so after 15 minutes.
    chain.mirrorDown = true;
    chain.logs.push(sold(other, 8n, 10_000n));
    chain.head = 10_020n;
    assert.equal((await runNodes(env.deps)).recorded, 1);
    assert.deepEqual([(await rows()).find((x) => x.token_id === 8n)!.mirror_attempts, (await rows()).find((x) => x.token_id === 8n)!.mirror_error], [1, "longyu rpc down"]);
    env.clock.advance(16n * 60n);
    await runNodes(env.deps);
    const late = await health("node mirror");
    assert.equal(late?.status, "warn");
    assert.match(late!.detail, /^1 Node\(s\) not mirrored on LONGYU for over 15 min, Node #8 first: longyu rpc down/);
    assert.equal(late?.group, "Mining");
    chain.mirrorDown = false;
    env.clock.advance(3_600n);
    await runNodes(env.deps);
    assert.equal((await health("node mirror"))?.status, "ok");
    // The mirror key's gas, as the other gas wallets.
    assert.deepEqual([(await health("node mirror gas"))?.status, (await health("node mirror gas"))?.group], ["ok", "Mining"]);
    chain.mirrorBalance = 10n ** 15n;
    assert.equal((await health("node mirror gas"))?.status, "warn");
  } finally {
    await env.close();
  }
});

test("health: the sale readable and read, servers' proofs accepted; warnings only, and only with Nodes on", async () => {
  const { env, chain } = await nodesEnv();
  try {
    const check = async (name: string) => (await computeHealth(env.deps)).checks.find((c) => c.name === name);
    // The sale's events are not read yet: thousands of blocks behind.
    let sale = await check("node sale");
    assert.deepEqual([sale?.status, sale?.group], ["warn", "Mining"]);
    assert.match(sale!.detail, /read 9886 blocks behind BSC/);
    await runNodes(env.deps);
    sale = await check("node sale");
    assert.deepEqual([sale?.status, sale?.detail], ["ok", "0 Nodes sold or claimed, 0 of 200 free; events read up to 0 blocks behind"]);
    chain.snapshot.paused = true;
    assert.match((await check("node sale"))!.detail, /the sale is paused/);
    chain.snapshot.paused = false;
    chain.snapshot.passSigner = getAddress("0x00000000000000000000000000000000000000aa");
    assert.match((await check("node sale"))!.detail, /every pass would be refused/);
    chain.saleDown = true;
    assert.deepEqual([(await check("node sale"))?.status, (await check("node sale"))?.detail], ["warn", "check failed: bsc down"]);
    chain.saleDown = false;
    assert.equal((await check("job nodes"))?.status, "warn");

    assert.deepEqual([(await check("node proofs"))?.status, (await check("node proofs"))?.detail], ["ok", "no server approved yet"]);
    const u = await readyUser(env, "u");
    const a = await approvedServer(env, u);
    const quiet = await check("node proofs");
    assert.deepEqual([quiet?.status, quiet?.group], ["warn", "Mining"]);
    assert.match(quiet!.detail, /none of the 1 approved servers had a proof accepted in 30 min/);
    assert.equal((await prove(env, chain, a)).json.ok, true);
    assert.deepEqual([(await check("node proofs"))?.status, (await check("node proofs"))?.detail],
      ["ok", "1 of 1 approved servers proved in the last 15 min; in the last hour 1 proofs accepted, 0 refused or missed"]);
    assert.ok((await computeHealth(env.deps)).checks.filter((c) => c.name.startsWith("node ")).every((c) => c.status !== "critical"));
  } finally {
    await env.close();
  }
  const off = await makeEnv();
  try {
    const names = (await computeHealth(off.deps)).checks.map((c) => c.name);
    assert.ok(!names.some((n) => n.startsWith("node ") || n === "job nodes"));
    assert.deepEqual(await runNodes(off.deps), { recorded: 0, mirrored: 0 });
  } finally {
    await off.close();
  }
});

test("rewards: a banned or restricted account earns no Node reward or boost; a banned server's proofs do not count", async () => {
  const { env } = await nodesEnv();
  try {
    const good = await member(env, { days: [0n] });
    const bad = await member(env, { days: [0n], banned: true });
    const held = await member(env, { days: [0n], restricted: true });
    for (const [m, token] of [[good, 10n], [bad, 11n], [held, 12n]] as const) {
      const server = await serverOf(env, { userId: m.id, wallet: m.wallet });
      await giveNode(env, { userId: m.id, wallet: m.wallet }, token);
      await runOn(env, token, server, { owner: m.id, from: 0n });
      await upSlots(env, server, 0n, PER_DAY);
    }
    // A fourth Node: good holder, but its server is owned by the banned account.
    const fourth = await member(env, { days: [0n] });
    const bannedServer = await serverOf(env, { userId: bad.id, wallet: bad.wallet });
    await giveNode(env, { userId: fourth.id, wallet: fourth.wallet }, 13n);
    await runOn(env, 13n, bannedServer, { owner: fourth.id, from: 0n });
    await upSlots(env, bannedServer, 0n, PER_DAY);

    env.clock.at(1n, 16n * 60n);
    assert.equal(await settleNextDay(env.deps), 0n);
    const rows = await nodeDays(env, 0n);
    // Only the good account's own Node earned: the banned, restricted and banned-server Nodes are absent.
    assert.deepEqual(rows.map((r) => [r.token_id, r.reward, r.boost_bps]), [
      [10n, DAILY.toString(), 10_000],
    ]);
  } finally {
    await env.close();
  }
});

test("servers: sync, the agent's own view, is kept for display", async () => {
  const { env, chain } = await nodesEnv();
  try {
    const u = await readyUser(env, "u");
    const a = await approvedServer(env, u);
    await prove(env, chain, a, { sync: { l1Head: 123, safeL2: 4_990, unsafeL2: 5_002 } });
    const kept = (await env.deps.db.query<{ sync: unknown }>("SELECT sync FROM nodes WHERE address = $1", [a.address])).rows[0]!.sync;
    assert.deepEqual(kept, { l1Head: 123, safeL2: 4_990, unsafeL2: 5_002 });
  } finally {
    await env.close();
  }
});
