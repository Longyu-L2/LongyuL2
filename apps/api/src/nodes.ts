/**
 * LONGYU Nodes: the rules the routes, the settlement and the estimates share (docs/NODES.md).
 *
 * Time is cut into slots of NODE_SLOT_SECONDS from the start of mining, so a mining day holds a whole
 * number of them. A server (an approved node) has a slot up when one of its proofs for that slot was
 * accepted. Each Node (a licence) is run by one server at a time, recorded slot range by slot range in
 * node_runs: its holder's own server, or a community operator's. A change counts from the next slot,
 * so every slot's server is fixed before the slot starts, and a Node's slot is up when the server that
 * ran it in that slot had it up. A mining day's uptime is the Node's slots up over all the day's slots,
 * and gives, by one rule:
 *  - the boost to the holder's session that day: NODE_BOOST_BPS at NODE_FULL_UPTIME_BPS or more, in
 *    proportion down to NODE_MIN_UPTIME_BPS, nothing below (the reward rules' boost cap still applies);
 *  - the Node reward: NODE_DAILY_REWARD by the same share, whether or not the holder mined, until
 *    NODE_REWARD_POOL is used up. With NODE_REWARDS_CLAIMABLE it joins the mining root and is claimed with mining.
 *    An operator keeps NODE_OPERATOR_FEE_BPS of the part earned in the slots its server ran.
 * For the day still running the same rule is applied to the slots so far: what the day gives if the
 * server keeps going as it has. Settlement counts the whole day.
 *
 * With NODE_TERM_FROM set, each Node earns its Node reward on NODE_TERM_DAYS days in a row at most (its
 * term), from the first day on or after NODE_TERM_FROM on which it earned one. Its days after the term
 * earn no Node reward, for the holder or an operator; the boost is mining's and ends with mining.
 */
import { getAddress, type Address } from "viem";
import type { Config } from "./config.ts";
import { currentDay, type Deps } from "./context.ts";
import type { Queryable } from "./db/index.ts";
import { toBig, uuid } from "./lib/util.ts";

const BPS = 10_000;

type SlotConfig = Pick<Config, "NODE_SLOT_SECONDS">;
type ShareConfig = Pick<Config, "NODE_FULL_UPTIME_BPS" | "NODE_MIN_UPTIME_BPS">;

const floorDiv = (a: bigint, b: bigint): bigint => {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
};

export const slotsPerDay = (config: SlotConfig): bigint => 86_400n / BigInt(config.NODE_SLOT_SECONDS);

/** The slot a moment falls in; slot 0 starts with mining day 0. */
export const slotAt = (deps: Pick<Deps, "config" | "schedule">, t: bigint): bigint =>
  floorDiv(t - deps.schedule.startTime, BigInt(deps.config.NODE_SLOT_SECONDS));

export const dayOfSlot = (config: SlotConfig, slot: bigint): bigint => floorDiv(slot, slotsPerDay(config));

export const firstSlotOf = (config: SlotConfig, day: bigint): bigint => day * slotsPerDay(config);

/** When a slot starts. */
export const slotStart = (deps: Pick<Deps, "config" | "schedule">, slot: bigint): bigint =>
  deps.schedule.startTime + slot * BigInt(deps.config.NODE_SLOT_SECONDS);

/** The first slot a change made now counts from. */
export const nextSlot = (deps: Pick<Deps, "config" | "schedule" | "clock">): bigint => slotAt(deps, deps.clock.now()) + 1n;

/**
 * The slots of `day` a measure is taken over: all of them once the day is over, the ones begun so
 * far while it runs (the current one included), none before it starts.
 */
export function slotsCounted(deps: Pick<Deps, "config" | "schedule" | "clock">, day: bigint): number {
  const now = slotAt(deps, deps.clock.now());
  const first = firstSlotOf(deps.config, day);
  const all = slotsPerDay(deps.config);
  if (now < first) return 0;
  return Number(now - first + 1n < all ? now - first + 1n : all);
}

