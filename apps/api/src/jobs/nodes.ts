/**
 * The `nodes` job (NODES_ENABLED). Reads the sale's NodeBought and FreeNodeClaimed events on BNB Smart
 * Chain, 15 blocks deep, from a saved cursor, and records each Node once against the account whose
 * wallet bought it; a Node transferred later (once transfers are unlocked) follows its new wallet.
 * Then mirrors every recorded Node on LONGYU, one transaction at a time: a mirror that fails is tried
 * again later and never holds up the indexer, and one the key cannot pay gas for waits until it can.
 * Finally drops challenges no settlement needs any more.
 */
import type { Address, Hex } from "viem";
import type { Deps } from "../context.ts";
import type { Queryable } from "../db/index.ts";
import { toBig } from "../lib/util.ts";
import { TxError } from "../services/chain.ts";
import type { SaleLog } from "../services/node-chain.ts";
import { outOfGas } from "./chain-jobs.ts";
import { setRun } from "../nodes.ts";

/** BSC blocks per log query (0.75 s blocks: about 12 minutes), and ranges per run while catching up. */
export const SALE_LOG_RANGE = 1_000n;
const MAX_RANGES_PER_RUN = 20;
export const SALE_CURSOR = "node_sale";
/** Mirror transactions per run. */
const MIRRORS_PER_RUN = 10;
/** A mirror sent this long ago with no receipt was dropped, and is checked and sent again. */
const MIRROR_SENT_GRACE = 15n * 60n;
/** Without gas, the mirror waits this long before it tries again. */
const MIRROR_NO_GAS_WAIT = 300n;
/** Challenges are kept this many days after the last settled day. */
const CHALLENGE_KEEP_DAYS = 30n;

export async function runNodes(deps: Deps): Promise<{ recorded: number; mirrored: number }> {
  if (!deps.config.NODES_ENABLED || !deps.nodes || !deps.config.NODE_SALE_ADDRESS || deps.config.NODE_SALE_START_BLOCK === undefined) {
    return { recorded: 0, mirrored: 0 };
  }
  let recorded = 0;
  let failure: unknown = null;
  try {
    const safe = await deps.nodes.safeBlock();
    for (let i = 0; i < MAX_RANGES_PER_RUN; i++) {
      const step = await indexRange(deps, safe);
      if (step === null) break;
      recorded += step;
    }
  } catch (e) {
    // BSC out of reach does not stop the mirroring of Nodes already recorded; the run still fails.
    failure = e;
  }
  await pruneChallenges(deps);
  const mirrored = await mirrorNodes(deps);
  if (failure) throw failure;
  return { recorded, mirrored };
}

/** The account a wallet belongs to: its current wallet, or one it had before. */
async function accountOf(q: Queryable, wallet: Address): Promise<string | null> {
  const now = (await q.query<{ user_id: string }>("SELECT user_id FROM wallets WHERE address = $1", [wallet])).rows[0];
  if (now) return now.user_id;
  const before = (await q.query<{ user_id: string }>(
    "SELECT user_id FROM wallet_changes WHERE to_address = $1 OR from_address = $1 ORDER BY created_at DESC LIMIT 1",
    [wallet],
  )).rows[0];
  return before?.user_id ?? null;
}

/** Reads one range and commits it with the cursor. Null when the cursor is at the safe block. */
async function indexRange(deps: Deps, safe: bigint): Promise<number | null> {
  const cur = (await deps.db.query<{ block: bigint }>("SELECT block FROM chain_cursor WHERE name = $1", [SALE_CURSOR])).rows[0];
  const last = cur ? toBig(cur.block) : deps.config.NODE_SALE_START_BLOCK! - 1n;
  if (last >= safe) return null;
  const to = safe < last + SALE_LOG_RANGE ? safe : last + SALE_LOG_RANGE;
  const logs = await deps.nodes!.saleLogs(last + 1n, to);
  for (const l of logs) if (l.block <= last || l.block > to) throw new Error("sale log outside the requested range");
  const now = deps.clock.now();
  return deps.db.tx(async (q) => {
    let n = 0;
    for (const log of logs) {
      if (log.kind === "transfer") {
        await moveLicence(q, deps, log, now);
        continue;
      }
      const userId = await accountOf(q, log.wallet);
      const bought = log.kind === "bought";
      const ins = await q.query<{ token_id: bigint }>(
        `INSERT INTO node_licenses (token_id, wallet, user_id, season, kind, pay_token, paid, discount_bps, tx_hash, log_index, block_number, created_at, mirror_wanted_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7::numeric,$8,$9,$10,$11,$12,$12) ON CONFLICT DO NOTHING RETURNING token_id`,
        [log.tokenId, log.wallet, userId, bought ? log.season : 0, bought ? "paid" : "free", bought ? log.payToken : null,
          bought ? log.paid.toString() : "0", bought ? log.discountBps : 0, log.txHash.toLowerCase(), log.logIndex, log.block, now],
      );
      if (!ins.rows[0]) continue; // recorded by an earlier run
      n++;
      // The account's place on the free or discount list is used by the Node it was for: the free one, or the
      // one bought with the discount. A pass may buy several Nodes in one transaction; only a
      // discounted one uses the discount.
      const used = bought ? (log.discountBps > 0 ? "discount" : null) : "free";
      if (userId && used) {
        await q.query(
          `UPDATE node_allocations SET used_token_id = $2, used_at = $3
           WHERE user_id = $1 AND kind = $4 AND used_at IS NULL AND batch_id IN (SELECT id FROM node_allocation_batches WHERE status = 'approved')`,
          [userId, log.tokenId, now, used],
        );
      }
    }
    const moved = await q.query(
      `INSERT INTO chain_cursor (name, block) VALUES ($1, $2)
       ON CONFLICT (name) DO UPDATE SET block = $2 WHERE chain_cursor.block = $3 RETURNING name`,
      [SALE_CURSOR, to, last],
    );
    // Another run moved the cursor first: roll back so nothing is recorded twice.
    if (!moved.rows[0]) throw new Error("node sale cursor moved concurrently");
    return n;
  });
}

