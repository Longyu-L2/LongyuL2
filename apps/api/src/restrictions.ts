/**
 * Accounts restricted for bad behaviour, named by X username in RESTRICTED_X_USERNAMES. The name
 * only finds the account: once marked it stays restricted under any later X name.
 *
 * A restricted account may still sign in and mine, but from the day it was marked:
 *  - its sessions weigh nothing at settlement (the day's pool goes to everyone else);
 *  - every address it has had is forfeited at that day's settlement, as a ban forfeits;
 *  - the claim route, the public proof and the relayer refuse it, so nothing is paid meanwhile;
 *  - it counts for no inviter and is left out of the migration snapshot.
 *
 * A restriction is lifted for the X usernames in LIFTED_X_USERNAMES, and for the accounts that signed
 * up from a country in LIFTED_COUNTRIES unless KEPT_X_USERNAMES names them. A lifted account is no
 * longer restricted, and from the next settlement its current wallet earns again; what was forfeited
 * stays forfeited. A lift wins over the restricted list.
 */
import { currentDay, type Deps } from "./context.ts";

type Lists = { RESTRICTED_X_USERNAMES: string; LIFTED_X_USERNAMES?: string; LIFTED_COUNTRIES?: string; KEPT_X_USERNAMES?: string };

const names = (list: string): string[] => list.split(",").map((n) => n.trim().replace(/^@/, "").toLowerCase()).filter(Boolean);
const countries = (list: string): string[] => list.split(",").map((c) => c.trim().toUpperCase()).filter(Boolean);

export const liftedNames = (config: Lists): string[] => names(config.LIFTED_X_USERNAMES ?? "");

export const restrictedNames = (config: Lists): string[] => {
  const lifted = new Set(liftedNames(config));
  return names(config.RESTRICTED_X_USERNAMES).filter((n) => !lifted.has(n));
};

/** Whether the lifts cover this account: by name, or by its sign-up country unless it is kept. */
export function isLifted(config: Lists, user: { x_username: string | null; country?: string | null }): boolean {
  const name = user.x_username?.toLowerCase() ?? null;
  if (name !== null && liftedNames(config).includes(name)) return true;
  const country = user.country?.toUpperCase() ?? null;
  if (country === null || !countries(config.LIFTED_COUNTRIES ?? "").includes(country)) return false;
  return name === null || !names(config.KEPT_X_USERNAMES ?? "").includes(name);
}

/** SQL for "the lifts cover u", with its three parameters from `liftParams`, numbered from `from`. */
const liftedSql = (from: number) =>
  `(lower(u.x_username) = ANY($${from}::text[])
    OR (u.country = ANY($${from + 1}::text[]) AND (u.x_username IS NULL OR lower(u.x_username) <> ALL($${from + 2}::text[]))))`;
const liftParams = (config: Lists) => [liftedNames(config), countries(config.LIFTED_COUNTRIES ?? ""), names(config.KEPT_X_USERNAMES ?? "")];
const anyLift = (config: Lists) => liftedNames(config).length > 0 || countries(config.LIFTED_COUNTRIES ?? "").length > 0;

/** Marks the accounts the list names that are not marked yet, and lifts the lifted ones; returns how many were marked. */
export async function applyRestrictions(deps: Deps): Promise<number> {
  await liftRestrictions(deps);
  const list = restrictedNames(deps.config);
  if (list.length === 0) return 0;
  const r = await deps.db.query(
    `UPDATE users u SET restricted_at = $2, restricted_day = $3
     WHERE u.restricted_at IS NULL AND lower(u.x_username) = ANY($1::text[]) AND NOT ${liftedSql(4)} RETURNING u.id`,
    [list, deps.clock.now(), currentDay(deps), ...liftParams(deps.config)],
  );
  return r.rows.length;
}

/** Clears the restriction of every account the lifts cover; returns how many. */
export async function liftRestrictions(deps: Deps): Promise<number> {
  if (!anyLift(deps.config)) return 0;
  const r = await deps.db.query<{ x_username: string | null; country: string | null }>(
    `UPDATE users u SET restricted_at = NULL, restricted_day = NULL
     WHERE u.restricted_at IS NOT NULL AND ${liftedSql(1)} RETURNING u.x_username, u.country`,
    liftParams(deps.config),
  );
  if (r.rows.length > 0) console.warn(`restrictions lifted: ${r.rows.map((x) => `${x.x_username ?? "?"} (${x.country ?? "?"})`).join(", ")}`);
  return r.rows.length;
}

/**
 * Settlement only, before it reads the ledger: the current wallets of the lifted accounts earn again.
 * Freezing lowered such a wallet's entitlement to what it had claimed and dropped the rest, so
 * unfreezing pays nothing twice: the wallet starts again from what it has claimed.
 */
export async function unfreezeLifted(deps: Deps): Promise<number> {
  if (!anyLift(deps.config)) return 0;
  const r = await deps.db.query(
    `UPDATE ledger_accounts SET frozen = false
     WHERE frozen AND address IN (
       SELECT w.address FROM wallets w JOIN users u ON u.id = w.user_id
       WHERE NOT u.banned AND u.restricted_at IS NULL AND ${liftedSql(1)})
     RETURNING address`,
    liftParams(deps.config),
  );
  return r.rows.length;
}

/** Whether a user is restricted, or named by the list and about to be marked. */
export const isRestricted = (deps: Deps, user: { restricted_at?: bigint | null; x_username: string | null; country?: string | null }): boolean =>
  (user.restricted_at ?? null) !== null
  || (user.x_username !== null && restrictedNames(deps.config).includes(user.x_username.toLowerCase()) && !isLifted(deps.config, user));

/** Whether an address belongs, or belonged, to a restricted account. */
export async function addressRestricted(deps: Deps, address: string): Promise<boolean> {
  const r = await deps.db.query(
    `SELECT 1 FROM users u WHERE u.restricted_at IS NOT NULL AND (
       EXISTS (SELECT 1 FROM wallets w WHERE w.user_id = u.id AND lower(w.address) = lower($1))
       OR EXISTS (SELECT 1 FROM wallet_changes c WHERE c.user_id = u.id AND (lower(c.from_address) = lower($1) OR lower(c.to_address) = lower($1))))
     LIMIT 1`,
    [address],
  );
  return r.rows.length > 0;
}
