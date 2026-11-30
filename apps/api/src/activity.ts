/**
 * The activity list: an account's own events from several tables, newest first, a page at a time.
 * Each table is read newest first, at most a page of it; pageOf merges them and decides where the
 * page ends, so that the next page carries on without a gap.
 */

/** Events on one page, at most. */
export const ACTIVITY_PAGE = 30;

export type ActivityEvent =
  /** A mining session started, credited to mining day `day`. */
  | { type: "session"; at: bigint; day: bigint }
  /** Mining day `day` was settled, and its session earned `amount`. */
  | { type: "reward"; at: bigint; day: bigint; amount: bigint }
  /** A claim asked for at `at`. `amount` is what it pays, when that is known. */
  | { type: "claim"; at: bigint; status: string; amount: bigint | null; txHash: string | null }
  /** A social task done. */
  | { type: "task"; at: bigint; task: string; kind: string }
  /** An account joined with this one's invite code. */
  | { type: "invite"; at: bigint; handle: string }
  /** The rewards wallet was linked, or changed to `address`. */
  | { type: "wallet"; at: bigint; address: string; change: "linked" | "changed" };

const ORDER: Record<ActivityEvent["type"], number> = { reward: 0, claim: 1, session: 2, task: 3, invite: 4, wallet: 5 };

const newestFirst = (a: ActivityEvent, b: ActivityEvent): number =>
  a.at !== b.at ? (a.at > b.at ? -1 : 1) : ORDER[a.type] - ORDER[b.type];

/**
 * One page from the sources' rows: each list newest first, at most `limit` long, and older than the
 * page's cursor. A list that is `limit` long may have more rows below its last one, so the page
 * stops above that time. A page also ends between two seconds, never inside one, so that `next`
 * (the next page's cursor: events before it) misses nothing. `next` is null when nothing is left.
 */
export function pageOf(sources: ActivityEvent[][], limit = ACTIVITY_PAGE): { events: ActivityEvent[]; next: bigint | null } {
  const all = sources.flat().sort(newestFirst);
  const full = sources.filter((s) => s.length >= limit).map((s) => s[s.length - 1]!.at);
  const horizon = full.length ? full.reduce((a, b) => (a > b ? a : b)) : null;
  const complete = horizon === null ? all : all.filter((e) => e.at > horizon);
  if (complete.length > limit) {
    const cut = complete[limit]!.at;
    const events = complete.filter((e) => e.at > cut);
    if (events.length) return { events, next: cut + 1n };
  } else if (complete.length > 0 || horizon === null) {
    return { events: complete, next: horizon === null ? null : horizon + 1n };
  }
  // More than a page of events in one second, which no person makes: that second's first page,
  // and the next page from the second before it.
  const top = all[0]!.at;
  return { events: all.filter((e) => e.at === top).slice(0, limit), next: top };
}