/**
 * The share of a full day's boost and reward that `up` slots out of `counted` earn: num / den, 0
 * below the minimum uptime, 1 from the full uptime on. Kept as a fraction so the boost and the reward
 * are each rounded once.
 */
export function uptimeShare(config: ShareConfig, up: number, counted: number): { uptimeBps: number; num: number; den: number } {
  if (counted <= 0) return { uptimeBps: 0, num: 0, den: 1 };
  const u = Math.max(0, Math.min(up, counted));
  const uptimeBps = Math.floor((u * BPS) / counted);
  const den = config.NODE_FULL_UPTIME_BPS * counted;
  if (u * BPS < config.NODE_MIN_UPTIME_BPS * counted) return { uptimeBps, num: 0, den };
  return { uptimeBps, num: Math.min(u * BPS, den), den };
}

export const boostOfShare = (config: Pick<Config, "NODE_BOOST_BPS">, s: { num: number; den: number }): number =>
  Math.floor((config.NODE_BOOST_BPS * s.num) / s.den);

export const rewardOfShare = (config: Pick<Config, "NODE_DAILY_REWARD">, s: { num: number; den: number }): bigint =>
  (config.NODE_DAILY_REWARD * BigInt(s.num)) / BigInt(s.den);

// ------------------------------------------------------------------ runs

export interface RunRow {
  id: string;
  token_id: bigint;
  server: string;
  mode: "own" | "operator";
  owner_user: string | null;
  operator_user: string | null;
  from_slot: bigint;
  to_slot: bigint | null;
}

/** The server a licence runs on now, or from the next slot when it was just changed. */
export async function currentRun(q: Queryable, tokenId: bigint): Promise<RunRow | undefined> {
  return (await q.query<RunRow>("SELECT * FROM node_runs WHERE token_id = $1 AND to_slot IS NULL", [tokenId])).rows[0];
}

/**
 * Moves a licence to another server from the next slot, or stops it (null). A change made earlier in
 * the same slot, which has not counted yet, is replaced: only the last choice before a slot counts.
 */
