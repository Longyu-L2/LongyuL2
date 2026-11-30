import { test } from "node:test";
import assert from "node:assert/strict";
import { REMINDER_DELAY_MS, reminderText, reminderTime, sameKey, vapidKeyBytes } from "./session-reminder.ts";
import { translator } from "./i18n.ts";

test("a reminder is set for the session's end on the server's clock, a little after it", () => {
  const now = 1_700_000_000_000;
  const endsAt = String(1_700_000_000 + 86_400);
  assert.deepEqual(reminderTime(endsAt, 0, now), new Date(Number(endsAt) * 1000 + REMINDER_DELAY_MS));
  // The server's clock is two minutes ahead of the device's: the end comes two minutes sooner here.
  assert.deepEqual(reminderTime(endsAt, 120_000, now), new Date(Number(endsAt) * 1000 - 120_000 + REMINDER_DELAY_MS));
  // An end already past sets nothing, nor does an end that is not a time.
  assert.equal(reminderTime(String(1_700_000_000 - 60), 0, now), null);
  assert.equal(reminderTime(String(1_700_000_000 - 30), 0, now), null);
  for (const bad of ["", "-5", "1.5", "abc", "9".repeat(13)]) assert.equal(reminderTime(bad, 0, now), null, bad);
  assert.equal(reminderTime(endsAt, Number.NaN, now), null);
});

test("the reminder speaks the app's language", () => {
  assert.deepEqual(reminderText(translator("en")), { title: "Mining session ended", body: "Tap to start your next session.", channel: "Session reminders" });
  assert.deepEqual(reminderText(translator("zh-Hans")), { title: "本次挖矿已结束", body: "轻点开始下一次挖矿。", channel: "挖矿提醒" });
  assert.equal(reminderText(translator("zh-Hant")).title, "本次挖礦已結束");
});

test("the API's key becomes the bytes a browser subscribes with, and a subscription is matched to it", () => {
  const raw = new Uint8Array(65).map((_, i) => (i === 0 ? 4 : (i * 37) % 256));
  const key = Buffer.from(raw).toString("base64url");
  assert.equal(key.length, 87);
  const bytes = vapidKeyBytes(key);
  assert.deepEqual([...bytes], [...raw]);
  assert.ok(bytes.buffer instanceof ArrayBuffer);
  assert.ok(sameKey(raw.buffer, key));
  const other = raw.slice();
  other[64] = (other[64]! + 1) % 256;
  assert.equal(sameKey(other.buffer, key), false);
  assert.equal(sameKey(raw.slice(0, 64).buffer, key), false);
  assert.equal(sameKey(null, key), false);
});
