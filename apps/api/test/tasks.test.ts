import { test } from "node:test";
import assert from "node:assert/strict";
import { settleNextDay } from "../src/jobs/settlement.ts";
import { XUnavailable, twitterApiFollows, type FollowChecker } from "../src/services/x-follows.ts";
import { SHARE_TEXTS, shareText } from "../src/tasks.ts";
import { E18, auth, call, makeEnv, mine, readyUser, signUp, type TestEnv, type TestUser } from "./helpers.ts";

const POST = "2125096884025102455";
const TASK_ENV = { SOCIAL_TASKS: "true", X_TASK_POSTS: POST };

class FakeFollows implements FollowChecker {
  answer: boolean | "down" = false;
  asked: string[] = [];
  async follows(a: { xId: string; username: string | null }) {
    this.asked.push(a.xId);
    if (this.answer === "down") throw new XUnavailable("twitterapi.io: 503");
    return this.answer;
  }
}

type TaskView = { eligible: boolean; reason: string | null; boostBps: number; hours: number; tasks: { id: string; kind: string; url: string; opened: boolean; done: boolean; boostEndsAt: string | null }[] };
const list = (env: TestEnv, u: TestUser) => call<TaskView>(env, "GET", "/v1/tasks", undefined, auth(u));
const open = (env: TestEnv, u: TestUser, id: string) => call(env, "POST", `/v1/tasks/${id}/open`, {}, auth(u));
const verify = (env: TestEnv, u: TestUser, id: string) => call<{ done?: boolean; boostEndsAt?: string; error?: string }>(env, "POST", `/v1/tasks/${id}/verify`, {}, auth(u));

test("tasks are off unless SOCIAL_TASKS is set", async () => {
  const env = await makeEnv({ xFollows: new FakeFollows() });
  try {
    const u = await readyUser(env, "a");
    assert.deepEqual((await list(env, u)).json.tasks, []);
    assert.equal((await verify(env, u, "follow")).status, 404);
  } finally {
    await env.close();
  }
});

test("the list: a follow, a repost and a like of each post, and the day's invite post, each opening X", async () => {
  const env = await makeEnv({ env: { ...TASK_ENV, X_TASK_POSTS: `${POST},99`, WEB_ORIGINS: "https://mine.example", WEB_AUTH_REDIRECT: "https://mine.example/auth" }, xFollows: new FakeFollows() });
  try {
    const u = await readyUser(env, "a");
    const day = (await call<{ day: string }>(env, "GET", "/v1/mining/status", undefined, auth(u))).json.day;
    const view = (await list(env, u)).json;
    assert.deepEqual([view.eligible, view.boostBps, view.hours], [true, 500, 6]);
    assert.deepEqual(view.tasks.map((t) => t.id), ["follow", `repost-${POST}`, `like-${POST}`, "repost-99", "like-99", `share-${day}`]);
    const url = Object.fromEntries(["follow", "repost", "like", "share"].map((k) => [k, view.tasks.find((t) => t.kind === k)!.url]));
    assert.equal(url.follow, "https://x.com/intent/follow?screen_name=LongyuNetwork");
    assert.equal(url.repost, `https://x.com/intent/retweet?tweet_id=${POST}`);
    assert.equal(url.like, `https://x.com/intent/like?tweet_id=${POST}`);
    const code = (await call<{ referralCode: string }>(env, "GET", "/v1/me", undefined, auth(u))).json.referralCode;
    const text = decodeURIComponent(url.share!.split("text=")[1]!);
    assert.ok(text.includes("@LongyuNetwork") && text.includes(`https://mine.example/?invite=${code}`), text);
    // Without a way to read X, there is no follow task.
    const bare = await makeEnv({ env: TASK_ENV });
    try {
      const b = await readyUser(bare, "b");
      assert.ok(!(await list(bare, b)).json.tasks.some((t) => t.kind === "follow"));
    } finally {
      await bare.close();
    }
  } finally {
    await env.close();
  }
});