export async function setRun(
  q: Queryable,
  deps: Deps,
  tokenId: bigint,
  to: { server: string; mode: "own" | "operator"; ownerUser: string | null; operatorUser: string | null } | null,
): Promise<void> {
  const from = nextSlot(deps);
  const cur = await currentRun(q, tokenId);
  if (to && cur && cur.server === to.server && cur.mode === to.mode && cur.operator_user === to.operatorUser) return;
  await q.query("DELETE FROM node_runs WHERE token_id = $1 AND from_slot >= $2", [tokenId, from]);
  await q.query("UPDATE node_runs SET to_slot = $2 WHERE token_id = $1 AND to_slot IS NULL", [tokenId, from]);
  if (!to) return;
  // Back to the server it ran on up to now, within the same slot: that run simply goes on.
  const back = await q.query(
    `UPDATE node_runs SET to_slot = NULL WHERE token_id = $1 AND to_slot = $2 AND server = $3 AND mode = $4 AND operator_user IS NOT DISTINCT FROM $5::uuid
     RETURNING id`,
    [tokenId, from, to.server, to.mode, to.operatorUser],
  );
  if (back.rows[0]) return;
  await q.query(
    `INSERT INTO node_runs (id, token_id, server, mode, owner_user, operator_user, from_slot, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [uuid(), tokenId, to.server, to.mode, to.ownerUser, to.operatorUser, from, deps.clock.now()],
  );
}

/** A server stops running Nodes from the next slot: all of them, or only other people's. */
export async function stopServer(q: Queryable, deps: Deps, server: string, onlyHosted = false): Promise<void> {
  const from = nextSlot(deps);
  const hosted = onlyHosted ? " AND mode = 'operator'" : "";
  await q.query(`DELETE FROM node_runs WHERE server = $1 AND from_slot >= $2${hosted}`, [server, from]);
  await q.query(`UPDATE node_runs SET to_slot = $2 WHERE server = $1 AND to_slot IS NULL${hosted}`, [server, from]);
}

/** The Nodes a server runs now or from the next slot: all of them, and other people's. */
export async function serverLoad(q: Queryable, servers: string[]): Promise<Map<string, { total: number; hosted: number }>> {
  const rows = servers.length
    ? (await q.query<{ server: string; total: number; hosted: number }>(
        `SELECT server, count(*)::int AS total, count(*) FILTER (WHERE mode = 'operator')::int AS hosted
         FROM node_runs WHERE server = ANY($1::text[]) AND to_slot IS NULL GROUP BY server`,
        [servers],
      )).rows
    : [];
  const by = new Map(rows.map((r) => [r.server, { total: r.total, hosted: r.hosted }]));
  return new Map(servers.map((s) => [s, by.get(s) ?? { total: 0, hosted: 0 }]));
}

/** How many Nodes a server runs in the current slot, its owner's own included. */
export async function runningNow(q: Queryable, deps: Deps, server: string): Promise<number> {
  const slot = slotAt(deps, deps.clock.now());
  return (await q.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM node_runs WHERE server = $1 AND from_slot <= $2 AND (to_slot IS NULL OR to_slot > $2)",
    [server, slot],
  )).rows[0]?.n ?? 0;
}

// ------------------------------------------------------------------ the term

/** The first mining day a Node term can start on: the first that begins on or after NODE_TERM_FROM. Null without a term. */
export function termFromDay(deps: Pick<Deps, "config" | "schedule">): bigint | null {
  const from = deps.config.NODE_TERM_FROM;
  if (from === undefined) return null;
  const after = from - deps.schedule.startTime;
  return after <= 0n ? 0n : (after + 86_399n) / 86_400n;
}

/**
 * The day each of these Nodes started its term (all Nodes when null): the first settled day before
 * `beforeDay`, from termFromDay on, on which it earned a Node reward. A Node not in the map has not
 * started it. Empty without a term.
 */
export async function termStarts(q: Queryable, deps: Pick<Deps, "config" | "schedule">, tokens: bigint[] | null, beforeDay: bigint): Promise<Map<bigint, bigint>> {
  const from = termFromDay(deps);
  if (from === null || (tokens && !tokens.length) || beforeDay <= from) return new Map();
  const rows = (await q.query<{ token_id: bigint; day: bigint }>(
    `SELECT token_id, min(day) AS day FROM node_days WHERE day >= $1 AND day < $2 AND reward > 0
     ${tokens ? "AND token_id = ANY($3::bigint[])" : ""} GROUP BY token_id`,
    tokens ? [from, beforeDay, tokens] : [from, beforeDay],
  )).rows;
  return new Map(rows.map((r) => [toBig(r.token_id), toBig(r.day)]));
}

/**
 * Whether a Node whose term started on `start` (null: not yet) earns its Node reward on `day`: always
 * without a term and before any term can start; within its term; and on a day that would start it.
 */
export function inTerm(deps: Pick<Deps, "config" | "schedule">, start: bigint | null, day: bigint): boolean {
  const from = termFromDay(deps);
  if (from === null || day < from || start === null) return true;
  return day < start + BigInt(deps.config.NODE_TERM_DAYS);
}

/**
 * A Node's term as the apps show it, on mining day `today`: the day it started (or today, when today
 * would start it: `earningToday`), the end of its last day (unix seconds) and the days left, today
 * included (0 once it is over). Nulls without a term, or before it starts.
 */
export function termOf(
  deps: Pick<Deps, "config" | "schedule">,
  settledStart: bigint | null,
  today: bigint,
  earningToday: boolean,
): { startDay: number | null; endsAt: number | null; daysLeft: number | null } {
  const from = termFromDay(deps);
  const start = settledStart ?? (from !== null && today >= from && earningToday ? today : null);
  if (from === null || start === null) return { startDay: null, endsAt: null, daysLeft: null };
  const end = start + BigInt(deps.config.NODE_TERM_DAYS);
  return { startDay: Number(start), endsAt: Number(deps.schedule.startTime + end * 86_400n), daysLeft: Number(end > today ? end - today : 0n) };
}

// ------------------------------------------------------------- what a day gives

export interface LicenceDay {
  tokenId: bigint;
  /** The holder: the boost is theirs, and the reward less the operators' fees. */
  userId: string | null;
  slotsUp: number;
  uptimeBps: number;
  boostBps: number;
  reward: bigint;
  ownerReward: bigint;
  operators: { server: string; userId: string | null; slotsUp: number; reward: bigint }[];
}

/**
 * Each licence's figures on `day` over `counted` slots (all of them, or a subset by token id). Rewards
 * are given in token id order until `left` is used up, so the day that empties the pool is paid in
 * part and the same day always comes out the same. An operator's fee is its share of the reward by
 * the slots it ran, rounded down; the holder keeps the rest. A Node past its term earns no reward and
 * takes nothing from the pool.
 */
async function licenceDays(q: Queryable, deps: Deps, day: bigint, counted: number, tokens: bigint[] | null, left: bigint): Promise<LicenceDay[]> {
  const first = firstSlotOf(deps.config, day);
  const end = first + slotsPerDay(deps.config);
  // A banned or restricted holder's Nodes earn nothing from the day of the ban or restriction. A banned
  // account's servers' proofs do not count for any Node, so none of them earns uptime from those slots.
  const rows = (await q.query<{ token_id: bigint; user_id: string | null; server: string; mode: string; operator_user: string | null; up: number }>(
    `SELECT r.token_id, l.user_id, r.server, r.mode, r.operator_user, count(*)::int AS up
     FROM node_runs r
     JOIN node_licenses l ON l.token_id = r.token_id
     LEFT JOIN users ul ON ul.id = l.user_id
     JOIN node_challenges c ON c.node = r.server AND c.outcome IN ('accepted', 'alive')
       AND c.slot >= GREATEST(r.from_slot, $1) AND c.slot < LEAST(COALESCE(r.to_slot, $2), $2)
     JOIN nodes n ON n.address = r.server
     LEFT JOIN users us ON us.id = n.user_id
     WHERE r.from_slot < $2 AND (r.to_slot IS NULL OR r.to_slot > $1)
       AND (ul.id IS NULL OR (NOT ul.banned OR ul.banned_day > $3) AND (ul.restricted_at IS NULL OR ul.restricted_day > $3))
       AND (us.id IS NULL OR NOT us.banned OR us.banned_day > $3)
       ${tokens ? "AND r.token_id = ANY($4::bigint[])" : ""}
     GROUP BY r.token_id, l.user_id, r.server, r.mode, r.operator_user
     ORDER BY r.token_id, r.server, r.mode`,
    tokens ? [first, end, day, tokens] : [first, end, day],
  )).rows;
  const starts = await termStarts(q, deps, [...new Set(rows.map((r) => toBig(r.token_id)))], day);
  const out: LicenceDay[] = [];
  for (let i = 0; i < rows.length; ) {
    const tokenId = toBig(rows[i]!.token_id);
    const group = [];
    while (i < rows.length && toBig(rows[i]!.token_id) === tokenId) group.push(rows[i++]!);
    const up = group.reduce((s, r) => s + r.up, 0);
    const share = uptimeShare(deps.config, up, counted);
    // Past its term a Node earns no Node reward.
    const full = inTerm(deps, starts.get(tokenId) ?? null, day) ? rewardOfShare(deps.config, share) : 0n;
    const reward = full < left ? full : left;
    left -= reward;
    const fee = BigInt(deps.config.NODE_OPERATOR_FEE_BPS);
    const operators = group
      .filter((r) => r.mode === "operator")
      .map((r) => ({ server: r.server, userId: r.operator_user, slotsUp: r.up, reward: up ? (reward * BigInt(r.up) * fee) / (BigInt(up) * BigInt(BPS)) : 0n }));
    out.push({
      tokenId,
      userId: group[0]!.user_id,
      slotsUp: up,
      uptimeBps: share.uptimeBps,
      boostBps: boostOfShare(deps.config, share),
      reward,
      ownerReward: reward - operators.reduce((s, o) => s + o.reward, 0n),
      operators,
    });
  }
  return out;
}

const sumOf = async (q: Queryable, sql: string, params: unknown[]): Promise<bigint> => toBig((await q.query<{ s: string }>(sql, params)).rows[0]?.s ?? "0");

const totals = new WeakMap<Queryable, { day: string; total: bigint }>();

/**
 * Node rewards counted on settled days, in LONG wei. It changes only when a day is settled, so the sum
 * is kept until the next one.
 */
export async function nodeRewardsTotal(q: Queryable): Promise<bigint> {
  const day = String((await q.query<{ last_settled_day: bigint | null }>("SELECT last_settled_day FROM ledger_meta WHERE id = 1")).rows[0]?.last_settled_day ?? "none");
  const hit = totals.get(q);
  if (hit && hit.day === day) return hit.total;
  const total = await sumOf(q, "SELECT COALESCE(sum(reward), 0)::text AS s FROM node_days", []);
  totals.set(q, { day, total });
  return total;
}
/** What an account kept as the holder of its Nodes, on settled days. */
export const ownerRewardsOf = (q: Queryable, userId: string): Promise<bigint> =>
  sumOf(q, "SELECT COALESCE(sum(owner_reward), 0)::text AS s FROM node_days WHERE user_id = $1", [userId]);
/** The fees an account earned as an operator, on settled days. */
export const operatorRewardsOf = (q: Queryable, userId: string): Promise<bigint> =>
  sumOf(q, "SELECT COALESCE(sum(reward), 0)::text AS s FROM node_day_operators WHERE user_id = $1", [userId]);

const poolLeft = async (q: Queryable, deps: Deps, beforeDay?: bigint): Promise<bigint> => {
  const used = beforeDay === undefined
    ? await nodeRewardsTotal(q)
    : await sumOf(q, "SELECT COALESCE(sum(reward), 0)::text AS s FROM node_days WHERE day < $1", [beforeDay]);
  return deps.config.NODE_REWARD_POOL > used ? deps.config.NODE_REWARD_POOL - used : 0n;
};

/**
 * What every licence earned on a closed mining day, as settlement records it, and the boost each
 * holder's session gets (the best of the holder's licences). Empty while Nodes are off.
 */
export async function nodeDaysOn(q: Queryable, deps: Deps, day: bigint): Promise<{ licences: LicenceDay[]; boostOf: Map<string, number> }> {
  const boostOf = new Map<string, number>();
  if (!deps.config.NODES_ENABLED) return { licences: [], boostOf };
  const licences = await licenceDays(q, deps, day, Number(slotsPerDay(deps.config)), null, await poolLeft(q, deps, day));
  for (const l of licences) if (l.userId && l.boostBps > (boostOf.get(l.userId) ?? 0)) boostOf.set(l.userId, l.boostBps);
  return { licences, boostOf };
}

/** Records a settled day's licences and fees (in the settlement's transaction): the same rows on a re-run. */
export async function recordNodeDays(q: Queryable, day: bigint, licences: LicenceDay[], mined: Set<string>): Promise<void> {
  await q.query("DELETE FROM node_day_operators WHERE day = $1", [day]);
  await q.query("DELETE FROM node_days WHERE day = $1", [day]);
  for (let i = 0; i < licences.length; i += 500) {
    const params: unknown[] = [];
    const values = licences.slice(i, i + 500).map((l, j) => {
      params.push(l.tokenId, day, l.userId, l.slotsUp, l.uptimeBps, l.boostBps, l.userId !== null && mined.has(l.userId), l.reward.toString(), l.ownerReward.toString());
      const b = j * 9;
      return `($${b + 1},$${b + 2},$${b + 3}::uuid,$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8}::numeric,$${b + 9}::numeric)`;
    });
    await q.query(
      `INSERT INTO node_days (token_id, day, user_id, slots_up, uptime_bps, boost_bps, credited, reward, owner_reward) VALUES ${values.join(",")}`,
      params,
    );
  }
  const fees = licences.flatMap((l) => l.operators.map((o) => ({ tokenId: l.tokenId, ...o })));
  for (let i = 0; i < fees.length; i += 500) {
    const params: unknown[] = [];
    const values = fees.slice(i, i + 500).map((f, j) => {
      params.push(f.tokenId, day, f.server, f.userId, f.slotsUp, f.reward.toString());
      const b = j * 6;
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4}::uuid,$${b + 5},$${b + 6}::numeric)`;
    });
    await q.query(`INSERT INTO node_day_operators (token_id, day, server, user_id, slots_up, reward) VALUES ${values.join(",")}`, params);
  }
}

