/**
 * Finishes withdrawals from LONGYU to BSC for those who paid for it (WITHDRAW_FINISH). The app sends
 * the bridge fee to WITHDRAW_FEE_TO on LONGYU, then the withdrawal, whose extraData is the fee's
 * transaction hash. A withdrawal whose fee is real, succeeded, came from the same address, went to
 * WITHDRAW_FEE_TO, is at least WITHDRAW_FEE_WEI, came no later, and paid for no other withdrawal is
 * proven on BSC once an output covers it and finalized once the finalization period is over, by the
 * signer's finisher key. The BNB goes to the withdrawal's own recipient, whoever finishes it. Any
 * other withdrawal is recorded as unpaid and left to the bridge page, unless WITHDRAW_FINISH_ALL: then
 * LONGYU finishes unpaid ones too (not dust, a daily number at most, after the paid ones), so no
 * withdrawal waits on its owner, those from before WITHDRAW_START_BLOCK included.
 */
import { formatEther, getAddress, type Hex } from "viem";
import type { Deps } from "../context.ts";
import type { Initiated, WithdrawalChain } from "../services/withdrawals.ts";

/** LONGYU blocks read per range, and ranges per run. */
const RANGE = 5_000n;
const MAX_RANGES = 5;
/** LONGYU blocks read per range when the withdrawals from before the start block are recorded. */
const BACKFILL_RANGE = 50_000n;
/** Withdrawals moved on per run, and transactions sent per run. */
const BATCH = 40;
const MAX_SENDS = 8;
/** A proof or finalization sent this long ago with no receipt was dropped, and is sent again. */
const SENT_GRACE = 15n * 60n;
/** Below this the finisher is short of gas on BSC: a notice, at most twice a day. */
const LOW_GAS = 3n * 10n ** 15n;
const LOW_GAS_EVERY = 12n * 3600n;
/** Attempts after which a failing withdrawal is reported once. */
const REPORT_AFTER = 6;

const lowGasNoticeAt = new WeakMap<Deps, bigint>();
/** The withdrawals from before the start block were recorded by this process. */
const backfilled = new WeakSet<Deps>();

interface Row {
  tx_hash: Hex;
  to_address: string;
  amount: string;
  fee_tx: Hex | null;
  prove_tx: Hex | null;
  finalize_tx: Hex | null;
  sent_at: bigint | null;
  attempts: number;
}

const explorer = (chainId: number) => (chainId === 56 ? "https://bscscan.com" : "https://testnet.bscscan.com");

export async function finishWithdrawals(deps: Deps): Promise<{ found: number; sent: number; done: number }> {
  const chain = deps.withdrawals;
  const feeTo = deps.config.WITHDRAW_FEE_TO;
  const start = deps.config.WITHDRAW_START_BLOCK;
  if (!chain || !feeTo || start === undefined) return { found: 0, sent: 0, done: 0 };
  let found = 0;
  if (deps.config.WITHDRAW_FINISH_ALL) found += await openUnpaid(deps, chain, getAddress(feeTo), start);
  found += await scan(deps, chain, getAddress(feeTo), start);
  const { sent, done } = await advance(deps, chain);
  await checkGas(deps, chain);
  return { found, sent, done };
}

/**
 * With WITHDRAW_FINISH_ALL: records once per process the withdrawals from before the start block, and
 * opens every unpaid one that is not dust, so LONGYU finishes them too.
 */
async function openUnpaid(deps: Deps, chain: WithdrawalChain, feeTo: string, start: bigint): Promise<number> {
  let found = 0;
  if (!backfilled.has(deps)) {
    for (let from = 0n; from < start; from += BACKFILL_RANGE) {
      const to = from + BACKFILL_RANGE - 1n < start - 1n ? from + BACKFILL_RANGE - 1n : start - 1n;
      const logs = await chain.initiated(from, to);
      const checked = await Promise.all(logs.map(async (log) => ({ log, fee: await paidFee(deps, chain, feeTo, log) })));
      found += await deps.db.tx((q) => record(deps, q, checked, deps.clock.now()));
    }
    backfilled.add(deps);
  }
  await deps.db.query("UPDATE withdrawals SET stage = 'open', next_at = $1 WHERE stage = 'unpaid' AND amount >= $2", [deps.clock.now(), deps.config.WITHDRAW_FREE_MIN_WEI.toString()]);
  return found;
}

