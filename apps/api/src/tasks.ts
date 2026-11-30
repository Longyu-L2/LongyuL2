/**
 * Social tasks: which are offered on a day, and the boost the finished ones add to it.
 *
 * A task finished on mining day D adds TASK_BOOST_BPS for TASK_BOOST_HOURS. Mining pays a session a
 * day at a time, so that is counted as TASK_BOOST_BPS × hours / 24 on day D's session: the same LONG
 * as the boost running for those hours of the session. It joins the day's other boosts within the
 * reward rules' boost cap, so it never raises the day's budget or the most one session can earn.
 */
import { createHash } from "node:crypto";
import type { Config } from "./config.ts";
import type { Queryable } from "./db/index.ts";

export type TaskKind = "follow" | "repost" | "like" | "reply" | "share" | "tg_group" | "tg_channel";
export interface Task {
  id: string;
  kind: TaskKind;
  postId?: string;
  /** The Telegram group or channel a join task opens. */
  url?: string;
}

/**
 * The tasks on `day`: the follow (when it can be checked), a repost, a like and a comment on each
 * listed post, the day's invite post, and joining LONGYU's Telegram group and channel (once each).
 * `withReply` false leaves the comments out, for apps that do not show them (Android 1.0.7 and
 * earlier); `withTelegram` false leaves the Telegram tasks out, for apps that do not know them.
 */
export function tasksOn(config: Config, day: bigint, canCheckFollow: boolean, withReply = true, withTelegram = false): Task[] {
  if (!config.SOCIAL_TASKS) return [];
  const posts = config.X_TASK_POSTS ? config.X_TASK_POSTS.split(",") : [];
  return [
    ...(canCheckFollow ? [{ id: "follow", kind: "follow" as const }] : []),
    ...posts.flatMap((postId) => [
      { id: `repost-${postId}`, kind: "repost" as const, postId },
      { id: `like-${postId}`, kind: "like" as const, postId },
      ...(withReply ? [{ id: `reply-${postId}`, kind: "reply" as const, postId }] : []),
    ]),
    { id: `share-${day}`, kind: "share" },
    ...(withTelegram && config.TELEGRAM_GROUP_URL ? [{ id: "tg-group", kind: "tg_group" as const, url: config.TELEGRAM_GROUP_URL }] : []),
    ...(withTelegram && config.TELEGRAM_CHANNEL_URL ? [{ id: "tg-channel", kind: "tg_channel" as const, url: config.TELEGRAM_CHANNEL_URL }] : []),
  ];
}

/**
 * The words of the invite post when X_SHARE_TEXTS is not set. Each person gets one a day.
 * {x} is the account's handle and {link} the invite; the person can still change the text on X.
 */
export const SHARE_TEXTS: readonly string[] = [
  "I'm mining LONG on {x}, the Layer 2 you can mine.\n\nJoin with my invite: {link}",
  "Mining LONG on {x} from my phone. Join with my invite: {link}",
  "{x} is a Layer 2 on BNB Chain you can mine. My invite: {link}",
];

/** The invite post for `userId` on `day` from `texts`: the same all day, and usually another one the next. */
export function shareText(texts: readonly string[], userId: string, day: bigint, handle: string, link: string): string {
  const pick = createHash("sha256").update(`${userId}:${day}`).digest().readUInt32BE(0) % texts.length;
  return texts[pick]!.replace("{x}", handle).replace("{link}", link);
}

/** What `done` tasks finished on one mining day add to it, in bps. */
export const taskBonusBps = (config: Config, done: number): number =>
  Math.floor((done * config.TASK_BOOST_BPS * config.TASK_BOOST_HOURS) / 24);

/** How many tasks the user finished on `day`. Settlement counts the same rows (jobs/settlement.ts). */
export async function tasksDoneOn(q: Queryable, userId: string, day: bigint): Promise<number> {
  const r = (await q.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM social_tasks WHERE user_id = $1 AND day = $2 AND done_at IS NOT NULL",
    [userId, day],
  )).rows[0];
  return r?.n ?? 0;
}
