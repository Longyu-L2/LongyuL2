/** LONGYU Nodes: the servers (hello, challenge, proof), approving them, and community operators. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { generatePrivateKey } from "viem/accounts";
import type { Address, Hex } from "viem";
import { nodeProof } from "../src/services/node-proof.ts";
import { clearNodeCache } from "../src/modules/nodes.ts";
import { auth, call, readyUser, type TestEnv, type TestUser } from "./helpers.ts";
import { PER_DAY, agent, approvedServer, giveNode, nodesEnv, ownerOf, prove, upSlots, userIdOf } from "./node-helpers.ts";

type Server = { address: string; status: string; version: string | null; firstSeen: number; lastSeen: number | null; lastProofAt: number | null; uptimeToday: number;
  hosting: boolean; hostingName: string | null; hosted: number; capacity: number; listed: boolean };
type Licence = { tokenId: number; runBy: { mode: string; server: string; operatorName: string | null } | null; mirrorTxHash: string | null; uptimeToday: number };
type View = { licences: Licence[]; nodes: Server[] };
const view = async (env: TestEnv, u: TestUser) => (await call<View>(env, "GET", "/v1/nodes", undefined, auth(u))).json;
const post = (env: TestEnv, u: TestUser, path: string, body: unknown) => call<{ ok?: boolean; error?: string }>(env, "POST", path, body, auth(u));
/** The current slot. The test clock starts an hour into mining day 0: slot 12. */
const slotNow = (env: TestEnv) => (env.clock.now() - env.deps.schedule.startTime) / 300n;

test("servers: hello lists a waiting server; approval makes it the account's and runs its Node", async () => {
  const { env } = await nodesEnv();
  try {
    const u = await readyUser(env, "a");
    const a = agent(env);
    const stranger = await a.hello("0x00000000000000000000000000000000000000aa");
    assert.deepEqual([stranger.status, (stranger.json as { error?: string }).error], [404, "owner_unknown"]);
    assert.deepEqual((await a.hello(u.wallet.address)).json, { status: "pending", hosted: 0 });
    const listed = (await view(env, u)).nodes;
    assert.deepEqual(listed, [{
      address: a.address, status: "pending", version: "1.0.0", firstSeen: Number(env.clock.now()), lastSeen: Number(env.clock.now()), lastProofAt: null,
      uptimeToday: 0, hosting: false, hostingName: null, hosted: 0, capacity: 100, listed: false, sync: null,
    }]);
    const early = await a.challenge();
    assert.deepEqual([early.status, (early.json as unknown as { error: string }).error], [403, "node_not_active"]);

    const v = await readyUser(env, "v");
    assert.deepEqual([(await post(env, v, "/v1/nodes/approve", { node: a.address })).status, (await post(env, v, "/v1/nodes/approve", { node: a.address })).json.error], [403, "not_your_node"]);
    assert.equal((await post(env, u, "/v1/nodes/approve", { node: agent(env).address })).json.error, "node_not_found");
    // No Node needed to approve a server.
    assert.deepEqual((await post(env, u, "/v1/nodes/approve", { node: a.address })).json, { ok: true });
    assert.deepEqual((await a.hello(u.wallet.address)).json, { status: "active", hosted: 0 });
    assert.deepEqual((await view(env, u)).licences, []);

    // With a Node that no server runs, approving runs it, from the next slot.
    await giveNode(env, await ownerOf(env, u), 7n);
    await post(env, u, "/v1/nodes/approve", { node: a.address });
    assert.deepEqual((await view(env, u)).licences[0]!.runBy, { mode: "own", server: a.address, operatorName: null });
    const run = (await env.deps.db.query<{ from_slot: bigint; to_slot: bigint | null }>("SELECT from_slot, to_slot FROM node_runs")).rows;
    assert.deepEqual(run, [{ from_slot: slotNow(env) + 1n, to_slot: null }]);
    // It runs the Node from the next slot: until then the server runs none.
    assert.deepEqual((await a.hello(u.wallet.address)).json, { status: "active", licence: { tokenId: 7, season: 1 }, hosted: 0 });
    env.clock.advance(300n);
    assert.deepEqual((await a.hello(u.wallet.address)).json, { status: "active", licence: { tokenId: 7, season: 1 }, hosted: 1 });

    // A second server: approved, it waits until the account moves its Node there.
    const b = await approvedServer(env, u);
    assert.equal((await view(env, u)).licences[0]!.runBy!.server, a.address);
    assert.deepEqual((await post(env, u, "/v1/nodes/run-own", { server: b.address })).json, { ok: true });
    assert.equal((await view(env, u)).licences[0]!.runBy!.server, b.address);
    // Dropped before the move counted: no server runs the Node, and approving it again runs it there.
    assert.deepEqual((await post(env, u, "/v1/nodes/revoke", { node: b.address })).json, { ok: true });
    assert.equal((await view(env, u)).licences[0]!.runBy, null);
    assert.deepEqual((await b.hello(u.wallet.address)).json, { status: "revoked", hosted: 0 });
    assert.equal((await post(env, u, "/v1/nodes/run-own", { server: b.address })).json.error, "not_your_server");
    await post(env, u, "/v1/nodes/approve", { node: b.address });
    assert.equal((await view(env, u)).licences[0]!.runBy!.server, b.address);

    // A server that names another owner stops running Nodes and waits for that owner.
    assert.deepEqual((await b.hello(v.wallet.address)).json, { status: "pending", hosted: 0 });
    assert.equal((await view(env, u)).licences[0]!.runBy, null);
    assert.deepEqual((await view(env, v)).nodes.map((n) => [n.address, n.status]), [[b.address, "pending"]]);
    assert.ok(!(await view(env, u)).nodes.some((n) => n.address === b.address));
    // Someone else's server cannot run my Node.
    await post(env, v, "/v1/nodes/approve", { node: b.address });
    assert.equal((await post(env, u, "/v1/nodes/run-own", { server: b.address })).json.error, "not_your_server");
    const none = await readyUser(env, "n");
    assert.equal((await post(env, none, "/v1/nodes/run-own", { server: a.address })).json.error, "licence_needed");
  } finally {
    await env.close();
  }
});

