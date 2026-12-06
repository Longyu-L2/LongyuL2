/**
 * The challenger: checks every state root posted on BSC before it finalizes, and deletes a wrong one,
 * with every root after it, before any withdrawal can be finalized against it. The honest proposer then
 * posts the right root again.
 * - Its own node derives the chain from the batches on BSC and trusts nothing the sequencer says; where
 *   it has reached a root's block, its answer decides, and only its "right" is remembered.
 * - Where it has not, the root is rebuilt from a LONGYU RPC's data (the sequencer's). A mismatch there
 *   is a root posted with a stolen proposer key, and it is deleted. A match only postpones: the RPC
 *   could be lying with the proposer (unless FALLBACK_CONFIRMS says otherwise, as on the testnet).
 * - Anything else (a source that errs, answers two different roots, or has not reached the block) is
 *   unchecked, and a root still unchecked by its own node close to finalizing is deleted: deleting a
 *   right root only costs a re-post, a wrong one finalizing costs the bridge.
 */
import type { Hex } from "viem";
import type { Check, Log } from "./checks.ts";

export interface OutputProposal {
  outputRoot: Hex;
  timestamp: bigint;
  l2BlockNumber: bigint;
}

export interface OracleView {
  nextOutputIndex(): Promise<bigint>;
  getL2Output(index: bigint): Promise<OutputProposal>;
  finalizationPeriodSeconds(): Promise<bigint>;
  /** Absent without the challenger key: the service then reports and deletes nothing. */
  deleteL2Outputs?: (index: bigint) => Promise<Hex>;
}

export interface VerifierView {
  /** The newest L2 block this source can rebuild a root for. */
  safeHead(): Promise<bigint>;
  outputAt(l2Block: bigint): Promise<Hex>;
}

export interface ChallengerDeps {
  oracle: OracleView;
  /** This service's own node. */
  verifier: VerifierView;
  /** A LONGYU RPC, used where the own node is behind. */
  fallback?: VerifierView;
  /** Unix seconds. */
  now(): bigint;
  /** Roots already found right, as "index:root"; kept by the caller between runs. */
  checked: Set<string>;
  /** A root still unchecked this close to finalizing is deleted. At most half the wait is used. */
  lateSeconds: bigint;
  /** A match from the LONGYU RPC counts as checked (testnet only: the RPC is the sequencer's). */
  fallbackConfirms?: boolean;
  /**
   * Also delete a root the LONGYU RPC confirms but this node cannot check in time (the old rule). Off by
   * default: then such a root is a critical alert, not a deletion.
   */
  deleteRpcMatched?: boolean;
  /**
   * A root no source can check is not deleted when its block is this far behind the LONGYU RPC's head:
   * the chain's node no longer keeps the proofs for it, so no source ever will check it and the proposer
   * could not post it again. That is a critical alert for a person. Unset: such a root is deleted too.
   */
  keepOlderThanBlocks?: bigint;
  /**
   * A root waits this long for this node before that is a warning. A root posted moments ago is
   * normally ahead of the node until the node reads the batch for it, which takes seconds.
   */
  warnAfterSeconds?: bigint;
  log: Log;
}

/** More open roots than this means something is badly wrong, and is reported as critical. */
const MAX_OPEN = 200;

const same = (a: Hex, b: Hex) => a.toLowerCase() === b.toLowerCase();
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

type Verdict = { kind: "right" } | { kind: "wrong"; expected: Hex } | { kind: "unsure"; twice: boolean; why: string };

/** One source's verdict on a posted root. An error is no answer; two different answers are no answer either. */
async function judge(source: VerifierView, block: bigint, posted: Hex): Promise<Verdict> {
  let first: Hex;
  try {
    first = await source.outputAt(block);
  } catch (e) {
    return { kind: "unsure", twice: false, why: reason(e) };
  }
  if (same(first, posted)) return { kind: "right" };
  // Asked twice: a source that answers two different roots for one block is not trusted to delete.
  let again: Hex;
  try {
    again = await source.outputAt(block);
  } catch (e) {
    return { kind: "unsure", twice: false, why: reason(e) };
  }
  if (!same(again, first)) return { kind: "unsure", twice: true, why: "two different roots" };
  return { kind: "wrong", expected: first };
}

