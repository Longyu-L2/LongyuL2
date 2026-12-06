/** The agent against a fake LONGYU API and a fake op-geth and op-node (test/fakes.ts), on a clock that moves only when it sleeps. */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { Agent, IN_SYNC_SECONDS } from "../src/agent.ts";
import { apiClient } from "../src/api.ts";
import { memoryLogger } from "../src/log.ts";
import { localNode } from "../src/rpc.ts";
import { fakeApi, fakeNode, fixture, virtualClock, type ApiState, type RpcOptions } from "./fakes.ts";

const OWNER = "0x00000000000000000000000000000000000000A1";
const key = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;

async function setup(t: TestContext, opts: { rpc?: RpcOptions; api?: Partial<ApiState>; gethUrl?: string } = {}) {
  const clock = virtualClock();
  const node = await fakeNode(clock, opts.rpc);
  const api = await fakeApi(clock, opts.api);
  t.after(async () => {
    await node.close();
    await api.close();
  });
  const account = privateKeyToAccount(key(7));
  const log = memoryLogger();
  const urls = { geth: opts.gethUrl ?? node.url, opNode: node.url };
  const client = apiClient({ baseUrl: api.url, account, owner: OWNER, version: "0.1.0", now: clock.now, onClock: (s) => agent.clock(s) });
  const agent = new Agent({
    address: account.address,
    owner: OWNER,
    version: "0.1.0",
    chainId: 668800,
    slotSeconds: 300,
    apiUrl: api.url,
    urls,
    api: client,
    node: localNode(urls),
    log,
    now: clock.now,
    sleep: async (ms) => {
      clock.sleeps.push(ms);
      clock.advance(ms);
    },
    random: () => 0.5,
  });
  return { clock, node, api, agent, log, account };
}

test("a slot: in sync, a challenge, a proof from its own node checked and accepted", async (t) => {
  const { agent, api, log, account } = await setup(t);
  assert.equal(await agent.slot(), "accepted");
  assert.deepEqual(api.requests.map((r) => r.kind), ["challenge", "proof"]);
  for (const r of api.requests) {
    assert.equal(r.signer, account.address);
    assert.ok(r.tsOk);
  }
  const proof = api.requests[1]!;
  assert.equal(proof.proofOk, true);
  // Exactly the fields of the protocol, with the block number as a number.
  assert.deepEqual(Object.keys(proof.body).sort(), ["accountProof", "blockHash", "blockNumber", "node", "nonce", "sig", "sync", "ts"]);
  assert.equal(proof.body.blockNumber, fixture.block.number);
  assert.equal(proof.body.blockHash, fixture.block.hash);
  assert.equal(proof.body.nonce, "n-1");
  assert.deepEqual(proof.body.sync, { l1Head: 135_000_000, safeL2: fixture.block.number, unsafeL2: fixture.block.number + 3 });
  assert.equal(proof.body.node, account.address);
  assert.match(log.text(), /Synced to LONGYU block 2,901,727\./);
  assert.match(log.text(), /Proof accepted — uptime today 97%/);
  assert.equal(agent.status.sync.state, "synced");
  assert.deepEqual(agent.status.lastProof, { at: Math.floor(Date.UTC(2026, 10, 29, 12) / 1000), accepted: true, block: fixture.block.number, reason: null });
  assert.equal(agent.status.uptimeToday, 0.97);
  assert.equal(agent.status.problem, null);
});

test("hello: waiting for approval, approved and removed, in plain words", async (t) => {
  const { agent, api, log, account } = await setup(t, { api: { helloStatus: "pending" } });
  assert.equal(await agent.hello(), true);
  assert.deepEqual(Object.keys(api.requests[0]!.body).sort(), ["node", "owner", "sig", "ts", "version"]);
  assert.equal(api.requests[0]!.body.owner, OWNER);
  assert.equal(api.requests[0]!.body.version, "0.1.0");
  assert.equal(agent.status.approval, "pending");
  assert.match(log.text(), new RegExp(`Approve this server in the LONGYU app to run your Node: open the Node screen with wallet ${OWNER} and approve server ${account.address}\\.`));
  assert.equal(agent.status.problem, "Waiting for approval in the LONGYU app.");

  // A challenge is refused until the owner approves; the log says what to do.
  assert.equal(await agent.slot(), "refused");
  assert.match(log.lines.at(-1)!.text, /^Waiting for approval: approve this server \(0x[0-9a-fA-F]{40}\) in the LONGYU app to run your Node\./);
  assert.equal(api.requests.filter((r) => r.kind === "proof").length, 0);

  api.state.helloStatus = "active";
  api.state.licence = { tokenId: 123, season: 1 };
  await agent.hello();
  assert.equal(agent.status.approval, "active");
  assert.equal(agent.status.node, "LONGYU Node #123");
  assert.equal(log.lines.at(-1)!.text, "Approved: this server runs LONGYU Node #123.");

  api.state.helloStatus = "revoked";
  await agent.hello();
  assert.equal(agent.status.approval, "revoked");
  assert.match(log.lines.at(-1)!.text, /no longer runs a Node: it was removed in the LONGYU app/);
  // Nothing a person reads calls the Node anything else.
  assert.doesNotMatch(log.text(), /licen[cs]e|NFT/i);
});

