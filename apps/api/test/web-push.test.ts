import { test } from "node:test";
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import webpush from "web-push";
import { loadConfig } from "../src/config.ts";
import { SESSION_ENDED_PUSH, sendReminders } from "../src/jobs/chain-jobs.ts";
import { MAX_WEB_PUSH, isPushEndpoint } from "../src/modules/web-push.ts";
import { webPushSender } from "../src/services/external.ts";
import { auth, call, makeEnv, mine, readyUser, signUp, type TestEnv, type TestUser } from "./helpers.ts";

/** A VAPID key pair as `web-push generate-vapid-keys` makes one: the private key always 32 bytes. */
function vapid() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const key = ecdh.getPrivateKey();
  return {
    WEB_PUSH_PUBLIC_KEY: ecdh.getPublicKey().toString("base64url"),
    WEB_PUSH_PRIVATE_KEY: Buffer.concat([Buffer.alloc(32 - key.length), key]).toString("base64url"),
    WEB_PUSH_SUBJECT: "mailto:ops@longyu.network",
  };
}
const VAPID = vapid();

/** What a browser's PushSubscription.toJSON() holds. */
function browser(endpoint: string) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { endpoint, expirationTime: null, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
}
const fcm = (n: number | string) => `https://fcm.googleapis.com/fcm/send/device-${n}:APA91b${"x".repeat(40)}`;

const subscribe = (env: TestEnv, u: TestUser, body: unknown) => call(env, "POST", "/v1/push/web/subscribe", body, auth(u));
const endpointsOf = async (env: TestEnv, u: TestUser) =>
  (await env.deps.db.query<{ endpoint: string }>(
    "SELECT w.endpoint FROM web_push_subscriptions w JOIN users u ON u.id = w.user_id WHERE u.x_username = $1 ORDER BY w.created_at",
    [u.name],
  )).rows.map((r) => r.endpoint);

test("web push is off without its settings", async () => {
  const env = await makeEnv();
  try {
    const u = await signUp(env, "a");
    assert.deepEqual([(await call(env, "GET", "/v1/push/web/key")).status, (await call(env, "GET", "/v1/push/web/key")).json.error], [404, "web_push_off"]);
    assert.equal((await call(env, "POST", "/v1/push/web/subscribe", browser(fcm(1)))).status, 401);
    const off = await subscribe(env, u, browser(fcm(1)));
    assert.deepEqual([off.status, off.json.error], [404, "web_push_off"]);
    // A browser can still take itself off.
    assert.equal((await call(env, "POST", "/v1/push/web/unsubscribe", { endpoint: fcm(1) }, auth(u))).status, 200);
  } finally {
    await env.close();
  }
});

test("web push settings: all three or none, one key pair, and a contact", () => {
  const base = { JWT_SECRET: "x".repeat(40), RPC_URL: "http://127.0.0.1:1", CHAIN_ID: "1", DISTRIBUTOR_ADDRESS: "0x0000000000000000000000000000000000000001" };
  assert.equal(loadConfig(base).WEB_PUSH_PUBLIC_KEY, undefined);
  assert.equal(loadConfig({ ...base, ...VAPID }).WEB_PUSH_PUBLIC_KEY, VAPID.WEB_PUSH_PUBLIC_KEY);
  assert.equal(loadConfig({ ...base, ...VAPID, WEB_PUSH_SUBJECT: "https://longyu.network" }).WEB_PUSH_SUBJECT, "https://longyu.network");
  assert.throws(() => loadConfig({ ...base, WEB_PUSH_PUBLIC_KEY: VAPID.WEB_PUSH_PUBLIC_KEY }), /set together/);
  assert.throws(() => loadConfig({ ...base, ...VAPID, WEB_PUSH_SUBJECT: "", WEB_PUSH_PRIVATE_KEY: "" }), /set together/);
  // Each key from another pair: a push service would refuse every reminder.
  const other = vapid();
  assert.throws(() => loadConfig({ ...base, ...VAPID, WEB_PUSH_PRIVATE_KEY: other.WEB_PUSH_PRIVATE_KEY }), /one VAPID key pair/);
  for (const bad of [{ WEB_PUSH_PUBLIC_KEY: "abc" }, { WEB_PUSH_PRIVATE_KEY: `${VAPID.WEB_PUSH_PRIVATE_KEY}=` }, { WEB_PUSH_SUBJECT: "ops@longyu.network" },
    { WEB_PUSH_SUBJECT: "http://longyu.network" }, { WEB_PUSH_SUBJECT: "mailto:nobody" }]) {
    assert.throws(() => loadConfig({ ...base, ...VAPID, ...bad }), new RegExp(Object.keys(bad)[0]!));
  }
});