/** Writes withdrawals not seen before: open when paid (or, finishing all, not dust), otherwise unpaid. */
async function record(deps: Deps, q: Pick<Deps["db"], "query">, checked: { log: Initiated; fee: Hex | null }[], now: bigint): Promise<number> {
  let n = 0;
  for (const { log, fee } of checked) {
    // One fee pays for one withdrawal: a second that names it is unpaid.
    const used = fee ? (await q.query("SELECT 1 FROM withdrawals WHERE fee_tx = $1 AND tx_hash <> $2", [fee, log.txHash.toLowerCase()])).rows[0] : undefined;
    const paid = fee !== null && !used;
    const open = paid || (deps.config.WITHDRAW_FINISH_ALL && log.amount >= deps.config.WITHDRAW_FREE_MIN_WEI);
    const r = await q.query(
      `INSERT INTO withdrawals (tx_hash, l2_block, from_address, to_address, amount, fee_tx, stage, next_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) ON CONFLICT (tx_hash) DO NOTHING RETURNING tx_hash`,
      [log.txHash.toLowerCase(), log.block, getAddress(log.from), getAddress(log.to), log.amount.toString(), paid ? fee : null, open ? "open" : "unpaid", now],
    );
    if (r.rows[0]) n++;
  }
  return n;
}

/** Records the BNB withdrawals in LONGYU's final blocks since the cursor, each paid or unpaid. */
async function scan(deps: Deps, chain: WithdrawalChain, feeTo: string, start: bigint): Promise<number> {
  const safe = await chain.safeL2Block();
  let found = 0;
  for (let i = 0; i < MAX_RANGES; i++) {
    const cur = (await deps.db.query<{ last_block: bigint }>("SELECT last_block FROM withdrawal_cursor WHERE id = 1")).rows[0];
    const last = cur ? BigInt(cur.last_block) : start - 1n;
    if (last >= safe) break;
    const to = safe < last + RANGE ? safe : last + RANGE;
    const logs = await chain.initiated(last + 1n, to);
    const now = deps.clock.now();
    // The fees are read before the database transaction, which then only writes.
    const checked = await Promise.all(logs.map(async (log) => ({ log, fee: await paidFee(deps, chain, feeTo, log) })));
    found += await deps.db.tx(async (q) => {
      const n = await record(deps, q, checked, now);
      const moved = await q.query(
        `INSERT INTO withdrawal_cursor (id, last_block) VALUES (1, $1)
         ON CONFLICT (id) DO UPDATE SET last_block = $1 WHERE withdrawal_cursor.last_block = $2 RETURNING id`,
        [to, last],
      );
      // Another run moved the cursor first: roll back so nothing is recorded twice.
      if (!moved.rows[0]) throw new Error("withdrawal cursor moved concurrently");
      return n;
    });
  }
  return found;
}

/** The fee transaction a withdrawal names, when it paid for it; otherwise null. */
async function paidFee(deps: Deps, chain: WithdrawalChain, feeTo: string, log: { from: string; block: bigint; extraData: Hex }): Promise<Hex | null> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(log.extraData)) return null;
  const fee = log.extraData.toLowerCase() as Hex;
  const t = await chain.l2Transfer(fee);
  if (!t || !t.ok || !t.to || t.block > log.block) return null;
  if (getAddress(t.from) !== getAddress(log.from) || getAddress(t.to) !== feeTo) return null;
  return t.value >= deps.config.WITHDRAW_FEE_WEI ? fee : null;
}