test("the invite post: wordings from X_SHARE_TEXTS or the plain ones, one per person and day", async () => {
  const link = "https://mine.longyu.network/?invite=ABCDEFGH";
  for (const t of SHARE_TEXTS) {
    assert.equal(t.split("{x}").length, 2, t);
    assert.equal(t.split("{link}").length, 2, t);
    // X counts a link as 23 characters; this stays well inside 280 either way.
    assert.ok(t.replace("{x}", "@LongyuNetwork").replace("{link}", link).length <= 200, t);
  }
  const texts = Array.from({ length: 24 }, (_, i) => `post ${i} on {x}: {link}`);
  const users = Array.from({ length: 60 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
  const today = users.map((u) => shareText(texts, u, 7n, "@LongyuNetwork", link));
  assert.ok(new Set(today).size >= 15, "people posting on the same day mostly post different words");
  assert.ok(today.every((t) => t.includes("@LongyuNetwork") && t.includes(link) && !t.includes("{")));
  assert.equal(shareText(texts, users[0]!, 7n, "@LongyuNetwork", link), today[0], "the same all day");
  const days = Array.from({ length: 10 }, (_, d) => shareText(texts, users[0]!, BigInt(d), "@LongyuNetwork", link));
  assert.ok(new Set(days).size >= 5, "and changing from day to day");

  // The setting: refused unless every text holds {x} and {link} once; used for the post when set.
  await assert.rejects(makeEnv({ env: { ...TASK_ENV, X_SHARE_TEXTS: JSON.stringify(["no placeholders"]) } }));
  await assert.rejects(makeEnv({ env: { ...TASK_ENV, X_SHARE_TEXTS: "not json" } }));
  const env = await makeEnv({ env: { ...TASK_ENV, X_SHARE_TEXTS: JSON.stringify(["only one {x} {link}"]) }, xFollows: new FakeFollows() });
  try {
    const u = await readyUser(env, "a");
    const share = (await list(env, u)).json.tasks.find((t) => t.kind === "share")!;
    assert.match(decodeURIComponent(share.url), /only one @LongyuNetwork /);
  } finally {
    await env.close();
  }
});

test("the follow is read from X; the other tasks are confirmed after time on X; each only once", async () => {
  const follows = new FakeFollows();
  const env = await makeEnv({ env: TASK_ENV, xFollows: follows });
  try {
    const u = await readyUser(env, "a");
    // Not following yet, then X is down, then it is.
    assert.equal((await verify(env, u, "follow")).json.error, "not_following");
    follows.answer = "down";
    const down = await verify(env, u, "follow");
    assert.deepEqual([down.status, down.json.error], [503, "x_unavailable"]);
    follows.answer = true;
    const done = await verify(env, u, "follow");
    assert.equal(done.json.done, true);
    assert.equal(BigInt(done.json.boostEndsAt!), env.clock.now() + 6n * 3600n);
    // Confirming again is not another task, and X is not asked again.
    const asked = follows.asked.length;
    assert.equal((await verify(env, u, "follow")).json.boostEndsAt, done.json.boostEndsAt);
    assert.equal(follows.asked.length, asked);

    // A repost: not before it was opened, not straight after, then confirmed.
    const id = `repost-${POST}`;
    assert.equal((await verify(env, u, id)).json.error, "not_confirmed");
    assert.equal((await open(env, u, id)).status, 200);
    env.clock.advance(5n);
    assert.equal((await verify(env, u, id)).json.error, "not_confirmed");
    env.clock.advance(10n);
    assert.equal((await verify(env, u, id)).json.done, true);
    // Opening it again does not move the time it was opened.
    assert.equal((await open(env, u, id)).status, 200);

    const view = (await list(env, u)).json;
    assert.deepEqual(view.tasks.filter((t) => t.done).map((t) => t.id), ["follow", id]);
    assert.deepEqual(view.tasks.filter((t) => t.opened).map((t) => t.id), ["follow", id]);
    assert.equal((await verify(env, u, "repost-1")).status, 404);
    assert.equal((await open(env, u, "repost-1")).status, 404);
  } finally {
    await env.close();
  }
});

test("tasks are for accounts that can mine: a new account is told why, and X is not asked", async () => {
  const follows = new FakeFollows();
  follows.answer = true;
  const env = await makeEnv({ env: TASK_ENV, xFollows: follows });
  try {
    const bare = await signUp(env, "bare");
    const view = (await list(env, bare)).json;
    assert.deepEqual([view.eligible, view.reason], [false, "device_not_attested"]);
    assert.equal((await verify(env, bare, "follow")).json.error, "device_not_attested");
    assert.equal(follows.asked.length, 0);
  } finally {
    await env.close();
  }
});

test("each finished task adds 5% for 6 hours to that mining day: the estimate and settlement agree", async () => {
  const follows = new FakeFollows();
  follows.answer = true;
  const env = await makeEnv({ env: TASK_ENV, xFollows: follows });
  try {
    const a = await readyUser(env, "a");
    const b = await readyUser(env, "b");
    env.clock.at(0n, 1800n);
    await mine(env, a);
    await mine(env, b);
    await verify(env, a, "follow");
    await open(env, a, `like-${POST}`);
    env.clock.advance(20n);
    await verify(env, a, `like-${POST}`);

    // Two tasks: 2 x 500 bps x 6 / 24 h = 250 bps on the day.
    const status = (await call<{ taskBps: number; boostBps: number; estimatedPerHour: string }>(env, "GET", "/v1/mining/status", undefined, auth(a))).json;
    assert.deepEqual([status.taskBps, status.boostBps], [250, 0]);
    const plain = (await call<{ taskBps: number; estimatedPerHour: string }>(env, "GET", "/v1/mining/status", undefined, auth(b))).json;
    assert.equal(plain.taskBps, 0);
    const diff = BigInt(status.estimatedPerHour) - (BigInt(plain.estimatedPerHour) * 10_250n) / 10_000n;
    assert.ok(diff >= -1n && diff <= 1n, `estimate off by ${diff}`);

    env.clock.at(1n, 16n * 60n);
    assert.equal(await settleNextDay(env.deps), 0n);
    const cumulative = async (u: TestUser) =>
      (await env.deps.db.query<{ c: string }>("SELECT cumulative::text AS c FROM ledger_accounts WHERE address = $1", [u.wallet.address])).rows[0]?.c;
    assert.equal(await cumulative(a), ((24n * E18 * 10_250n) / 10_000n).toString(), "24 x 1.025");
    assert.equal(await cumulative(b), (24n * E18).toString());
  } finally {
    await env.close();
  }
});

test("twitterapi.io: newest followers are read once for everyone; an older follower is asked about by name", async () => {
  const calls: string[] = [];
  const fake = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    calls.push(u);
    assert.equal((init?.headers as Record<string, string>)["x-api-key"], "key-0123456789abcdef");
    if (u.includes("/twitter/user/followers")) return new Response(JSON.stringify({ status: "success", followers: [{ id: "111" }, { id: "222" }] }));
    if (u.includes("source_user_name=old")) return new Response(JSON.stringify({ status: "success", data: { following: true, followed_by: false } }));
    if (u.includes("source_user_name=nope")) return new Response(JSON.stringify({ status: "success", data: { following: false, followed_by: false } }));
    return new Response("{}", { status: 402 });
  }) as typeof fetch;
  const x = twitterApiFollows({ apiKey: "key-0123456789abcdef", account: "LongyuNetwork", baseUrl: "https://tapi.example" }, fake);
  assert.equal(await x.follows({ xId: "111", username: "new" }), true);
  assert.equal(await x.follows({ xId: "222", username: "new2" }), true);
  assert.equal(calls.filter((c) => c.includes("/followers")).length, 1, "the newest followers are reused");
  assert.ok(calls[0]!.startsWith("https://tapi.example/twitter/user/followers?userName=LongyuNetwork&pageSize=200"));
  assert.equal(await x.follows({ xId: "333", username: "old" }), true);
  assert.equal(await x.follows({ xId: "333", username: "old" }), true);
  assert.equal(calls.filter((c) => c.includes("check_follow_relationship")).length, 1, "a confirmed follower is remembered");
  assert.equal(await x.follows({ xId: "444", username: "nope" }), false);
  await assert.rejects(x.follows({ xId: "555", username: "broke" }), XUnavailable);
});

