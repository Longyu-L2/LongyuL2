import { test } from "node:test";
import assert from "node:assert/strict";
import { base32Decode, base32Encode, newTotpSecret, totpAt, totpStep, totpUri } from "../src/lib/totp.ts";
import { sendAlerts } from "../src/jobs/alerts.ts";
import { clearHealthCache } from "../src/modules/health.ts";
import type { ChainMonitor, MonitorCheck } from "../src/services/monitor.ts";
import { ADMIN_KEYS, call, makeEnv } from "./helpers.ts";
import { logRequest } from "../src/app.ts";
import { sha256PlainHex } from "../src/lib/util.ts";

const SECRET = newTotpSecret();
const OTHER = newTotpSecret();
const TOTP_ENV = { ADMIN_TOTP: `alice:${SECRET},bob:${OTHER}` };
const codeAt = (secret: string, seconds: bigint) => totpAt(base32Decode(secret), seconds / 30n);
const key = (k: string) => ({ "x-admin-key": k });
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

test("codes: RFC 6238's own test vector, base32 both ways, one step of slack, and the setup address", () => {
  // RFC 6238, SHA-1, secret "12345678901234567890", T = 59 s: 94287082 for eight digits.
  const rfc = Buffer.from("12345678901234567890");
  assert.equal(totpAt(rfc, 1n, 8), "94287082");
  assert.equal(totpAt(rfc, 1n), "287082");
  assert.deepEqual(base32Decode(base32Encode(rfc)), rfc);
  assert.equal(base32Encode(rfc), "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  const now = 1_800_000_000n;
  const secret = base32Decode(SECRET);
  for (const shift of [-30n, 0n, 30n]) assert.equal(totpStep(secret, totpAt(secret, (now + shift) / 30n), now), (now + shift) / 30n);
  assert.equal(totpStep(secret, totpAt(secret, (now + 90n) / 30n), now), null, "three steps away is refused");
  assert.equal(totpStep(secret, "12345", now), null);
  assert.equal(totpStep(secret, "abcdef", now), null);
  assert.match(totpUri("LONGYU Admin", "alice", SECRET), /^otpauth:\/\/totp\/LONGYU%20Admin%3Aalice\?secret=[A-Z2-7]+&issuer=LONGYU%20Admin/);
});

test("admin sign-in: key and code give a session; the key alone opens only stats, health and the X lookup", async () => {
  const env = await makeEnv({ env: TOTP_ENV });
  try {
    const now = env.clock.now();
    // The key alone: read-only routes only.
    assert.equal((await call(env, "GET", "/v1/admin/stats", undefined, key(ADMIN_KEYS.alice))).status, 200);
    assert.equal((await call(env, "GET", "/v1/admin/health", undefined, key(ADMIN_KEYS.alice))).status !== 401, true);
    const lookup = await call(env, "GET", "/v1/admin/lookup/x/nobody_here", undefined, key(ADMIN_KEYS.alice));
    assert.deepEqual([lookup.status, lookup.json], [200, { found: false }]);
    assert.equal((await call(env, "GET", "/v1/admin/lookup/x/nobody_here")).status, 401);
    const flags = await call(env, "GET", "/v1/admin/flags", undefined, key(ADMIN_KEYS.alice));
    assert.deepEqual([flags.status, flags.json.error], [401, "admin_session_required"]);

    // A wrong code, a wrong key and no code are refused alike, and recorded.
    for (const body of [{ key: ADMIN_KEYS.alice, code: "000000" }, { key: "x".repeat(40), code: codeAt(SECRET, now) }, { key: ADMIN_KEYS.alice }]) {
      const r = await call(env, "POST", "/v1/admin/login", body);
      assert.deepEqual([r.status, r.json.error], [401, "admin_login_failed"], JSON.stringify(body).slice(0, 40));
    }
    // Bob's code does not open Alice's key.
    assert.equal((await call(env, "POST", "/v1/admin/login", { key: ADMIN_KEYS.alice, code: codeAt(OTHER, now) })).status, 401);

    const ok = await call<{ token: string; admin: string; expiresAt: string; secondFactor: boolean }>(env, "POST", "/v1/admin/login", { key: ADMIN_KEYS.alice, code: codeAt(SECRET, now) });
    assert.equal(ok.status, 200);
    assert.deepEqual([ok.json.admin, ok.json.secondFactor, BigInt(ok.json.expiresAt) - now], ["alice", true, 14_400n]);
    assert.match(ok.json.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await call(env, "GET", "/v1/admin/flags", undefined, bearer(ok.json.token))).status, 200);
    assert.equal((await call<{ admin: string }>(env, "GET", "/v1/admin/me", undefined, bearer(ok.json.token))).json.admin, "alice");

    // The same code works once.
    assert.equal((await call(env, "POST", "/v1/admin/login", { key: ADMIN_KEYS.alice, code: codeAt(SECRET, now) })).status, 401);
    // A made-up or ended session is refused.
    assert.equal((await call(env, "GET", "/v1/admin/flags", undefined, bearer("A".repeat(43)))).status, 401);
    assert.equal((await call(env, "GET", "/v1/admin/flags", undefined, bearer("short"))).status, 401);

    const access = await call<{ logins: { ok: boolean; reason: string | null }[]; sessions: { current: boolean }[] }>(env, "GET", "/v1/admin/access", undefined, bearer(ok.json.token));
    assert.equal(access.json.sessions.filter((s) => s.current).length, 1);
    assert.deepEqual(access.json.logins.map((l) => l.reason).reverse(), ["code", "key", "code", "code", null, "code_reused"]);

    assert.equal((await call(env, "POST", "/v1/admin/logout", {}, bearer(ok.json.token))).status, 200);
    assert.equal((await call(env, "GET", "/v1/admin/flags", undefined, bearer(ok.json.token))).status, 401, "signed out");

    // Sessions end on their own. (Five failures above lock this address for fifteen minutes first.)
    env.clock.advance(16n * 60n);
    const again = await call<{ token: string }>(env, "POST", "/v1/admin/login", { key: ADMIN_KEYS.alice, code: codeAt(SECRET, env.clock.now()) });
    assert.equal(again.status, 200);
    env.clock.advance(14_401n);
    assert.equal((await call(env, "GET", "/v1/admin/flags", undefined, bearer(again.json.token))).status, 401, "expired");
  } finally {
    await env.close();
  }
});