/** Moves each open withdrawal that is due one step: proves it, finalizes it, or marks it done. */
async function advance(deps: Deps, chain: WithdrawalChain): Promise<{ sent: number; done: number }> {
  const now = deps.clock.now();
  const { rows } = await deps.db.query<Row>(
    `SELECT tx_hash, to_address, amount, fee_tx, prove_tx, finalize_tx, sent_at, attempts FROM withdrawals
     WHERE stage = 'open' AND next_at <= $1 ORDER BY (fee_tx IS NULL), next_at LIMIT $2`,
    [now, BATCH],
  );
  // Unpaid withdrawals LONGYU has sent a step for this UTC day: at most WITHDRAW_FREE_PER_DAY.
  const dayStart = now - (now % 86_400n);
  const countFree = async () =>
    Number((await deps.db.query<{ n: string }>("SELECT count(*) AS n FROM withdrawals WHERE fee_tx IS NULL AND sent_at >= $1", [dayStart])).rows[0]?.n ?? 0);
  let freeToday = await countFree();
  let sent = 0;
  let done = 0;
  for (const row of rows) {
    try {
      const status = await chain.status(row.tx_hash);
      if (status === "finalized") {
        await deps.db.query("UPDATE withdrawals SET stage = 'done', done_at = $2, last_error = NULL WHERE tx_hash = $1", [row.tx_hash, now]);
        done++;
        // Reported for paid withdrawals only: the clean-up's free ones would flood the channel.
        if (row.fee_tx) {
          const link = row.finalize_tx ? `\n${explorer(chain.l1ChainId)}/tx/${row.finalize_tx}` : "";
          await deps.notifier.notify(`Withdrawal delivered: ${formatEther(BigInt(row.amount))} BNB`, `To ${row.to_address} on BNB Smart Chain.${link}`);
        }
        continue;
      }
      if (status === "waiting-to-prove" || status === "waiting-to-finalize") {
        await deps.db.query("UPDATE withdrawals SET next_at = $2, attempts = 0, last_error = NULL WHERE tx_hash = $1", [row.tx_hash, now + 300n]);
        continue;
      }
      const proving = status === "ready-to-prove";
      const pending = proving ? row.prove_tx : row.finalize_tx;
      if (pending) {
        const landed = await chain.l1Receipt(pending);
        // Still on its way: wait for it rather than send a second one.
        if (landed === null && row.sent_at !== null && now - BigInt(row.sent_at) < SENT_GRACE) {
          await deps.db.query("UPDATE withdrawals SET next_at = $2 WHERE tx_hash = $1", [row.tx_hash, now + 60n]);
          continue;
        }
      }
      if (sent >= MAX_SENDS) continue;
      // A free one that starts its first step today counts against the day; over it, it waits for tomorrow.
      const fresh = !row.fee_tx && (row.sent_at === null || BigInt(row.sent_at) < dayStart);
      if (fresh && freeToday >= deps.config.WITHDRAW_FREE_PER_DAY) {
        await deps.db.query("UPDATE withdrawals SET next_at = $2 WHERE tx_hash = $1", [row.tx_hash, dayStart + 86_400n]);
        continue;
      }
      if (fresh) freeToday++;
      const hash = proving ? await chain.prove(row.tx_hash) : await chain.finalize(row.tx_hash);
      sent++;
      await deps.db.query(
        `UPDATE withdrawals SET ${proving ? "prove_tx" : "finalize_tx"} = $2, sent_at = $3, next_at = $4, attempts = 0, last_error = NULL WHERE tx_hash = $1`,
        [row.tx_hash, hash.toLowerCase(), now, now + 60n],
      );
    } catch (e) {
      const attempts = row.attempts + 1;
      const wait = 60n * 2n ** BigInt(Math.min(attempts, 6));
      const message = e instanceof Error ? e.message.slice(0, 500) : String(e);
      await deps.db.query("UPDATE withdrawals SET attempts = $2, next_at = $3, last_error = $4 WHERE tx_hash = $1", [row.tx_hash, attempts, now + (wait < 3600n ? wait : 3600n), message]);
      if (attempts === REPORT_AFTER) {
        await deps.notifier.notify("A withdrawal is not finishing", `${row.tx_hash} (${formatEther(BigInt(row.amount))} BNB to ${row.to_address}) failed ${attempts} times. Last error: ${message}`);
      }
    }
  }
  return { sent, done };
}

/** Tells someone when the finisher is running out of gas on BSC. */
async function checkGas(deps: Deps, chain: WithdrawalChain): Promise<void> {
  const open = (await deps.db.query("SELECT 1 FROM withdrawals WHERE stage = 'open' LIMIT 1")).rows[0];
  const balance = await chain.gasBalance();
  if (balance >= LOW_GAS) return;
  const now = deps.clock.now();
  const last = lowGasNoticeAt.get(deps);
  if (last !== undefined && now - last < LOW_GAS_EVERY) return;
  lowGasNoticeAt.set(deps, now);
  await deps.notifier.notify(
    `${open ? "URGENT: " : ""}withdrawal finisher low on gas`,
    `The finisher ${chain.finisher} holds ${formatEther(balance)} BNB on BNB Smart Chain. Send it about 0.01 BNB from the Safe so paid withdrawals keep finishing.`,
  );
}