test("comment tasks: listed for apps that ask for them, opening X's reply box, confirmed like the others", async () => {
  const env = await makeEnv({ env: TASK_ENV, xFollows: new FakeFollows() });
  try {
    const u = await readyUser(env, "a");
    // Older apps do not ask, and get the list they know.
    assert.ok(!(await list(env, u)).json.tasks.some((t) => t.kind === "reply"));
    const view = (await call<TaskView>(env, "GET", "/v1/tasks?with=reply", undefined, auth(u))).json;
    const reply = view.tasks.find((t) => t.kind === "reply")!;
    assert.equal(reply.id, `reply-${POST}`);
    assert.equal(reply.url, `https://x.com/intent/post?in_reply_to=${POST}`);
    assert.deepEqual(view.tasks.map((t) => t.kind).slice(0, 4), ["follow", "repost", "like", "reply"]);
    // Confirmed after time on X, as a repost is; any app may open and confirm it.
    assert.equal((await verify(env, u, reply.id)).json.error, "not_confirmed");
    assert.equal((await open(env, u, reply.id)).status, 200);
    env.clock.advance(15n);
    assert.equal((await verify(env, u, reply.id)).json.done, true);
  } finally {
    await env.close();
  }
});

test("Telegram tasks: by default only the channel is a task", async () => {
  const env = await makeEnv({ env: TASK_ENV, xFollows: new FakeFollows() });
  try {
    const u = await readyUser(env, "a");
    const view = (await call<TaskView>(env, "GET", "/v1/tasks?with=reply,telegram", undefined, auth(u))).json;
    assert.deepEqual(view.tasks.filter((t) => t.kind === "tg_group" || t.kind === "tg_channel").map((t) => t.id), ["tg-channel"]);
  } finally {
    await env.close();
  }
});

