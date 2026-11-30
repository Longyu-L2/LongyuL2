import { test } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { pageOf, type ActivityEvent } from "../src/activity.ts";
import { indexEvents, publishNext, relayClaims } from "../src/jobs/chain-jobs.ts";
import { settleNextDay } from "../src/jobs/settlement.ts";
import { clearRootCache } from "../src/modules/mining.ts";
import { uuid } from "../src/lib/util.ts";
import { DAY, E18, START, attest, auth, call, changeWallet, linkWallet, makeEnv, mine, readyUser, xAccount, xTicket, type TestEnv, type TestUser } from "./helpers.ts";

type Event = { type: string; at: string; day?: string; amount?: string | null; status?: string; txHash?: string | null; task?: string; kind?: string; handle?: string; address?: string; change?: string };
type Activity = { events: Event[]; next: string | null };
type Invite = { handle: string; avatarUrl: string | null; joinedAt: string; lastMinedDay: string | null; lastMinedDate: string | null; minedToday: boolean };
type Invites = { total: number; miningToday: number; bonus: { active: number; bps: number; bpsEach: number; capBps: number }; page: number; pageSize: number; invites: Invite[] };

const activity = async (env: TestEnv, u: TestUser, before?: string) =>
  call<Activity>(env, "GET", `/v1/activity${before ? `?before=${before}` : ""}`, undefined, auth(u));
const idOf = async (env: TestEnv, u: TestUser) =>
  (await env.deps.db.query<{ id: string }>("SELECT id FROM users WHERE x_username = $1", [u.name])).rows[0]!.id;
const codeOf = async (env: TestEnv, u: TestUser) =>
  (await call<{ referralCode: string }>(env, "GET", "/v1/me", undefined, auth(u))).json.referralCode;

