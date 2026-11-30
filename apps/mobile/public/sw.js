/*
 * LONGYU MINE's service worker, for session reminders only. It shows the reminder the API sends
 * through Web Push when a session ends, and brings up the miner when the reminder is tapped. It
 * handles no requests, so the site loads exactly as it would without it.
 */

/** The reminder's words, as src/lib/i18n.ts has them (reminderTitle, reminderBody); site/sw.test.ts checks they match. */
const TEXT = {
  en: { title: "Mining session ended", body: "Tap to start your next session." },
  "zh-Hans": { title: "本次挖矿已结束", body: "轻点开始下一次挖矿。" },
  "zh-Hant": { title: "本次挖礦已結束", body: "輕點開始下一次挖礦。" },
};

/** The browser's language, by the app's rules (pickLanguage in src/lib/i18n.ts). */
function language(tags) {
  for (const tag of tags) {
    const t = String(tag).toLowerCase();
    if (t.startsWith("zh")) return t.includes("hant") || t.endsWith("-tw") || t.endsWith("-hk") || t.endsWith("-mo") ? "zh-Hant" : "zh-Hans";
    if (t.startsWith("en")) return "en";
  }
  return "en";
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = (event.data && event.data.json()) || {};
  } catch {
    data = {};
  }
  const nav = self.navigator || {};
  const text = data.kind === "session-ended"
    ? TEXT[language(nav.languages || [nav.language || ""])]
    : { title: String(data.title || "LONGYU MINE").slice(0, 100), body: String(data.body || "").slice(0, 200) };
  event.waitUntil(self.registration.showNotification(text.title, {
    body: text.body,
    icon: "/apple-touch-icon.png",
    // A newer reminder takes the place of an older one still showing.
    tag: "session-ended",
    data: { kind: "session-ended" },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const page = pages.find((p) => new URL(p.url).origin === self.location.origin);
    if (!page) {
      await self.clients.openWindow("/mine");
      return;
    }
    // The page goes to the Mine screen itself (onReminderOpened in src/lib/reminders.web.ts).
    page.postMessage({ kind: "session-ended" });
    await page.focus().catch(() => undefined);
  })());
});
