/** When a server starts again from the latest snapshot by itself (src/resync.ts). */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROGRESS_SECONDS, RESYNC_EVERY_SECONDS, RESYNC_FILE, decide, readLast, snapshotTime, writeLast } from "../src/resync.ts";

const HOUR = 3600;
const NOW = 1_800_000_000;
const root = mkdtempSync(join(tmpdir(), "longyu-node-agent-resync-"));
after(() => rmSync(root, { recursive: true, force: true }));

test("a server in sync or a few hours behind is left to catch up", () => {
  for (const behind of [0, 60, 5 * HOUR, 6 * HOUR]) {
    const d = decide({ now: NOW, headTime: NOW - behind, snapshotTime: NOW - HOUR, last: null });
    assert.equal(d.resync, false);
    assert.match(d.reason, behind <= 60 ? /^this server is in sync$/ : /it catches up by itself$/);
  }
});

test("far behind with a snapshot hours ahead of it: start again from the snapshot", () => {
  const d = decide({ now: NOW, headTime: NOW - 3 * 86_400, snapshotTime: NOW - 20 * HOUR, last: null });
  assert.deepEqual(d, { resync: true, reason: "this server is 3 days behind and the latest snapshot is 2 days 4 hours ahead of it: starting again from the snapshot" });
  // Exactly six hours gained is enough; a second less is not.
  assert.equal(decide({ now: NOW, headTime: NOW - 10 * HOUR, snapshotTime: NOW - 4 * HOUR, last: null }).resync, true);
  assert.equal(decide({ now: NOW, headTime: NOW - 10 * HOUR, snapshotTime: NOW - 4 * HOUR - 1, last: null }).resync, false);
});

test("a snapshot that is no newer than the server's chain is never used", () => {
  const older = decide({ now: NOW, headTime: NOW - 10 * HOUR, snapshotTime: NOW - 23 * HOUR, last: null });
  assert.deepEqual(older, { resync: false, reason: "this server is 10 hours behind, and the latest snapshot is 23 hours old: starting from it would save too little" });
  assert.equal(decide({ now: NOW, headTime: NOW - 30 * HOUR, snapshotTime: NOW - 26 * HOUR, last: null }).resync, false);
});

test("not twice in a day, and not again when the last snapshot got the server nowhere", () => {
  const far = { now: NOW, headTime: NOW - 2 * 86_400, snapshotTime: NOW - HOUR };
  const soon = decide({ ...far, last: { at: NOW - RESYNC_EVERY_SECONDS + 1, snapshotTime: NOW - 3 * 86_400 } });
  assert.equal(soon.resync, false);
  assert.match(soon.reason, /not again so soon$/);
  // Its newest block is still the last snapshot's: the chain is not being read from BSC, and a snapshot does not fix that.
  const stuck = decide({ ...far, last: { at: NOW - 30 * HOUR, snapshotTime: far.headTime + 300 } });
  assert.equal(stuck.resync, false);
  assert.match(stuck.reason, /has added nothing to the snapshot it last started from/);
  assert.equal(decide({ ...far, last: { at: NOW - 30 * HOUR, snapshotTime: far.headTime - PROGRESS_SECONDS } }).resync, true);
  assert.equal(decide({ ...far, last: { at: NOW - RESYNC_EVERY_SECONDS, snapshotTime: NOW - 4 * 86_400 } }).resync, true);
});

test("the last restart is kept in DATA_DIR; a missing or damaged note counts as none", () => {
  const dir = join(root, "data");
  assert.equal(readLast(dir), null);
  writeLast(dir, { at: NOW, snapshotTime: NOW - HOUR });
  assert.deepEqual(readLast(dir), { at: NOW, snapshotTime: NOW - HOUR });
  writeFileSync(join(dir, RESYNC_FILE), "{ not json");
  assert.equal(readLast(dir), null);
  writeFileSync(join(dir, RESYNC_FILE), JSON.stringify({ at: "yesterday" }));
  assert.equal(readLast(dir), null);
});

test("the snapshot's time is read from one byte of it", async () => {
  const seen: { url: string; range: string | null }[] = [];
  const answer = (status: number, headers: Record<string, string>) =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), range: new Headers(init?.headers).get("range") });
      return new Response("x", { status, headers });
    }) as typeof fetch;
  assert.equal(await snapshotTime("https://api.example/v1/node-snapshot", answer(206, { "last-modified": "Sat, 05 Dec 2026 08:13:41 GMT" })), Date.UTC(2026, 11, 5, 8, 13, 41) / 1000);
  assert.deepEqual(seen, [{ url: "https://api.example/v1/node-snapshot", range: "bytes=0-0" }]);
  await assert.rejects(snapshotTime("https://api.example/v1/node-snapshot", answer(404, {})), /gave no date \(HTTP 404\)/);
  await assert.rejects(snapshotTime("https://api.example/v1/node-snapshot", answer(200, {})), /gave no date \(HTTP 200\)/);
});
