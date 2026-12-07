/** The end of mining (MINING_SEASON_END): no session starts from then, a running one is cut there, and nothing more is mined. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { sendReminders } from "../src/jobs/chain-jobs.ts";
import { settleNextDay } from "../src/jobs/settlement.ts";
import { DAY, E18, START, auth, call, makeEnv, mine, readyUser, type TestEnv, type TestUser } from "./helpers.ts";
import { minedOn, userIdOf } from "./node-helpers.ts";

/** Mining ends as day 3 begins: day 2 is the last mining day. */
const END = START + 3n * DAY;

type Status = {
  seasonEndsAt: number | null; canStart: boolean; nextAllowedAt: string | null; estimatedPerHour: string;
  session: { startedAt: string; endsAt: string } | null;
};
const status = async (env: TestEnv, u: TestUser) => (await call<Status>(env, "GET", "/v1/mining/status", undefined, auth(u))).json;
type Rewards = { pending: string; entitled: string; accrual: { perHour: string; until: string } | null };
const rewards = async (env: TestEnv, u: TestUser) => (await call<Rewards>(env, "GET", "/v1/rewards", undefined, auth(u))).json;
const cumulative = async (env: TestEnv, u: TestUser) =>
  (await env.deps.db.query<{ c: string }>("SELECT cumulative::text AS c FROM ledger_accounts WHERE address = $1", [u.wallet.address])).rows[0]?.c;

/** Settles every closed day not settled yet; returns the days settled. */
async function settleAll(env: TestEnv): Promise<bigint[]> {
  const days: bigint[] = [];
  for (let d = await settleNextDay(env.deps); d !== null; d = await settleNextDay(env.deps)) days.push(d);
  return days;
}

test("mining season: the status gives the end, and no session starts from it", async () => {
  const env = await makeEnv({ env: { MINING_SEASON_END: END.toString() } });
  try {
    const a = await readyUser(env, "a");
    const before = await status(env, a);
    assert.deepEqual([before.seasonEndsAt, before.canStart], [Number(END), true]);

    // A challenge asked for before the end cannot start a session after it.
    env.clock.at(2n, DAY - 30n);
    const c = await call<{ challengeId: string; nonce: string }>(env, "POST", "/v1/mining/challenge", {}, auth(a));
    assert.equal(c.status, 200);
    env.clock.at(3n, 0n);
    const late = await call(env, "POST", "/v1/mining/start", { challengeId: c.json.challengeId, attestationToken: `dev:${c.json.nonce}`, captchaToken: "dev-pass" }, auth(a));
    assert.deepEqual([late.status, late.json.error], [410, "mining_season_over"]);
    const r = await mine(env, a);
    assert.deepEqual([r.status, r.json.error], [410, "mining_season_over"]);
    assert.equal((await env.deps.db.query("SELECT 1 FROM mining_sessions")).rows.length, 0);

    const after = await status(env, a);
    assert.deepEqual([after.seasonEndsAt, after.canStart, after.nextAllowedAt, after.estimatedPerHour], [Number(END), false, null, "0"]);
  } finally {
    await env.close();
  }
});