/**
 * One account's figures as a holder on `day`: final for a closed day, and for the day still running
 * what its Nodes' slots so far give. The boost is the best of its Nodes, the reward its part of theirs.
 * Null when it holds no Node or Nodes are off.
 */
export async function nodeDayOf(
  q: Queryable,
  deps: Deps,
  userId: string,
  day: bigint,
  o: { reward?: boolean } = {},
): Promise<{ boostBps: number; reward: bigint; uptimeBps: number } | null> {
  if (!deps.config.NODES_ENABLED) return null;
  const tokens = (await q.query<{ token_id: bigint }>("SELECT token_id FROM node_licenses WHERE user_id = $1", [userId])).rows.map((r) => toBig(r.token_id));
  if (!tokens.length) return null;
  // The boost does not depend on the pool: without the reward asked for, the pool is not read.
  const left = o.reward === false ? deps.config.NODE_REWARD_POOL : await poolLeft(q, deps);
  const list = await licenceDays(q, deps, day, slotsCounted(deps, day), tokens, left);
  return {
    boostBps: list.reduce((m, l) => Math.max(m, l.boostBps), 0),
    reward: list.reduce((s, l) => s + l.ownerReward, 0n),
    uptimeBps: list.reduce((m, l) => Math.max(m, l.uptimeBps), 0),
  };
}