export async function checkOutputs(d: ChallengerDeps): Promise<Check> {
  const name = "state roots on BSC";
  const next = await d.oracle.nextOutputIndex();
  if (next === 0n) return { name, status: "ok", detail: "No state root posted yet." };
  for (const k of d.checked) if (BigInt(k.split(":")[0]!) + BigInt(MAX_OPEN) < next) d.checked.delete(k);
  const period = await d.oracle.finalizationPeriodSeconds();
  const late = d.lateSeconds < period / 2n ? d.lateSeconds : period / 2n;
  const now = d.now();

  // Roots are posted in order of time, so the first finalized one going back ends the open ones.
  const open: { index: bigint; o: OutputProposal }[] = [];
  let capped = false;
  for (let i = next - 1n; i >= 0n; i--) {
    const o = await d.oracle.getL2Output(i);
    if (now - o.timestamp >= period) break;
    if (open.length === MAX_OPEN) {
      capped = true;
      break;
    }
    open.push({ index: i, o });
  }
  open.reverse();
  if (capped) {
    return { name, status: "critical", detail: `More than ${MAX_OPEN} state roots are waiting to finalize; the older ones are not checked. Check the proposer.` };
  }

  // A source that does not answer counts as not having reached any block.
  let ownError: string | null = null;
  const own = open.length > 0 ? await d.verifier.safeHead().catch((e: unknown) => ((ownError = reason(e)), -1n)) : 0n;
  if (ownError) d.log("node_unanswered", { error: ownError });
  const rpc = open.length > 0 && d.fallback ? await d.fallback.safeHead().catch(() => -1n) : -1n;
  let right = 0;
  let rpcOnly = 0;
  let waiting = 0;
  let twice = false;
  const tooOld: { index: bigint; block: bigint; due: bigint }[] = [];
  for (const { index, o } of open) {
    const key = `${index}:${o.outputRoot.toLowerCase()}`;
    if (d.checked.has(key)) {
      right++;
      continue;
    }
    const block = o.l2BlockNumber;
    let verdict: string | null = null;
    let matchedRpc = false;
    if (block <= own) {
      const v = await judge(d.verifier, block, o.outputRoot);
      if (v.kind === "right") {
        d.checked.add(key);
        right++;
        continue;
      }
      if (v.kind === "wrong") {
        verdict = "does not match this node";
        d.log("wrong_state_root", { index: String(index), l2Block: String(block), posted: o.outputRoot, expected: v.expected, source: "node" });
      } else {
        twice ||= v.twice;
        d.log("state_root_unjudged", { index: String(index), l2Block: String(block), source: "node", why: v.why });
      }
    }
    if (!verdict && d.fallback && block <= rpc) {
      const v = await judge(d.fallback, block, o.outputRoot);
      if (v.kind === "right") {
        if (d.fallbackConfirms) {
          d.checked.add(key);
          right++;
          continue;
        }
        matchedRpc = true;
      } else if (v.kind === "wrong") {
        verdict = "does not match the LONGYU RPC";
        d.log("wrong_state_root", { index: String(index), l2Block: String(block), posted: o.outputRoot, expected: v.expected, source: "rpc" });
      } else {
        twice ||= v.twice;
        d.log("state_root_unjudged", { index: String(index), l2Block: String(block), source: "rpc", why: v.why });
      }
    }
    if (!verdict) {
      if (o.timestamp + period - now > late) {
        if (matchedRpc) rpcOnly++;
        else waiting++;
        continue;
      }
      d.log("unchecked_state_root", { index: String(index), l2Block: String(block), own: String(own), rpc: String(rpc), rpcMatched: matchedRpc });
      // The LONGYU RPC agrees and only this node is behind: deleting a right root costs more than a re-post
      // once its block is older than the proofs the chain's node keeps (the proposer can no longer post it
      // again), so this is left to a person.
      if (matchedRpc && !d.deleteRpcMatched) {
        const due = new Date(Number(o.timestamp + period) * 1000).toISOString();
        return { name, status: "critical", detail: `State root ${index} (L2 block ${block}) matches the LONGYU RPC, but this node (at block ${own}) cannot check it before it finalizes at ${due}. Not deleted: fix this node, or check the root another way and delete it by hand if it is wrong.` };
      }
      if (!matchedRpc && d.keepOlderThanBlocks !== undefined && rpc >= 0n && block + d.keepOlderThanBlocks < rpc) {
        // The later roots are still judged: this one only adds to the report.
        tooOld.push({ index, block, due: o.timestamp + period });
        continue;
      }
      verdict = matchedRpc
        ? `was confirmed only by the LONGYU RPC, not by this node (at block ${own}), before it finalizes`
        : `could not be checked before it finalizes (this node is at block ${own})`;
    }
    const due = new Date(Number(o.timestamp + period) * 1000).toISOString();
    if (!d.oracle.deleteL2Outputs) {
      return { name, status: "critical", detail: `State root ${index} (L2 block ${block}) ${verdict}, and the challenger key is not set: delete it by hand before ${due}.` };
    }
    let tx: Hex;
    try {
      tx = await d.oracle.deleteL2Outputs(index);
    } catch (e) {
      d.log("delete_failed", { index: String(index), error: reason(e) });
      return { name, status: "critical", detail: `State root ${index} (L2 block ${block}) ${verdict}, and deleting it failed: delete it by hand before ${due}.` };
    }
    d.log("state_roots_deleted", { from: String(index), tx });
    for (const k of [...d.checked]) if (BigInt(k.split(":")[0]!) >= index) d.checked.delete(k);
    return { name, status: "critical", detail: `State root ${index} (L2 block ${block}) ${verdict}. Deleted it and every later one in ${tx}.` };
  }
  if (tooOld.length > 0) {
    const { index, block, due } = tooOld[0]!;
    const more = tooOld.length > 1 ? ` and ${tooOld.length - 1} after it` : "";
    return { name, status: "critical", detail: `State root ${index} (L2 block ${block})${more} is for a block too old for any node to check (the LONGYU RPC is at block ${rpc}), and it finalizes at ${new Date(Number(due) * 1000).toISOString()}. Not deleted: check the root another way and delete it by hand if it is wrong.` };
  }
  if (open.length === 0) return { name, status: "ok", detail: "No root waiting to finalize." };
  const ownBehind = open.some((x) => x.o.l2BlockNumber > own);
  // Only a root this node has kept waiting is worth a warning; a fresh one is checked on a later run.
  const warnAfter = d.warnAfterSeconds;
  const kept = warnAfter === undefined || open.some(({ index, o }) => !d.checked.has(`${index}:${o.outputRoot.toLowerCase()}`) && now - o.timestamp >= warnAfter);
  const parts = [`${right} of ${open.length} waiting roots checked and right`];
  if (rpcOnly) parts.push(`${rpcOnly} so far confirmed only by the LONGYU RPC`);
  if (waiting) parts.push(`${waiting} not checked yet`);
  if (ownError) parts.push("this node did not answer");
  else if (ownBehind) parts.push(`this node is behind (at block ${own})`);
  if (twice) parts.push("a source gave two different roots for one block");
  return {
    name,
    status: twice ? "critical" : ownError || ((ownBehind || waiting || rpcOnly) && kept) ? "warning" : "ok",
    detail: `${parts.join("; ")}.`,
  };
}
