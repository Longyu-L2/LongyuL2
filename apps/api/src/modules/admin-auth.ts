/**
 * Admin sign-in. Key and authenticator code (ADMIN_TOTP) give a session: a random token, stored
 * only as its hash, that lasts ADMIN_SESSION_SECONDS and can be revoked. With ADMIN_TOTP set, every
 * admin action needs a session; the key alone opens only the read-only stats and health. Every
 * attempt is recorded, and an address with five failures in fifteen minutes is refused for a while.
 */
import type { FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { clientIp, type Deps } from "../context.ts";
import { safeEqualHex, sha256PlainHex, tooMany, unauthorized, uuid } from "../lib/util.ts";
import { base32Decode, totpStep } from "../lib/totp.ts";

declare module "fastify" {
  interface FastifyRequest {
    adminSession?: { id: string; admin: string };
  }
}

const FAILS_PER_IP = 5;
const FAIL_WINDOW = 900n;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** The admin a key belongs to, or null. */
export function keyAdmin(deps: Deps, key: string): string | null {
  if (key.length < 32) return null;
  const hash = sha256PlainHex(key);
  for (const entry of deps.config.ADMIN_KEYS.split(",").filter(Boolean)) {
    const [name, expected] = entry.split(":");
    if (name && expected && expected.length === hash.length && safeEqualHex(expected, hash)) return name;
  }
  return null;
}

export const secondFactorOn = (deps: Deps): boolean => deps.config.ADMIN_TOTP !== "";

function totpSecretOf(deps: Deps, admin: string): Buffer | null {
  for (const entry of deps.config.ADMIN_TOTP.split(",").filter(Boolean)) {
    const at = entry.indexOf(":");
    if (entry.slice(0, at) === admin) return base32Decode(entry.slice(at + 1));
  }
  return null;
}

export function registerAdminAuth(app: FastifyInstance, deps: Deps): void {
  // A session token is checked here, once per admin request; adminName() then reads the result.
  app.addHook("preHandler", async (req) => {
    const path = req.url.split("?")[0]!;
    if (!path.startsWith("/v1/admin/") || path === "/v1/admin/login") return;
    const header = req.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return;
    const token = header.slice(7);
    if (!TOKEN.test(token)) throw unauthorized("admin_session_invalid");
    const row = (await deps.db.query<{ id: string; admin: string }>(
      "SELECT id, admin FROM admin_sessions WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > $2",
      [sha256PlainHex(token), deps.clock.now()],
    )).rows[0];
    if (!row) throw unauthorized("admin_session_invalid");
    req.adminSession = { id: row.id, admin: row.admin };
  });

  app.post("/v1/admin/login", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const body = z.object({ key: z.string().max(200), code: z.string().max(12).optional() }).parse(req.body);
    const ip = clientIp(deps, req);
    const now = deps.clock.now();
    const record = (admin: string | null, ok: boolean, reason: string | null) =>
      deps.db.query("INSERT INTO admin_logins (admin, ip, ok, reason, at) VALUES ($1, $2, $3, $4, $5)", [admin, ip, ok, reason, now]);
    const fails = (await deps.db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM admin_logins WHERE ip = $1 AND ok = false AND at > $2",
      [ip, now - FAIL_WINDOW],
    )).rows[0]!.n;
    if (fails >= FAILS_PER_IP) {
      await record(null, false, "locked");
      throw tooMany("admin_login_locked", "Too many failed sign-ins from this address. Wait 15 minutes.");
    }
    const admin = keyAdmin(deps, body.key);
    // One answer for every failure: the caller learns nothing about which part was wrong.
    const fail = async (reason: string): Promise<never> => {
      await record(admin, false, reason);
      throw unauthorized("admin_login_failed");
    };
    if (!admin) return fail("key");
    if (secondFactorOn(deps)) {
      const secret = totpSecretOf(deps, admin);
      if (!secret) return fail("no_second_factor");
      const step = totpStep(secret, body.code ?? "", now);
      if (step === null) return fail("code");
      // A code works once: the step must be newer than the last one this admin used.
      const fresh = await deps.db.query(
        `INSERT INTO monitor_state (key, value, updated_at) VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
         WHERE (monitor_state.value->>'step')::bigint < $4::bigint RETURNING key`,
        [`totp:${admin}`, JSON.stringify({ step: step.toString() }), now, step.toString()],
      );
      if (!fresh.rows[0]) return fail("code_reused");
    }
    const token = randomBytes(32).toString("base64url");
    const expiresAt = now + BigInt(deps.config.ADMIN_SESSION_SECONDS);
    await deps.db.query(
      "INSERT INTO admin_sessions (id, token_hash, admin, ip, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)",
      [uuid(), sha256PlainHex(token), admin, ip, now, expiresAt],
    );
    await record(admin, true, null);
    return { token, admin, expiresAt: expiresAt.toString(), secondFactor: secondFactorOn(deps) };
  });

  app.post("/v1/admin/logout", async (req) => {
    if (!req.adminSession) throw unauthorized("admin_session_required");
    await deps.db.query("UPDATE admin_sessions SET revoked_at = $1 WHERE id = $2", [deps.clock.now(), req.adminSession.id]);
    return { ok: true };
  });

  /** Ends every admin session, this one too: after a lost laptop or a leaked key. */
  app.post("/v1/admin/sessions/revoke", async (req) => {
    if (!req.adminSession) throw unauthorized("admin_session_required");
    const r = await deps.db.query("UPDATE admin_sessions SET revoked_at = $1 WHERE revoked_at IS NULL RETURNING id", [deps.clock.now()]);
    return { revoked: r.rows.length };
  });

  app.get("/v1/admin/access", async (req) => {
    if (!req.adminSession) throw unauthorized("admin_session_required");
    const now = deps.clock.now();
    const [logins, sessions] = await Promise.all([
      deps.db.query("SELECT admin, ip, ok, reason, at FROM admin_logins ORDER BY id DESC LIMIT 50"),
      deps.db.query("SELECT id, admin, ip, created_at, expires_at FROM admin_sessions WHERE revoked_at IS NULL AND expires_at > $1 ORDER BY created_at DESC", [now]),
    ]);
    return { logins: logins.rows, sessions: sessions.rows.map((s) => ({ ...(s as object), current: (s as { id: string }).id === req.adminSession!.id })) };
  });

  app.post("/v1/admin/monitor/accept", async (req) => {
    if (!req.adminSession) throw unauthorized("admin_session_required");
    if (!deps.monitor) return { ok: false };
    await deps.monitor.accept(deps.db, req.adminSession.admin, deps.clock.now());
    return { ok: true };
  });
}
