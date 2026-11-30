import { createServer } from "node:http";
import { ZodError } from "zod";
import { createBot } from "./bot.ts";
import { loadConfig, type Config } from "./config.ts";
import { poll } from "./poll.ts";
import { createTelegram, describeError, TelegramError, type User } from "./telegram.ts";
import { MENU } from "./texts.ts";

const log = (entry: Record<string, unknown>) => console.log(JSON.stringify(entry));
/** Last resort: a stray rejection is logged, never the end of the bot. */
process.on("unhandledRejection", (e) => log({ event: "unhandled_rejection", ...describeError(e) }));

let config: Config;
try {
  config = loadConfig();
} catch (e) {
  // Which setting and why, never its value.
  log({ event: "config_invalid", issues: e instanceof ZodError ? e.issues.map((i) => ({ setting: i.path.join("."), problem: i.message })) : [describeError(e)] });
  process.exit(1);
}

const api = createTelegram({ token: config.TELEGRAM_BOT_TOKEN });
let me: User;
try {
  me = await api.getMe();
} catch (e) {
  log({ event: e instanceof TelegramError && e.code === 401 ? "token_rejected" : "telegram_unreachable", ...describeError(e) });
  process.exit(1);
}

// Polling and a webhook cannot both be on.
try {
  if ((await api.getWebhookInfo()).url) {
    await api.deleteWebhook();
    log({ event: "webhook_removed" });
  }
} catch (e) {
  log({ event: "call_failed", what: "webhook", ...describeError(e) });
}
// One menu, in English, for everyone: an earlier version also set a Chinese one, which is removed.
try {
  await api.setMyCommands(MENU);
  await api.deleteMyCommands("zh");
} catch (e) {
  log({ event: "call_failed", what: "menu", ...describeError(e) });
}

const bot = createBot({ api, config, me, log });
const controller = new AbortController();
let lastPoll = Date.now();
let stopping = false;

const server = createServer((req, res) => {
  const path = (req.url ?? "").split("?")[0];
  if (req.method === "GET" && path === "/health") {
    // Unhealthy once Telegram has not answered a poll for 5 minutes (a poll is answered at least every 50 s).
    const seconds = Math.round((Date.now() - lastPoll) / 1000);
    const ok = seconds < 300;
    res.writeHead(ok ? 200 : 503, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok, lastPollSeconds: seconds, pendingChecks: bot.pendingChecks() }));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not_found" }));
});
server.requestTimeout = 15_000;
server.headersTimeout = 10_000;
server.listen(config.PORT, config.HOST, () => {
  // The bot's public name and the groups it looks after; the token is never logged.
  log({ event: "listening", port: config.PORT, bot: me.username, chats: config.CHAT_IDS.length ? config.CHAT_IDS : "any" });
});

const polling = poll({ api, handle: bot.handleUpdate, signal: controller.signal, log, onPoll: () => (lastPoll = Date.now()) });
void polling.then(() => {
  if (stopping) return;
  log({ event: "poll_stopped" });
  process.exit(1);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    log({ event: "stopping", signal });
    controller.abort();
    const deadline = new Promise((resolve) => setTimeout(resolve, 8000).unref());
    void Promise.race([Promise.allSettled([polling, bot.stop()]), deadline]).finally(() => {
      server.closeAllConnections();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1000).unref();
    });
  });
}
