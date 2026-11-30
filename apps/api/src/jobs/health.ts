/**
 * Operational health: one list of checks, each ok / warn / critical, for the admin console and for
 * uptime monitors (the endpoint answers 503 when anything is critical). Contract events
 * are watched separately by OpenZeppelin Monitor (ops/monitor).
 */
import { parseEther } from "viem";
import { dailyBudget, maxRewardPerSession } from "@longyu/reward-engine";
import { currentDay, type Deps } from "../context.ts";
import { toBig } from "../lib/util.ts";
import { paymentConfig } from "../services/payments.ts";
import { JOBS } from "./runner.ts";
import { SETTLE_GRACE_SECONDS } from "./settlement.ts";
import { isComputedHere } from "./chain-jobs.ts";
import { SALE_CURSOR } from "./nodes.ts";

export type Level = "ok" | "warn" | "critical";
export interface Check {
  name: string;
  status: Level;
  detail: string;
  /** Where the console lists it: Chain, Bridge, Governance, Mining, Services or Users. */
  group?: string;
}

/** The group of each of this file's checks; the chain monitor's come with their own. */
function groupOf(name: string): string {
  if (/^(chain|batcher gas|proposer gas|challenger gas)$/.test(name) || name.endsWith(" gas") && !/^(publisher|relayer|node mirror)/.test(name)) return "Chain";
  if (/^(distributor|reward bound|publisher gas|relayer gas|watch|vault runway|settlement|settlement alerts|publishing|vetoes|posted roots|chain checks|claim queue|claims in flight)$/.test(name)) return "Mining";
  // LONGYU Nodes: a Node is a mining boost and reward.
  if (/^node (sale|proofs|mirror|mirror gas)$/.test(name)) return "Mining";
  if (/^(x sign-ins|moderation)$/.test(name)) return "Users";
  return "Services";
}
export interface Health {
  status: Level;
  checkedAt: bigint;
  checks: Check[];
}

const RANK: Record<Level, number> = { ok: 0, warn: 1, critical: 2 };
const worst = (levels: Level[]): Level => levels.reduce<Level>((a, b) => (RANK[b] > RANK[a] ? b : a), "ok");
const level = (critical: boolean, warn: boolean): Level => (critical ? "critical" : warn ? "warn" : "ok");
const mins = (seconds: bigint) => `${seconds / 60n} min`;
const howLong = (seconds: bigint) => (seconds < 2n * 86_400n ? `${seconds / 3600n} h` : `${seconds / 86_400n} days`);
const fmt = (wei: bigint) => {
  const whole = wei / 10n ** 18n;
  const frac = ((wei % 10n ** 18n) * 1000n) / 10n ** 18n;
  return `${whole}.${frac.toString().padStart(3, "0")}`;
};

/** Gas balances are logged this often, for the runway estimate. */
const GAS_LOG_EVERY = 600n;
/** A gas wallet warns with less than a week left at the last day's pace, and is critical with less than a day. */
const RUNWAY_WARN = 7n * 86_400n;
const RUNWAY_CRITICAL = 86_400n;

/**
 * How long a gas balance lasts at the pace of the last day, from a log of balances kept in
 * monitor_state. Top-ups are not spending: only drops count. Null until an hour of history shows spending.
 */
async function runway(deps: Deps, name: string, balance: bigint, now: bigint): Promise<bigint | null> {
  const key = `gas.${name}`;
  const row = (await deps.db.query<{ value: { at: string; wei: string }[] }>("SELECT value FROM monitor_state WHERE key = $1", [key])).rows[0];
  const log = (row?.value ?? []).filter((x) => now - BigInt(x.at) <= 86_400n + GAS_LOG_EVERY);
  const last = log.at(-1);
  // A top-up is logged at once, so what is spent from it right after still counts.
  if (!last || now - BigInt(last.at) >= GAS_LOG_EVERY || balance > BigInt(last.wei)) {
    log.push({ at: now.toString(), wei: balance.toString() });
    await deps.db.query(
      "INSERT INTO monitor_state (key, value, updated_at) VALUES ($1, $2, $3) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at",
      [key, JSON.stringify(log), now],
    );
  }
  const points = [...log.map((x) => BigInt(x.wei)), balance];
  let spent = 0n;
  for (let i = 1; i < points.length; i++) if (points[i - 1]! > points[i]!) spent += points[i - 1]! - points[i]!;
  const span = now - BigInt(log[0]!.at);
  if (span < 3600n || spent === 0n) return null;
  return (balance * span) / spent;
}