test("servers: a request must be signed by the server's own key and dated within a minute", async () => {
  const { env } = await nodesEnv();
  try {
    const u = await readyUser(env, "a");
    const a = await approvedServer(env, u);
    const err = (r: { status: number; json: unknown }) => [r.status, (r.json as { error?: string }).error];
    assert.deepEqual(err(await a.send("challenge", {}, { as: generatePrivateKey() })), [401, "node_signature_invalid"]);
    assert.deepEqual(err(await a.send("hello", { owner: u.wallet.address, version: "1.0.0" }, { after: { version: "9.9.9" } })), [401, "node_signature_invalid"]);
    assert.deepEqual(err(await a.send("challenge", {}, { after: { node: agent(env).address } })), [401, "node_signature_invalid"]);
    const now = Number(env.clock.now());
    assert.deepEqual(err(await a.send("challenge", {}, { ts: now - 61 })), [401, "node_ts_invalid"]);
    assert.deepEqual(err(await a.send("challenge", {}, { ts: now + 61 })), [401, "node_ts_invalid"]);
    assert.equal((await a.send("challenge", {}, { ts: now - 60 })).status, 200);
    assert.equal((await call(env, "POST", "/v1/node-agent/challenge", { node: a.address, ts: now, sig: "0x12" })).status, 400);
    // A key that never said hello, and one whose owner has not approved it.
    assert.deepEqual(err(await agent(env).challenge()), [404, "node_not_found"]);
    const waiting = agent(env);
    await waiting.hello(u.wallet.address);
    assert.deepEqual(err(await waiting.challenge()), [403, "node_not_active"]);
    // Ten requests of a kind in a slot's window per server, counted only once signed.
    for (let i = 0; i < 9; i++) assert.equal((await a.challenge()).status, 200);
    assert.deepEqual(err(await a.challenge()), [429, "node_rate_limited"]);
    assert.equal((await agent(env).send("challenge", {}, { as: generatePrivateKey() })).status, 401);
  } finally {
    await env.close();
  }
});

