import assert from "node:assert/strict";
import { test } from "node:test";
import { createProxy, type Options } from "../src/server.ts";

const hashOf = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const block = (n: number, full: boolean) => ({
  number: `0x${n.toString(16)}`,
  hash: hashOf(n),
  transactions: full ? [{ hash: hashOf(n * 1000 + 1), input: "0x01" }] : [hashOf(n * 1000 + 1)],
});

/** A BSC endpoint with its head at `head`; counts the calls it gets. */
function bsc(head: number, opts: { status?: number } = {}) {
  const calls: string[] = [];
  const fetchFn = (async (_url: string, init: { body: string }) => {
    const { method, params } = JSON.parse(init.body) as { method: string; params: unknown[] };
    calls.push(`${method}:${JSON.stringify(params)}`);
    if (opts.status) return new Response("no", { status: opts.status });
    let result: unknown = null;
    if (method === "eth_blockNumber") result = `0x${head.toString(16)}`;
    if (method === "eth_chainId") result = "0x38";
    if (method === "eth_getBlockByNumber") {
      const n = String(params[0]).startsWith("0x") ? Number(params[0]) : head;
      result = n <= head ? block(n, params[1] as boolean) : null;
    }
    if (method === "eth_getBlockByHash") result = block(Number(BigInt(params[0] as string)), params[1] as boolean);
    if (method === "eth_getBlockReceipts") result = [{ status: "0x1" }];
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

const options = (fetchFn: typeof fetch, over: Partial<Options> = {}): Options => ({
  upstreams: [{ url: "http://a.test", rate: 1000 }, { url: "http://b.test", rate: 1000 }], ahead: 5, parallel: 2, depth: 15, cacheBytes: 16_000_000, timeoutMs: 1000, fetchFn, log: () => undefined, ...over,
});
const call = async (p: ReturnType<typeof createProxy>, method: string, params: unknown[], id: unknown = 7) =>
  JSON.parse(await p.handle(JSON.stringify({ jsonrpc: "2.0", id, method, params }))) as { id: unknown; result?: any; error?: any };
const settle = () => new Promise((r) => setTimeout(r, 30));

test("reads ahead of the block op-node read, and answers the next ones from memory", async () => {
  const up = bsc(1000);
  const p = createProxy(options(up.fetchFn));
  p.setHead(1000);
  const first = await call(p, "eth_getBlockByHash", [hashOf(100), true], "abc");
  assert.equal(first.id, "abc");
  assert.equal(first.result.transactions[0].input, "0x01");
  await settle();
  const before = up.calls.length;
  assert.equal(before, 6);
  for (let n = 101; n <= 104; n++) {
    assert.deepEqual((await call(p, "eth_getBlockByNumber", [`0x${n.toString(16)}`, false])).result, block(n, false));
    assert.deepEqual((await call(p, "eth_getBlockByHash", [hashOf(n), true])).result, block(n, true));
  }
  await settle();
  // Four more blocks were read ahead (106 to 109); none of the eight answers went to BSC.
  assert.equal(up.calls.length, before + 4);
  assert.equal(p.status().hits, 8);
});

test("keeps nothing near BSC's head", async () => {
  const up = bsc(1000);
  const p = createProxy(options(up.fetchFn));
  p.setHead(1000);
  await call(p, "eth_getBlockByNumber", ["0x3e7", false]);
  await call(p, "eth_getBlockByNumber", ["0x3e7", false]);
  assert.equal(up.calls.length, 2);
  await call(p, "eth_getBlockByNumber", ["0x64", false]);
  await call(p, "eth_getBlockByNumber", ["0x64", false]);
  assert.equal(up.calls.length, 3);
});

test("reads the head from one endpoint, once for calls close together", async () => {
  const up = bsc(1000);
  const urls: string[] = [];
  const fetchFn = (async (url: string, init: { body: string }) => { urls.push(url); return (up.fetchFn as any)(url, init); }) as unknown as typeof fetch;
  const p = createProxy(options(fetchFn));
  for (let i = 0; i < 3; i++) assert.equal((await call(p, "eth_getBlockByNumber", ["latest", false])).result.number, "0x3e8");
  assert.equal((await call(p, "eth_getBlockByNumber", ["finalized", false])).result.number, "0x3e8");
  assert.deepEqual(urls, ["http://a.test", "http://a.test"]);
  assert.equal(p.status().head, 1000);
});

test("passes other calls on and answers batches in order", async () => {
  const up = bsc(1000);
  const p = createProxy(options(up.fetchFn));
  const out = JSON.parse(await p.handle(JSON.stringify([
    { jsonrpc: "2.0", id: 1, method: "eth_getBlockReceipts", params: [hashOf(5)] },
    { jsonrpc: "2.0", id: 2, method: "eth_chainId", params: [] },
  ]))) as { id: number; result: unknown }[];
  assert.deepEqual(out.map((x) => x.id), [1, 2]);
  assert.deepEqual(out[0]!.result, [{ status: "0x1" }]);
  assert.equal(out[1]!.result, "0x38");
  assert.match(await p.handle("{"), /parse error/);
  assert.match(await p.handle(JSON.stringify({ method: "bad method" })), /invalid request/);
});

test("moves to another endpoint when one refuses", async () => {
  const good = bsc(1000);
  let n = 0;
  const fetchFn = (async (url: string, init: { body: string }) => {
    n++;
    if (url.includes("a.test")) return new Response("slow down", { status: 429 });
    return (good.fetchFn as any)(url, init);
  }) as unknown as typeof fetch;
  const p = createProxy(options(fetchFn, { ahead: 0 }));
  for (let i = 0; i < 4; i++) assert.equal((await call(p, "eth_chainId", [])).result, "0x38");
  const s = p.status();
  assert.equal(s.upstreams[0]!.paused, true);
  assert.equal(s.upstreams[0]!.failed, 1);
  assert.equal(n, 2);
});

test("says so when no endpoint answers", async () => {
  const p = createProxy(options(bsc(1000, { status: 500 }).fetchFn));
  await assert.rejects(() => p.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBlockReceipts", params: [hashOf(1)] })));
});