test("a server that hosts other people's Nodes: how many it runs, when the API says", async (t) => {
  const { agent, api, log } = await setup(t, { api: { licence: 12 } });
  await agent.hello();
  assert.equal(agent.status.hosted, null);
  assert.doesNotMatch(log.text(), /Running/);
  api.state.queue.hello.push({ status: 200, body: { status: "active", licence: 12, hosted: 37 } });
  await agent.hello();
  assert.equal(agent.status.hosted, 37);
  assert.equal(log.lines.at(-1)!.text, "Running 37 Nodes on this server.");
  api.state.queue.proof.push({ status: 200, body: { ok: true, uptimeToday: 0.9, hosted: 1 } });
  assert.equal(await agent.slot(), "accepted");
  assert.equal(log.lines.at(-1)!.text, "Proof accepted — uptime today 90% (running 1 Node)");
  assert.equal(agent.status.hosted, 1);
});

test("API errors: no answer, server errors and rate limits are retried with growing waits", async (t) => {
  const { agent, api, clock, log } = await setup(t, {
    api: { queue: { hello: [], challenge: ["drop", { status: 503 }, { status: 429, headers: { "retry-after": "7" } }], proof: [{ status: 502 }] } },
  });
  assert.equal(await agent.slot(), "accepted");
  assert.deepEqual(api.requests.map((r) => r.kind), ["challenge", "challenge", "challenge", "challenge", "proof", "proof"]);
  // 2 s, 4 s, then 8 s (longer than the 7 s the API asked for), then 2 s for the proof.
  assert.deepEqual(clock.sleeps, [2000, 4000, 8000, 2000]);
  assert.match(log.text(), /The LONGYU API did not answer the challenge request \(no connection\)\. Trying again in 2 seconds\./);
  assert.match(log.text(), /Proof accepted/);
});

test("API errors: Retry-After longer than the backoff is honoured", async (t) => {
  const { agent, clock } = await setup(t, { api: { queue: { hello: [], challenge: [{ status: 429, headers: { "retry-after": "30" } }], proof: [] } } });
  assert.equal(await agent.slot(), "accepted");
  assert.deepEqual(clock.sleeps, [30_000]);
});

test("API errors: a proof that cannot get through before its challenge expires stops, and the next slot works", async (t) => {
  const { agent, api, clock, log } = await setup(t, { api: { queue: { hello: [], challenge: [], proof: Array(10).fill({ status: 503 }) } } });
  assert.equal(await agent.slot(), "api_down");
  // 2 + 4 + 8 + 16 = 30 s of waiting; the next wait (32 s) would end after the challenge's 60 s.
  assert.deepEqual(clock.sleeps, [2000, 4000, 8000, 16_000]);
  assert.equal(api.requests.filter((r) => r.kind === "proof").length, 5);
  assert.match(log.lines.at(-1)!.text, /The LONGYU API could not take the proof just now \(HTTP 503\)\. The node software tries again later; nothing to do\./);
  api.state.queue.proof = [];
  clock.advance(300_000);
  assert.equal(await agent.slot(), "accepted");
});