test("servers: one challenge a slot, and a good proof marks the slot up", async () => {
  const { env, chain } = await nodesEnv();
  try {
    const u = await readyUser(env, "a");
    const a = await approvedServer(env, u);
    const c = await a.challenge();
    assert.equal(c.status, 200);
    assert.deepEqual([c.json.slot, c.json.expiresAt], [Number(slotNow(env)), Number(env.clock.now() + 60n)]);
    assert.match(c.json.nonce, /^0x[0-9a-f]{64}$/);
    assert.match(c.json.address, /^0x[0-9a-fA-F]{40}$/);
    // Asked again in the slot: the same challenge.
    assert.deepEqual((await a.challenge()).json, c.json);
    const block = chain.addBlock(chain.l2Safe);
    const answer = { nonce: c.json.nonce, blockNumber: Number(chain.l2Safe), blockHash: block.hash, accountProof: [block.stateRoot, c.json.address], sync: { safeL2: 5 } };
    const ok = await a.send<{ ok: boolean; uptimeToday: number }>("proof", answer);
    // One slot up of the 13 begun today (slots 0 to 12).
    assert.deepEqual(ok.json, { ok: true, uptimeToday: Math.round((1 / 13) * 10_000) / 10_000, hosted: 0 });
    // The same answer again, as a server repeats a request it did not hear back from.
    assert.deepEqual((await a.send("proof", answer)).json, ok.json);
    const used = await a.challenge();
    assert.deepEqual([used.status, (used.json as unknown as { error: string }).error], [409, "slot_used"]);
    const me = (await view(env, u)).nodes[0]!;
    assert.deepEqual([me.lastProofAt, me.uptimeToday], [Number(env.clock.now()), ok.json.uptimeToday]);
    assert.equal((await call<{ online: number }>(env, "GET", "/v1/nodes/stats")).json.online, 1);
    // The next slot: a new address to prove.
    env.clock.advance(300n);
    const next = await a.challenge();
    assert.equal(next.status, 200);
    assert.notEqual(next.json.address, c.json.address);
    assert.notEqual(next.json.nonce, c.json.nonce);
    assert.equal(next.json.slot, c.json.slot + 1);
  } finally {
    await env.close();
  }
});

test("servers: a proof is refused for a wrong nonce, after a minute, off the chain, too far behind, or when it does not verify", async () => {
  const { env, chain } = await nodesEnv();
  try {
    const u = await readyUser(env, "a");
    const a = await approvedServer(env, u);
    chain.l2Safe = 10_000n;
    const block = chain.addBlock(10_000n);
    const nextSlot = () => env.clock.advance(300n);
    const answer = (c: { nonce: Hex; address: Address }, o: Record<string, unknown> = {}) =>
      a.send<{ ok: boolean; reason?: string }>("proof", { nonce: c.nonce, blockNumber: 10_000, blockHash: block.hash, accountProof: [block.stateRoot, c.address], ...o });
    const reason = async (r: Promise<{ json: { ok: boolean; reason?: string } }>) => {
      const j = (await r).json;
      return j.ok ? "accepted" : j.reason;
    };

    // A wrong nonce leaves the challenge open.
    let c = (await a.challenge()).json;
    assert.equal(await reason(answer(c, { nonce: `0x${"ab".repeat(32)}` })), "wrong_nonce");
    assert.equal(await reason(answer(c)), "accepted");

    nextSlot();
    c = (await a.challenge()).json;
    env.clock.advance(61n);
    assert.equal(await reason(answer(c)), "expired");
    assert.equal(await reason(answer(c)), "expired");

    nextSlot();
    c = (await a.challenge()).json;
    assert.equal(await reason(answer(c, { blockNumber: 10_001 })), "unknown_block");

    nextSlot();
    c = (await a.challenge()).json;
    assert.equal(await reason(answer(c, { blockHash: `0x${"cd".repeat(32)}` })), "not_canonical");

    nextSlot();
    const old = chain.addBlock(7_599n);
    c = (await a.challenge()).json;
    assert.equal(await reason(answer(c, { blockNumber: 7_599, blockHash: old.hash, accountProof: [old.stateRoot, c.address] })), "too_old");
    nextSlot();
    const edge = chain.addBlock(7_600n);
    c = (await a.challenge()).json;
    assert.equal(await reason(answer(c, { blockNumber: "7600", blockHash: edge.hash, accountProof: [edge.stateRoot, c.address] })), "accepted");

    nextSlot();
    c = (await a.challenge()).json;
    assert.equal(await reason(answer(c, { accountProof: [block.stateRoot, "0x00000000000000000000000000000000000000aa"] })), "bad_proof");
    // A refused answer closes the slot.
    assert.equal(await reason(answer(c)), "bad_proof");

    const outcomes = (await env.deps.db.query<{ outcome: string }>("SELECT outcome FROM node_challenges ORDER BY slot")).rows.map((r) => r.outcome);
    assert.deepEqual(outcomes, ["accepted", "expired", "unknown_block", "not_canonical", "too_old", "accepted", "bad_proof"]);
  } finally {
    await env.close();
  }
});

