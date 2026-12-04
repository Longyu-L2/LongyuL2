/** The Node term (NODE_TERM_DAYS from NODE_TERM_FROM): each Node earns its Node reward on that many days in a row, then none. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { settleNextDay } from "../src/jobs/settlement.ts";
import { termFromDay } from "../src/nodes.ts";
import { DAY, E18, SCHEDULE, START, auth, call, readyUser, type TestEnv, type TestUser } from "./helpers.ts";
import { PER_DAY, giveNode, nodesEnv, ownerOf, runOn, serverOf, upSlots } from "./node-helpers.ts";

const DAILY = 500n * E18;
type Term = { startDay: number | null; endsAt: number | null; daysLeft: number | null };
type View = { licences: { tokenId: number; rewards: { today: string; total: string }; term: Term }[]; nodeTerm: { days: number; from: number } | null };
const view = async (env: TestEnv, u: TestUser) => (await call<View>(env, "GET", "/v1/nodes", undefined, auth(u))).json;
const termOf = (v: View, tokenId: number) => v.licences.find((l) => l.tokenId === tokenId)!.term;

/** Each day's Node reward of a Node, from day 0: all of it, the holder's part and the operators' fees. */
async function earned(env: TestEnv, tokenId: bigint) {
  const days = (await env.deps.db.query<{ day: bigint; reward: string; owner_reward: string; boost_bps: number }>(
    "SELECT day, reward::text, owner_reward::text, boost_bps FROM node_days WHERE token_id = $1 ORDER BY day",
    [tokenId],
  )).rows;
  const fees = (await env.deps.db.query<{ day: bigint; reward: string }>(
    "SELECT day, reward::text FROM node_day_operators WHERE token_id = $1 ORDER BY day",
    [tokenId],
  )).rows;
  return {
    reward: days.map((d) => d.reward), owner: days.map((d) => d.owner_reward), boost: days.map((d) => d.boost_bps), fees: fees.map((f) => f.reward),
  };
}

async function settleAll(env: TestEnv): Promise<bigint[]> {
  const days: bigint[] = [];
  for (let d = await settleNextDay(env.deps); d !== null; d = await settleNextDay(env.deps)) days.push(d);
  return days;
}

test("node term: a Node earns for exactly NODE_TERM_DAYS days from NODE_TERM_FROM, then nothing, holder and operator alike", async () => {
  // Terms can start from day 1 on, and last three days.
  const { env } = await nodesEnv({ NODE_TERM_FROM: (START + DAY).toString(), NODE_TERM_DAYS: "3" });
  try {
    const h = await readyUser(env, "h");
    const op = await readyUser(env, "op");
    const [ho, oo] = [await ownerOf(env, h), await ownerOf(env, op)];
    const own = await serverOf(env, ho);
    const rack = await serverOf(env, oo, { hosting: "Rack One" });
    // Node 1 on its holder's server and Node 2 on an operator's, both from day 0, before any term can
    // start. Node 3 runs from day 2 only, and Node 4 never runs.
    for (const t of [1n, 2n, 3n, 4n]) await giveNode(env, ho, t);
    await runOn(env, 1n, own, { owner: ho.userId, from: 0n });
    await runOn(env, 2n, rack, { mode: "operator", owner: ho.userId, operator: oo.userId, from: 0n });
    await runOn(env, 3n, own, { owner: ho.userId, from: 2n * PER_DAY });
    await upSlots(env, own, 0n, 7n * PER_DAY);
    await upSlots(env, rack, 0n, 7n * PER_DAY);

    assert.deepEqual((await call(env, "GET", "/v1/nodes/stats")).json.nodeTerm, { days: 3, from: Number(START + DAY) });

    // Day 2: Nodes 1 and 2 started their terms on day 1 (day 0 was before NODE_TERM_FROM) and have
    // today and tomorrow left. Node 3 earns today for the first time, so today starts its term.
    env.clock.at(2n, 16n * 60n);
    assert.deepEqual(await settleAll(env), [0n, 1n]);
    const mid = await view(env, h);
    const dayEnd = (d: bigint) => Number(START + d * DAY);
    assert.deepEqual(termOf(mid, 1), { startDay: 1, endsAt: dayEnd(4n), daysLeft: 2 });
    assert.deepEqual(termOf(mid, 2), { startDay: 1, endsAt: dayEnd(4n), daysLeft: 2 });
    assert.deepEqual(termOf(mid, 3), { startDay: 2, endsAt: dayEnd(5n), daysLeft: 3 });
    assert.deepEqual(termOf(mid, 4), { startDay: null, endsAt: null, daysLeft: null });

    env.clock.at(7n, 16n * 60n);
    assert.deepEqual(await settleAll(env), [2n, 3n, 4n, 5n, 6n]);
    const fee = DAILY / 10n;
    const zeros = (n: number) => Array<string>(n).fill("0");
    // Day 0 (before any term) and days 1 to 3 (the term) earn; days 4 to 6 do not. The boost is mining's, and goes on.
    const n1 = await earned(env, 1n);
    assert.deepEqual(n1.reward, [...Array<string>(4).fill(DAILY.toString()), ...zeros(3)]);
    assert.deepEqual(n1.boost, Array<number>(7).fill(10_000));
    const n2 = await earned(env, 2n);
    assert.deepEqual(n2.owner, [...Array<string>(4).fill((DAILY - fee).toString()), ...zeros(3)]);
    assert.deepEqual(n2.fees, [...Array<string>(4).fill(fee.toString()), ...zeros(3)]);
    // Node 3: days 2 to 4.
    assert.deepEqual((await earned(env, 3n)).reward, [...Array<string>(3).fill(DAILY.toString()), ...zeros(2)]);

    // Day 7: every term is over, today earns nothing.
    const end = await view(env, h);
    assert.deepEqual(termOf(end, 1), { startDay: 1, endsAt: dayEnd(4n), daysLeft: 0 });
    assert.deepEqual(termOf(end, 3), { startDay: 2, endsAt: dayEnd(5n), daysLeft: 0 });
    assert.deepEqual(end.licences.map((l) => l.rewards.today), ["0", "0", "0", "0"]);
    assert.equal(end.licences.find((l) => l.tokenId === 1)!.rewards.total, (4n * DAILY).toString());
    const ov = (await call<{ operatorRewards: { today: string; total: string } }>(env, "GET", "/v1/nodes", undefined, auth(op))).json;
    assert.deepEqual(ov.operatorRewards, { today: "0", total: (4n * fee).toString() });
  } finally {
    await env.close();
  }
});

