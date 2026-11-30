/**
 * Session reminders: when a phone sets its reminder, and the key a browser subscribes with. No
 * native imports, so the unit tests run it. reminders.ts (a phone) and reminders.web.ts (a browser)
 * do the rest.
 */
import type { StringKey } from "./i18n";

/** What a reminder says, and the name of the phone's notification channel it is shown in. */
export interface ReminderText {
  title: string;
  body: string;
  channel: string;
}

export const reminderText = (t: (key: StringKey) => string): ReminderText => ({
  title: t("reminderTitle"),
  body: t("reminderBody"),
  channel: t("notifications"),
});

/** A reminder comes this long after the session's end, so that by then the server has ended it too. */
export const REMINDER_DELAY_MS = 30_000;

/**
 * When the reminder for a session ending at `endsAt` (the server's seconds) is due on the device's
 * clock, with the server's clock `offsetMs` ahead of it. Null when that time has passed.
 */
export function reminderTime(endsAt: string, offsetMs: number, deviceNowMs: number): Date | null {
  if (!/^\d{1,12}$/.test(endsAt) || !Number.isFinite(offsetMs)) return null;
  const at = Number(endsAt) * 1000 - offsetMs + REMINDER_DELAY_MS;
  return at > deviceNowMs ? new Date(at) : null;
}

/** The API's public key (base64url) as the bytes PushManager.subscribe takes. */
export function vapidKeyBytes(key: string): Uint8Array<ArrayBuffer> {
  const text = atob(key.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(key.length / 4) * 4, "="));
  const bytes = new Uint8Array(new ArrayBuffer(text.length));
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

/** Whether a browser's subscription was made with `key`: one made with an earlier key is refused by its push service. */
export function sameKey(held: ArrayBuffer | null | undefined, key: string): boolean {
  if (!held) return false;
  const a = new Uint8Array(held);
  const b = vapidKeyBytes(key);
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