/**
 * Each of these Nodes on `day`: its slots up (out of `counted`, the day's slots so far) and what it
 * earns, for the day still running what its slots so far give.
 */
export async function licencesOn(q: Queryable, deps: Deps, tokens: bigint[], day: bigint): Promise<{ counted: number; byToken: Map<bigint, LicenceDay> }> {
  const counted = slotsCounted(deps, day);
  if (!deps.config.NODES_ENABLED || !tokens.length) return { counted, byToken: new Map() };
  const list = await licenceDays(q, deps, day, counted, tokens, await poolLeft(q, deps));
  return { counted, byToken: new Map(list.map((l) => [l.tokenId, l])) };
}

/** What each of an account's Nodes kept for it on settled days. */
export async function ownerRewardsByToken(q: Queryable, userId: string, tokens: bigint[]): Promise<Map<bigint, bigint>> {
  if (!tokens.length) return new Map();
  const rows = (await q.query<{ token_id: bigint; s: string }>(
    "SELECT token_id, COALESCE(sum(owner_reward), 0)::text AS s FROM node_days WHERE user_id = $1 AND token_id = ANY($2::bigint[]) GROUP BY token_id",
    [userId, tokens],
  )).rows;
  return new Map(rows.map((r) => [toBig(r.token_id), toBig(r.s)]));
}

