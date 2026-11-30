/**
 * The activity list as the app shows it: what each event says, and when it was. No React Native
 * imports, so the unit tests run it.
 */
import type { IconName } from "../components/Icon";
import type { StringKey } from "./i18n";
import type { Claim } from "./rewards";

/** One event from GET /v1/activity. Times are the server's seconds, amounts wei. */
export type ActivityEvent =
  | { type: "session"; at: string; day: string }
  | { type: "reward"; at: string; day: string; amount: string }
  | { type: "claim"; at: string; status: Claim["status"]; amount: string | null; txHash: string | null }
  | { type: "task"; at: string; task: string; kind: string }
  | { type: "invite"; at: string; handle: string }
  | { type: "wallet"; at: string; address: string; change: "linked" | "changed" };

export interface ActivityPage {
  events: ActivityEvent[];
  /** The next page's cursor (events before it), or null at the end. */
  next: string | null;
}

/** What one line of the list shows. */
export interface ActivityLine {
  key: string;
  /** When it happened, in the server's seconds. */
  at: string;
  icon: IconName;
  title: StringKey;
  /** Values for the title's placeholders. */
  vars: Record<string, string>;
  /** Under the title, before the time: the mining day, or the wallet's address. */
  day: string | null;
  address: string | null;
  /** In wei, with "+" for what mining added. */
  amount: { wei: string; plus: boolean } | null;
  /** The claim's transaction, for the explorer. */
  tx: string | null;
  failed: boolean;
}

const CLAIM: Record<Claim["status"], StringKey> = {
  queued: "claimStatusQueued", sent: "claimStatusSent", confirmed: "claimStatusConfirmed", skipped: "claimStatusSkipped", failed: "claimStatusFailed",
};
const TASK: Record<string, { title: StringKey; icon: IconName }> = {
  follow: { title: "eventFollow", icon: "user" },
  repost: { title: "eventRepost", icon: "share" },
  like: { title: "eventLike", icon: "sparkle" },
  reply: { title: "eventReply", icon: "reply" },
  share: { title: "eventShare", icon: "message" },
};
const TX = /^0x[0-9a-fA-F]{64}$/;

export const activityKey = (e: ActivityEvent): string => {
  switch (e.type) {
    case "session":
    case "reward":
      return `${e.type}:${e.day}`;
    case "claim":
      return `claim:${e.at}:${e.status}`;
    case "task":
      return `task:${e.task}`;
    case "invite":
      return `invite:${e.at}:${e.handle}`;
    case "wallet":
      return `wallet:${e.at}:${e.address}`;
  }
};

/** The line for an event, or null for a kind this app does not know (a newer API). */
export function activityLine(e: ActivityEvent): ActivityLine | null {
  const base = { key: activityKey(e), at: e.at, vars: {}, day: null, address: null, amount: null, tx: null, failed: false };
  switch (e.type) {
    case "session":
      return { ...base, icon: "pearl", title: "eventSession", day: e.day };
    case "reward":
      return { ...base, icon: "gem", title: "eventReward", day: e.day, amount: { wei: e.amount, plus: true } };
    case "claim":
      if (!CLAIM[e.status]) return null;
      return {
        ...base, icon: "wallet", title: CLAIM[e.status],
        amount: e.amount ? { wei: e.amount, plus: false } : null,
        tx: e.txHash && TX.test(e.txHash) ? e.txHash : null,
        failed: e.status === "failed",
      };
    case "task": {
      const task = TASK[e.kind];
      return { ...base, icon: task?.icon ?? "check", title: task?.title ?? "eventTask" };
    }
    case "invite":
      return { ...base, icon: "users", title: "eventInvite", vars: { name: e.handle } };
    case "wallet":
      return { ...base, icon: "link", title: e.change === "changed" ? "eventWalletChanged" : "eventWalletLinked", address: e.address };
    default:
      return null;
  }
}

/** "today", "yesterday", or null for an earlier day, on the device's calendar. */
export function dayOf(atSeconds: number, nowMs: number): "today" | "yesterday" | null {
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  // Rounded: a day with a clock change is an hour longer or shorter.
  const days = Math.round((midnight(new Date(nowMs)) - midnight(new Date(atSeconds * 1000))) / 86_400_000);
  return days === 0 ? "today" : days === 1 ? "yesterday" : null;
}

/** A further page after the events already shown, without any shown twice. */
export function appendPage(shown: ActivityEvent[], page: ActivityEvent[]): ActivityEvent[] {
  const seen = new Set(shown.map(activityKey));
  return [...shown, ...page.filter((e) => !seen.has(activityKey(e)))];
}
