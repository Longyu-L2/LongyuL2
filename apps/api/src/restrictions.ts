/**
 * Accounts restricted for bad behaviour, named by X username in RESTRICTED_X_USERNAMES. The name
 * only finds the account: once marked it stays restricted under any later X name.
 *
 * A restricted account may still sign in and mine, but from the day it was marked:
 *  - its sessions weigh nothing at settlement (the day's pool goes to everyone else);
 *  - every address it has had is forfeited at that day's settlement, as a ban forfeits;
 *  - the claim route, the public proof and the relayer refuse it, so nothing is paid meanwhile;
 *  - it counts for no inviter and is left out of the migration snapshot.
 */
import { currentDay, type Deps } from "./context.ts";

export const restrictedNames = (config: { RESTRICTED_X_USERNAMES: string }): string[] =>
  config.RESTRICTED_X_USERNAMES.split(",").map((n) => n.trim().replace(/^@/, "").toLowerCase()).filter(Boolean);

/** Marks the accounts the list names that are not marked yet; returns how many. */
export async function applyRestrictions(deps: Deps): Promise<number> {
  const names = restrictedNames(deps.config);
  if (names.length === 0) return 0;
  const r = await deps.db.query(
    `UPDATE users SET restricted_at = $2, restricted_day = $3
     WHERE restricted_at IS NULL AND lower(x_username) = ANY($1::text[]) RETURNING id`,
    [names, deps.clock.now(), currentDay(deps)],
  );
  return r.rows.length;
}

/** Whether a user is restricted, or named by the list and about to be marked. */
export const isRestricted = (deps: Deps, user: { restricted_at?: bigint | null; x_username: string | null }): boolean =>
  (user.restricted_at ?? null) !== null || (user.x_username !== null && restrictedNames(deps.config).includes(user.x_username.toLowerCase()));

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