/** The fees an account's servers earn on `day` from the Nodes they run for others (so far, while it runs). */
export async function operatorDayOf(q: Queryable, deps: Deps, userId: string, day: bigint): Promise<bigint> {
  if (!deps.config.NODES_ENABLED) return 0n;
  const first = firstSlotOf(deps.config, day);
  const end = first + slotsPerDay(deps.config);
  const tokens = (await q.query<{ token_id: bigint }>(
    "SELECT DISTINCT token_id FROM node_runs WHERE operator_user = $1 AND from_slot < $3 AND (to_slot IS NULL OR to_slot > $2)",
    [userId, first, end],
  )).rows.map((r) => toBig(r.token_id));
  if (!tokens.length) return 0n;
  const list = await licenceDays(q, deps, day, slotsCounted(deps, day), tokens, await poolLeft(q, deps));
  return list.flatMap((l) => l.operators).filter((o) => o.userId === userId).reduce((s, o) => s + o.reward, 0n);
}

/** The node boost (bps) on one account's mining day, as settlement counts it. 0 without a Node. */
export const nodeBoostOn = async (q: Queryable, deps: Deps, userId: string, day: bigint): Promise<number> =>
  (await nodeDayOf(q, deps, userId, day, { reward: false }))?.boostBps ?? 0;

