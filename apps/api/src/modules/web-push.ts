/**
 * Session reminders in a browser (Web Push). The page reads the API's public key, subscribes through
 * the browser and sends the subscription here; when the account's session ends, the reminder job
 * sends to it (jobs/chain-jobs.ts). Off while the WEB_PUSH_ settings are not there.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate, type Deps } from "../context.ts";
import { notFound } from "../lib/util.ts";

/** Browsers kept per account; subscribing another drops the oldest. */
export const MAX_WEB_PUSH = 5;

/**
 * The push services of the browsers that have one: Google's (Chrome and the browsers built on it),
 * Mozilla's (Firefox), Microsoft's (Edge) and Apple's (Safari). The reminder job sends to the
 * address a browser gave, so it must be one of these: any other could make the API call an address
 * of someone's choosing.
 */
const PUSH_SERVICES = ["fcm.googleapis.com", "push.services.mozilla.com", "notify.windows.com", "push.apple.com"];

export function isPushEndpoint(value: string): boolean {
  if (value.length > 1024) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  return PUSH_SERVICES.some((s) => host === s || host.endsWith(`.${s}`));
}

/** A key from PushSubscription.toJSON(): base64url of `bytes` bytes, padding allowed. */
const key = (bytes: number, first?: number) =>
  z.string().max(200).transform((v) => v.replace(/=+$/, "")).refine((v) => {
    if (!/^[A-Za-z0-9_-]+$/.test(v)) return false;
    const raw = Buffer.from(v, "base64url");
    return raw.length === bytes && (first === undefined || raw[0] === first);
  }, `${bytes} bytes, base64url`);

const Subscription = z.object({
  endpoint: z.string().max(1024).refine(isPushEndpoint, "a push service's https address"),
  // The browser's P-256 public key (uncompressed) and its 16-byte secret.
  keys: z.object({ p256dh: key(65, 4), auth: key(16) }),
});

export function registerWebPush(app: FastifyInstance, deps: Deps): void {
  const on = () => Boolean(deps.config.WEB_PUSH_PUBLIC_KEY && deps.webPush);

  app.get("/v1/push/web/key", async () => {
    if (!on()) throw notFound("web_push_off");
    return { publicKey: deps.config.WEB_PUSH_PUBLIC_KEY };
  });

  app.post("/v1/push/web/subscribe", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const auth = await authenticate(deps, req);
    if (!on()) throw notFound("web_push_off");
    const { endpoint, keys } = Subscription.parse(req.body);
    await deps.db.tx(async (q) => {
      // One subscription at a time per user, so the count below is exact.
      await q.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [auth.userId]);
      // A browser reminds the account signed in on it last: subscribing again moves it here.
      await q.query(
        `INSERT INTO web_push_subscriptions (endpoint, user_id, p256dh, auth, created_at) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, created_at = EXCLUDED.created_at`,
        [endpoint, auth.userId, keys.p256dh, keys.auth, deps.clock.now()],
      );
      await q.query(
        `DELETE FROM web_push_subscriptions WHERE user_id = $1 AND endpoint NOT IN
           (SELECT endpoint FROM web_push_subscriptions WHERE user_id = $1 ORDER BY created_at DESC, endpoint DESC LIMIT $2)`,
        [auth.userId, MAX_WEB_PUSH],
      );
    });
    return { ok: true };
  });

  // Works while the feature is off too, so a browser can always take itself off.
  app.post("/v1/push/web/unsubscribe", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const auth = await authenticate(deps, req);
    const { endpoint } = z.object({ endpoint: z.string().min(1).max(1024) }).parse(req.body);
    await deps.db.query("DELETE FROM web_push_subscriptions WHERE endpoint = $1 AND user_id = $2", [endpoint, auth.userId]);
    return { ok: true };
  });
}
