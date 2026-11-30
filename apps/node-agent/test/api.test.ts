/** The requests the agent sends: their exact signed bytes, and how failures are told apart and retried. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { agentMessage, agentMessageHash } from "@longyu/node-proof";
import { concat, keccak256, recoverAddress, stringToBytes, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ApiError, apiClient, withRetry } from "../src/api.ts";

const key = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const account = privateKeyToAccount(key(1));
const OWNER = "0x00000000000000000000000000000000000000A1";
const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);

type Seen = { method: string; url: string; headers: IncomingMessage["headers"]; raw: string };
const seen: Seen[] = [];
let reply: { status: number; body: string; headers?: Record<string, string> } = { status: 200, body: '{"status":"pending"}' };
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, raw: Buffer.concat(chunks).toString("utf8") });
    res.writeHead(reply.status, { "content-type": "application/json", date: new Date(NOW).toUTCString(), ...reply.headers }).end(reply.body);
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => {
  server.closeAllConnections();
  server.close();
});

const client = (over: Partial<Parameters<typeof apiClient>[0]> = {}) => apiClient({ baseUrl: base, account, owner: OWNER, version: "0.1.0", now: () => NOW, ...over });

test("hello: the body, its signed text and an EIP-191 signature by the node key over its 32-byte hash", async () => {
  seen.length = 0;
  reply = { status: 200, body: '{"status":"pending","extra":"ignored"}' };
  assert.deepEqual(await client().hello(), { status: "pending" });
  const [r] = seen;
  assert.equal(r!.method, "POST");
  assert.equal(r!.url, "/v1/node-agent/hello");
  assert.equal(r!.headers["content-type"], "application/json");
  assert.equal(r!.headers["user-agent"], "longyu-node-agent/0.1.0");
  const body = JSON.parse(r!.raw) as Record<string, unknown>;
  assert.deepEqual(body, { node: account.address, owner: OWNER, version: "0.1.0", ts: NOW / 1000, sig: body.sig });
  // The text signed, byte for byte, then personal_sign of its keccak256.
  const text = `LONGYU node hello\n{"node":"${account.address}","owner":"${OWNER}","ts":${NOW / 1000},"version":"0.1.0"}`;
  assert.equal(agentMessage("hello", body), text);
  const hash = keccak256(stringToBytes(text));
  assert.equal(agentMessageHash("hello", body), hash);
  const signed = keccak256(concat([toHex(stringToBytes("\x19Ethereum Signed Message:\n32")), hash]));
  assert.equal(await recoverAddress({ hash: signed, signature: body.sig as Hex }), account.address);
});

test("challenge and proof: only the protocol's fields, ts in whole seconds", async () => {
  seen.length = 0;
  reply = { status: 200, body: JSON.stringify({ slot: 5, nonce: "abc", address: "0x00000000000000000000000000000000deadbeef", expiresAt: NOW / 1000 + 60 }) };
  const c = await client({ now: () => NOW + 999 }).challenge();
  assert.deepEqual(c, { slot: 5, nonce: "abc", address: "0x00000000000000000000000000000000deadbeef", expiresAt: NOW / 1000 + 60 });
  assert.deepEqual(Object.keys(JSON.parse(seen[0]!.raw)).sort(), ["node", "sig", "ts"]);
  assert.equal(JSON.parse(seen[0]!.raw).ts, NOW / 1000);

  reply = { status: 200, body: '{"ok":true,"uptimeToday":0.5}' };
  const proof = { nonce: "abc", blockNumber: 7, blockHash: `0x${"11".repeat(32)}` as Hex, accountProof: ["0xc0" as Hex], sync: { l1Head: 1, safeL2: 7, unsafeL2: 8 } };
  assert.deepEqual(await client().proof(proof), { ok: true, uptimeToday: 0.5 });
  const sent = JSON.parse(seen[1]!.raw) as Record<string, unknown>;
  assert.equal(seen[1]!.url, "/v1/node-agent/proof");
  assert.deepEqual(Object.keys(sent).sort(), ["accountProof", "blockHash", "blockNumber", "node", "nonce", "sig", "sync", "ts"]);
  assert.equal(typeof sent.blockNumber, "number");
  assert.deepEqual(sent.sync, proof.sync);
  // The signature covers the body as the API parses it, whatever order the keys arrive in.
  const reordered = Object.fromEntries(Object.entries(sent).reverse());
  assert.equal(agentMessageHash("proof", reordered), agentMessageHash("proof", sent));
});

test("failures: no answer and server errors are worth a retry; refusals and strange answers are not", async () => {
  const fail = async (r: typeof reply) => {
    reply = r;
    try {
      await client().hello();
    } catch (e) {
      return e as ApiError;
    }
    throw new Error("no error");
  };
  const busy = await fail({ status: 503, body: "<html>bad gateway</html>" });
  assert.deepEqual([busy.status, busy.code, busy.transient, busy.message], [503, null, true, "HTTP 503"]);
  const limited = await fail({ status: 429, body: '{"error":"rate_limited"}', headers: { "retry-after": "12" } });
  assert.deepEqual([limited.transient, limited.retryAfterMs, limited.code], [true, 12_000, "rate_limited"]);
  const refused = await fail({ status: 403, body: '{"error":"nodes_off"}' });
  assert.deepEqual([refused.status, refused.code, refused.transient, refused.message], [403, "nodes_off", false, "HTTP 403 (nodes_off)"]);
  const odd = await fail({ status: 200, body: '{"status":"maybe"}' });
  assert.deepEqual([odd.transient, odd.message], [false, "an answer this version of the node software does not understand"]);
  const none = (await apiClient({ baseUrl: "http://127.0.0.1:1", account, owner: OWNER, version: "0.1.0" }).hello().catch((e: unknown) => e)) as ApiError;
  assert.deepEqual([none.status, none.transient, none.message], [0, true, "no connection"]);
});

test("clock: measured from the API's Date header; ts follows the API's clock once it is far off", async () => {
  seen.length = 0;
  const offsets: number[] = [];
  reply = { status: 200, body: '{"status":"active"}' };
  // This server's clock is 2 minutes slow.
  const c = client({ now: () => NOW - 120_000, onClock: (s) => offsets.push(s) });
  assert.equal(c.clockOffsetSeconds(), 0);
  await c.hello();
  assert.equal(JSON.parse(seen[0]!.raw).ts, (NOW - 120_000) / 1000);
  assert.deepEqual(offsets, [120]);
  assert.equal(c.clockOffsetSeconds(), 120);
  await c.hello();
  assert.equal(JSON.parse(seen[1]!.raw).ts, NOW / 1000);
  // A refusal that comes with a clock correction is worth one more try.
  const slow = client({ now: () => NOW - 300_000 });
  reply = { status: 401, body: '{"error":"bad_ts"}' };
  const e = (await slow.hello().catch((x: unknown) => x)) as ApiError;
  assert.equal(e.transient, true);
  const again = (await slow.hello().catch((x: unknown) => x)) as ApiError;
  assert.equal(again.transient, false, "not twice");
  // Within ten seconds is the header's rounding, not a wrong clock.
  reply = { status: 200, body: '{"status":"active"}' };
  const close = client({ now: () => NOW + 4000 });
  await close.hello();
  assert.equal(close.clockOffsetSeconds(), 0);
});

test("withRetry: 2, 4, 8 ... seconds up to a minute, the API's Retry-After when longer, never past the deadline", async () => {
  let t = 0;
  const waits: number[] = [];
  const opts = { now: () => t, sleep: async (ms: number) => { waits.push(ms); t += ms; }, random: () => 0.5, deadline: 10 * 60_000 };
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls < 8) throw new ApiError(503, null, "HTTP 503", true);
    return "ok";
  };
  assert.equal(await withRetry(flaky, opts), "ok");
  assert.deepEqual(waits, [2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]);

  waits.length = 0;
  calls = 0;
  t = 0;
  await assert.rejects(withRetry(async () => {
    calls++;
    throw new ApiError(0, null, "no connection", true);
  }, { ...opts, deadline: 20_000 }), /no connection/);
  assert.deepEqual(waits, [2000, 4000, 8000]);
  assert.equal(calls, 4);

  waits.length = 0;
  t = 0;
  let once = true;
  await withRetry(async () => {
    if (once) {
      once = false;
      throw new ApiError(429, null, "HTTP 429", true, 45_000);
    }
  }, opts);
  assert.deepEqual(waits, [45_000]);

  // Refusals, and anything that is not an API error, at once.
  for (const e of [new ApiError(403, "nodes_off", "HTTP 403", false), new TypeError("bug")]) {
    waits.length = 0;
    await assert.rejects(withRetry(async () => { throw e; }, opts), (x: unknown) => x === e);
    assert.deepEqual(waits, []);
  }

  // Some randomness, so thousands of nodes do not retry in step: within 25% either way.
  const spread: number[] = [];
  for (const r of [0, 0.999]) {
    let first = true;
    await withRetry(async () => {
      if (first) {
        first = false;
        throw new ApiError(503, null, "HTTP 503", true);
      }
    }, { ...opts, random: () => r, sleep: async (ms) => { spread.push(ms); } });
  }
  assert.deepEqual(spread, [1500, 2499]);
});