/** A new account that can mine, signed up with `code` when one is given. */
async function join(env: TestEnv, name: string, code?: string): Promise<TestUser> {
  const account = xAccount(name);
  const installId = `install-${name}`;
  const r = await call<{ accessToken: string; refreshToken: string }>(env, "POST", "/v1/auth/x/finish", {
    ...(await xTicket(env, account)), installId, platform: "android", ...(code ? { referralCode: code } : {}),
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const u: TestUser = { name, xId: account.id, token: r.json.accessToken, refresh: r.json.refreshToken, wallet: privateKeyToAccount(generatePrivateKey()), installId };
  await attest(env, u);
  assert.equal((await linkWallet(env, u)).status, 200);
  return u;
}

/** Starts a session for `u` from the network address `ip`. */
async function mineFrom(env: TestEnv, u: TestUser, ip: string): Promise<void> {
  const post = async (url: string, body: unknown) => {
    const r = await env.app.inject({ method: "POST", url, payload: body as never, headers: { "content-type": "application/json", ...auth(u) }, remoteAddress: ip });
    return { status: r.statusCode, json: JSON.parse(r.body) as Record<string, string> };
  };
  const c = await post("/v1/mining/challenge", {});
  assert.equal(c.status, 200, JSON.stringify(c.json));
  const s = await post("/v1/mining/start", { challengeId: c.json.challengeId, attestationToken: `dev:${c.json.nonce}`, captchaToken: "dev-pass" });
  assert.equal(s.status, 200, JSON.stringify(s.json));
}

/** Settles, publishes, waits out the veto window and indexes: one full daily cycle. */
async function cycle(env: TestEnv, day: bigint): Promise<void> {
  env.clock.at(day + 1n, 16n * 60n);
  assert.equal(await settleNextDay(env.deps), day);
  await publishNext(env.deps);
  env.clock.advance(12n * 3600n);
  await indexEvents(env.deps);
  clearRootCache();
}

/** An account made straight in the database, invited by `inviter`, that joined at `at`. */
async function invitee(env: TestEnv, inviter: string, name: string, at: bigint): Promise<string> {
  const id = uuid();
  await env.deps.db.query(
    `INSERT INTO users (id, x_id, x_username, handle, tier, referral_code, referred_by, created_at)
     VALUES ($1, $2, $3, $4, 1, $5, $6, $7)`,
    [id, `x:${id}`, name, `miner_${name}`, `C${id.slice(0, 8)}`.toUpperCase(), inviter, at],
  );
  return id;
}

test("activity: the account's own sessions, rewards, claims, tasks, invites and wallet, newest first", async () => {
  const env = await makeEnv();
  try {
    const ann = await readyUser(env, "ann");
    const zed = await readyUser(env, "zed");
    env.clock.advance(60n);
    const bob = await join(env, "bob", await codeOf(env, ann));

    env.clock.at(0n, 2n * 3600n);
    assert.equal((await mine(env, ann)).status, 200);
    assert.equal((await mine(env, zed)).status, 200);
    await env.deps.db.query(
      "INSERT INTO social_tasks (user_id, task, opened_at, done_at, day) VALUES ($1, 'follow', $2, $3, 0)",
      [await idOf(env, ann), env.clock.now(), env.clock.now() + 120n],
    );
    await cycle(env, 0n);
    assert.equal((await call(env, "POST", "/v1/rewards/claim", {}, auth(ann))).status, 200);
    assert.equal((await call(env, "POST", "/v1/rewards/claim", {}, auth(zed))).status, 200);
    assert.equal(await relayClaims(env.deps), 2);

    env.clock.at(1n, 13n * 3600n);
    assert.equal((await mine(env, ann)).status, 200);
    await cycle(env, 1n);
    assert.equal((await call(env, "POST", "/v1/rewards/claim", {}, auth(ann))).status, 200);
    assert.equal(await relayClaims(env.deps), 1);

    const r = await activity(env, ann);
    assert.equal(r.status, 200);
    const { events, next } = r.json;
    assert.equal(next, null);
    assert.deepEqual(events.map((e) => e.type), ["claim", "reward", "session", "claim", "reward", "task", "session", "invite", "wallet"]);
    const times = events.map((e) => BigInt(e.at));
    assert.deepEqual(times, [...times].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0)), "newest first");

    const [claim2, reward1, session1, claim1, reward0, task, session0, invite, wallet] = events as Required<Event>[];
    assert.deepEqual([session0!.day, session1!.day], ["0", "1"]);
    assert.equal(session0!.at, String(START + 2n * 3600n));
    // A reward is dated by its settlement; the follow task added its boost (24 x 1.0125).
    assert.deepEqual([reward0!.day, reward0!.at, reward0!.amount], ["0", String(START + DAY + 16n * 60n), (243n * E18 / 10n).toString()]);
    assert.equal(reward1!.day, "1");
    // Each claim pays what was added since the last one: here each day's reward.
    assert.deepEqual([claim1!.status, claim1!.amount], ["confirmed", reward0!.amount]);
    assert.deepEqual([claim2!.status, claim2!.amount], ["confirmed", reward1!.amount]);
    assert.match(claim2!.txHash ?? "", /^0x[0-9a-f]{64}$/);
    assert.deepEqual([task!.task, task!.kind], ["follow", "follow"]);
    assert.equal(invite!.handle, "bob");
    assert.deepEqual([wallet!.change, wallet!.address], ["linked", ann.wallet.address]);

    // Nothing of anyone else: zed's session, reward and claim, or bob's own setup.
    const zedRows = await activity(env, zed);
    assert.deepEqual(zedRows.json.events.map((e) => e.type), ["claim", "reward", "session", "wallet"]);
    assert.equal(zedRows.json.events.at(-1)!.address, zed.wallet.address);
    const bobRows = await activity(env, bob);
    assert.deepEqual(bobRows.json.events.map((e) => e.type), ["wallet"]);
    const text = JSON.stringify(r.json);
    for (const other of [zed.wallet.address, bob.wallet.address, await idOf(env, bob), await idOf(env, zed)]) assert.ok(!text.includes(other), other);
  } finally {
    await env.close();
  }
});

test("activity: a wallet change is listed in place of the first link, and a queued claim has no amount", async () => {
  const env = await makeEnv();
  try {
    const ann = await readyUser(env, "ann");
    env.clock.at(0n, 3600n);
    await mine(env, ann);
    await cycle(env, 0n);
    await call(env, "POST", "/v1/rewards/claim", {}, auth(ann));
    let events = (await activity(env, ann)).json.events;
    assert.deepEqual([events[0]!.type, events[0]!.status, events[0]!.amount, events[0]!.txHash], ["claim", "queued", null, null]);

    env.clock.advance(8n * DAY);
    const next = privateKeyToAccount(generatePrivateKey());
    assert.equal((await changeWallet(env, ann, next)).status, 200);
    events = (await activity(env, ann)).json.events;
    const wallets = events.filter((e) => e.type === "wallet");
    assert.deepEqual(wallets.map((e) => [e.change, e.address]), [["changed", next.address]]);
    assert.equal(wallets[0]!.at, String(env.clock.now()));
  } finally {
    await env.close();
  }
});