/** Jobs the health check expects, with how stale their last success may get. */
function expectedJobs(deps: Deps) {
  const on = (name: string) =>
    name === "payments"
      ? Boolean(paymentConfig(deps.config))
      : name === "withdrawals"
        ? Boolean(deps.withdrawals)
        : name === "nodes"
          ? deps.config.NODES_ENABLED && Boolean(deps.nodes)
          : true;
  return JOBS.filter((j) => on(j.name)).map((j) => ({
    name: j.name,
    warnAfter: BigInt(Math.max(5 * 60, Math.ceil((3 * j.everyMs) / 1000))),
    criticalAfter: BigInt(Math.max(30 * 60, Math.ceil((10 * j.everyMs) / 1000))),
  }));
}

export async function computeHealth(deps: Deps): Promise<Health> {
  const now = deps.clock.now();
  const checks: Check[] = [];
  const add = (name: string, status: Level, detail: string): void => {
    checks.push({ name, status, detail });
  };
  const guard = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      add(name, "critical", `check failed: ${(e as Error).message.slice(0, 200)}`);
    }
  };

  await guard("database", async () => {
    const t = Date.now();
    await deps.db.query("SELECT 1");
    const ms = Date.now() - t;
    add("database", level(false, ms > 500), `query in ${ms} ms`);
  });

  await guard("chain", async () => {
    const c = await deps.chain.healthSnapshot();
    const age = now - c.blockTime;
    // Four blocks a second: half a minute without one is already a stall.
    add("chain", level(age > 120n, age > 30n), `block ${c.block}, ${age} s old${age > 30n ? ": the sequencer is not making blocks" : ""}`);
    add("distributor", c.paused ? "warn" : "ok", c.paused ? "paused by the guardian: claims and root activation are stopped" : "running");
    // A miner earning more than the distributor's per-user bound would stop every settlement, not only theirs.
    const most = maxRewardPerSession(deps.rewards);
    const { maxRewardPerDay } = await deps.chain.readDistributorConfig();
    add("reward bound", most > maxRewardPerDay ? "critical" : "ok",
      `${fmt(most)} a session at most; the distributor allows ${fmt(maxRewardPerDay)} a day${most > maxRewardPerDay ? ": lower the boost or bonus caps" : ""}`);
    const minGas = parseEther(deps.config.ALERT_MIN_GAS_BALANCE);
    for (const [name, bal] of [["publisher gas", c.publisherBalance], ["relayer gas", c.relayerBalance]] as const) {
      if (bal === null) {
        add(name, "warn", "signer not configured");
        continue;
      }
      // Spending grows with the users: the pace of the last day says how soon it runs out.
      const left = await runway(deps, name, bal, now).catch(() => null);
      add(
        name,
        level(bal < minGas / 5n || (left !== null && left < RUNWAY_CRITICAL), bal < minGas || (left !== null && left < RUNWAY_WARN)),
        `${fmt(bal)}${left === null ? "" : `, about ${howLong(left)} left at the last day's pace`} (warn below ${fmt(minGas)} or a week left)`,
      );
    }
    if (c.watch === null) add("watch", "warn", "no watch key: a root that was not computed here waits for a person");
    else if (!c.watch.guardian) add("watch", "critical", "the watch key is not a guardian of the distributor: it cannot stop a root");
    else add("watch", level(c.watch.balance < minGas / 5n, c.watch.balance < minGas), `guardian, ${fmt(c.watch.balance)} gas (warn below ${fmt(minGas)})`);
    if (c.vaultBalance !== null && now < deps.schedule.startTime) {
      add("vault runway", "ok", `mining starts ${new Date(Number(deps.schedule.startTime) * 1000).toISOString().slice(0, 10)}`);
    } else if (c.vaultBalance !== null) {
      const perDay = dailyBudget(deps.schedule, currentDay(deps));
      const days = perDay === 0n ? null : c.vaultBalance / perDay;
      add("vault runway", days === null ? "ok" : level(days < 2n, days < 14n), days === null ? "emission finished" : `${days} days at today's budget`);
    } else {
      add("vault runway", "critical", "no vault set on the distributor");
    }
    if (deps.config.FAUCET_ADDRESS) {
      const drips = c.faucetBalance === null ? 0n : c.faucetBalance / deps.config.FAUCET_DRIP_WEI;
      add("faucet", level(drips < 10n, drips < 100n), `${drips} drips left`);
    }
  });

  const l1 = deps.l1;
  if (l1) {
    await guard("l1 gas", async () => {
      const min = parseEther(deps.config.L1_MIN_GAS_BALANCE);
      for (const a of await l1.balances()) {
        add(`${a.name} gas`, level(a.balance < min / 5n, a.balance < min), `${fmt(a.balance)} on the L1 (warn below ${fmt(min)})`);
      }
    });
  }

  {
    const c = deps.config;
    const android = c.ANDROID_SIGNING_CERT_SHA256 ? "hardware key attestation" : c.GOOGLE_SERVICE_ACCOUNT_JSON ? "Play Integrity" : null;
    const ios = c.APPLE_TEAM_ID ? "App Attest" : null;
    // Without a configured check no real phone can attest; that only matters in production.
    add("device checks", android || ios || c.NODE_ENV !== "production" ? "ok" : "warn",
      [`Android: ${android ?? "not configured"}`, `iOS: ${ios ?? "not configured"}`].join("; ") + (c.ALLOW_DEV_ATTESTATION ? "; development tokens allowed" : ""));
  }

  await guard("settlement", async () => {
    const meta = (await deps.db.query<{ last_settled_day: bigint | null }>("SELECT last_settled_day FROM ledger_meta WHERE id = 1")).rows[0];
    const start = deps.schedule.startTime;
    // The newest day whose settlement is due: its end plus the grace period has passed.
    const elapsed = now - start - SETTLE_GRACE_SECONDS;
    const dueDay = elapsed < 86_400n ? -1n : elapsed / 86_400n - 1n;
    const last = meta?.last_settled_day ?? -1n;
    if (dueDay < 0n) return add("settlement", "ok", "no day due yet");
    const behind = dueDay - last;
    const overdueBy = now - (start + (dueDay + 1n) * 86_400n + SETTLE_GRACE_SECONDS);
    add("settlement", behind <= 0n ? "ok" : level(overdueBy > 3600n || behind > 1n, true),
      behind <= 0n ? `settled through day ${last}` : `${behind} day(s) behind; day ${last + 1n} due ${mins(overdueBy)} ago`);
    const latest = (await deps.db.query<{ day: bigint; stats: { alerts?: string[] } }>(
      "SELECT day, stats FROM settlements ORDER BY day DESC LIMIT 1",
    )).rows[0];
    const alerts = latest?.stats?.alerts ?? [];
    add("settlement alerts", alerts.length ? "warn" : "ok", alerts.length ? `day ${latest!.day}: ${alerts.slice(0, 3).join("; ")}` : "none");
  });

  await guard("publishing", async () => {
    const stuck = (await deps.db.query<{ day: bigint; created_at: bigint }>(
      "SELECT day, created_at FROM settlements WHERE status = 'computed' ORDER BY day LIMIT 1",
    )).rows[0];
    const vetoed = (await deps.db.query<{ day: bigint }>("SELECT day FROM settlements WHERE status = 'vetoed' AND created_at > $1 ORDER BY day DESC LIMIT 1", [now - 3n * 86_400n])).rows[0];
    if (!stuck) add("publishing", "ok", "every computed root is posted");
    else {
      const age = now - stuck.created_at;
      add("publishing", level(age > 3n * 3600n, age > 3600n), `day ${stuck.day} computed ${mins(age)} ago, not posted yet`);
    }
    if (vetoed) add("vetoes", "warn", `day ${vetoed.day} was vetoed in the last 3 days`);
  });

  // The publisher key signs outside this API (the signer service or KMS). A root on-chain that this
  // API did not compute means the key signed for someone else; the watch job stops it (watchRoots).
  await guard("posted roots", async () => {
    const { active, pending } = await deps.chain.readRoots();
    const foreign: string[] = [];
    for (const [label, r] of [["pending", pending], ["active", active]] as const) {
      if (r && !(await isComputedHere(deps, r))) foreign.push(`the ${label} root for day ${r.day} is not the one computed here`);
    }
    if (foreign.length === 0) add("posted roots", "ok", pending || active ? "the roots on-chain are the ones computed here" : "no root posted yet");
    else add("posted roots", "critical", `${foreign.join("; ")}: ${pending && foreign[0]!.includes("pending") ? "veto it, " : ""}pause the distributor and stop the signer`);
  });

  // Phones rebuild state roots posted on BSC; a root this API's own node does not rebuild either is a real disagreement.
  await guard("chain checks", async () => {
    const alert = (await deps.db.query<{ output_index: string; l2_block: string }>(
      "SELECT output_index::text, l2_block::text FROM chain_check_alerts WHERE found_at > $1 ORDER BY output_index DESC LIMIT 1",
      [now - 3n * 86_400n],
    )).rows[0];
    const done = (await deps.db.query<{ n: string }>(
      "SELECT COALESCE(sum(chain_checks), 0)::text AS n FROM mining_sessions WHERE started_at > $1",
      [now - 86_400n],
    )).rows[0]!.n;
    if (alert) add("chain checks", "critical", `the state root posted at index ${alert.output_index} (block ${alert.l2_block}) does not match LONGYU's own node`);
    else add("chain checks", "ok", `${done} state roots checked by phones in sessions of the last day, no mismatch`);
  });

  await guard("queues", async () => {
    const q = (await deps.db.query<{
      claims: bigint; oldest_claim: bigint | null; sent: bigint; oldest_sent: bigint | null;
      faucet: bigint; oldest_faucet: bigint | null; faucet_failed: bigint; flags: bigint; bans: bigint; appeals: bigint;
    }>(
      `SELECT (SELECT count(*) FROM claims WHERE status = 'queued')::bigint AS claims,
              (SELECT min(created_at) FROM claims WHERE status = 'queued') AS oldest_claim,
              (SELECT count(*) FROM claims WHERE status = 'sent')::bigint AS sent,
              (SELECT min(updated_at) FROM claims WHERE status = 'sent') AS oldest_sent,
              (SELECT count(*) FROM faucet_requests WHERE status = 'queued')::bigint AS faucet,
              (SELECT min(created_at) FROM faucet_requests WHERE status = 'queued') AS oldest_faucet,
              (SELECT count(*) FROM faucet_requests WHERE status = 'failed' AND created_at > $1)::bigint AS faucet_failed,
              (SELECT count(*) FROM flags WHERE status = 'open')::bigint AS flags,
              (SELECT count(*) FROM admin_actions WHERE status = 'pending')::bigint AS bans,
              (SELECT count(*) FROM appeals WHERE status = 'open')::bigint AS appeals`,
      [now - 86_400n],
    )).rows[0]!;
    const claimAge = q.oldest_claim === null ? 0n : now - toBig(q.oldest_claim);
    // Claims wait for the next active root by design; only an old queue while a root is active is a problem.
    const { active } = await deps.chain.readRoots();
    add("claim queue", active ? level(claimAge > 3600n, claimAge > 600n) : "ok", `${q.claims} queued${q.claims ? `, oldest ${mins(claimAge)}` : ""}`);
    // A sent claim is closed within minutes, by its receipt or by the relayer's recovery; one that stays is stuck.
    const sentAge = q.oldest_sent === null ? 0n : now - toBig(q.oldest_sent);
    add("claims in flight", level(sentAge > 7200n, sentAge > 1800n), `${q.sent} sent, not confirmed${q.sent ? `, oldest ${mins(sentAge)}` : ""}`);
    const faucetAge = q.oldest_faucet === null ? 0n : now - toBig(q.oldest_faucet);
    add("faucet queue", level(faucetAge > 3600n, faucetAge > 1800n), `${q.faucet} queued${q.faucet ? `, oldest ${mins(faucetAge)}` : ""}`);
    add("faucet failures", level(q.faucet_failed >= 20n, q.faucet_failed > 0n), `${q.faucet_failed} failed in the last day`);
    add("moderation", "ok", `${q.flags} open flags, ${q.bans} pending bans, ${q.appeals} open appeals`);
  });

  await guard("x sign-ins", async () => {
    const used = BigInt((await deps.db.query<{ exchanges: number }>("SELECT exchanges FROM x_signin_days WHERE day = $1", [now / 86_400n])).rows[0]?.exchanges ?? 0);
    const limit = BigInt(deps.config.X_DAILY_SIGNIN_LIMIT);
    add("x sign-ins", level(used >= limit, used * 5n >= limit * 4n), `${used} of ${limit} today${used >= limit ? ": sign-in is refused until 00:00 UTC (X_DAILY_SIGNIN_LIMIT)" : ""}`);
  });

  await guard("jobs", async () => {
    const rows = new Map((await deps.db.query<{ name: string; last_success: bigint | null; last_error: string | null; failures: number }>(
      "SELECT name, last_success, last_error, failures FROM job_runs",
    )).rows.map((r) => [r.name, r]));
    for (const j of expectedJobs(deps)) {
      const r = rows.get(j.name);
      if (!r || r.last_success === null) {
        add(`job ${j.name}`, r?.failures ? "critical" : "warn", r?.last_error ? `never succeeded: ${r.last_error}` : "has not run yet");
        continue;
      }
      const age = now - toBig(r.last_success);
      const status = level(age > j.criticalAfter || r.failures >= 5, age > j.warnAfter || r.failures > 0);
      add(`job ${j.name}`, status, `last success ${age} s ago${r.failures ? `; ${r.failures} failure(s) since: ${r.last_error}` : ""}`);
    }
  });

  const pay = paymentConfig(deps.config);
  if (pay) {
    await guard("payments", async () => {
      const q = (await deps.db.query<{ review: bigint; unmatched: bigint }>(
        `SELECT (SELECT count(*) FROM orders WHERE status = 'review')::bigint AS review,
                (SELECT count(*) FROM payments WHERE outcome IN ('unknown_order', 'not_open') AND refund_tx IS NULL)::bigint AS unmatched`,
      )).rows[0]!;
      add("payments review", q.review || q.unmatched ? "warn" : "ok", `${q.review} orders in review, ${q.unmatched} unmatched payments to refund`);
      const wrong = (await deps.db.query<{ n: bigint }>("SELECT count(*)::bigint AS n FROM payments WHERE outcome = 'wrong_treasury'")).rows[0]!.n;
      if (wrong > 0n) add("payment treasury", "critical", `${wrong} payment(s) made while the router's treasury was not ${pay.treasury}`);
      const cur = (await deps.db.query<{ last_block: bigint; treasury: string | null }>(
        "SELECT last_block, treasury FROM payment_cursor WHERE router = $1",
        [pay.router],
      )).rows[0];
      if (cur?.treasury && cur.treasury.toLowerCase() !== pay.treasury.toLowerCase()) {
        add("router treasury", "critical", `the router forwards to ${cur.treasury}, expected ${pay.treasury}: pause it unless planned`);
      }
      if (deps.payments) {
        const safe = await deps.payments.safeBlock();
        const lag = safe - (cur?.last_block ?? pay.startBlock - 1n);
        add("payment watcher", level(lag > 20_000n, lag > 2_000n), `${lag} final blocks not read yet`);
      }
    });
  }

  if (deps.config.NODES_ENABLED && deps.nodes) await nodeChecks(deps, now, add);

  const monitor = deps.monitor;
  if (monitor) {
    await guard("chain monitor", async () => {
      for (const c of await monitor.checks(deps.db, now)) checks.push(c);
    });
  }
  for (const c of checks) c.group ??= groupOf(c.name);
  return { status: worst(checks.map((c) => c.status)), checkedAt: now, checks };
}