// --------------------------------------------------------- servers and hosting

/** A server is listed for others after this many closed days in a row at the full uptime (from config, default 0). */
export const listAfterDays = (config: { NODE_LIST_AFTER_DAYS: number }) => BigInt(config.NODE_LIST_AFTER_DAYS);

/** Each server's accepted slots on each of the closed days from..to. */
async function serverDays(q: Queryable, servers: string[], from: bigint, to: bigint): Promise<Map<string, Map<bigint, number>>> {
  const out = new Map<string, Map<bigint, number>>(servers.map((s) => [s, new Map()]));
  if (!servers.length || to < from) return out;
  const rows = (await q.query<{ node: string; day: bigint; up: number }>(
    `SELECT node, day, count(*)::int AS up FROM node_challenges
     WHERE node = ANY($1::text[]) AND outcome IN ('accepted', 'alive') AND day >= $2 AND day <= $3 GROUP BY node, day`,
    [servers, from, to],
  )).rows;
  for (const r of rows) out.get(r.node)?.set(toBig(r.day), r.up);
  return out;
}

/** A listed server proved at least LIST_RECENT_NEED of the last LIST_RECENT_SLOTS finished slots (an hour). */
export const LIST_RECENT_SLOTS = 12n;
export const LIST_RECENT_NEED = 9;

/** Of these servers, the ones with an accepted proof in most of the last hour's slots: owners never pick a server that is not proving. */
async function provingNow(q: Queryable, deps: Deps, servers: string[]): Promise<Set<string>> {
  const current = slotAt(deps, deps.clock.now());
  const rows = (await q.query<{ node: string; up: number }>(
    `SELECT node, count(*)::int AS up FROM node_challenges
     WHERE node = ANY($1::text[]) AND outcome = 'accepted' AND slot >= $2 AND slot < $3 GROUP BY node`,
    [servers, current - LIST_RECENT_SLOTS, current],
  )).rows;
  return new Set(rows.filter((r) => r.up >= LIST_RECENT_NEED).map((r) => r.node));
}

/**
 * Of these servers, the ones listed for other owners: proving steadily over the last hour and, when
 * NODE_LIST_AFTER_DAYS is set, each of that many closed days at the full uptime.
 */
export async function listedOf(q: Queryable, deps: Deps, servers: string[]): Promise<Set<string>> {
  if (!servers.length) return new Set();
  const proving = await provingNow(q, deps, servers);
  const steady = await listedByDays(q, deps, servers.filter((s) => proving.has(s)));
  return new Set(servers.filter((s) => proving.has(s) && steady.has(s)));
}

async function listedByDays(q: Queryable, deps: Deps, servers: string[]): Promise<Set<string>> {
  const after = listAfterDays(deps.config);
  const today = currentDay(deps);
  if (!servers.length) return new Set();
  if (after === 0n) return new Set(servers);
  if (today < after) return new Set();
  const perDay = Number(slotsPerDay(deps.config));
  const need = Math.ceil((deps.config.NODE_FULL_UPTIME_BPS * perDay) / BPS);
  const days = await serverDays(q, servers, today - after, today - 1n);
  const listed = new Set<string>();
  for (const s of servers) {
    let ok = true;
    for (let d = today - after; d < today; d++) if ((days.get(s)?.get(d) ?? 0) < need) ok = false;
    if (ok) listed.add(s);
  }
  return listed;
}

/**
 * A server's uptime over the finished slots of the last 7 days, 0..1. A newer server is counted from
 * the slot after the one it first said hello in, never from before it existed.
 */
