/**
 * The accounts that joined with the caller's invite code, newest first, with today's invite bonus.
 * Of each invited account only what its inviter may see: the name and picture it shows, when it
 * joined and when it last mined. Whether it counts toward the bonus is never said, nor why: the
 * rules that leave an account out (see invites.ts) would be easier to get around if they showed.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate, currentDay, type Deps } from "../context.ts";
import { activeInvitesOf, inviteBonus } from "../invites.ts";

/** Invited accounts on one page. */
export const INVITES_PAGE = 50;

const Query = z.object({ page: z.coerce.number().int().min(1).max(100_000).default(1) });
// Only a picture on X's image host is ever stored (users.avatar_url); this keeps it that way here.
const PICTURE = /^https:\/\/pbs\.twimg\.com\/profile_images\//;

export function registerInvites(app: FastifyInstance, deps: Deps): void {
  app.get("/v1/invites", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    const auth = await authenticate(deps, req);
    const { page } = Query.parse(req.query);
    const today = currentDay(deps);
    const [list, summary, active] = await Promise.all([
      deps.db.query<{ handle: string; avatar_url: string | null; created_at: bigint; last_day: bigint | null }>(
        `SELECT COALESCE(u.x_username, u.handle) AS handle, u.avatar_url, u.created_at,
                (SELECT max(m.credited_day) FROM mining_sessions m WHERE m.user_id = u.id) AS last_day
         FROM users u WHERE u.referred_by = $1
         ORDER BY u.created_at DESC, u.id DESC LIMIT $2 OFFSET $3`,
        [auth.userId, INVITES_PAGE, (page - 1) * INVITES_PAGE],
      ),
      deps.db.query<{ total: number; mining: number }>(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE EXISTS (SELECT 1 FROM mining_sessions m WHERE m.user_id = u.id AND m.credited_day = $2))::int AS mining
         FROM users u WHERE u.referred_by = $1`,
        [auth.userId, today],
      ),
      activeInvitesOf(deps.db, deps, auth.userId, today),
    ]);
    /** The date a mining day starts on, in UTC, as "2026-11-25". */
    const dateOf = (day: bigint) => new Date(Number(deps.schedule.startTime + day * 86_400n) * 1000).toISOString().slice(0, 10);
    return {
      total: summary.rows[0]?.total ?? 0,
      miningToday: summary.rows[0]?.mining ?? 0,
      bonus: inviteBonus(deps, active),
      page,
      pageSize: INVITES_PAGE,
      invites: list.rows.map((r) => ({
        handle: r.handle,
        avatarUrl: r.avatar_url && PICTURE.test(r.avatar_url) ? r.avatar_url : null,
        joinedAt: r.created_at,
        lastMinedDay: r.last_day,
        lastMinedDate: r.last_day === null ? null : dateOf(r.last_day),
        minedToday: r.last_day !== null && r.last_day === today,
      })),
    };
  });
}
