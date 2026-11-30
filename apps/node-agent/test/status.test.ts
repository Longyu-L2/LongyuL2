import { after, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { statusServer } from "../src/status.ts";

const state = { serverAddress: "0x00000000000000000000000000000000000000B2", approval: "pending", sync: { state: "syncing", block: 12 }, message: "Syncing." };
const server = statusServer(() => state);
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => {
  server.closeAllConnections();
  server.close();
});

test("GET /status: what the agent knows, as JSON, never cached", async () => {
  const res = await fetch(`${base}/status`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/json");
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = (await res.json()) as Record<string, unknown>;
  assert.deepEqual({ ...body, now: 0 }, { ...state, now: 0 });
  assert.equal(typeof body.now, "number");
  // The same at the root, and it follows the agent as it changes.
  state.message = "Synced to LONGYU block 13.";
  assert.equal(((await (await fetch(`${base}/?x=1`)).json()) as { message: string }).message, "Synced to LONGYU block 13.");
  const head = await fetch(`${base}/status`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("anything else: 404, and no input is taken", async () => {
  for (const [path, method] of [["/other", "GET"], ["/status", "POST"], ["/status/../x", "GET"]] as const) {
    const res = await fetch(`${base}${path}`, { method });
    assert.equal(res.status, 404, `${method} ${path}`);
    await res.text();
  }
});
