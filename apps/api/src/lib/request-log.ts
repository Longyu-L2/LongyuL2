/**
 * Request logging at mainnet traffic. Fastify's own two lines per request (thousands a minute) made
 * Railway drop lines, errors among them. Instead (with the app's request logging turned off):
 * - a request gets a line of its own only when it is worth reading: a server error, a slow answer,
 *   or a refusal other than the routine ones, at most LINES_PER_MINUTE a minute;
 * - every request is counted in one summary line a minute, by status.
 * Errors the error handler logs, and the modules' own lines, are not affected.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";

/** Answered thousands of times a day in normal use (expired tokens, sessions not due, rate limits, probes). */
export const ROUTINE_STATUSES = new Set([401, 404, 409, 429]);
export const SLOW_MS = 3000;
export const LINES_PER_MINUTE = 60;

const reasons = new WeakMap<FastifyRequest, string>();

/** The error code a request was refused with (from the error handler), shown on its line. */
export function noteRefusal(req: FastifyRequest, code: string): void {
  reasons.set(req, code);
}

export function registerRequestLog(app: FastifyInstance, now: () => number = Date.now): { flush(): void } {
  let byStatus = new Map<number, number>();
  let total = 0;
  let lines = 0;
  let unlogged = 0;
  let slowest = 0;
  let since = now();

  const flush = () => {
    if (total > 0) {
      app.log.info(
        {
          requests: total,
          byStatus: Object.fromEntries([...byStatus].sort((a, b) => a[0] - b[0])),
          slowestMs: Math.round(slowest),
          ...(unlogged ? { notLogged: unlogged } : {}),
        },
        "requests in the last minute",
      );
    }
    byStatus = new Map();
    total = lines = unlogged = slowest = 0;
    since = now();
  };

  app.addHook("onResponse", async (req, reply) => {
    if (now() - since >= 60_000) flush();
    const status = reply.statusCode;
    const ms = reply.elapsedTime;
    total++;
    byStatus.set(status, (byStatus.get(status) ?? 0) + 1);
    if (ms > slowest) slowest = ms;
    const worth = status >= 500 || ms >= SLOW_MS || (status >= 400 && !ROUTINE_STATUSES.has(status));
    if (!worth) return;
    if (lines >= LINES_PER_MINUTE) {
      unlogged++;
      return;
    }
    lines++;
    const level = status >= 500 ? "error" : ms >= SLOW_MS ? "warn" : "info";
    const error = reasons.get(req);
    req.log[level]({ req, res: { statusCode: status }, responseTime: Math.round(ms), ...(error ? { error } : {}) }, status >= 400 ? "request refused" : "slow request");
  });

  const timer = setInterval(flush, 60_000);
  timer.unref();
  app.addHook("onClose", async () => {
    clearInterval(timer);
    flush();
  });
  return { flush };
}
