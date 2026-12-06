import { test } from "node:test";
import assert from "node:assert/strict";
import type { Hex } from "viem";
import { checkOutputs, type OracleView, type OutputProposal, type VerifierView } from "../src/challenger.ts";

const root = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const PERIOD = 3600n;
const NOW = 1_800_000_000n;

/** The right root for block b is root(b), from the node and from the RPC alike. */
function setup(opts: { outputs: OutputProposal[]; safe?: bigint; rpcHead?: bigint; nodeRoot?: (b: bigint) => Hex; rpcRoot?: (b: bigint) => Hex; withKey?: boolean }) {
  const outputs = [...opts.outputs];
  const deleted: bigint[] = [];
  const oracle: OracleView = {
    nextOutputIndex: async () => BigInt(outputs.length),
    getL2Output: async (i) => outputs[Number(i)]!,
    finalizationPeriodSeconds: async () => PERIOD,
  };
  if (opts.withKey !== false) {
    oracle.deleteL2Outputs = async (i) => {
      deleted.push(i);
      outputs.length = Number(i);
      return "0xdead" as Hex;
    };
  }
  const verifier: VerifierView = {
    safeHead: async () => opts.safe ?? 1_000_000n,
    outputAt: async (b) => (opts.nodeRoot ?? ((x) => root(Number(x))))(b),
  };
  const fallback: VerifierView | undefined = opts.rpcHead === undefined ? undefined : {
    safeHead: async () => opts.rpcHead!,
    outputAt: async (b) => (opts.rpcRoot ?? ((x) => root(Number(x))))(b),
  };
  const events: string[] = [];
  const deps = { oracle, verifier, fallback, now: () => NOW, checked: new Set<string>(), lateSeconds: 1200n, log: (e: string) => void events.push(e) };
  return { deps, deleted, outputs, events };
}

const output = (i: number, ageSeconds: bigint, r?: Hex): OutputProposal => {
  const b = BigInt((i + 1) * 3600);
  return { outputRoot: r ?? root(Number(b)), timestamp: NOW - ageSeconds, l2BlockNumber: b };
};

test("challenger: right roots are checked once and nothing is deleted", async () => {
  const s = setup({ outputs: [output(0, 9000n), output(1, 2700n), output(2, 1800n), output(3, 900n)] });
  const c = await checkOutputs(s.deps);
  assert.equal(c.status, "ok");
  assert.match(c.detail, /3 of 3 waiting roots checked/);
  assert.deepEqual(s.deleted, []);
  assert.equal(s.deps.checked.size, 3, "the finalized root is not asked about");
  let asked = 0;
  s.deps.verifier.outputAt = async (b) => (asked++, root(Number(b)));
  await checkOutputs(s.deps);
  assert.equal(asked, 0, "checked roots are not asked again");
});

test("challenger: a wrong root is deleted with every root after it", async () => {
  const s = setup({ outputs: [output(0, 2700n), output(1, 1800n, root(1)), output(2, 900n)] });
  const c = await checkOutputs(s.deps);
  assert.equal(c.status, "critical");
  assert.match(c.detail, /State root 1 .*does not match this node. Deleted it and every later one in 0xdead/);
  assert.deepEqual(s.deleted, [1n]);
  assert.equal(s.outputs.length, 1);
  assert.ok(s.events.includes("wrong_state_root") && s.events.includes("state_roots_deleted"));
});

test("challenger: a finalized wrong root is past deleting and is not touched", async () => {
  const s = setup({ outputs: [output(0, 4000n, root(7))] });
  assert.equal((await checkOutputs(s.deps)).status, "ok");
  assert.deepEqual(s.deleted, []);
});

test("challenger: without the key a wrong root is reported, not deleted", async () => {
  const s = setup({ outputs: [output(0, 900n, root(7))], withKey: false });
  const c = await checkOutputs(s.deps);
  assert.equal(c.status, "critical");
  assert.match(c.detail, /challenger key is not set/);
});

test("challenger: a source that answers two different roots deletes nothing", async () => {
  let n = 0;
  const s = setup({ outputs: [output(0, 900n, root(7))], nodeRoot: () => root(100 + n++) });
  const c = await checkOutputs(s.deps);
  assert.equal(c.status, "critical");
  assert.match(c.detail, /two different roots/);
  assert.deepEqual(s.deleted, []);
});

test("challenger: past the node's head the LONGYU RPC checks, and a wrong root is deleted", async () => {
  let s = setup({ outputs: [output(0, 900n)], safe: 100n, rpcHead: 1_000_000n });
  let c = await checkOutputs(s.deps);
  assert.equal(c.status, "warning", "the node being behind is shown");
  assert.match(c.detail, /0 of 1 waiting roots checked and right; 1 so far confirmed only by the LONGYU RPC; this node is behind/);
  assert.equal(s.deps.checked.size, 0, "a match from the RPC is not remembered");
  s = setup({ outputs: [output(0, 900n, root(9))], safe: 100n, rpcHead: 1_000_000n });
  c = await checkOutputs(s.deps);
  assert.match(c.detail, /does not match the LONGYU RPC/);
  assert.deepEqual(s.deleted, [0n]);
});

