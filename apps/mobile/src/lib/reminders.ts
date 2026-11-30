/**
 * Session reminders on a phone: a notification the phone shows by itself when the running session
 * ends, scheduled on the device when the session starts. Nothing goes through a push service, so it
 * works where Google's cannot be reached, as in mainland China. The browser's version, which the API
 * sends through Web Push, is reminders.web.ts.
 */
import { Platform } from "react-native";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import { recall, remember } from "./core";
import { reminderTime, type ReminderText } from "./session-reminder";

const CHANNEL = "sessions";
/** The one reminder there is at a time; setting it again replaces it. */
const ID = "session-ended";
/** Kept on the phone: the person turned reminders on. */
const ON = "reminders";

/** The session end the reminder is set for, so that each answer showing the same session does not set it again. */
let setFor: string | null = null;

/** Whether this device can show reminders: a phone, not an emulator. */
export async function remindersAvailable(): Promise<boolean> {
  return Platform.OS !== "web" && Device.isDevice;
}

/** On: the person turned them on here, and notifications are still allowed. */
export async function remindersEnabled(): Promise<boolean> {
  if ((await recall(ON)) !== "1") return false;
  return Notifications.getPermissionsAsync().then((p) => p.granted, () => false);
}

/**
 * Asks for permission to notify and turns reminders on, with one for the running session if there
 * is one. "denied" when the person or the system says no.
 */
export async function enableReminders(text: ReminderText, endsAt: string | null, offsetMs: number): Promise<"on" | "denied"> {
  // Android 13 and later show the permission prompt only once the app has a channel.
  if (Platform.OS === "android") {
    await Notifications.setNotificationChannelAsync(CHANNEL, { name: text.channel, importance: Notifications.AndroidImportance.DEFAULT });
  }
  const permission = await Notifications.requestPermissionsAsync();
  if (!permission.granted) return "denied";
  await remember(ON, "1");
  setFor = null;
  if (endsAt) await remindAt(text, endsAt, offsetMs);
  return "on";
}

export async function disableReminders(): Promise<void> {
  await remember(ON, null);
  setFor = null;
  await Notifications.cancelScheduledNotificationAsync(ID).catch(() => undefined);
}

/** Sets the reminder for a session that ends at `endsAt` (the server's seconds), in place of any earlier one. */
export async function remindAt(text: ReminderText, endsAt: string, offsetMs: number): Promise<void> {
  if (setFor === endsAt || !(await remindersEnabled())) return;
  setFor = endsAt;
  await Notifications.cancelScheduledNotificationAsync(ID).catch(() => undefined);
  const at = reminderTime(endsAt, offsetMs, Date.now());
  if (!at) return;
  await Notifications.scheduleNotificationAsync({
    identifier: ID,
    content: { title: text.title, body: text.body, data: { kind: ID } },
    trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: at, channelId: CHANNEL },
  });
}

/** Calls `open` when the person taps a reminder. Returns what stops listening. */
export function onReminderOpened(open: () => void): () => void {
  const sub = Notifications.addNotificationResponseReceivedListener((r) => {
    if (r.notification.request.content.data?.kind === ID) open();
  });
  return () => sub.remove();
}