test("servers: real account proofs from LONGYU mainnet pass the check of packages/node-proof, and altered ones do not", async () => {
  const { env, chain } = await nodesEnv({}, { nodeProof });
  try {
    const fixture = JSON.parse(readFileSync(new URL("../../../packages/node-proof/test/fixtures/mainnet.json", import.meta.url), "utf8")) as {
      block: { number: number; hash: Hex; stateRoot: Hex };
      accounts: { address: Address; codeHash: Hex; balance: Hex; accountProof: Hex[] }[];
    };
    const n = BigInt(fixture.block.number);
    chain.l2Blocks.set(n, { hash: fixture.block.hash, stateRoot: fixture.block.stateRoot });
    chain.l2Safe = n;
    const u = await readyUser(env, "a");
    const a = await approvedServer(env, u);
    const ZERO = `0x${"00".repeat(32)}`;
    const present = fixture.accounts.find((x) => x.codeHash !== ZERO)!;
    const absent = fixture.accounts.find((x) => x.codeHash === ZERO && BigInt(x.balance) === 0n)!;
    const tryWith = async (challenged: Address, proof: Hex[]) => {
      const c = (await a.challenge()).json;
      // The challenge's random address, swapped for one the fixtures hold a proof of.
      await env.deps.db.query("UPDATE node_challenges SET address = $1 WHERE nonce = $2", [challenged, c.nonce]);
      const r = await a.send<{ ok: boolean; reason?: string }>("proof", { nonce: c.nonce, blockNumber: fixture.block.number, blockHash: fixture.block.hash, accountProof: proof });
      env.clock.advance(300n);
      return r.json.ok ? "accepted" : r.json.reason;
    };
    assert.equal(await tryWith(present.address, present.accountProof), "accepted");
    // An address the state does not hold: its proof shows the absence, which verifies too.
    assert.equal(await tryWith(absent.address, absent.accountProof), "accepted");
    const last = present.accountProof.length - 1;
    const flipped = present.accountProof.map((p, i) => (i === last ? (`${p.slice(0, -2)}${p.endsWith("00") ? "01" : "00"}` as Hex) : p));
    assert.equal(await tryWith(present.address, flipped), "bad_proof");
    assert.equal(await tryWith(present.address, absent.accountProof), "bad_proof");
    assert.equal(await tryWith(present.address, present.accountProof.slice(0, -1)), "bad_proof");
  } finally {
    await env.close();
  }
});

