/**
 * Session reminders in a browser. The API sends one through Web Push when the session ends, and the
 * site's service worker (public/sw.js) shows it; this file subscribes the browser and tells the API.
 * Browsers without Web Push (iPhone Safari outside a Home Screen app, some in-app browsers) are
 * offered nothing, and so is every browser while the API has web push off.
 */
import { api, ApiError } from "./core";
import { sameKey, vapidKeyBytes, type ReminderText } from "./session-reminder";

const WORKER = "/sw.js";
/** What the service worker posts to an open page when a reminder is tapped. */
const OPENED = "session-ended";

const supported = (): boolean =>
  typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

let key: Promise<string | null> | null = null;

/** The API's public key, asked for once a visit: null while web push is off. A failed try is tried again next time. */
function publicKey(): Promise<string | null> {
  key ??= api<{ publicKey?: unknown }>("GET", "/v1/push/web/key").then(
    (r) => (typeof r.publicKey === "string" ? r.publicKey : null),
    (e: unknown) => {
      if (!(e instanceof ApiError && e.status === 404)) key = null;
      return null;
    },
  );
  return key;
}

async function subscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration("/");
  return (await registration?.pushManager.getSubscription()) ?? null;
}

const tell = (s: PushSubscription) => {
  const { endpoint, keys } = s.toJSON();
  return api("POST", "/v1/push/web/subscribe", { endpoint, keys });
};

// Whether this visit has told the API of the browser's subscription.
let told = false;

export async function remindersAvailable(): Promise<boolean> {
  return supported() && (await publicKey()) !== null;
}

export async function remindersEnabled(): Promise<boolean> {
  if (!supported() || Notification.permission !== "granted") return false;
  const [held, current] = await Promise.all([subscription().catch(() => null), publicKey()]);
  if (!held || !current || !sameKey(held.options.applicationServerKey, current)) return false;
  // The API may not have it any more (another account subscribed here since, or the browser was
  // dropped after a failed send): it is told again once a visit.
  if (!told) {
    told = true;
    void tell(held).catch(() => {
      told = false;
    });
  }
  return true;
}

export async function enableReminders(_text: ReminderText, _endsAt: string | null, _offsetMs: number): Promise<"on" | "denied"> {
  const current = await publicKey();
  if (!current) throw new ApiError(404, "web_push_off");
  // Asked for first, while it still follows the person's tap: some browsers refuse it later.
  if ((await Notification.requestPermission()) !== "granted") return "denied";
  await navigator.serviceWorker.register(WORKER, { scope: "/" });
  const registration = await navigator.serviceWorker.ready;
  let held = await registration.pushManager.getSubscription();
  if (held && !sameKey(held.options.applicationServerKey, current)) {
    await held.unsubscribe().catch(() => false);
    held = null;
  }
  held ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: vapidKeyBytes(current) });
  await tell(held);
  told = true;
  return "on";
}

export async function disableReminders(): Promise<void> {
  if (!supported()) return;
  const held = await subscription().catch(() => null);
  if (!held) return;
  await api("POST", "/v1/push/web/unsubscribe", { endpoint: held.endpoint }).catch(() => undefined);
  await held.unsubscribe().catch(() => false);
  told = false;
}

/** The API reminds a browser when its session ends: nothing is set here. */
export async function remindAt(_text: ReminderText, _endsAt: string, _offsetMs: number): Promise<void> {}

/** Calls `open` when the person taps a reminder while the miner is open in this browser. */
export function onReminderOpened(open: () => void): () => void {
  if (!supported()) return () => undefined;
  const heard = (e: MessageEvent) => {
    if ((e.data as { kind?: unknown } | null)?.kind === OPENED) open();
  };
  navigator.serviceWorker.addEventListener("message", heard);
  return () => navigator.serviceWorker.removeEventListener("message", heard);
}

/** Screens are type-checked against reminders.ts; this fails the type check when the two stop matching. */
export type MatchesNative = typeof import("./reminders.web") extends typeof import("./reminders") ? true : never;
const matchesNative: MatchesNative = true;
void matchesNative;
