import { test } from "node:test";
import assert from "node:assert/strict";
import { settleNextDay } from "../src/jobs/settlement.ts";
import { freeBonus } from "../src/bonuses.ts";
import { E18, auth, call, makeEnv, mine, readyUser, type TestEnv, type TestUser } from "./helpers.ts";

const BONUS_ENV = { CHECK_BONUS_BPS: "200", CHECK_BONUS_CAP_BPS: "2000", ANDROID_BONUS_BPS: "1000" };

test("free bonuses: +2% a chain check up to +20%, +10% on the Android app, nothing when off", () => {
  const on = { CHECK_BONUS_BPS: 200, CHECK_BONUS_CAP_BPS: 2000, ANDROID_BONUS_BPS: 1000 };
  assert.deepEqual(freeBonus(on, null), { checks: 0, checkBps: 0, androidBps: 0 });
  assert.deepEqual(freeBonus(on, { checks: 4, platform: "android" }), { checks: 4, checkBps: 800, androidBps: 1000 });
  assert.deepEqual(freeBonus(on, { checks: 30, platform: "web" }), { checks: 30, checkBps: 2000, androidBps: 0 });
  assert.deepEqual(freeBonus(on, { checks: -3, platform: "ios" }), { checks: 0, checkBps: 0, androidBps: 0 });
  const off = { CHECK_BONUS_BPS: 0, CHECK_BONUS_CAP_BPS: 0, ANDROID_BONUS_BPS: 0 };
  assert.deepEqual(freeBonus(off, { checks: 9, platform: "android" }), { checks: 9, checkBps: 0, androidBps: 0 });
});

const ofUser = (u: TestUser) => "(SELECT user_id FROM wallets WHERE lower(address) = lower($1))";
const setChecks = (env: TestEnv, u: TestUser, n: number) =>
  env.deps.db.query(`UPDATE mining_sessions SET chain_checks = $2 WHERE user_id = ${ofUser(u)}`, [u.wallet.address, n]);
const onTheWeb = (env: TestEnv, u: TestUser) => env.deps.db.query(`UPDATE devices SET platform = 'web' WHERE user_id = ${ofUser(u)}`, [u.wallet.address]);

type Status = { estimatedPerHour: string; bonuses: { checks: number; checkBps: number; perCheckBps: number; checkCapBps: number; androidBps: number; androidOfferBps: number; capBps: number } };

test("the estimate and settlement count the free bonuses alike", async () => {
  const env = await makeEnv({ env: BONUS_ENV });
  try {
    const a = await readyUser(env, "a");
    const b = await readyUser(env, "b");
    const c = await readyUser(env, "c");
    const d = await readyUser(env, "d");
    env.clock.at(0n, 1800n);
    for (const u of [a, b, c, d]) assert.equal((await mine(env, u)).status, 200);
    // a: Android with 4 checks (+8% +10%); b: a browser with 30 (+20%, the cap); c: Android with none (+10%); d: a browser with none.
    await setChecks(env, a, 4);
    await setChecks(env, b, 30);
    await onTheWeb(env, b);
    await onTheWeb(env, d);

    const status = async (u: TestUser) => (await call<Status>(env, "GET", "/v1/mining/status", undefined, auth(u))).json;
    const [sa, sb, sc, sd] = await Promise.all([status(a), status(b), status(c), status(d)]);
    assert.deepEqual(sa.bonuses, { checks: 4, checkBps: 800, perCheckBps: 200, checkCapBps: 2000, androidBps: 1000, androidOfferBps: 1000, capBps: 12_400 });
    assert.deepEqual([sb.bonuses.checkBps, sb.bonuses.androidBps], [2000, 0]);
    assert.deepEqual([sc.bonuses.checkBps, sc.bonuses.androidBps], [0, 1000]);
    assert.deepEqual([sd.bonuses.checkBps, sd.bonuses.androidBps], [0, 0]);
    // A plain session shows 1 LONG an hour; the others that and their bonus.
    const perHour = (s: Status) => BigInt(s.estimatedPerHour);
    assert.equal(perHour(sd), E18);
    assert.equal(perHour(sa), (E18 * 11_800n) / 10_000n);
    assert.equal(perHour(sb), (E18 * 12_000n) / 10_000n);
    assert.equal(perHour(sc), (E18 * 11_000n) / 10_000n);

    env.clock.at(1n, 16n * 60n);
    assert.equal(await settleNextDay(env.deps), 0n);
    const cumulative = async (u: TestUser) =>
      (await env.deps.db.query<{ c: string }>("SELECT cumulative::text AS c FROM ledger_accounts WHERE address = $1", [u.wallet.address])).rows[0]?.c;
    assert.equal(await cumulative(a), ((24n * E18 * 11_800n) / 10_000n).toString(), "24 x 1.18");
    assert.equal(await cumulative(b), ((24n * E18 * 12_000n) / 10_000n).toString(), "24 x 1.20");
    assert.equal(await cumulative(c), ((24n * E18 * 11_000n) / 10_000n).toString(), "24 x 1.10");
    assert.equal(await cumulative(d), (24n * E18).toString());
  } finally {
    await env.close();
  }
});

test("off by default: no bonus is counted or offered", async () => {
  const env = await makeEnv();
  try {
    const a = await readyUser(env, "a");
    env.clock.at(0n, 1800n);
    await mine(env, a);
    await setChecks(env, a, 12);
    const s = (await call<Status>(env, "GET", "/v1/mining/status", undefined, auth(a))).json;
    assert.deepEqual([s.bonuses.checkBps, s.bonuses.androidBps, s.bonuses.perCheckBps, s.bonuses.androidOfferBps], [0, 0, 0, 0]);
    assert.equal(BigInt(s.estimatedPerHour), E18);
  } finally {
    await env.close();
  }
});