test("node term: a day it earned nothing does not start the term", async () => {
  const { env } = await nodesEnv({ NODE_TERM_FROM: START.toString(), NODE_TERM_DAYS: "2" });
  try {
    const h = await readyUser(env, "h");
    const ho = await ownerOf(env, h);
    const own = await serverOf(env, ho);
    await giveNode(env, ho, 1n);
    await runOn(env, 1n, own, { owner: ho.userId, from: 0n });
    // Down on days 0 and 1, up from day 2.
    await upSlots(env, own, 2n * PER_DAY, 5n * PER_DAY);
    env.clock.at(5n, 16n * 60n);
    assert.deepEqual(await settleAll(env), [0n, 1n, 2n, 3n, 4n]);
    assert.deepEqual((await earned(env, 1n)).reward, [DAILY.toString(), DAILY.toString(), "0"]);
    assert.deepEqual(termOf(await view(env, h), 1), { startDay: 2, endsAt: Number(START + 4n * DAY), daysLeft: 0 });
  } finally {
    await env.close();
  }
});

test("node term: the first day it can start on begins on or after NODE_TERM_FROM", () => {
  const at = (from: bigint | undefined) => termFromDay({ config: { NODE_TERM_FROM: from } as never, schedule: SCHEDULE });
  assert.deepEqual([at(undefined), at(START - DAY), at(START), at(START + 1n), at(START + DAY), at(START + DAY + 1n)], [null, 0n, 0n, 1n, 1n, 2n]);
});

test("node term: unset, a Node earns every day it runs", async () => {
  const { env } = await nodesEnv();
  try {
    const h = await readyUser(env, "h");
    const ho = await ownerOf(env, h);
    const own = await serverOf(env, ho);
    await giveNode(env, ho, 1n);
    await runOn(env, 1n, own, { owner: ho.userId, from: 0n });
    await upSlots(env, own, 0n, 5n * PER_DAY);
    env.clock.at(4n, 16n * 60n);
    assert.deepEqual(await settleAll(env), [0n, 1n, 2n, 3n]);
    assert.deepEqual((await earned(env, 1n)).reward, Array<string>(4).fill(DAILY.toString()));
    const v = await view(env, h);
    assert.deepEqual([v.nodeTerm, termOf(v, 1), v.licences[0]!.rewards.today], [null, { startDay: null, endsAt: null, daysLeft: null }, DAILY.toString()]);
  } finally {
    await env.close();
  }
});