test("challenger: the node's answer decides where it has reached the block", async () => {
  // The RPC (the sequencer's) says otherwise, but the node has the block: the node is right.
  const s = setup({ outputs: [output(0, 900n)], rpcHead: 1_000_000n, rpcRoot: () => root(5) });
  assert.equal((await checkOutputs(s.deps)).status, "ok");
  assert.deepEqual(s.deleted, []);
});

test("challenger: a root no source can check waits, and is deleted close to finalizing", async () => {
  let s = setup({ outputs: [output(0, 900n)], safe: 100n });
  let c = await checkOutputs(s.deps);
  assert.match(c.detail, /1 not checked yet/);
  assert.deepEqual(s.deleted, []);
  // A root for a block the sequencer does not have, posted 50 minutes ago.
  s = setup({ outputs: [output(0, 3000n)], safe: 100n, rpcHead: 100n });
  c = await checkOutputs(s.deps);
  assert.equal(c.status, "critical");
  assert.match(c.detail, /could not be checked before it finalizes.*Deleted/);
  assert.deepEqual(s.deleted, [0n]);
});

test("challenger: the late margin never exceeds half the wait", async () => {
  // A 1,200 s margin against a 3,600 s wait is used as is; a root 25 minutes from final still waits.
  let s = setup({ outputs: [output(0, 2100n)], safe: 100n });
  await checkOutputs(s.deps);
  assert.deepEqual(s.deleted, []);
  // With a margin larger than the wait, half the wait is used: 31 minutes before final is not yet late.
  s = setup({ outputs: [output(0, 1740n)], safe: 100n });
  s.deps.lateSeconds = 5000n;
  await checkOutputs(s.deps);
  assert.deepEqual(s.deleted, []);
  s.deps.now = () => NOW + 120n;
  await checkOutputs(s.deps);
  assert.deepEqual(s.deleted, [0n]);
});

test("challenger: too many waiting roots is critical", async () => {
  const s = setup({ outputs: Array.from({ length: 201 }, (_, i) => output(i, 100n)) });
  const c = await checkOutputs(s.deps);
  assert.equal(c.status, "critical");
  assert.match(c.detail, /More than 200/);
});

test("challenger: nothing posted yet", async () => {
  assert.equal((await checkOutputs(setup({ outputs: [] }).deps)).status, "ok");
});

test("challenger: a root only the RPC confirms is a critical alert, not a deletion", async () => {
  // The node never reached the block; the RPC (the sequencer's) agrees with the posted root. Deleting it
  // could leave a root the proposer cannot post again, so a person decides.
  const s = setup({ outputs: [output(0, 3000n)], safe: 100n, rpcHead: 1_000_000n });
  const c = await checkOutputs(s.deps);
  assert.equal(c.status, "critical");
  assert.match(c.detail, /matches the LONGYU RPC, but this node \(at block 100\) cannot check it .*Not deleted/);
  assert.deepEqual(s.deleted, []);
  // The old rule, when asked for: deleted.
  const old = setup({ outputs: [output(0, 3000n)], safe: 100n, rpcHead: 1_000_000n });
  const c1 = await checkOutputs({ ...old.deps, deleteRpcMatched: true });
  assert.match(c1.detail, /confirmed only by the LONGYU RPC, not by this node .*Deleted/);
  assert.deepEqual(old.deleted, [0n]);
  // On the testnet the RPC's match may count (FALLBACK_CONFIRMS).
  const t = setup({ outputs: [output(0, 3000n)], safe: 100n, rpcHead: 1_000_000n });
  const c2 = await checkOutputs({ ...t.deps, fallbackConfirms: true });
  assert.equal(c2.status, "warning");
  assert.deepEqual(t.deleted, []);
  assert.equal(t.deps.checked.size, 1);
});

test("challenger: a root posted moments ago, ahead of the node, is no warning until it has waited", async () => {
  // Every new root is ahead of the node until the node reads its batch: seconds, not a problem.
  const fresh = setup({ outputs: [output(0, 2700n), output(1, 30n)], safe: 3600n, rpcHead: 1_000_000n });
  const c = await checkOutputs({ ...fresh.deps, warnAfterSeconds: 300n });
  assert.equal(c.status, "ok");
  assert.match(c.detail, /1 of 2 waiting roots checked and right; 1 so far confirmed only by the LONGYU RPC; this node is behind/);
  // Kept waiting past the margin: a warning (and still deleted close to finalizing, as before).
  const kept = setup({ outputs: [output(0, 2700n), output(1, 400n)], safe: 3600n, rpcHead: 1_000_000n });
  assert.equal((await checkOutputs({ ...kept.deps, warnAfterSeconds: 300n })).status, "warning");
  // A node that does not answer is a warning at once.
  const silent = setup({ outputs: [output(0, 30n)] });
  silent.deps.verifier.safeHead = async () => { throw new Error("down"); };
  assert.equal((await checkOutputs({ ...silent.deps, warnAfterSeconds: 300n })).status, "warning");
});

