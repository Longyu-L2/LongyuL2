/**
 * The admin gate: with ADMIN_GATE set, the console and every /v1/admin route answer exactly as a path
 * that does not exist (404) unless the request carries the gate, so a scan of the API finds no admin
 * to try keys on. A browser gets the gate once from the unlock link (GET /admin/open/<ADMIN_GATE>),
 * which leaves an HttpOnly cookie and goes on to /admin; a script sends it as x-admin-gate. The key
 * and the authenticator code are still asked for behind it.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Deps } from "../context.ts";
import { safeEqualHex, sha256PlainHex } from "../lib/util.ts";

export const GATE_COOKIE = "__Host-longyu_admin";
const OPEN = "/admin/open/:gate";
const COOKIE_DAYS = 30;

const digest = (s: string) => createHash("sha256").update(`longyu-admin-gate|${s}`).digest();
const same = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

/** The admin routes: matched by the route that was found, so encodings of the path change nothing. */
const isAdminRoute = (url: string | undefined) => !!url && (url === "/admin" || url.startsWith("/admin/") || url === "/v1/admin" || url.startsWith("/v1/admin/"));

function cookieValue(req: FastifyRequest): string {
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === GATE_COOKIE) return part.slice(at + 1).trim();
  }
  return "";
}

export function registerAdminGate(app: FastifyInstance, deps: Deps): void {
  const gate = deps.config.ADMIN_GATE;
  if (!gate) return;
  const expected = digest(gate);
  // The cookie holds a digest of the gate, not the gate itself.
  const cookie = expected.toString("hex");

  app.addHook("onRequest", async (req, reply) => {
    const route = req.routeOptions.url;
    if (!isAdminRoute(route) || route === OPEN) return;
    const header = req.headers["x-admin-gate"];
    if (typeof header === "string" && same(digest(header), expected)) return;
    // An uptime monitor's read-only key still reaches the health report.
    const monitor = req.headers["x-monitor-key"];
    if (route === "/v1/admin/health" && typeof monitor === "string" && monitor.length >= 16 && deps.config.MONITOR_KEY_SHA256 && safeEqualHex(sha256PlainHex(monitor), deps.config.MONITOR_KEY_SHA256)) return;
    if (same(Buffer.from(cookieValue(req)), Buffer.from(cookie))) return;
    return reply.callNotFound();
  });

  app.get<{ Params: { gate: string } }>(OPEN, async (req, reply) => {
    if (!same(digest(req.params.gate), expected)) return reply.callNotFound();
    req.log.info({ ip: req.ip }, "admin gate opened");
    return reply
      .code(303)
      .header("set-cookie", `${GATE_COOKIE}=${cookie}; Path=/; Max-Age=${COOKIE_DAYS * 86_400}; HttpOnly; Secure; SameSite=Lax`)
      .header("location", "/admin")
      .send();
  });
}
