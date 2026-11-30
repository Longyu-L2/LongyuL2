import { test } from "node:test";
import assert from "node:assert/strict";
import { createChain, formatCount, formatToken } from "../src/chain.ts";
import { fakeRpc } from "./fake.ts";

test("chain: amounts and counts as people read them", () => {
  assert.equal(formatToken(0n), "0");
  assert.equal(formatToken(10n ** 18n), "1");
  assert.equal(formatToken(1_234_567n * 10n ** 18n + 890_000_000_000_000_000n), "1,234,567.89");
  assert.equal(formatToken(5n * 10n ** 17n), "0.5");
  assert.equal(formatToken(1n), "0", "dust below a cent");
  assert.equal(formatToken(999_999n * 10n ** 18n + 999_999_999_999_999_999n), "999,999.99", "rounded down, never up");
  assert.equal(formatCount(9_876_543n), "9,876,543");
  assert.equal(formatCount(12n), "12");
});

test("chain: one read for callers at the same time, none while fresh, and failures not kept", async () => {
  const rpc = fakeRpc();
  let now = 1_000_000;
  const chain = createChain({ rpcUrl: "https://rpc.example", fetch: rpc.fetch, now: () => now });
  const [a, b] = await Promise.all([chain.longMined(), chain.longMined()]);
  assert.equal(a, b);
  assert.equal(rpc.calls.length, 1);
  assert.equal(await chain.blockNumber(), 9_876_543n);
  now += 31_000;
  await chain.blockNumber();
  await chain.longMined();
  assert.deepEqual(rpc.calls.map((c) => c.method), ["eth_call", "eth_blockNumber", "eth_blockNumber"], "the block is kept 30 s, the supply 60 s");
  rpc.state.down = true;
  now += 60_000;
  await assert.rejects(chain.longMined());
  rpc.state.down = false;
  assert.equal(await chain.longMined(), rpc.state.longWei);
});

test("chain: a wrong or empty answer is an error, not a number", async () => {
  for (const body of [{ result: "0x" }, { error: { code: -32000, message: "execution reverted" } }, { result: 12 }, { result: "0xzz" }]) {
    const chain = createChain({ rpcUrl: "https://rpc.example", fetch: async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, ...body })) });
    await assert.rejects(chain.genesisMinted(), JSON.stringify(body));
  }
  const failing = createChain({ rpcUrl: "https://rpc.example", fetch: async () => new Response("bad gateway", { status: 502 }) });
  await assert.rejects(failing.blockNumber(), /HTTP 502/);
  const slow = createChain({ rpcUrl: "https://rpc.example", timeoutMs: 20, fetch: (_i, init) => new Promise((_r, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))) });
  // The timeout's own timer does not hold the process open (the bot's polling does): this one does.
  const hold = setTimeout(() => {}, 5000);
  await assert.rejects(slow.blockNumber(), /TimeoutError|timed? ?out|aborted/i);
  clearTimeout(hold);
});