/**
 * LONGYU Nodes, when on: the sale readable on BSC and the indexer keeping up, servers' proofs being
 * accepted, every Node mirrored on LONGYU, and the mirror key's gas. Warnings only: none of it stops
 * mining or claims.
 */
async function nodeChecks(deps: Deps, now: bigint, add: (name: string, status: Level, detail: string) => void): Promise<void> {
  const chain = deps.nodes!;
  const c = deps.config;
  const soft = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      add(name, "warn", `check failed: ${(e as Error).message.slice(0, 200)}`);
    }
  };
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

  await soft("node sale", async () => {
    const sale = await chain.sale();
    const problems: string[] = [];
    if (sale.paused) problems.push("the sale is paused");
    const signer = deps.nodePassSigner?.address;
    if (!signer) problems.push("no pass key: no passes are given");
    else if (!same(signer, sale.passSigner)) problems.push(`the sale checks passes from ${sale.passSigner}, not this API's key ${signer}: every pass would be refused`);
    if (c.NODE_VAULT_ADDRESS && !same(c.NODE_VAULT_ADDRESS, sale.vault)) problems.push(`the sale pays the Liquidity Vault at ${sale.vault}, not NODE_VAULT_ADDRESS`);
    if (c.NODE_OPS_ADDRESS && !same(c.NODE_OPS_ADDRESS, sale.ops)) problems.push(`the sale pays ops at ${sale.ops}, not NODE_OPS_ADDRESS`);
    const safe = await chain.safeBlock();
    const cur = (await deps.db.query<{ block: bigint }>("SELECT block FROM chain_cursor WHERE name = $1", [SALE_CURSOR])).rows[0];
    const lag = safe - (cur ? toBig(cur.block) : (c.NODE_SALE_START_BLOCK ?? 0n) - 1n);
    if (lag > 2_000n) problems.push(`the sale's events are read ${lag} blocks behind BSC`);
    add("node sale", problems.length ? "warn" : "ok", problems.length
      ? problems.join("; ")
      : `${sale.totalSupply} Nodes sold or claimed, ${sale.freeClaimed} of ${sale.freeCap} free; events read up to ${lag > 0n ? lag : 0n} blocks behind`);
  });

  await soft("node proofs", async () => {
    const r = (await deps.db.query<{ active: bigint; online: bigint; recent: bigint; accepted: bigint; refused: bigint }>(
      `SELECT (SELECT count(*) FROM nodes WHERE status = 'active')::bigint AS active,
              (SELECT count(*) FROM nodes WHERE status = 'active' AND last_proof_at > $1)::bigint AS online,
              (SELECT count(*) FROM node_challenges WHERE outcome = 'accepted' AND answered_at > $2)::bigint AS recent,
              (SELECT count(*) FROM node_challenges WHERE outcome = 'accepted' AND answered_at > $3)::bigint AS accepted,
              (SELECT count(*) FROM node_challenges WHERE outcome <> 'accepted' AND created_at > $3)::bigint AS refused`,
      [now - 900n, now - 1_800n, now - 3_600n],
    )).rows[0]!;
    if (!deps.nodeProof) return add("node proofs", "warn", "the proof check is not installed: no server's proof can be accepted");
    if (r.active === 0n) return add("node proofs", "ok", "no server approved yet");
    if (r.recent === 0n) return add("node proofs", "warn", `none of the ${r.active} approved servers had a proof accepted in 30 min: is LONGYU's own RPC answering?`);
    add("node proofs", "ok", `${r.online} of ${r.active} approved servers proved in the last 15 min; in the last hour ${r.accepted} proofs accepted, ${r.refused} refused or missed`);
  });

  if (!c.NODE_MIRROR_ADDRESS) return;
  if (!chain.mirrorKey) {
    add("node mirror", "warn", "no mirror key: Nodes are not mirrored on LONGYU");
    return;
  }
  await soft("node mirror", async () => {
    const r = (await deps.db.query<{ late: bigint; first: bigint | null; waiting: bigint; error: string | null }>(
      `SELECT (SELECT count(*) FROM node_licenses WHERE mirrored_at IS NULL AND mirror_wanted_at < $1)::bigint AS late,
              (SELECT min(token_id) FROM node_licenses WHERE mirrored_at IS NULL AND mirror_wanted_at < $1) AS first,
              (SELECT count(*) FROM node_licenses WHERE mirrored_at IS NULL)::bigint AS waiting,
              (SELECT mirror_error FROM node_licenses WHERE mirrored_at IS NULL AND mirror_error IS NOT NULL ORDER BY token_id LIMIT 1) AS error`,
      [now - 900n],
    )).rows[0]!;
    if (r.late > 0n) {
      add("node mirror", "warn", `${r.late} Node(s) not mirrored on LONGYU for over 15 min, Node #${r.first} first${r.error ? `: ${r.error.slice(0, 200)}` : ""}`);
    } else {
      add("node mirror", "ok", r.waiting > 0n ? `${r.waiting} Node(s) being mirrored on LONGYU` : "every Node is mirrored on LONGYU");
    }
  });
  await soft("node mirror gas", async () => {
    const minGas = parseEther(c.ALERT_MIN_GAS_BALANCE);
    const bal = await chain.mirrorGasBalance();
    const left = await runway(deps, "node mirror gas", bal, now).catch(() => null);
    add("node mirror gas", bal < minGas || (left !== null && left < RUNWAY_WARN) ? "warn" : "ok",
      `${fmt(bal)}${left === null ? "" : `, about ${howLong(left)} left at the last day's pace`} (warn below ${fmt(minGas)} or a week left)`);
  });
}