test("web push subscriptions: checked, kept per account up to five, moved with the browser", async () => {
  const env = await makeEnv({ env: VAPID });
  try {
    const key = await call<{ publicKey: string }>(env, "GET", "/v1/push/web/key");
    assert.deepEqual([key.status, key.json.publicKey], [200, VAPID.WEB_PUSH_PUBLIC_KEY]);
    const a = await signUp(env, "a");
    const b = await signUp(env, "b");

    const good = browser(fcm(1));
    for (const [why, body] of [
      ["http", { ...good, endpoint: "http://fcm.googleapis.com/fcm/send/x" }],
      ["not a push service", { ...good, endpoint: "https://example.com/push" }],
      ["a look-alike host", { ...good, endpoint: "https://fcm.googleapis.com.example.com/x" }],
      ["an inside address", { ...good, endpoint: "https://10.0.0.1/push" }],
      ["a port", { ...good, endpoint: "https://fcm.googleapis.com:8443/x" }],
      ["credentials", { ...good, endpoint: "https://u:p@fcm.googleapis.com/x" }],
      ["too long", { ...good, endpoint: `https://fcm.googleapis.com/${"x".repeat(1100)}` }],
      ["a short key", { ...good, keys: { ...good.keys, p256dh: randomBytes(33).toString("base64url") } }],
      ["a key that is not a point", { ...good, keys: { ...good.keys, p256dh: Buffer.concat([Buffer.from([2]), randomBytes(64)]).toString("base64url") } }],
      ["a long secret", { ...good, keys: { ...good.keys, auth: randomBytes(32).toString("base64url") } }],
      ["no keys", { endpoint: good.endpoint }],
    ] as const) {
      const r = await subscribe(env, a, body);
      assert.deepEqual([r.status, r.json.error], [400, "invalid_request"], why);
    }
    assert.deepEqual(await endpointsOf(env, a), []);
    for (const endpoint of [
      "https://updates.push.services.mozilla.com/wpush/v2/gAAAAA",
      "https://wns2-par02p.notify.windows.com/w/?token=BQYAAA",
      "https://web.push.apple.com/QGuQyavXutnMH",
    ]) assert.ok(isPushEndpoint(endpoint), endpoint);
    // Padding, as some browsers write it, is taken off.
    const padded = browser(fcm(0));
    assert.equal((await subscribe(env, a, { ...padded, keys: { p256dh: `${padded.keys.p256dh}=`, auth: `${padded.keys.auth}==` } })).status, 200);
    const row = (await env.deps.db.query<{ p256dh: string; auth: string }>("SELECT p256dh, auth FROM web_push_subscriptions")).rows[0]!;
    assert.deepEqual(row, { p256dh: padded.keys.p256dh, auth: padded.keys.auth });

    for (let n = 1; n <= MAX_WEB_PUSH + 1; n++) {
      env.clock.advance(10n);
      assert.equal((await subscribe(env, a, browser(fcm(n)))).status, 200);
    }
    assert.deepEqual(await endpointsOf(env, a), [2, 3, 4, 5, 6].map(fcm), "the newest five");
    // Another account signing in on the same browser takes its reminders.
    env.clock.advance(10n);
    assert.equal((await subscribe(env, b, browser(fcm(4)))).status, 200);
    assert.deepEqual(await endpointsOf(env, b), [fcm(4)]);
    assert.deepEqual(await endpointsOf(env, a), [2, 3, 5, 6].map(fcm));
    // An account takes off only its own browsers.
    assert.equal((await call(env, "POST", "/v1/push/web/unsubscribe", { endpoint: fcm(2) }, auth(b))).status, 200);
    assert.deepEqual(await endpointsOf(env, a), [2, 3, 5, 6].map(fcm));
    assert.equal((await call(env, "POST", "/v1/push/web/unsubscribe", { endpoint: fcm(2) }, auth(a))).status, 200);
    assert.deepEqual(await endpointsOf(env, a), [3, 5, 6].map(fcm));
    assert.equal((await call(env, "POST", "/v1/push/web/unsubscribe", { endpoint: fcm(3) })).status, 401);
    assert.equal((await call(env, "POST", "/v1/push/web/unsubscribe", {}, auth(a))).status, 400);
  } finally {
    await env.close();
  }
});