/**
 * A Node changed hands on BSC: it follows the new wallet and its account, its mirror is moved, and
 * the server the old holder chose stops running it from the next slot.
 */
async function moveLicence(q: Queryable, deps: Deps, log: Extract<SaleLog, { kind: "transfer" }>, now: bigint): Promise<void> {
  const userId = await accountOf(q, log.to);
  const moved = await q.query(
    `UPDATE node_licenses SET wallet = $2, user_id = $3, mirror_wanted_at = $4, mirrored_at = NULL, mirror_tx = NULL, mirror_sent_at = NULL,
       mirror_attempts = 0, mirror_next_at = 0, mirror_error = NULL
     WHERE token_id = $1 AND wallet <> $2 RETURNING token_id`,
    [log.tokenId, log.to, userId, now],
  );
  if (!moved.rows[0]) return;
  await setRun(q, deps, log.tokenId, null);
}

interface MirrorRow {
  token_id: bigint;
  wallet: Address;
  season: number;
  mirror_tx: Hex | null;
  mirror_sent_at: bigint | null;
  mirror_attempts: number;
}

/** Mirrors the recorded Nodes whose mirror on LONGYU does not match yet, one transaction at a time. */
export async function mirrorNodes(deps: Deps): Promise<number> {
  const chain = deps.nodes;
  if (!chain || !deps.config.NODE_MIRROR_ADDRESS || !chain.mirrorKey) return 0;
  const now = deps.clock.now();
  const rows = (await deps.db.query<MirrorRow>(
    `SELECT token_id, wallet, season, mirror_tx, mirror_sent_at, mirror_attempts FROM node_licenses
     WHERE mirrored_at IS NULL AND mirror_next_at <= $1 ORDER BY token_id LIMIT $2`,
    [now, MIRRORS_PER_RUN],
  )).rows;
  let done = 0;
  for (const r of rows) {
    const tokenId = toBig(r.token_id);
    const set = (sql: string, params: unknown[]) => deps.db.query(`UPDATE node_licenses SET ${sql} WHERE token_id = $1`, [tokenId, ...params]);
    try {
      if (r.mirror_tx) {
        const landed = await chain.mirrorReceipt(r.mirror_tx);
        // Still on its way: wait for it rather than send a second one.
        if (landed === null && r.mirror_sent_at !== null && now - toBig(r.mirror_sent_at) < MIRROR_SENT_GRACE) {
          await set("mirror_next_at = $2", [now + 60n]);
          continue;
        }
      }
      // Whatever happened before, the mirror's own state decides: a mirror that matches is not sent again.
      const state = await chain.mirrorState(tokenId);
      if (state.exists && state.owner !== null && state.owner.toLowerCase() === r.wallet.toLowerCase()) {
        await set("mirrored_at = $2, mirror_attempts = 0, mirror_error = NULL", [now]);
        done++;
        continue;
      }
      const hash = await chain.mirror(r.wallet, tokenId, r.season, async (sent) => {
        await set("mirror_tx = $2, mirror_sent_at = $3", [sent.toLowerCase(), deps.clock.now()]);
      });
      await set("mirrored_at = $2, mirror_tx = $3, mirror_attempts = 0, mirror_error = NULL", [deps.clock.now(), hash.toLowerCase()]);
      done++;
    } catch (e) {
      const message = (e instanceof Error ? e.message : String(e)).slice(0, 500);
      if (e instanceof TxError && e.kind === "unconfirmed") {
        // It is out and may still land: its receipt is looked for on the next runs.
        await set("mirror_tx = $2, mirror_sent_at = $3, mirror_next_at = $4, mirror_error = $5", [e.txHash?.toLowerCase() ?? null, now, now + 60n, message]);
        continue;
      }
      if (!(e instanceof TxError && e.kind === "reverted") && outOfGas(e)) {
        // Nothing went out: this one and the rest wait until the key has gas again, none is given up.
        await set("mirror_next_at = $2, mirror_error = $3", [now + MIRROR_NO_GAS_WAIT, `waiting for gas: ${message}`.slice(0, 500)]);
        break;
      }
      const attempts = r.mirror_attempts + 1;
      const wait = 60n * 2n ** BigInt(Math.min(attempts, 6));
      await set("mirror_attempts = $2, mirror_next_at = $3, mirror_error = $4", [attempts, now + (wait < 3600n ? wait : 3600n), message]);
    }
  }
  return done;
}

/** Drops challenges of days settled long ago, a slice at a time. */
async function pruneChallenges(deps: Deps): Promise<void> {
  const meta = (await deps.db.query<{ last_settled_day: bigint | null }>("SELECT last_settled_day FROM ledger_meta WHERE id = 1")).rows[0];
  if (meta?.last_settled_day == null) return;
  const before = toBig(meta.last_settled_day) - CHALLENGE_KEEP_DAYS;
  if (before <= 0n) return;
  await deps.db.query("DELETE FROM node_challenges WHERE id IN (SELECT id FROM node_challenges WHERE day < $1 LIMIT 5000)", [before]);
}
