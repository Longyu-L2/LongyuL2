import { timingSafeEqual } from "node:crypto";
import Fastify, { LogController, type FastifyInstance, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { ZodError } from "zod";
import { clientIp, type Deps } from "./context.ts";
import { HttpError, isUniqueViolation, jsonSafe } from "./lib/util.ts";
import { noteRefusal, registerRequestLog } from "./lib/request-log.ts";
import { registerAuth } from "./modules/auth.ts";
import { registerWalletAuth } from "./modules/wallet-auth.ts";
import { registerDeviceAndWallet } from "./modules/device-wallet.ts";
import { registerMining } from "./modules/mining.ts";
import { registerVerification } from "./modules/verification.ts";
import { registerPublicAndAdmin } from "./modules/public-admin.ts";
import { registerPayments } from "./modules/payments.ts";
import { registerTasks } from "./modules/tasks.ts";
import { registerInvites } from "./modules/invites.ts";
import { registerActivity } from "./modules/activity.ts";
import { registerWebPush } from "./modules/web-push.ts";
import { registerAdminConsole } from "./modules/admin-console.ts";
import { registerAdminAuth } from "./modules/admin-auth.ts";
import { registerAdminGate } from "./modules/admin-gate.ts";
import { registerHealth } from "./modules/health.ts";
import { registerTokenLogos } from "./modules/token-logos.ts";
import { registerGenesis } from "./modules/genesis.ts";
import { registerNodes } from "./modules/nodes.ts";
import { registerNodeChat } from "./modules/node-chat.ts";

/**
 * What is logged about a request: Fastify's usual fields, except that the sign-in callback's query
 * (the state and X's code) and the admin unlock link's gate are left out.
 */
export const logRequest = (req: FastifyRequest) => ({
  method: req.method,
  url: req.url.startsWith("/v1/auth/x/callback") ? req.url.split("?")[0] : req.url.startsWith("/admin/open/") ? "/admin/open/-" : req.url,
  version: [req.headers?.["accept-version"]].flat()[0],
  host: req.host,
  remoteAddress: req.ip,
  remotePort: req.socket ? req.socket.remotePort : undefined,
});

export async function buildApp(deps: Deps, opts: { logger?: boolean; rateLimit?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger
      ? {
          redact: [
            "req.headers.authorization", "req.headers['x-admin-key']", "req.headers['x-monitor-key']", "req.headers['x-longyu-origin']",
            "req.headers['x-admin-gate']", "req.headers.cookie",
            "req.body.refreshToken", "req.body.ticket", "req.body.reauthTicket", "req.body.appVerifier",
          ],
          serializers: { req: logRequest },
        }
      : false,
    // Two lines per request drowned the rest at mainnet traffic; lib/request-log.ts logs what matters.
    logController: new LogController({ disableRequestLogging: true }),
    // Only listed proxies may set the client address; by default none can.
    trustProxy: deps.config.TRUST_PROXY === "false" ? false : deps.config.TRUST_PROXY.split(",").map((s) => s.trim()).filter(Boolean),
    bodyLimit: 64 * 1024,
  });
  if (opts.logger) registerRequestLog(app);

  // Keep the raw body: webhooks are authenticated with an HMAC over the exact bytes.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    (req as unknown as { rawBody: string }).rawBody = body as string;
    try {
      done(null, body === "" ? {} : JSON.parse(body as string));
    } catch {
      done(new HttpError(400, "invalid_json"), undefined);
    }
  });

  // Behind Cloudflare on a host whose origin is public (Railway), only requests carrying the secret
  // Cloudflare adds are served; anything else reached the origin directly and could forge headers.
  if (deps.config.ORIGIN_SECRET) {
    const expected = Buffer.from(deps.config.ORIGIN_SECRET);
    app.addHook("onRequest", async (req, reply) => {
      if (req.method === "GET" && req.url === "/health") return; // the platform's health check
      const got = req.headers["x-longyu-origin"];
      const value = Buffer.from(typeof got === "string" ? got : "");
      if (value.length !== expected.length || !timingSafeEqual(value, expected)) {
        return reply.code(403).send({ error: "origin_required" });
      }
    });
  }

  if (opts.rateLimit !== false) {
    // Admin routes get a tighter limit of their own, set before the plugin reads each route.
    app.addHook("onRoute", (route) => {
      if (route.url.startsWith("/v1/admin") || route.url.startsWith("/admin")) {
        route.config = { ...(route.config as object), rateLimit: { max: 30, timeWindow: "1 minute" } } as typeof route.config;
      }
    });
    await app.register(rateLimit, { max: 300, timeWindow: "1 minute", keyGenerator: (req) => clientIp(deps, req) });
  }
  const origins = deps.config.WEB_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean);
  // Bearer tokens, not cookies, so allowing the claim page's origin exposes no session. The published
  // data files are public: any page may read them, as the claim page does from the address on-chain.
  // A browser checks with the API before each call that carries a token. Without a max age it asks again
  // every few seconds, and from Asia each check is a second trip across the Pacific; two hours is the
  // longest Chrome keeps the answer.
  const preflightMaxAge = 7200;
  await app.register(cors, {
    delegator: (req, done) =>
      done(null, req.url?.startsWith("/data/roots/")
        ? { origin: "*", methods: ["GET"], maxAge: preflightMaxAge }
        : { origin: origins.length ? origins : false, methods: ["GET", "POST"], maxAge: preflightMaxAge }),
  });

  // Without the admin gate the admin routes are not there at all (its unlock route is rate-limited too).
  registerAdminGate(app, deps);

  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    reply.header("cache-control", reply.getHeader("cache-control") ?? "no-store");
    return payload;
  });

  // BigInt values are serialised as decimal strings everywhere.
  app.setReplySerializer((payload) => JSON.stringify(jsonSafe(payload)));

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) {
      noteRefusal(req, err.code);
      return reply.status(err.status).send({ error: err.code, message: err.message === err.code ? undefined : err.message });
    }
    if (err instanceof ZodError) {
      noteRefusal(req, "invalid_request");
      return reply.status(400).send({ error: "invalid_request", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.status(status).send({ error: (err as Error).name, message: (err as Error).message });
    // Two requests raced for the same unique row (Postgres 23505): the loser gets a conflict, not a 500.
    if (isUniqueViolation(err)) return reply.status(409).send({ error: "conflict" });
    req.log.error(err);
    return reply.status(500).send({ error: "internal_error" });
  });

  // First: its check of admin sessions runs before every admin route.
  registerAdminAuth(app, deps);
  registerAuth(app, deps);
  registerWalletAuth(app, deps);
  registerDeviceAndWallet(app, deps);
  registerMining(app, deps);
  registerVerification(app, deps);
  registerPublicAndAdmin(app, deps);
  registerPayments(app, deps);
  registerTasks(app, deps);
  registerInvites(app, deps);
  registerActivity(app, deps);
  registerWebPush(app, deps);
  registerHealth(app, deps);
  registerTokenLogos(app, deps);
  registerGenesis(app, deps);
  registerNodes(app, deps);
  registerNodeChat(app, deps);
  registerAdminConsole(app);
  return app;
}