export async function uptime7d(q: Queryable, deps: Deps, servers: { address: string; firstSeen: bigint }[]): Promise<Map<string, number>> {
  const current = slotAt(deps, deps.clock.now());
  const windowStart = current - 7n * slotsPerDay(deps.config);
  const starts = new Map(servers.map((s) => {
    const first = slotAt(deps, s.firstSeen) + 1n;
    return [s.address, first > windowStart ? first : windowStart] as const;
  }));
  const out = new Map<string, number>(servers.map((s) => [s.address, 0]));
  if (!servers.length) return out;
  const rows = (await q.query<{ node: string; slot: bigint }>(
    `SELECT node, slot FROM node_challenges
     WHERE node = ANY($1::text[]) AND outcome IN ('accepted', 'alive') AND slot >= $2 AND slot < $3`,
    [servers.map((s) => s.address), windowStart, current],
  )).rows;
  const up = new Map<string, Set<bigint>>();
  for (const r of rows) {
    const slot = toBig(r.slot);
    if (slot < starts.get(r.node)!) continue;
    let set = up.get(r.node);
    if (!set) up.set(r.node, (set = new Set()));
    set.add(slot);
  }
  for (const s of servers) {
    const n = Number(current - starts.get(s.address)!);
    const got = up.get(s.address)?.size ?? 0;
    out.set(s.address, n > 0 ? Math.min(1, Math.round((got / n) * 10_000) / 10_000) : 0);
  }
  return out;
}

// --------------------------------------------------------- account facts

export interface CandidateRow {
  userId: string;
  xId: string | null;
  xUsername: string | null;
  wallet: Address;
  joinedAt: number;
  daysMined: number;
  lastMinedDay: number | null;
  claimed: boolean;
  checked: boolean;
  clean: boolean;
}

/**
 * Plain facts about the accounts with a wallet, a page at a time in account id order, for the admins'
 * own review. The API keeps no rule for who gets a free or discounted Node: it only checks the lists.
 *  - claimed: LONG claimed at least once, by any wallet the account has had;
 *  - checked: past the device check;
 *  - clean: not banned or restricted, no open flag and no hold ever confirmed.
 */
export async function candidates(q: Queryable, o: { after: string | null; limit: number }): Promise<{ rows: CandidateRow[]; next: string | null }> {
  const { rows } = await q.query<{
    id: string; x_id: string; x_username: string | null; address: string; created_at: bigint; days: number; last_day: bigint | null;
    claimed: boolean; checked: boolean; clean: boolean;
  }>(
    `SELECT u.id, u.x_id, u.x_username, w.address, u.created_at, m.days, m.last_day,
            (EXISTS (SELECT 1 FROM claims c WHERE c.user_id = u.id AND c.status = 'confirmed')
             OR EXISTS (SELECT 1 FROM claimed_onchain o WHERE o.address = w.address AND o.cumulative > 0)
             OR EXISTS (SELECT 1 FROM wallet_changes ch JOIN claimed_onchain o ON o.address IN (ch.from_address, ch.to_address)
                        WHERE ch.user_id = u.id AND o.cumulative > 0)) AS claimed,
            u.tier >= 1 AS checked,
            (NOT u.banned AND u.restricted_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM flags f WHERE f.user_id = u.id AND (f.status = 'open' OR (f.severity = 'hold' AND f.status = 'confirmed')))) AS clean
     FROM users u
     JOIN wallets w ON w.user_id = u.id
     LEFT JOIN LATERAL (SELECT count(*)::int AS days, max(s.credited_day) AS last_day FROM mining_sessions s WHERE s.user_id = u.id) m ON TRUE
     WHERE $1::uuid IS NULL OR u.id > $1::uuid
     ORDER BY u.id LIMIT $2`,
    [o.after, o.limit + 1],
  );
  const page = rows.slice(0, o.limit);
  return {
    rows: page.map((r) => ({
      userId: r.id,
      // Accounts made with an email address before sign-in with X have no X id.
      xId: r.x_id.startsWith("email:") ? null : r.x_id,
      xUsername: r.x_username,
      wallet: getAddress(r.address),
      joinedAt: Number(r.created_at),
      daysMined: r.days,
      lastMinedDay: r.last_day === null ? null : Number(r.last_day),
      claimed: r.claimed,
      checked: r.checked,
      clean: r.clean,
    })),
    next: rows.length > o.limit ? page.at(-1)!.id : null,
  };
}
