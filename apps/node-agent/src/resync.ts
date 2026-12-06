/**
 * Whether this server should start its chain again from the latest LONGYU snapshot. chain/node/update.sh
 * (update.ps1 on Windows) asks at every update, every 6 hours, and runs resync.sh when the answer is yes:
 *
 *   docker compose exec -T agent node --import tsx src/resync.ts
 *
 * It exits with 0 for yes, 10 for no, and anything else when it could not tell (which the scripts take
 * as no). Yes means the snapshot is hours ahead of this server's own op-geth, so starting from it is
 * faster than catching up from BNB Smart Chain. AUTO_RESYNC=off in chain/node/.env turns this off.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { IN_SYNC_SECONDS, RESYNC_AFTER_SECONDS } from "./agent.ts";
import { span } from "./log.ts";
import { localNode } from "./rpc.ts";

export const RESYNC_FILE = "last-resync";
/** A new snapshot is made once a day: never more than one restart from a snapshot in this long. */
export const RESYNC_EVERY_SECONDS = 20 * 3600;
/** The chain a server must have added on top of the last snapshot it started from before it starts from another. */
export const PROGRESS_SECONDS = 600;

/** The last restart this file answered yes to: when, and the time of the snapshot it was for. */
export type LastResync = { at: number; snapshotTime: number };

export type Decision = { resync: boolean; reason: string };

/** All times in unix seconds: now, this server's newest block, and when the latest snapshot was made. */
export function decide(i: { now: number; headTime: number; snapshotTime: number; last: LastResync | null }): Decision {
  const behind = Math.max(0, i.now - i.headTime);
  const gain = i.snapshotTime - i.headTime;
  if (behind <= IN_SYNC_SECONDS) return { resync: false, reason: "this server is in sync" };
  if (behind <= RESYNC_AFTER_SECONDS) return { resync: false, reason: `this server is ${span(behind)} behind: it catches up by itself` };
  if (gain < RESYNC_AFTER_SECONDS) {
    return { resync: false, reason: `this server is ${span(behind)} behind, and the latest snapshot is ${span(Math.max(0, i.now - i.snapshotTime))} old: starting from it would save too little` };
  }
  if (i.last && i.now - i.last.at < RESYNC_EVERY_SECONDS) {
    return { resync: false, reason: `this server is ${span(behind)} behind, but it started from a snapshot ${span(Math.max(0, i.now - i.last.at))} ago: not again so soon` };
  }
  if (i.last && i.headTime < i.last.snapshotTime + PROGRESS_SECONDS) {
    return {
      resync: false,
      reason: `this server is ${span(behind)} behind and has added nothing to the snapshot it last started from: another snapshot would not help. Look at op-node's log: docker compose logs --tail 50 op-node`,
    };
  }
  return { resync: true, reason: `this server is ${span(behind)} behind and the latest snapshot is ${span(gain)} ahead of it: starting again from the snapshot` };
}

export function readLast(dataDir: string): LastResync | null {
  try {
    const v = JSON.parse(readFileSync(join(dataDir, RESYNC_FILE), "utf8")) as Partial<LastResync>;
    return typeof v.at === "number" && typeof v.snapshotTime === "number" ? { at: v.at, snapshotTime: v.snapshotTime } : null;
  } catch {
    return null;
  }
}

export function writeLast(dataDir: string, last: LastResync): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, RESYNC_FILE), `${JSON.stringify(last)}\n`);
}

/** When the snapshot behind this link was made: one byte of it is asked for, and its date read. */
export async function snapshotTime(url: string, fetchFn: typeof fetch = fetch): Promise<number> {
  const res = await fetchFn(url, { headers: { range: "bytes=0-0" }, signal: AbortSignal.timeout(30_000) });
  await res.body?.cancel();
  const at = Date.parse(res.headers.get("last-modified") ?? "");
  if (!res.ok || Number.isNaN(at)) throw new Error(`the snapshot link gave no date (HTTP ${res.status})`);
  return Math.floor(at / 1000);
}

async function main(env: NodeJS.ProcessEnv): Promise<number> {
  const say = (text: string) => console.log(`${new Date().toISOString().slice(0, 19).replace("T", " ")} resync check: ${text}.`);
  if ((env.AUTO_RESYNC ?? "").trim().toLowerCase() === "off") {
    say("off (AUTO_RESYNC=off)");
    return 10;
  }
  const dataDir = env.DATA_DIR?.trim() || "/data";
  const api = (env.API_URL?.trim() || "https://api.longyu.network").replace(/\/+$/, "");
  const node = localNode({ geth: env.L2_RPC?.trim() || "http://op-geth:8545", opNode: env.OP_NODE_RPC?.trim() || "http://op-node:8547" });
  let headTime: number;
  let made: number;
  try {
    headTime = (await node.block(await node.blockNumber())).timestamp;
    made = await snapshotTime(env.SNAPSHOT_URL?.trim() || `${api}/v1/node-snapshot`);
  } catch (e) {
    say(`could not tell (${e instanceof Error ? e.message : String(e)}); asking again at the next update`);
    return 2;
  }
  const now = Math.floor(Date.now() / 1000);
  const d = decide({ now, headTime, snapshotTime: made, last: readLast(dataDir) });
  say(d.reason);
  if (!d.resync) return 10;
  writeLast(dataDir, { at: now, snapshotTime: made });
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.env).then((code) => process.exit(code), (e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  });
}
