/**
 * The site's service worker (public/sw.js), run in a sandbox with stand-ins for the browser: it shows
 * the reminder in the browser's language, and a tap brings up the miner.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { LANGUAGES } from "../src/lib/i18n.ts";

const ORIGIN = "https://mine.longyu.network";
const code = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");

type Listener = (event: Record<string, unknown>) => void;

/** The worker as a browser would run it, with `languages` as the browser's and `pages` as its open windows. */
function worker(languages: string[], pages: { url: string; messages: unknown[]; focused: boolean }[] = []) {
  const listeners = new Map<string, Listener>();
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const opened: string[] = [];
  const self = {
    navigator: { languages, language: languages[0] },
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener: (type: string, fn: Listener) => listeners.set(type, fn),
    skipWaiting: () => Promise.resolve(),
    registration: { showNotification: async (title: string, options: Record<string, unknown>) => void shown.push({ title, options }) },
    clients: {
      claim: () => Promise.resolve(),
      matchAll: async () => pages.map((p) => ({
        url: p.url,
        postMessage: (m: unknown) => p.messages.push(m),
        focus: async () => {
          p.focused = true;
        },
      })),
      openWindow: async (url: string) => void opened.push(url),
    },
  };
  runInNewContext(code, { self, URL });
  /** Fires an event and waits for what it handed to waitUntil. */
  const fire = async (type: string, event: Record<string, unknown>) => {
    let wait: Promise<unknown> = Promise.resolve();
    listeners.get(type)!({ ...event, waitUntil: (p: Promise<unknown>) => (wait = p) });
    await wait;
  };
  const push = (payload: string | null) =>
    fire("push", { data: payload === null ? null : { json: () => JSON.parse(payload) } });
  const tap = () => fire("notificationclick", { notification: { close: () => undefined } });
  return { listeners, shown, opened, push, tap };
}

const REMINDER = JSON.stringify({ kind: "session-ended", title: "Mining session ended", body: "Tap to start your next session." });

test("the reminder is shown in the browser's language, in the app's own words", async () => {
  for (const [tags, lang] of [[["zh-CN"], "zh-Hans"], [["zh-TW", "en"], "zh-Hant"], [["zh-Hant-HK"], "zh-Hant"], [["en-GB"], "en"], [["fr-FR"], "en"], [[], "en"]] as const) {
    const w = worker([...tags]);
    await w.push(REMINDER);
    const table = LANGUAGES[lang];
    assert.deepEqual(w.shown.map((s) => [s.title, s.options.body]), [[table.reminderTitle, table.reminderBody]], tags.join(","));
    assert.deepEqual([w.shown[0]!.options.tag, w.shown[0]!.options.icon], ["session-ended", "/apple-touch-icon.png"]);
  }
});

test("a push of another kind, or one that cannot be read, still shows a notice", async () => {
  const w = worker(["en"]);
  await w.push(JSON.stringify({ title: "LONGYU", body: "Hello" }));
  await w.push(null);
  assert.deepEqual(w.shown.map((s) => [s.title, s.options.body]), [["LONGYU", "Hello"], ["LONGYU MINE", ""]]);
  const broken = worker(["en"]);
  let wait: Promise<unknown> = Promise.resolve();
  broken.listeners.get("push")!({ data: { json: () => JSON.parse("{") }, waitUntil: (p: Promise<unknown>) => (wait = p) });
  await wait;
  assert.deepEqual(broken.shown.map((s) => s.title), ["LONGYU MINE"]);
});

test("a tap brings up an open miner, or opens one on the Mine screen", async () => {
  const pages = [
    { url: "https://example.org/", messages: [] as unknown[], focused: false },
    { url: `${ORIGIN}/profile`, messages: [] as unknown[], focused: false },
  ];
  const open = worker(["en"], pages);
  await open.tap();
  // The message is made inside the sandbox: compared as JSON, it has the sandbox's own Object.
  assert.equal(JSON.stringify(pages.map((p) => [p.messages, p.focused])), JSON.stringify([[[], false], [[{ kind: "session-ended" }], true]]));
  assert.deepEqual(open.opened, []);

  const none = worker(["en"]);
  await none.tap();
  assert.deepEqual(none.opened, ["/mine"]);
});

test("the worker handles no requests", () => {
  const w = worker(["en"]);
  assert.deepEqual([...w.listeners.keys()].sort(), ["activate", "install", "notificationclick", "push"]);
});
