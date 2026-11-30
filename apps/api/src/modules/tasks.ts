/**
 * Social tasks for app users: the list with each one's state, opening one on X or Telegram, and
 * confirming it. The follow is read from X; the others are confirmed once the person has had time to
 * do them there.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate, currentDay, loadUser, type Deps, type UserRow } from "../context.ts";
import { HttpError, conflict, forbidden, notFound } from "../lib/util.ts";
import { XUnavailable } from "../services/x-follows.ts";
import { SHARE_TEXTS, shareText, tasksOn, type Task } from "../tasks.ts";

/** The least time between opening a task on X and confirming it, in seconds. */
const MIN_SECONDS_ON_X = 12n;

const Params = z.object({ id: z.string().max(40) });

export function registerTasks(app: FastifyInstance, deps: Deps): void {
  // Opening and confirming know every task; the list holds the kinds the asking app shows.
  const offered = (day: bigint, withReply = true, withTelegram = true) => tasksOn(deps.config, day, Boolean(deps.xFollows), withReply, withTelegram);
  const boostSeconds = BigInt(deps.config.TASK_BOOST_HOURS * 3600);
  const account = deps.config.X_ACCOUNT;
  // Invites from a post open the web app, which keeps the code through sign-in.
  const webOrigin = deps.config.WEB_AUTH_REDIRECT ? new URL(deps.config.WEB_AUTH_REDIRECT).origin : null;
  const texts = deps.config.X_SHARE_TEXTS ?? SHARE_TEXTS;

  /** The X page that does the task. */
  const urlOf = (t: Task, user: UserRow, day: bigint): string => {
    switch (t.kind) {
      case "follow":
        return `https://x.com/intent/follow?screen_name=${account}`;
      case "repost":
        return `https://x.com/intent/retweet?tweet_id=${t.postId}`;
      case "like":
        return `https://x.com/intent/like?tweet_id=${t.postId}`;
      case "reply":
        return `https://x.com/intent/post?in_reply_to=${t.postId}`;
      case "tg_group":
      case "tg_channel":
        return t.url!;
      case "share": {
        const invite = webOrigin ? `${webOrigin}/?invite=${encodeURIComponent(user.referral_code)}` : user.referral_code;
        const text = shareText(texts, user.id, day, `@${account}`, invite);
        return `https://x.com/intent/post?text=${encodeURIComponent(text)}`;
      }
    }
  };

  /** The tasks the account may do now, or why it may not. */
  const gate = (user: UserRow): string | null =>
    user.banned ? "account_restricted" : user.tier >= deps.rewards.entitledFromTier ? null : user.tier < 1 ? "device_not_attested" : "verify_first";

  app.get("/v1/tasks", async (req) => {
    const auth = await authenticate(deps, req);
    const user = await loadUser(deps.db, auth.userId);
    const day = currentDay(deps);
    // Apps that show comment or Telegram tasks ask for them ("reply", "telegram"); older ones get the list they know.
    const { with: extra } = z.object({ with: z.string().max(40).optional() }).parse(req.query);
    const wants = new Set((extra ?? "").split(","));
    const tasks = offered(day, wants.has("reply"), wants.has("telegram"));
    const rows = tasks.length
      ? (await deps.db.query<{ task: string; done_at: bigint | null }>(
          "SELECT task, done_at FROM social_tasks WHERE user_id = $1",
          [auth.userId],
        )).rows
      : [];
    const reason = gate(user);
    return {
      eligible: reason === null,
      reason,
      boostBps: deps.config.TASK_BOOST_BPS,
      hours: deps.config.TASK_BOOST_HOURS,
      tasks: tasks.map((t) => {
        const row = rows.find((r) => r.task === t.id);
        const doneAt = row?.done_at ?? null;
        return { id: t.id, kind: t.kind, url: urlOf(t, user, day), opened: row !== undefined, done: doneAt !== null, boostEndsAt: doneAt === null ? null : doneAt + boostSeconds };
      }),
    };
  });

  app.post("/v1/tasks/:id/open", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req) => {
    const auth = await authenticate(deps, req);
    const { id } = Params.parse(req.params);
    if (!offered(currentDay(deps)).some((t) => t.id === id)) throw notFound("unknown_task");
    await deps.db.query(
      "INSERT INTO social_tasks (user_id, task, opened_at) VALUES ($1, $2, $3) ON CONFLICT (user_id, task) DO NOTHING",
      [auth.userId, id, deps.clock.now()],
    );
    return { ok: true };
  });

  app.post("/v1/tasks/:id/verify", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const auth = await authenticate(deps, req);
    const { id } = Params.parse(req.params);
    const day = currentDay(deps);
    const task = offered(day).find((t) => t.id === id);
    if (!task) throw notFound("unknown_task");
    const user = await loadUser(deps.db, auth.userId);
    const reason = gate(user);
    if (reason) throw forbidden(reason);
    const row = (await deps.db.query<{ opened_at: bigint; done_at: bigint | null }>(
      "SELECT opened_at, done_at FROM social_tasks WHERE user_id = $1 AND task = $2",
      [auth.userId, id],
    )).rows[0];
    if (row?.done_at != null) return { done: true, boostEndsAt: row.done_at + boostSeconds };

    if (task.kind === "follow") {
      let following: boolean;
      try {
        following = await deps.xFollows!.follows({ xId: user.x_id, username: user.x_username });
      } catch (e) {
        if (!(e instanceof XUnavailable)) throw e;
        req.log.warn({ err: e.message }, "follow check unavailable");
        throw new HttpError(503, "x_unavailable", "X cannot be checked right now. Try again in a minute");
      }
      if (!following) throw conflict("not_following", `Follow @${account} on X, then verify again`);
    } else if (!row || deps.clock.now() - row.opened_at < MIN_SECONDS_ON_X) {
      throw conflict("not_confirmed", task.kind === "tg_group" || task.kind === "tg_channel" ? "Join on Telegram, then verify again" : "Finish it on X, then verify again");
    }

    // A second confirmation racing this one changes nothing.
    const now = deps.clock.now();
    await deps.db.query(
      `INSERT INTO social_tasks (user_id, task, opened_at, done_at, day) VALUES ($1, $2, $3, $3, $4)
       ON CONFLICT (user_id, task) DO UPDATE SET done_at = EXCLUDED.done_at, day = EXCLUDED.day WHERE social_tasks.done_at IS NULL`,
      [auth.userId, id, now, day],
    );
    const doneAt = (await deps.db.query<{ done_at: bigint }>(
      "SELECT done_at FROM social_tasks WHERE user_id = $1 AND task = $2",
      [auth.userId, id],
    )).rows[0]!.done_at;
    return { done: true, boostEndsAt: doneAt + boostSeconds };
  });
}