test("operators: hosting under a public name, listed after three days at full uptime, room for a set number of Nodes", async () => {
  const { env } = await nodesEnv({ NODE_OPERATOR_MAX: "2", NODE_LIST_AFTER_DAYS: "3" });
  try {
    const op = await readyUser(env, "op");
    const s = await approvedServer(env, op);
    const h = await readyUser(env, "h");
    await giveNode(env, await ownerOf(env, h), 1n);
    const hs = await approvedServer(env, h);
    const named = async (name: string | undefined) => {
      const r = await post(env, op, "/v1/nodes/hosting", { server: s.address, on: true, ...(name === undefined ? {} : { name }) });
      return [r.status, r.json.error];
    };
    assert.deepEqual(await named(undefined), [400, "invalid_name"]);
    assert.deepEqual(await named("ab"), [400, "invalid_name"]);
    assert.deepEqual(await named("<b>rack</b>"), [400, "invalid_name"]);
    assert.deepEqual(await named("x".repeat(33)), [400, "invalid_name"]);
    assert.deepEqual(await named("LONGYU Official"), [409, "name_taken"]);
    assert.equal((await post(env, h, "/v1/nodes/hosting", { server: s.address, on: true, name: "Mine now" })).json.error, "not_your_server");
    assert.deepEqual((await post(env, op, "/v1/nodes/hosting", { server: s.address, on: true, name: "Shenzhen  Rack" })).json, { ok: true });
    // A name is one server's, whatever its case.
    const other = await readyUser(env, "other");
    const os = await approvedServer(env, other);
    const clash = await post(env, other, "/v1/nodes/hosting", { server: os.address, on: true, name: "shenzhen rack" });
    assert.deepEqual([clash.status, clash.json.error], [409, "name_taken"]);
    assert.deepEqual((await post(env, op, "/v1/nodes/hosting", { server: s.address, on: true, name: "Shenzhen Rack" })).json, { ok: true });
    const opView = (await view(env, op)).nodes[0]!;
    assert.deepEqual([opView.hosting, opView.hostingName, opView.hosted, opView.capacity, opView.listed], [true, "Shenzhen Rack", 0, 2, false]);
    // Not listed yet: no three days at full uptime.
    assert.deepEqual((await call(env, "GET", "/v1/nodes/operators")).json, { operators: [] });
    assert.equal((await post(env, h, "/v1/nodes/delegate", { server: s.address })).json.error, "not_listed");

    // Three full days, then a fourth day starts.
    await upSlots(env, s.address, 0n, 3n * PER_DAY);
    env.clock.at(3n, 600n);
    clearNodeCache(env.deps);
    const list = (await call<{ operators: Record<string, unknown>[] }>(env, "GET", "/v1/nodes/operators")).json.operators;
    // Counted from the slot after its first hello up to the last finished slot (two of day 3 not proved).
    const first = await firstSlot(env, s.address);
    const shown = Math.round(Number((3n * PER_DAY - first) * 10_000n) / Number(3n * PER_DAY + 2n - first)) / 10_000;
    assert.deepEqual(list, [{ server: s.address, name: "Shenzhen Rack", hosted: 0, capacity: 2, uptime7d: shown, version: "1.0.0", since: Number(env.deps.schedule.startTime + 3_600n) }]);

    assert.deepEqual((await post(env, h, "/v1/nodes/delegate", { server: s.address })).json, { ok: true });
    assert.deepEqual((await view(env, h)).licences[0]!.runBy, { mode: "operator", server: s.address, operatorName: "Shenzhen Rack" });
    assert.deepEqual((await view(env, op)).nodes.map((n) => [n.hosted, n.listed]), [[1, true]]);
    const ops = await env.deps.db.query<{ operator_user: string | null; mode: string }>("SELECT mode, operator_user FROM node_runs WHERE to_slot IS NULL");
    assert.deepEqual(ops.rows, [{ mode: "operator", operator_user: await userIdOf(env, op) }]);

    // Room for two: the third is refused.
    const h2 = await readyUser(env, "h2");
    const h3 = await readyUser(env, "h3");
    await giveNode(env, await ownerOf(env, h2), 2n);
    await giveNode(env, await ownerOf(env, h3), 3n);
    assert.deepEqual((await post(env, h2, "/v1/nodes/delegate", { server: s.address })).json, { ok: true });
    const full = await post(env, h3, "/v1/nodes/delegate", { server: s.address });
    assert.deepEqual([full.status, full.json.error], [409, "operator_full"]);
    // Delegating to the account's own server is running it there, with no fee.
    assert.deepEqual((await post(env, h, "/v1/nodes/delegate", { server: hs.address })).json, { ok: true });
    assert.deepEqual((await view(env, h)).licences[0]!.runBy, { mode: "own", server: hs.address, operatorName: null });
    assert.deepEqual((await post(env, h3, "/v1/nodes/delegate", { server: s.address })).json, { ok: true });

    // Hosting off: the Nodes it runs for others stop from the next slot; their holders choose again.
    assert.deepEqual((await post(env, op, "/v1/nodes/hosting", { server: s.address, on: false })).json, { ok: true });
    assert.equal((await view(env, h2)).licences[0]!.runBy, null);
    assert.equal((await view(env, h3)).licences[0]!.runBy, null);
    clearNodeCache(env.deps);
    assert.deepEqual((await call(env, "GET", "/v1/nodes/operators")).json, { operators: [] });
    assert.equal((await post(env, h2, "/v1/nodes/delegate", { server: s.address })).json.error, "not_listed");
    assert.equal((await post(env, h2, "/v1/nodes/delegate", { server: agent(env).address })).json.error, "node_not_found");
    assert.equal((await post(env, (await readyUser(env, "x")), "/v1/nodes/delegate", { server: s.address })).json.error, "licence_needed");
  } finally {
    await env.close();
  }
});