test("admin sign-in: five failures from one address lock it out for fifteen minutes", async () => {
  const env = await makeEnv({ env: TOTP_ENV });
  try {
    for (let i = 0; i < 5; i++) assert.equal((await call(env, "POST", "/v1/admin/login", { key: ADMIN_KEYS.alice, code: "000000" })).status, 401);
    const locked = await call(env, "POST", "/v1/admin/login", { key: ADMIN_KEYS.alice, code: codeAt(SECRET, env.clock.now()) });
    assert.deepEqual([locked.status, locked.json.error], [429, "admin_login_locked"], "even with the right code");
    env.clock.advance(16n * 60n);
    assert.equal((await call(env, "POST", "/v1/admin/login", { key: ADMIN_KEYS.alice, code: codeAt(SECRET, env.clock.now()) })).status, 200);
  } finally {
    await env.close();
  }
});

test("admin sign-in: sign out everywhere ends every session", async () => {
  const env = await makeEnv({ env: TOTP_ENV });
  try {
    const a = await call<{ token: string }>(env, "POST", "/v1/admin/login", { key: ADMIN_KEYS.alice, code: codeAt(SECRET, env.clock.now()) });
    const b = await call<{ token: string }>(env, "POST", "/v1/admin/login", { key: ADMIN_KEYS.bob, code: codeAt(OTHER, env.clock.now()) });
    assert.equal((await call<{ revoked: number }>(env, "POST", "/v1/admin/sessions/revoke", {}, bearer(a.json.token))).json.revoked, 2);
    for (const t of [a.json.token, b.json.token]) assert.equal((await call(env, "GET", "/v1/admin/flags", undefined, bearer(t))).status, 401);
  } finally {
    await env.close();
  }
});

test("without ADMIN_TOTP the key works as before, and sign-in gives a session without a code", async () => {
  const env = await makeEnv();
  try {
    assert.equal((await call(env, "GET", "/v1/admin/flags", undefined, key(ADMIN_KEYS.alice))).status, 200);
    const s = await call<{ token: string; secondFactor: boolean }>(env, "POST", "/v1/admin/login", { key: ADMIN_KEYS.alice });
    assert.deepEqual([s.status, s.json.secondFactor], [200, false]);
    assert.equal((await call(env, "GET", "/v1/admin/flags", undefined, bearer(s.json.token))).status, 200);
  } finally {
    await env.close();
  }
  await assert.rejects(makeEnv({ env: { ADMIN_TOTP: `carol:${SECRET}` } }), /ADMIN_TOTP/);
});

