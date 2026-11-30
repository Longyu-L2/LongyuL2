import { test } from "node:test";
import assert from "node:assert/strict";
import { poll } from "../src/poll.ts";
import { createTelegram, TelegramError, type Update } from "../src/telegram.ts";
import { FakeError, fakeTelegram, TOKEN } from "./fake.ts";

const updates = (...ids: number[]): Update[] => ids.map((update_id) => ({ update_id, message: { message_id: update_id, date: 0, chat: { id: 1, type: "private" } } }));

test("poll: updates in order, the offset moves past each one, a failing one is passed over", async () => {
  const tg = fakeTelegram();
  const controller = new AbortController();
  const batches = [updates(10, 11, 12), updates(13)];
  tg.on("getUpdates", (p) => {
    if (p.timeout === 0) return [];
    const next = batches.shift();
    if (!next) {
      controller.abort();
      return [];
    }
    return next;
  });
  const api = createTelegram({ token: TOKEN, fetch: tg.fetch });
  const handled: number[] = [];
  const logs: Record<string, unknown>[] = [];
  await poll({
    api,
    signal: controller.signal,
    log: (e) => logs.push(e),
    sleep: async () => {},
    handle: async (u) => {
      handled.push(u.update_id);
      if (u.update_id === 11) throw new Error("broken update");
    },
  });
  assert.deepEqual(handled, [10, 11, 12, 13]);
  const asks = tg.of("getUpdates");
  assert.deepEqual(asks.map((p) => p.offset), [undefined, 13, 14, 14]);
  assert.deepEqual(asks[0]!.allowed_updates, ["message", "edited_message", "callback_query", "chat_member", "my_chat_member"]);
  assert.equal(asks[0]!.timeout, 50);
  // The last call only tells Telegram what was handled.
  assert.deepEqual({ timeout: asks[3]!.timeout, limit: asks[3]!.limit }, { timeout: 0, limit: 1 });
  assert.deepEqual(logs, [{ event: "update_failed", update: 11, error: "Error", message: "broken update" }]);
});

test("poll: waits as long as Telegram asks after a 429, backs off after network errors, and stops on abort", async () => {
  const tg = fakeTelegram();
  const controller = new AbortController();
  const answers: unknown[] = [new FakeError(429, "Too Many Requests: retry after 7", 7), new FakeError(409, "Conflict: terminated by other getUpdates request"), "network", "network", updates(1)];
  const api = createTelegram({
    token: TOKEN,
    fetch: async (input, init) => {
      const params = JSON.parse(String(init?.body)) as { timeout?: number };
      if (params.timeout === 0) return tg.fetch(input, init);
      const next = answers.shift();
      if (next === undefined) controller.abort();
      if (next === "network") throw new TypeError(`fetch failed for ${String(input)}`);
      tg.on("getUpdates", () => next ?? []);
      return tg.fetch(input, init);
    },
  });
  const waits: number[] = [];
  const logs: Record<string, unknown>[] = [];
  const handled: number[] = [];
  await poll({ api, signal: controller.signal, log: (e) => logs.push(e), sleep: async (ms) => void waits.push(ms), handle: async (u) => void handled.push(u.update_id) });
  assert.deepEqual(waits, [7000, 5000, 1000, 2000]);
  assert.deepEqual(handled, [1]);
  assert.deepEqual(logs.map((l) => l.event), ["poll_rate_limited", "poll_conflict", "poll_failed", "poll_failed"]);
  // A network error is logged by its kind: its text holds the address, and the address holds the token.
  assert.ok(!JSON.stringify(logs).includes(TOKEN.split(":")[1]!));
  assert.deepEqual(logs[2], { event: "poll_failed", method: "getUpdates", code: 0, description: "TypeError", retryInMs: 1000 });
});

test("telegram: a short 429 is retried, a long one is not; errors never carry the token", async () => {
  const tg = fakeTelegram();
  let n = 0;
  tg.on("sendMessage", () => (++n === 1 ? new FakeError(429, "Too Many Requests: retry after 3", 3) : { message_id: 1, date: 0, chat: { id: 1, type: "private" } }));
  const slept: number[] = [];
  const api = createTelegram({ token: TOKEN, fetch: tg.fetch, sleep: async (ms) => void slept.push(ms) });
  assert.equal((await api.sendMessage({ chat_id: 1, text: "hi" })).message_id, 1);
  assert.deepEqual(slept, [3000]);

  tg.on("deleteMessage", () => new FakeError(429, "Too Many Requests: retry after 60", 60));
  await assert.rejects(api.deleteMessage(1, 2), (e: unknown) => {
    assert.ok(e instanceof TelegramError);
    assert.equal(e.code, 429);
    assert.equal(e.retryAfter, 60);
    return true;
  });
  assert.deepEqual(slept, [3000]);

  const offline = createTelegram({ token: TOKEN, fetch: async (input) => Promise.reject(new TypeError(`fetch failed: ${String(input)}`)) });
  await assert.rejects(offline.getMe(), (e: unknown) => {
    assert.ok(e instanceof TelegramError);
    assert.ok(!e.message.includes(TOKEN) && !e.description.includes(TOKEN));
    assert.equal(e.code, 0);
    return true;
  });
});