test("activity pages: the cursor carries on without a gap or a repeat, also across one second", async () => {
  const env = await makeEnv();
  try {
    const ann = await readyUser(env, "ann");
    const annId = await idOf(env, ann);
    const base = env.clock.now() + 100n;
    // 45 invited accounts, five of them in one second, and 12 tasks, some in the same seconds as invites.
    for (let i = 0; i < 40; i++) await invitee(env, annId, `friend${i}`, base + BigInt(i) * 10n);
    for (let i = 0; i < 5; i++) await invitee(env, annId, `burst${i}`, base + 295n);
    for (let i = 0; i < 12; i++) {
      await env.deps.db.query(
        "INSERT INTO social_tasks (user_id, task, opened_at, done_at, day) VALUES ($1, $2, $3, $3, 0)",
        [annId, `like-${1000 + i}`, base + BigInt(i) * 25n],
      );
    }
    env.clock.advance(1000n);
    const total = 45 + 12 + 1; // and the wallet link
    const seen: Event[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const r = await activity(env, ann, cursor);
      assert.equal(r.status, 200);
      assert.ok(r.json.events.length > 0 && r.json.events.length <= 30, `page ${pages}: ${r.json.events.length}`);
      if (cursor) assert.ok(r.json.events.every((e) => BigInt(e.at) < BigInt(cursor!)));
      seen.push(...r.json.events);
      cursor = r.json.next ?? undefined;
      pages++;
    } while (cursor && pages < 10);
    assert.equal(cursor, undefined);
    assert.ok(pages >= 2);
    assert.equal(seen.length, total);
    const keys = seen.map((e) => `${e.type}:${e.handle ?? e.task ?? e.address}`);
    assert.equal(new Set(keys).size, total, "no event twice");
    const times = seen.map((e) => BigInt(e.at));
    assert.deepEqual(times, [...times].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0)));

    assert.equal((await call(env, "GET", "/v1/activity?before=abc", undefined, auth(ann))).status, 400);
    assert.equal((await call(env, "GET", "/v1/activity")).status, 401);
  } finally {
    await env.close();
  }
});

test("pageOf: a full list's last time bounds the page, and a page never ends inside a second", () => {
  const ev = (at: number, handle = String(at)): ActivityEvent => ({ type: "invite", at: BigInt(at), handle });
  const task = (at: number): ActivityEvent => ({ type: "task", at: BigInt(at), task: `like-${at}`, kind: "like" });
  // Nothing full: everything, and no more pages.
  assert.deepEqual(pageOf([[ev(9), ev(5)], [task(7)]], 3), { events: [ev(9), task(7), ev(5)], next: null });
  // A full list may have more below 6: events at 6 and below wait for the next page.
  const a = pageOf([[ev(10), ev(8), ev(6)], [task(9), task(6), task(2)].slice(0, 2)], 3);
  assert.deepEqual(a, { events: [ev(10), task(9), ev(8)], next: 7n });
  // The full list's last second is left for the next page, events of other lists in it too.
  const b = pageOf([[ev(10), ev(9, "x"), ev(9, "y")], [task(9)]], 3);
  assert.deepEqual(b, { events: [ev(10)], next: 10n });
  // More than a page: the page stops before the second that does not fit on it whole.
  const session = (at: number): ActivityEvent => ({ type: "session", at: BigInt(at), day: 1n });
  const e = pageOf([[ev(10), ev(9, "x")], [task(9)], [session(9)]], 3);
  assert.deepEqual(e, { events: [ev(10)], next: 10n });
  assert.deepEqual(pageOf([[ev(10), ev(9, "x")], [task(9)], [session(8)]], 3), { events: [ev(10), task(9), ev(9, "x")], next: 9n });
  // Ties between kinds in one second are ordered the same way every time.
  const c = pageOf([[task(5)], [ev(5)], [{ type: "reward", at: 5n, day: 1n, amount: 1n }]], 30);
  assert.deepEqual(c.events.map((e) => e.type), ["reward", "task", "invite"]);
  // A second with more than a page of events: that second's first page, then on from before it.
  const d = pageOf([[ev(4, "a"), ev(4, "b"), ev(4, "c")]], 3);
  assert.deepEqual(d, { events: [ev(4, "a"), ev(4, "b"), ev(4, "c")], next: 4n });
  assert.deepEqual(pageOf([[], []], 3), { events: [], next: null });
});

