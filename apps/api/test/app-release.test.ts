import assert from "node:assert/strict";
import { test } from "node:test";
import { ADMIN_KEYS, call, makeEnv, signUp } from "./helpers.ts";

const alice = { "x-admin-key": ADMIN_KEYS.alice };

test("the Android release: what apps from 1.1.2 compare themselves with, nothing announced by default", async () => {
  const none = await makeEnv();
  try {
    assert.deepEqual((await call(none, "GET", "/v1/app/android")).json, { version: null, code: 0, minCode: 0, url: "https://mine.longyu.network/download/android" });
  } finally {
    await none.close();
  }
  const env = await makeEnv({ env: { ANDROID_LATEST_VERSION: "1.1.2", ANDROID_LATEST_CODE: "13", ANDROID_MIN_CODE: "11" } });
  try {
    const r = await call(env, "GET", "/v1/app/android");
    assert.deepEqual(r.json, { version: "1.1.2", code: 13, minCode: 11, url: "https://mine.longyu.network/download/android" });
  } finally {
    await env.close();
  }
});

test("an announcement goes once to every phone that allowed notifications, from an admin only", async () => {
  const env = await makeEnv();
  try {
    const a = await signUp(env, "a");
    const b = await signUp(env, "b");
    const ids = (await env.deps.db.query<{ id: string }>("SELECT id FROM users ORDER BY created_at")).rows.map((r) => r.id);
    assert.equal(ids.length, 2, `${a.name} and ${b.name}`);
    for (const [i, id] of ids.entries()) await env.deps.db.query("INSERT INTO push_tokens (user_id, token, created_at) VALUES ($1, $2, 1)", [id, `ExponentPushToken[phone-${i}]`]);
    const message = { title: "LONGYU MINE 1.1.2", body: "A new version is out. Download it at mine.longyu.network/download/android" };
    assert.equal((await call(env, "POST", "/v1/admin/announce", message)).status, 401);
    assert.equal(env.pushes.length, 0);
    assert.deepEqual((await call(env, "POST", "/v1/admin/announce", message, alice)).json, { phones: 2 });
    assert.deepEqual(env.pushes.map((p) => p.to).sort(), ["ExponentPushToken[phone-0]", "ExponentPushToken[phone-1]"]);
    assert.ok(env.pushes.every((p) => p.title === message.title && p.body === message.body));
    assert.equal((await call(env, "POST", "/v1/admin/announce", { title: "x", body: "y" }, alice)).status, 400);
  } finally {
    await env.close();
  }
});