test("mining season: a session running at the end is cut there and earns its last day only", async () => {
  const env = await makeEnv({ env: { MINING_SEASON_END: END.toString() } });
  try {
    const a = await readyUser(env, "a");
    const b = await readyUser(env, "b");
    await call(env, "POST", "/v1/push/register", { token: "ExponentPushToken[season]" }, auth(a));

    // Four hours before the end: the session ends with mining, not 24 hours on.
    env.clock.at(2n, 20n * 3600n);
    const start = await mine(env, a);
    assert.equal(start.status, 200);
    assert.equal(start.json.endsAt, END.toString());
    // Its next start would be after the end: none is given.
    const s = await status(env, a);
    assert.deepEqual([s.session?.endsAt, s.canStart, s.nextAllowedAt], [END.toString(), false, null]);

    // The estimate grows until the end, then stops.
    env.clock.at(2n, 22n * 3600n);
    const running = await rewards(env, a);
    assert.deepEqual([running.pending, running.accrual], [(2n * E18).toString(), { perHour: E18.toString(), until: END.toString() }]);
    env.clock.at(3n, 10n * 60n);
    const cut = await rewards(env, a);
    assert.deepEqual([cut.pending, cut.accrual], [(4n * E18).toString(), null]);
    // No chain check counts after the end.
    const check = await call(env, "POST", "/v1/mining/check", { index: "1", parts: {} }, auth(a));
    assert.deepEqual([check.status, check.json.error], [410, "mining_season_over"]);

    // The last mining day is settled as any day: the session earns that day's share.
    env.clock.at(3n, 16n * 60n);
    assert.deepEqual(await settleAll(env), [0n, 1n, 2n]);
    assert.equal(await cumulative(env, a), (24n * E18).toString());
    const settled = await rewards(env, a);
    assert.deepEqual([settled.pending, settled.entitled, settled.accrual], [(24n * E18).toString(), (24n * E18).toString(), null]);

    // A session dated after the end (none can start; one written straight in) earns nothing: the day has no miners.
    await minedOn(env, await userIdOf(env, b), [3n]);
    env.clock.at(4n, 16n * 60n);
    assert.deepEqual(await settleAll(env), [3n]);
    assert.equal((await cumulative(env, b)) ?? "0", "0");
    assert.equal(await cumulative(env, a), (24n * E18).toString());
    const day3 = (await env.deps.db.query<{ stats: { totalWeight: string } }>("SELECT stats FROM settlements WHERE day = 3")).rows[0]!;
    assert.equal(day3.stats.totalWeight, "0");
    assert.equal((await env.deps.db.query("SELECT 1 FROM mining_rewards WHERE day = 3")).rows.length, 0);

    // When the cut session would have ended, nobody is told to start another.
    env.clock.at(3n, 20n * 3600n + 60n);
    assert.equal(await sendReminders(env.deps), 0);
    assert.equal(env.pushes.length, 0);
  } finally {
    await env.close();
  }
});

test("mining season: unset, mining has no end", async () => {
  const env = await makeEnv();
  try {
    const a = await readyUser(env, "a");
    env.clock.at(3n, 3600n);
    const start = await mine(env, a);
    assert.equal(start.status, 200);
    assert.equal(start.json.endsAt, (env.clock.now() + DAY).toString());
    const s = await status(env, a);
    assert.deepEqual([s.seasonEndsAt, s.session?.endsAt], [null, (env.clock.now() + DAY).toString()]);
    env.clock.at(3n, 13n * 3600n);
    const r = await rewards(env, a);
    assert.deepEqual([r.pending, r.accrual], [(12n * E18).toString(), { perHour: E18.toString(), until: (START + 4n * DAY + 3600n).toString() }]);
    env.clock.at(4n, 16n * 60n);
    assert.deepEqual(await settleAll(env), [0n, 1n, 2n, 3n]);
    assert.equal(await cumulative(env, a), (24n * E18).toString());
  } finally {
    await env.close();
  }
});

test("mining pool: all days together never pay more than MINING_POOL, an even share a day", async () => {
  const env = await makeEnv({ env: { MINING_SEASON_END: END.toString(), MINING_POOL: (30n * E18).toString() } });
  try {
    const a = await readyUser(env, "a");
    // 24 LONG a day at the usual rate; the pool leaves 10 for each of the three mining days.
    await minedOn(env, await userIdOf(env, a), [0n, 1n, 2n]);
    env.clock.at(3n, 16n * 60n);
    assert.deepEqual(await settleAll(env), [0n, 1n, 2n]);
    const paid = (await env.deps.db.query<{ stats: { dayReward: string; scaled: boolean } }>("SELECT stats FROM settlements ORDER BY day")).rows;
    assert.deepEqual(paid.map((r) => [r.stats.dayReward, r.stats.scaled]), [0, 1, 2].map(() => [(10n * E18).toString(), true]));
    assert.equal(await cumulative(env, a), (30n * E18).toString());
  } finally {
    await env.close();
  }
});