test("challenger: a node that does not answer cannot let a root through", async () => {
  // Its head unknown: the root waits, then is deleted close to finalizing.
  let s = setup({ outputs: [output(0, 900n)] });
  s.deps.verifier.safeHead = async () => { throw new Error("connection refused"); };
  let c = await checkOutputs(s.deps);
  assert.equal(c.status, "warning");
  assert.match(c.detail, /this node did not answer/);
  assert.deepEqual(s.deleted, []);
  s = setup({ outputs: [output(0, 3000n)] });
  s.deps.verifier.safeHead = async () => { throw new Error("connection refused"); };
  c = await checkOutputs(s.deps);
  assert.match(c.detail, /could not be checked before it finalizes.*Deleted/);
  assert.deepEqual(s.deleted, [0n]);
  // It has the block but fails to rebuild the root: the same.
  s = setup({ outputs: [output(0, 3000n)], nodeRoot: () => { throw new Error("internal error"); } });
  c = await checkOutputs(s.deps);
  assert.deepEqual(s.deleted, [0n]);
  // The RPC failing in the middle (a 429 on eth_getProof) is no answer either.
  s = setup({ outputs: [output(0, 3000n)], safe: 100n, rpcHead: 1_000_000n, rpcRoot: () => { throw new Error("HTTP 429"); } });
  c = await checkOutputs(s.deps);
  assert.deepEqual(s.deleted, [0n]);
});

test("challenger: a source answering two different roots is not trusted, and the root is still deleted in time", async () => {
  let n = 0;
  const s = setup({ outputs: [output(0, 3000n, root(7))], nodeRoot: () => root(100 + n++) });
  const c = await checkOutputs(s.deps);
  assert.equal(c.status, "critical");
  assert.match(c.detail, /could not be checked before it finalizes.*Deleted/);
  assert.deepEqual(s.deleted, [0n]);
});

test("challenger: a root too old for any node to check is an alert, not a deletion", async () => {
  // The chain's node no longer keeps the block's proofs (asked, it fails), and this node never reached it.
  const gone = () => { throw new Error("missing trie node"); };
  const s = setup({ outputs: [output(0, 3000n)], safe: 100n, rpcHead: 1_000_000n, rpcRoot: gone });
  const c = await checkOutputs({ ...s.deps, keepOlderThanBlocks: 80_000n });
  assert.equal(c.status, "critical");
  assert.match(c.detail, /too old for any node to check .*Not deleted/);
  assert.deepEqual(s.deleted, []);
  // A wrong root after it is still found and deleted in the same run.
  const two = setup({ outputs: [output(0, 3000n), output(1, 2900n, root(9))], safe: 100n, rpcHead: 1_000_000n, rpcRoot: (b) => (b === 3600n ? gone() : root(7200)) });
  await checkOutputs({ ...two.deps, keepOlderThanBlocks: 80_000n });
  assert.deepEqual(two.deleted, [1n]);
  // A recent block the RPC fails on is deleted as before, and so is a wrong root however old.
  const near = setup({ outputs: [output(0, 3000n)], safe: 100n, rpcHead: 50_000n, rpcRoot: gone });
  await checkOutputs({ ...near.deps, keepOlderThanBlocks: 80_000n });
  assert.deepEqual(near.deleted, [0n]);
  const wrong = setup({ outputs: [output(0, 3000n)], safe: 100n, rpcHead: 1_000_000n, rpcRoot: () => root(5) });
  await checkOutputs({ ...wrong.deps, keepOlderThanBlocks: 80_000n });
  assert.deepEqual(wrong.deleted, [0n]);
});

test("challenger: every waiting root is judged, not only the first", async () => {
  // The node errs on the first root (not late) but the second is wrong: the second is still deleted.
  const s = setup({ outputs: [output(0, 900n), output(1, 600n, root(9))], nodeRoot: (b) => { if (b === 3600n) throw new Error("timeout"); return root(Number(b)); } });
  const c = await checkOutputs(s.deps);
  assert.match(c.detail, /State root 1 .*does not match this node/);
  assert.deepEqual(s.deleted, [1n]);
});

test("challenger: a delete that fails is reported for a person to do, before the deadline", async () => {
  const s = setup({ outputs: [output(0, 900n, root(7))] });
  s.deps.oracle.deleteL2Outputs = async () => { throw new Error("insufficient funds"); };
  const c = await checkOutputs(s.deps);
  assert.equal(c.status, "critical");
  assert.match(c.detail, /deleting it failed: delete it by hand before \d{4}-/);
});