test("alerts: a check turning critical is sent once, again after 30 minutes, and when it clears", async () => {
  let checks: MonitorCheck[] = [{ group: "Bridge", name: "watchtower", status: "ok", detail: "every check ok" }];
  const monitor: ChainMonitor = { checks: async () => checks, accept: async () => undefined };
  const env = await makeEnv({ monitor });
  try {
    const sent = () => env.notices.map((n) => n.text).join("\n");
    await sendAlerts(env.deps);
    assert.ok(!sent().includes("watchtower"));
    checks = [{ group: "Bridge", name: "watchtower", status: "critical", detail: "not answering" }];
    clearHealthCache(env.deps);
    await sendAlerts(env.deps);
    assert.match(sent(), /CRITICAL · Bridge · watchtower: not answering/);
    const n = env.notices.length;
    env.clock.advance(60n);
    await sendAlerts(env.deps);
    assert.equal(env.notices.length, n, "not again within 30 minutes");
    env.clock.advance(1800n);
    await sendAlerts(env.deps);
    assert.equal(env.notices.length, n + 1, "again after 30 minutes");
    checks = [{ group: "Bridge", name: "watchtower", status: "ok", detail: "every check ok" }];
    await sendAlerts(env.deps);
    assert.match(env.notices.at(-1)!.text, /Resolved · Bridge · watchtower/);
    // The monitor's checks show in the health report, with their group.
    const health = await call<{ checks: { name: string; group: string }[] }>(env, "GET", "/v1/admin/health", undefined, key(ADMIN_KEYS.alice));
    assert.equal(health.json.checks.find((c) => c.name === "watchtower")?.group, "Bridge");
    assert.ok(health.json.checks.every((c) => typeof c.group === "string"));
  } finally {
    await env.close();
  }
});

test("admin gate: without it the console and every admin route are a missing page; the unlock link leaves a cookie that opens them", async () => {
  const GATE = "gate-0123456789-abcdefghijklmnopqrstuvwxyz";
  const MONITOR = "monitor-key-0123456789abcdef";
  const env = await makeEnv({ env: { ...TOTP_ENV, ADMIN_GATE: GATE, MONITOR_KEY_SHA256: sha256PlainHex(MONITOR) } });
  try {
    const missing = await env.app.inject({ method: "GET", url: "/no-such-page" });
    const same = async (method: "GET" | "POST", url: string, headers: Record<string, string> = {}) => {
      const r = await env.app.inject({ method, url, headers });
      assert.equal(r.statusCode, 404, url);
      assert.deepEqual({ ...r.json<object>(), message: "" }, { ...missing.json<object>(), message: "" }, `${url} looks like any missing page`);
    };
    for (const url of ["/admin", "/admin/", "/admin/app.js", "/v1/admin/me", "/v1/admin/stats", "/v1/admin/health", "/%61dmin", "/admin/open/wrong-gate-0123456789-abcdefghijklmn"]) await same("GET", url);
    await same("POST", "/v1/admin/login");
    // An admin key or a wrong cookie is not the gate.
    await same("GET", "/v1/admin/stats", key(ADMIN_KEYS.alice));
    await same("GET", "/admin", { cookie: "__Host-longyu_admin=00" });
    // The rest of the API is as it was.
    assert.equal((await env.app.inject({ method: "GET", url: "/health" })).statusCode, 200);

    const open = await env.app.inject({ method: "GET", url: `/admin/open/${GATE}` });
    assert.deepEqual([open.statusCode, open.headers.location], [303, "/admin"]);
    const set = String(open.headers["set-cookie"]);
    assert.match(set, /^__Host-longyu_admin=[0-9a-f]{64}; Path=\/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax$/);
    assert.ok(!set.includes(GATE), "the cookie holds a digest, not the gate");
    const cookie = { cookie: `other=1; ${set.split(";")[0]}` };
    assert.equal((await env.app.inject({ method: "GET", url: "/admin", headers: cookie })).statusCode, 200);
    const me = await call(env, "GET", "/v1/admin/me", undefined, cookie);
    assert.equal(me.status, 401, "behind the gate the key and the code are still asked for");
    assert.equal((await call(env, "GET", "/v1/admin/stats", undefined, { ...cookie, ...key(ADMIN_KEYS.alice) })).status, 200);
    // A script sends the gate itself; an uptime monitor's key reaches the health report only.
    assert.equal((await call(env, "GET", "/v1/admin/stats", undefined, { "x-admin-gate": GATE, ...key(ADMIN_KEYS.alice) })).status, 200);
    assert.notEqual((await call(env, "GET", "/v1/admin/health", undefined, { "x-monitor-key": MONITOR })).status, 404);
    await same("GET", "/v1/admin/stats", { "x-monitor-key": MONITOR });
    // The unlock link's gate is never logged.
    assert.equal(logRequest({ method: "GET", url: `/admin/open/${GATE}`, headers: {}, host: "api", ip: "1.2.3.4" } as never).url, "/admin/open/-");
  } finally {
    await env.close();
  }
});
