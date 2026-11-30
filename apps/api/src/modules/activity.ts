/**
 * The account's own activity, newest first: its sessions, settled rewards, claims, finished social
 * tasks, the accounts that joined with its invite and its wallet links. Every query is the caller's
 * own rows; of an invited account only the name it shows is read.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate, type Deps } from "../context.ts";
import { ACTIVITY_PAGE, pageOf, type ActivityEvent } from "../activity.ts";
import { toBig } from "../lib/util.ts";

const Query = z.object({ before: z.string().regex(/^\d{1,12}$/).transform(BigInt).optional() });

/** What a claim pays: its cumulative total less the address's last confirmed claim before it. */
function claimAmount(status: string, cumulative: string | null, before: string | null): bigint | null {
  if (cumulative === null || (status !== "sent" && status !== "confirmed")) return null;
  const amount = toBig(cumulative) - (before === null ? 0n : toBig(before));
  return amount > 0n ? amount : null;
}

export function registerActivity(app: FastifyInstance, deps: Deps): void {
  app.get("/v1/activity", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    const auth = await authenticate(deps, req);
    const { before } = Query.parse(req.query);
    // $1 the account, $2 the cursor (events before it), $3 the most rows of each kind.
    const p = [auth.userId, before ?? deps.clock.now() + 1n, ACTIVITY_PAGE];
    const db = deps.db;
    const [sessions, rewards, claims, tasks, invites, wallets] = await Promise.all([
      db.query<{ started_at: bigint; credited_day: bigint }>(
        "SELECT started_at, credited_day FROM mining_sessions WHERE user_id = $1 AND started_at < $2 ORDER BY started_at DESC LIMIT $3",
        p,
      ),
      db.query<{ day: bigint; amount: string; created_at: bigint }>(
        `SELECT r.day, r.amount::text AS amount, s.created_at FROM mining_rewards r JOIN settlements s ON s.day = r.day
         WHERE r.user_id = $1 AND s.created_at < $2 ORDER BY s.created_at DESC, r.day DESC LIMIT $3`,
        p,
      ),
      db.query<{ status: string; cumulative: string | null; before: string | null; tx_hash: string | null; created_at: bigint }>(
        `SELECT c.status, c.cumulative::text AS cumulative, c.tx_hash, c.created_at,
                (SELECT max(o.cumulative) FROM claims o
                 WHERE o.address = c.address AND o.status = 'confirmed' AND o.created_at < c.created_at)::text AS before
         FROM claims c WHERE c.user_id = $1 AND c.created_at < $2 ORDER BY c.created_at DESC, c.id DESC LIMIT $3`,
        p,
      ),
      db.query<{ task: string; done_at: bigint }>(
        `SELECT task, done_at FROM social_tasks WHERE user_id = $1 AND done_at IS NOT NULL AND done_at < $2
         ORDER BY done_at DESC, task DESC LIMIT $3`,
        p,
      ),
      db.query<{ handle: string; created_at: bigint }>(
        `SELECT COALESCE(x_username, handle) AS handle, created_at FROM users WHERE referred_by = $1 AND created_at < $2
         ORDER BY created_at DESC, id DESC LIMIT $3`,
        p,
      ),
      // The first link's time is overwritten by a change, so it is listed only while there is none.
      db.query<{ address: string; at: bigint; change: "linked" | "changed" }>(
        `SELECT to_address AS address, created_at AS at, 'changed' AS change FROM wallet_changes WHERE user_id = $1 AND created_at < $2
         UNION ALL
         SELECT address, linked_at, 'linked' FROM wallets
         WHERE user_id = $1 AND linked_at < $2 AND NOT EXISTS (SELECT 1 FROM wallet_changes c WHERE c.user_id = $1)
         ORDER BY at DESC LIMIT $3`,
        p,
      ),
    ]);
    const page = pageOf([
      sessions.rows.map((r): ActivityEvent => ({ type: "session", at: r.started_at, day: r.credited_day })),
      rewards.rows.map((r): ActivityEvent => ({ type: "reward", at: r.created_at, day: r.day, amount: toBig(r.amount) })),
      claims.rows.map((r): ActivityEvent => ({
        type: "claim", at: r.created_at, status: r.status, amount: claimAmount(r.status, r.cumulative, r.before), txHash: r.tx_hash,
      })),
      tasks.rows.map((r): ActivityEvent => ({ type: "task", at: r.done_at, task: r.task, kind: r.task.split("-")[0]! })),
      invites.rows.map((r): ActivityEvent => ({ type: "invite", at: r.created_at, handle: r.handle })),
      wallets.rows.map((r): ActivityEvent => ({ type: "wallet", at: toBig(r.at), address: r.address, change: r.change })),
    ]);
    return { events: page.events, next: page.next };
  });
}