test("Telegram tasks: joining LONGYU's group and channel, listed for apps that ask, each done once", async () => {
  const env = await makeEnv({ env: { ...TASK_ENV, TELEGRAM_GROUP_URL: "https://t.me/LongyuNetwork_chat" }, xFollows: new FakeFollows() });
  try {
    const u = await readyUser(env, "a");
    // Apps that do not ask get the list they know.
    assert.ok(!(await list(env, u)).json.tasks.some((t) => t.kind === "tg_group" || t.kind === "tg_channel"));
    const view = (await call<TaskView>(env, "GET", "/v1/tasks?with=reply,telegram", undefined, auth(u))).json;
    const group = view.tasks.find((t) => t.kind === "tg_group")!;
    const channel = view.tasks.find((t) => t.kind === "tg_channel")!;
    assert.deepEqual([group.id, group.url], ["tg-group", "https://t.me/LongyuNetwork_chat"]);
    assert.deepEqual([channel.id, channel.url], ["tg-channel", "https://t.me/LongyuNetwork_BNB"]);
    assert.ok(view.tasks.some((t) => t.kind === "reply"));
    // Confirmed after time on Telegram, like the X tasks, and only once.
    const early = await verify(env, u, group.id);
    assert.deepEqual([early.json.error, (early.json as { message?: string }).message], ["not_confirmed", "Join on Telegram, then verify again"]);
    assert.equal((await open(env, u, group.id)).status, 200);
    env.clock.advance(15n);
    assert.equal((await verify(env, u, group.id)).json.done, true);
    const again = (await call<TaskView>(env, "GET", "/v1/tasks?with=reply,telegram", undefined, auth(u))).json;
    assert.equal(again.tasks.find((t) => t.id === "tg-group")!.done, true);
    assert.equal(again.tasks.find((t) => t.id === "tg-channel")!.done, false);
  } finally {
    await env.close();
  }
});