test("reminders reach each subscribed browser once per session, and browsers their push service dropped are forgotten", async () => {
  const env = await makeEnv({ env: VAPID });
  try {
    const u = await readyUser(env, "u");
    const web = await readyUser(env, "web");
    const early = await readyUser(env, "early");
    await call(env, "POST", "/v1/push/register", { token: "ExponentPushToken[phone]" }, auth(u));
    for (const endpoint of [fcm("ok"), fcm("gone"), fcm("down")]) assert.equal((await subscribe(env, u, browser(endpoint))).status, 200);
    assert.equal((await subscribe(env, web, browser(fcm("web")))).status, 200);
    assert.equal((await subscribe(env, early, browser(fcm("early")))).status, 200);
    env.webPushGone.add(fcm("gone"));
    env.webPushDown.add(fcm("down"));

    env.clock.at(0n, 3600n);
    await mine(env, u);
    await mine(env, web);
    env.clock.advance(3n * 3600n);
    await mine(env, early);
    env.clock.at(1n, 3600n + 60n);
    // Nothing is due before a session has run its 24 hours.
    env.clock.advance(-120n);
    assert.equal(await sendReminders(env.deps), 0);
    env.clock.advance(120n);

    assert.equal(await sendReminders(env.deps), 2, "u and web; early's session runs on");
    assert.deepEqual(env.webPushes.map((p) => p.to.endpoint).sort(), [fcm("ok"), fcm("web")].sort());
    for (const p of env.webPushes) {
      assert.equal(p.payload, SESSION_ENDED_PUSH);
      assert.deepEqual(JSON.parse(p.payload), { kind: "session-ended", title: "Mining session ended", body: "Tap to start your next session." });
    }
    assert.deepEqual(env.pushes.map((p) => p.to), ["ExponentPushToken[phone]"]);
    // The dropped browser is forgotten; the one whose push service was down is kept for next time.
    assert.deepEqual((await endpointsOf(env, u)).sort(), [fcm("ok"), fcm("down")].sort());

    // Once per session, on every channel.
    assert.equal(await sendReminders(env.deps), 0);
    assert.equal(env.webPushes.length, 2);
    assert.equal(env.pushes.length, 1);

    env.clock.advance(3n * 3600n);
    assert.equal(await sendReminders(env.deps), 1);
    assert.deepEqual(env.webPushes.at(-1)!.to.endpoint, fcm("early"));
  } finally {
    await env.close();
  }
});

test("without a web push sender, browsers are not looked for and phones are reminded as before", async () => {
  const env = await makeEnv({ env: VAPID });
  try {
    const u = await readyUser(env, "u");
    const web = await readyUser(env, "web");
    await call(env, "POST", "/v1/push/register", { token: "ExponentPushToken[phone]" }, auth(u));
    assert.equal((await subscribe(env, web, browser(fcm("web")))).status, 200);
    env.deps.webPush = undefined;
    env.clock.at(0n, 3600n);
    await mine(env, u);
    await mine(env, web);
    env.clock.advance(24n * 3600n + 60n);
    assert.equal(await sendReminders(env.deps), 1);
    assert.deepEqual(env.pushes.map((p) => p.to), ["ExponentPushToken[phone]"]);
    assert.equal(env.webPushes.length, 0);
    // The browser's session is still unreminded, for when the sender is back.
    assert.equal((await env.deps.db.query("SELECT 1 FROM reminders")).rows.length, 1);
  } finally {
    await env.close();
  }
});

test("the web push sender reports a dropped subscription as gone, and keeps the address out of its errors", async () => {
  const send = webpush.sendNotification;
  const seen: { endpoint: string; payload: unknown; options: unknown }[] = [];
  let answer: number | null = null;
  (webpush as { sendNotification: unknown }).sendNotification = async (sub: { endpoint: string }, payload: unknown, options: unknown) => {
    seen.push({ endpoint: sub.endpoint, payload, options });
    if (answer !== null) throw new webpush.WebPushError("Received unexpected response code", answer, {}, "", sub.endpoint);
    return { statusCode: 201, body: "", headers: {} };
  };
  try {
    const sender = webPushSender({ publicKey: VAPID.WEB_PUSH_PUBLIC_KEY, privateKey: VAPID.WEB_PUSH_PRIVATE_KEY, subject: VAPID.WEB_PUSH_SUBJECT });
    const sub = browser(fcm("secret-device"));
    const target = { endpoint: sub.endpoint, ...sub.keys };
    assert.equal(await sender.send(target, SESSION_ENDED_PUSH), "sent");
    assert.deepEqual(seen[0], {
      endpoint: sub.endpoint,
      payload: SESSION_ENDED_PUSH,
      options: {
        vapidDetails: { subject: VAPID.WEB_PUSH_SUBJECT, publicKey: VAPID.WEB_PUSH_PUBLIC_KEY, privateKey: VAPID.WEB_PUSH_PRIVATE_KEY },
        TTL: 12 * 3600,
        timeout: 10_000,
      },
    });
    for (const status of [404, 410]) {
      answer = status;
      assert.equal(await sender.send(target, SESSION_ENDED_PUSH), "gone");
    }
    answer = 429;
    await assert.rejects(sender.send(target, SESSION_ENDED_PUSH), (e: Error) => e.message === "web push failed: 429" && !e.message.includes("secret-device"));
  } finally {
    (webpush as { sendNotification: unknown }).sendNotification = send;
  }
});