test("API errors: a refusal is not retried, and says what to do", async (t) => {
  const { agent, api, clock, log } = await setup(t, { api: { queue: { hello: [{ status: 403, body: { error: "licence_needed" } }], challenge: [{ status: 401, body: { error: "node_signature_invalid" } }, { status: 403, body: { error: "nodes_off" } }], proof: [] } } });
  assert.equal(await agent.hello(), false);
  assert.match(log.lines.at(-1)!.text, new RegExp(`Wallet ${OWNER} holds no LONGYU Node yet\\. Get one on the Node screen of the LONGYU app, or turn on hosting there to run other people's Nodes; then approve this server\\.`));
  agent.status.approval = "active";
  assert.equal(await agent.slot(), "refused");
  assert.match(log.lines.at(-1)!.text, /did not accept this server's challenge \(node_signature_invalid\)\. Update the node software/);
  assert.equal(await agent.slot(), "refused");
  assert.match(log.lines.at(-1)!.text, /LONGYU Nodes are not switched on yet/);
  assert.deepEqual(clock.sleeps, []);
  assert.equal(api.requests.length, 3);
});

test("the API's refusals, as apps/api gives them, each with what to do", async (t) => {
  const { agent, api, clock, log } = await setup(t, {
    api: {
      queue: {
        hello: [{ status: 404, body: { error: "owner_unknown" } }, { status: 429, body: { error: "too_many_nodes" } }],
        challenge: [{ status: 409, body: { error: "slot_used" } }, { status: 403, body: { error: "node_not_active" } }],
        proof: [],
      },
    },
  });
  assert.equal(await agent.hello(), false);
  assert.match(log.lines.at(-1)!.text, new RegExp(`^No LONGYU account uses wallet ${OWNER}\\. Set OWNER_WALLET in chain/node/\\.env`));
  // Sent as a rate limit, but waiting does not change it: not retried.
  assert.equal(await agent.hello(), false);
  assert.match(log.lines.at(-1)!.text, /has too many servers already\. Remove the ones you no longer use/);
  assert.deepEqual(clock.sleeps, []);

  agent.status.approval = "active";
  assert.equal(await agent.slot(), "refused");
  assert.match(log.lines.at(-1)!.text, /^This slot's challenge is already used/);
  // Removed from its Node since the last hello: it says it waits for approval and asks the app again.
  assert.equal(await agent.slot(), "refused");
  assert.match(log.lines.at(-1)!.text, /^Waiting for approval: approve this server/);
  assert.equal(agent.status.approval, "unknown");
  assert.equal(api.requests.length, 4);
});

test("the server's clock is off: a warning, and requests carry the API's time", async (t) => {
  const { agent, api, log } = await setup(t, { api: { skewMs: 95_000 } });
  // The first hello is refused for its time; the answer's Date header corrects the clock and the retry passes.
  assert.equal(await agent.hello(), true);
  assert.deepEqual(api.requests.map((r) => r.tsOk), [false, true]);
  assert.match(log.text(), /This server's clock is 95 seconds behind the LONGYU API's\. The node software allows for it, but turn on time sync/);
  assert.equal(await agent.slot(), "accepted");
  assert.ok(api.requests.every((r, i) => i === 0 || r.tsOk));
  // Warned once an hour at most.
  assert.equal(log.lines.filter((l) => /clock is/.test(l.text)).length, 1);
});

test("a server far behind is pointed to the snapshot", async (t) => {
  const { agent, log } = await setup(t, { rpc: { behindSeconds: 3 * 86_400 } });
  assert.equal(await agent.slot(), "syncing");
  assert.match(log.lines.at(-1)!.text, /3 days behind\. That is far behind: at its next update \(every 6 hours\) this server starts again from the latest snapshot by itself, if that snapshot is ahead of it\. To do it now: {2}sh chain\/node\/resync\.sh {2}\(Windows: resync\.ps1\)/);
});

test("a server still syncing asks for no challenge", async (t) => {
  const { agent, api, log } = await setup(t, { rpc: { behindSeconds: Math.max(IN_SYNC_SECONDS + 1, 3 * 3600) } });
  assert.equal(await agent.slot(), "syncing");
  assert.equal(api.requests.length, 0);
  assert.match(log.lines.at(-1)!.text, /^Syncing: at LONGYU block 2,901,727, 3 hours behind\. A new server takes a while to catch up; proofs start once it has\.$/);
  assert.equal(agent.status.sync.state, "syncing");
  assert.equal(agent.status.problem, null);
});

test("its own node not answering, or on the wrong chain: a clear message, no request to the API, no crash", async (t) => {
  const down = await setup(t, { gethUrl: "http://127.0.0.1:1" });
  assert.equal(await down.agent.slot(), "node_down");
  assert.match(down.log.lines.at(-1)!.text, /^Cannot reach op-geth at http:\/\/127\.0\.0\.1:1\. If the node was just started, give it a minute; otherwise look at its log: docker compose logs --tail 50 op-geth$/);
  assert.equal(down.agent.status.sync.state, "unreachable");
  assert.equal(down.api.requests.length, 0);

  const failing = await setup(t, { rpc: { failing: new Set(["optimism_syncStatus"]) } });
  assert.equal(await failing.agent.slot(), "node_down");
  assert.match(failing.log.lines.at(-1)!.text, /op-node refused optimism_syncStatus: missing trie node\. If this keeps happening, look at its log: docker compose logs --tail 50 op-node/);

  const wrong = await setup(t, { rpc: { chainId: 1 } });
  assert.equal(await wrong.agent.slot(), "wrong_chain");
  assert.match(wrong.log.lines.at(-1)!.text, /op-geth runs chain 1, not LONGYU \(668800\)/);
  assert.equal(wrong.api.requests.length, 0);
});

test("a proof that does not check out on the server itself is never sent", async (t) => {
  const { agent, api, log } = await setup(t, { rpc: { tamper: true } });
  assert.equal(await agent.slot(), "self_check_failed");
  assert.deepEqual(api.requests.map((r) => r.kind), ["challenge"]);
  assert.match(log.lines.at(-1)!.text, /^This server's own proof did not check out \(account proof for 0x[0-9a-fA-F]{40}: node \d+ does not match the hash in node \d+\)\. Its op-geth database may be damaged/);
  assert.equal(log.lines.at(-1)!.level, "error");
});

test("a proof the API does not accept is explained", async (t) => {
  const { agent, api, log } = await setup(t, { api: { queue: { hello: [], challenge: [], proof: [{ status: 200, body: { ok: false, reason: "too_old", uptimeToday: 0.5 } }, { status: 200, body: { ok: false, reason: "some_new_reason" } }] } } });
  assert.equal(await agent.slot(), "rejected");
  assert.equal(log.lines.at(-1)!.text, "Proof not accepted: block 2,901,727 is more than 10 minutes behind the chain. The server is still catching up.");
  assert.equal(agent.status.uptimeToday, 0.5);
  assert.deepEqual(agent.status.lastProof?.reason, "too_old");
  assert.equal(await agent.slot(), "rejected");
  assert.equal(log.lines.at(-1)!.text, "Proof not accepted: some_new_reason. The next slot tries again.");
  assert.equal(api.requests.length, 4);
});

test("the loop: hello at start and every hour, one slot every five minutes, through an API outage", async (t) => {
  const { agent, api, clock, log } = await setup(t, { api: { licence: 7 } });
  const start = clock.now();
  // The first six hellos get no answer at all.
  api.state.queue.hello.push(...Array(6).fill("drop"));
  await agent.run(() => clock.now() - start > 2 * 3600_000);
  const hellos = api.requests.filter((r) => r.kind === "hello");
  const proofs = api.requests.filter((r) => r.kind === "proof");
  // Every slot of the two hours has one accepted proof: the first as soon as the first hello has
  // stopped retrying (2 + 4 + 8 + 16 seconds), then one at the same point of every slot.
  assert.equal(proofs[0]!.at, start + 30_000);
  assert.ok(proofs.length >= 24 && proofs.length <= 25, `${proofs.length} proofs`);
  for (let i = 2; i < proofs.length; i++) assert.equal(proofs[i]!.at - proofs[i - 1]!.at, 300_000);
  assert.ok(proofs.every((p) => p.proofOk));
  // hello: six tries get no answer (at once, after 2, 4, 8 and 16 seconds, then a minute later), the
  // seventh gets through, and from then on one an hour.
  assert.deepEqual(hellos.map((h) => h.at - start), [0, 2000, 6000, 14_000, 30_000, 90_000, 92_000, 92_000 + 3600_000]);
  assert.ok(clock.sleeps.every((ms) => ms >= 1000), "never a busy loop");
  assert.equal(agent.status.node, "LONGYU Node #7");
  assert.match(log.text(), /Cannot reach the LONGYU API at http:\/\/127\.0\.0\.1:\d+ for the hello \(no connection\)/);
  assert.equal(agent.status.nextSlotAt !== null && agent.status.nextSlotAt > Math.floor(start / 1000), true);
});

test("the loop: an approval in the app is picked up at the next slot, without waiting for the hourly hello", async (t) => {
  const { agent, api, clock } = await setup(t, { api: { helloStatus: "pending" } });
  const start = clock.now();
  let approvedAt = 0;
  await agent.run(() => {
    if (!approvedAt && clock.now() - start > 12 * 60_000) {
      api.state.helloStatus = "active";
      approvedAt = clock.now();
    }
    return clock.now() - start > 30 * 60_000;
  });
  const firstProof = api.requests.find((r) => r.kind === "proof" && r.proofOk);
  assert.ok(firstProof, "a proof after approval");
  assert.ok(firstProof.at - approvedAt <= 300_000, "within one slot of the approval");
  assert.equal(agent.status.approval, "active");
});
