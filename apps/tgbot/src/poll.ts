/**
 * Long polling: asks Telegram for updates, hands each to the bot in order, and moves the offset past it
 * first, so an update that fails is logged once and never handed out again.
 */
import { ALLOWED_UPDATES, describeError, TelegramError, type Telegram, type Update } from "./telegram.ts";

export interface PollOptions {
  api: Pick<Telegram, "getUpdates">;
  handle: (update: Update) => Promise<void>;
  signal: AbortSignal;
  log?: (entry: Record<string, unknown>) => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Seconds Telegram holds a request open while there is nothing new. */
  timeoutSeconds?: number;
  /** Called after each answer from Telegram, for the health check. */
  onPoll?: () => void;
}

/** Resolves after ms, or at once when the signal aborts. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

export async function poll(options: PollOptions): Promise<void> {
  const { api, handle, signal } = options;
  const log = options.log ?? ((entry) => console.log(JSON.stringify(entry)));
  const wait = options.sleep ?? sleep;
  const timeout = options.timeoutSeconds ?? 50;
  let offset = 0;
  let backoff = 1000;

  while (!signal.aborted) {
    let updates: Update[];
    try {
      updates = await api.getUpdates({ offset: offset || undefined, timeout, allowed_updates: ALLOWED_UPDATES }, signal);
      backoff = 1000;
      options.onPoll?.();
    } catch (e) {
      if (signal.aborted) break;
      if (e instanceof TelegramError && e.code === 429) {
        const seconds = e.retryAfter ?? 5;
        log({ event: "poll_rate_limited", seconds });
        await wait(seconds * 1000, signal);
      } else if (e instanceof TelegramError && e.code === 409) {
        // Another copy is polling (for a moment during a redeploy) or a webhook is set.
        log({ event: "poll_conflict" });
        await wait(5000, signal);
      } else {
        log({ event: "poll_failed", ...describeError(e), retryInMs: backoff });
        await wait(backoff, signal);
        backoff = Math.min(backoff * 2, 30_000);
      }
      continue;
    }
    for (const update of updates) {
      offset = Math.max(offset, update.update_id + 1);
      try {
        await handle(update);
      } catch (e) {
        log({ event: "update_failed", update: update.update_id, ...describeError(e) });
      }
    }
  }

  // Tells Telegram what was handled, so the next start does not handle it again.
  if (offset) {
    try {
      await api.getUpdates({ offset, timeout: 0, limit: 1, allowed_updates: ALLOWED_UPDATES });
    } catch (e) {
      log({ event: "poll_confirm_failed", ...describeError(e) });
    }
  }
}