/** The slot a server's uptime is counted from: the one after its first hello. */
const firstSlot = async (env: TestEnv, address: string): Promise<bigint> => {
  const seen = BigInt((await env.deps.db.query<{ first_seen: string }>("SELECT first_seen FROM nodes WHERE address = $1", [address])).rows[0]!.first_seen);
  return (seen - env.deps.schedule.startTime) / 300n + 1n;
};

test("operators: a server that falls under the full uptime on one of the last three days is not listed", async () => {
  const { env } = await nodesEnv({ NODE_LIST_AFTER_DAYS: "3" });
  try {
    const op = await readyUser(env, "op");
    const s = await approvedServer(env, op);
    await post(env, op, "/v1/nodes/hosting", { server: s.address, on: true, name: "Rack One" });
    // Days 0 and 2 full, day 1 at 89%.
    await upSlots(env, s.address, 0n, PER_DAY);
    await upSlots(env, s.address, PER_DAY, PER_DAY + 256n);
    await upSlots(env, s.address, 2n * PER_DAY, 3n * PER_DAY);
    env.clock.at(3n, 600n);
    assert.deepEqual((await call(env, "GET", "/v1/nodes/operators")).json, { operators: [] });
    // Day 3 full as well: days 1 to 3 are the last three on day 4, and day 1 still holds it back.
    await upSlots(env, s.address, 3n * PER_DAY, 4n * PER_DAY);
    env.clock.at(4n, 600n);
    clearNodeCache(env.deps);
    assert.deepEqual((await call(env, "GET", "/v1/nodes/operators")).json, { operators: [] });
    await upSlots(env, s.address, 4n * PER_DAY, 5n * PER_DAY);
    env.clock.at(5n, 600n);
    clearNodeCache(env.deps);
    const list = (await call<{ operators: { server: string; uptime7d: number }[] }>(env, "GET", "/v1/nodes/operators")).json.operators;
    const first = await firstSlot(env, s.address);
    const up = PER_DAY - first + 256n + 3n * PER_DAY;
    assert.deepEqual(list.map((o) => [o.server, o.uptime7d]), [[s.address, Math.round(Number(up * 10_000n) / Number(5n * PER_DAY + 2n - first)) / 10_000]]);
  } finally {
    await env.close();
  }
});

test("operators: listed only while proving, 9 of the last 12 slots, and off the list once it stops", async () => {
  const { env } = await nodesEnv();
  try {
    const op = await readyUser(env, "op");
    const s = await approvedServer(env, op);
    await post(env, op, "/v1/nodes/hosting", { server: s.address, on: true, name: "Rack Two" });
    const listed = async () => {
      clearNodeCache(env.deps);
      return (await call<{ operators: { server: string }[] }>(env, "GET", "/v1/nodes/operators")).json.operators.map((o) => o.server);
    };
    env.clock.at(1n, 0n);
    // Hosting on, but no proof yet: a syncing server is not offered to owners.
    assert.deepEqual(await listed(), []);
    // 8 of the last 12 slots: not yet.
    await upSlots(env, s.address, PER_DAY - 8n, PER_DAY);
    assert.deepEqual(await listed(), []);
    // 9 of them: listed.
    await upSlots(env, s.address, PER_DAY - 9n, PER_DAY - 8n);
    assert.deepEqual(await listed(), [s.address]);
    // An hour without a proof: off the list again.
    env.clock.at(1n, 3_600n);
    assert.deepEqual(await listed(), []);
  } finally {
    await env.close();
  }
});

