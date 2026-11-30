/** Invite codes, the link that carries one, and how an invited account shows. No platform APIs here, so it runs under Node tests. */

/** A typed or linked invite code as the API takes it: trimmed and upper case, or "" when it cannot be one. */
export function cleanInviteCode(raw: string | null | undefined): string {
  const code = (raw ?? "").trim().toUpperCase();
  return /^[A-Z0-9]{4,16}$/.test(code) ? code : "";
}

/** The invite code in a page address's query string ("?invite=CODE"), or "". */
export function inviteCodeFrom(search: string): string {
  return cleanInviteCode(new URLSearchParams(search).get("invite"));
}

/** The link that opens the web miner with `code` filled in for whoever signs up. */
export function inviteLink(origin: string, code: string): string {
  return `${origin}/?invite=${encodeURIComponent(code)}`;
}

/** An account that joined with this one's invite, as GET /v1/invites lists it. */
export interface InvitedAccount {
  handle: string;
  avatarUrl: string | null;
  /** When it joined, in seconds. */
  joinedAt: string;
  lastMinedDay: string | null;
  /** The date of the last mining day it mined, as "2026-11-23" (mining days are UTC days). */
  lastMinedDate: string | null;
  minedToday: boolean;
}

/** What an invited account's mining reads as: today, the day it last mined, or not yet. */
export function inviteMining(i: Pick<InvitedAccount, "minedToday" | "lastMinedDate">): { key: "minedToday" } | { key: "lastMined"; date: Date } | { key: "notMiningYet" } {
  if (i.minedToday) return { key: "minedToday" };
  // Noon UTC is still that date wherever the person is, eleven hours either way.
  if (i.lastMinedDate && /^\d{4}-\d{2}-\d{2}$/.test(i.lastMinedDate)) return { key: "lastMined", date: new Date(`${i.lastMinedDate}T12:00:00Z`) };
  return { key: "notMiningYet" };
}