test("invites: the inviter's own invited accounts, newest first, with today's bonus and nothing else about them", async () => {
  const env = await makeEnv();
  try {
    const ann = await join(env, "ann");
    const code = await codeOf(env, ann);
    const zed = await join(env, "zed");
    const joined: TestUser[] = [];
    for (const name of ["bob", "carl", "dan", "eve"]) {
      env.clock.advance(60n);
      joined.push(await join(env, name, code));
    }
    const [bob, carl, , eve] = joined;
    env.clock.advance(60n);
    await join(env, "frank", await codeOf(env, zed));
    await env.deps.db.query("UPDATE users SET avatar_url = $1 WHERE x_username = 'bob'", ["https://pbs.twimg.com/profile_images/123/bob_400x400.jpg"]);

    await mineFrom(env, ann, "10.0.0.1");
    await mineFrom(env, bob!, "10.0.1.1");
    // From the inviter's own network address: it mines, and does not count.
    await mineFrom(env, carl!, "10.0.0.1");
    await mineFrom(env, eve!, "10.0.1.5");
    await env.deps.db.query("UPDATE users SET banned = TRUE WHERE x_username = 'eve'");

    const r = await call<Invites>(env, "GET", "/v1/invites", undefined, auth(ann));
    assert.equal(r.status, 200);
    assert.equal(r.json.total, 4);
    assert.equal(r.json.miningToday, 3);
    assert.deepEqual(r.json.bonus, { active: 1, bps: 500, bpsEach: 500, capBps: 2500 });
    assert.deepEqual([r.json.page, r.json.pageSize], [1, 50]);
    assert.deepEqual(r.json.invites.map((i) => i.handle), ["eve", "dan", "carl", "bob"]);
    const today = new Date(Number(START) * 1000).toISOString().slice(0, 10);
    const byName = Object.fromEntries(r.json.invites.map((i) => [i.handle, i]));
    assert.deepEqual(byName.bob, {
      handle: "bob", avatarUrl: "https://pbs.twimg.com/profile_images/123/bob_400x400.jpg", joinedAt: byName.bob!.joinedAt,
      lastMinedDay: "0", lastMinedDate: today, minedToday: true,
    });
    // Mining today, whether it counts or not, and banned or not: the list does not tell them apart.
    assert.deepEqual([byName.carl!.minedToday, byName.eve!.minedToday], [true, true]);
    assert.deepEqual([byName.dan!.lastMinedDay, byName.dan!.lastMinedDate, byName.dan!.minedToday, byName.dan!.avatarUrl], [null, null, false, null]);
    for (const i of r.json.invites) {
      assert.deepEqual(Object.keys(i).sort(), ["avatarUrl", "handle", "joinedAt", "lastMinedDate", "lastMinedDay", "minedToday"]);
    }
    const text = JSON.stringify(r.json);
    const ids = await Promise.all(joined.map((u) => idOf(env, u)));
    for (const secret of [...ids, ...joined.map((u) => u.xId), ...joined.map((u) => u.installId), "10.0.", "banned", "frank", "miner_"]) {
      assert.ok(!text.includes(secret), secret);
    }

    // The next day: yesterday's miners show when they last mined.
    env.clock.at(1n, 3600n);
    const later = await call<Invites>(env, "GET", "/v1/invites", undefined, auth(ann));
    assert.equal(later.json.miningToday, 0);
    assert.deepEqual(later.json.invites.map((i) => [i.handle, i.minedToday, i.lastMinedDay]), [["eve", false, "0"], ["dan", false, null], ["carl", false, "0"], ["bob", false, "0"]]);

    const other = await call<Invites>(env, "GET", "/v1/invites", undefined, auth(zed));
    assert.deepEqual([other.json.total, other.json.invites.map((i) => i.handle)], [1, ["frank"]]);
    const none = await call<Invites>(env, "GET", "/v1/invites", undefined, auth(bob!));
    assert.deepEqual([none.json.total, none.json.miningToday, none.json.invites], [0, 0, []]);
    assert.equal((await call(env, "GET", "/v1/invites")).status, 401);
  } finally {
    await env.close();
  }
});

test("invites: fifty to a page, newest first, with the total", async () => {
  const env = await makeEnv();
  try {
    const ann = await readyUser(env, "ann");
    const annId = await idOf(env, ann);
    const base = env.clock.now();
    for (let i = 0; i < 53; i++) await invitee(env, annId, `friend${i}`, base + BigInt(i));
    const page = async (n: number) => call<Invites>(env, "GET", `/v1/invites?page=${n}`, undefined, auth(ann));
    const [one, two, three] = [await page(1), await page(2), await page(3)];
    assert.deepEqual([one.json.total, one.json.invites.length, two.json.invites.length, three.json.invites.length], [53, 50, 3, 0]);
    assert.equal(one.json.invites[0]!.handle, "friend52");
    assert.deepEqual(two.json.invites.map((i) => i.handle), ["friend2", "friend1", "friend0"]);
    assert.deepEqual((await call<Invites>(env, "GET", "/v1/invites", undefined, auth(ann))).json.invites, one.json.invites);
    for (const bad of ["0", "-1", "x", "1.5"]) assert.equal((await page(bad as unknown as number)).status, 400, bad);
  } finally {
    await env.close();
  }
});