test("runs: a change counts from the next slot, and the last choice made in a slot is the one that counts", async () => {
  const { env } = await nodesEnv();
  try {
    const op = await readyUser(env, "op");
    const s = await approvedServer(env, op);
    await post(env, op, "/v1/nodes/hosting", { server: s.address, on: true, name: "Rack One" });
    await upSlots(env, s.address, 0n, 3n * PER_DAY);
    const h = await readyUser(env, "h");
    await giveNode(env, await ownerOf(env, h), 1n);
    const own = await approvedServer(env, h);
    env.clock.at(3n, 0n);
    const runs = async () =>
      (await env.deps.db.query<{ server: string; mode: string; from_slot: bigint; to_slot: bigint | null }>(
        "SELECT server, mode, from_slot, to_slot FROM node_runs ORDER BY from_slot, to_slot NULLS LAST",
      )).rows.map((r) => [r.server === s.address ? "operator" : "own", r.from_slot, r.to_slot]);
    const at = slotNow(env);
    // Approved on day 0 (slot 12): it runs from slot 13.
    assert.deepEqual(await runs(), [["own", 13n, null]]);
    await post(env, h, "/v1/nodes/delegate", { server: s.address });
    assert.deepEqual(await runs(), [["own", 13n, at + 1n], ["operator", at + 1n, null]]);
    // Changed back within the same slot: the run on its own server simply goes on.
    await post(env, h, "/v1/nodes/run-own", { server: own.address });
    assert.deepEqual(await runs(), [["own", 13n, null]]);
    await post(env, h, "/v1/nodes/delegate", { server: s.address });
    env.clock.advance(300n);
    await post(env, h, "/v1/nodes/run-own", { server: own.address });
    assert.deepEqual(await runs(), [["own", 13n, at + 1n], ["operator", at + 1n, at + 2n], ["own", at + 2n, null]]);
  } finally {
    await env.close();
  }
});

test("several Nodes: approval runs those no server runs; run-own and delegate move them all, or the ones named", async () => {
  const { env } = await nodesEnv({ NODE_OPERATOR_MAX: "3" });
  try {
    const op = await readyUser(env, "op");
    const rack = await approvedServer(env, op);
    await post(env, op, "/v1/nodes/hosting", { server: rack.address, on: true, name: "Rack One" });
    await upSlots(env, rack.address, 0n, 3n * PER_DAY);
    const h = await readyUser(env, "h");
    const owner = await ownerOf(env, h);
    for (const t of [1n, 2n, 3n]) await giveNode(env, owner, t);
    const a = await approvedServer(env, h);
    const where = async () => (await view(env, h)).licences.map((l) => [l.tokenId, l.runBy?.mode ?? null, l.runBy?.server === a.address ? "a" : l.runBy?.server === rack.address ? "rack" : l.runBy?.server ?? null]);
    assert.deepEqual(await where(), [[1, "own", "a"], [2, "own", "a"], [3, "own", "a"]]);
    env.clock.at(3n, 600n);
    // The ones named go to the operator; the others stay.
    assert.deepEqual((await post(env, h, "/v1/nodes/delegate", { server: rack.address, tokenIds: [2, 3] })).json, { ok: true });
    assert.deepEqual(await where(), [[1, "own", "a"], [2, "operator", "rack"], [3, "operator", "rack"]]);
    // Not someone else's Node; and not more than the server has room for (3, its owner's included).
    assert.equal((await post(env, h, "/v1/nodes/run-own", { server: a.address, tokenIds: [9] })).json.error, "licence_needed");
    await giveNode(env, await ownerOf(env, op), 4n);
    await post(env, op, "/v1/nodes/run-own", { server: rack.address });
    const full = await post(env, h, "/v1/nodes/delegate", { server: rack.address });
    assert.deepEqual([full.status, full.json.error], [409, "operator_full"]);
    assert.deepEqual(await where(), [[1, "own", "a"], [2, "operator", "rack"], [3, "operator", "rack"]]);
    // All of them, back on its own server.
    assert.deepEqual((await post(env, h, "/v1/nodes/run-own", { server: a.address })).json, { ok: true });
    assert.deepEqual(await where(), [[1, "own", "a"], [2, "own", "a"], [3, "own", "a"]]);
    // The agent sees how many it runs once the slot starts.
    env.clock.advance(300n);
    assert.equal((await a.hello(h.wallet.address)).json.hosted, 3);
  } finally {
    await env.close();
  }
});
