/**
 * Sign-in with the account's wallet, beside sign-in with X. Each account has a wallet of its own
 * (the app's device wallet, or one the person brought), so the wallet is a second key to the
 * account: someone whose X account was suspended can still sign in, mine and claim, and link a
 * new X account afterwards.
 *
 * Linking a new X account needs a fresh signature by the account's wallet, not only a session: a
 * stolen session must not be able to swap in the thief's X account, which would then unlock a
 * wallet change (that asks for a fresh sign-in with the account's X account).
 */
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getAddress, isAddress, verifyMessage, type Hex } from "viem";
import { assertCountryAllowed, authenticate, clientIp, currentDay, issueAccessToken, loadUser, type Deps, type UserRow } from "../context.ts";
import type { Queryable } from "../db/index.ts";
import { isRestricted } from "../restrictions.ts";
import { HttpError, conflict, forbidden, notFound, tooMany, unauthorized, uuid } from "../lib/util.ts";
import { AppChallenge, AppVerifier, LoginToken, beginXLogin, openSession, redeemTicket, webMiningOff } from "./auth.ts";

/** How long a message to sign stays good. */
export const WALLET_CHALLENGE_TTL = 300n;
/** The window the sign-in limits below count in. */
export const WALLET_LIMIT_WINDOW = 900n;
/** Sign-in messages one address is given per window, whoever asks. */
export const WALLET_SIGNINS_PER_ADDRESS = 10;
/** Sign-in messages one client (an IPv4 address or an IPv6 /64) is given per window, for any addresses. */
export const WALLET_SIGNINS_PER_CLIENT = 30;
/** The name the messages give when the web app's address is not set. */
const DEFAULT_DOMAIN = "mine.longyu.network";

export type WalletPurpose = "sign-in" | "x-link";

/** An address in lower case, or with its checksum (a mixed-case one must carry a correct one). */
const Address = z.string().max(64).refine((a) => isAddress(a) && (a === a.toLowerCase() || isAddress(a, { strict: true })), "not an address");
/** 16 random bytes in hex, as the challenge makes them. */
const Nonce = z.string().regex(/^[0-9a-f]{32}$/);
/** An EOA signature: 65 bytes, or 64 in the compact form (EIP-2098). */
const Signature = z.string().regex(/^0x(?:[0-9a-fA-F]{128}|[0-9a-fA-F]{130})$/);

/** What the messages name as the site: the web app's host (WEB_AUTH_REDIRECT), or mine.longyu.network. */
export function messageDomain(config: { WEB_AUTH_REDIRECT?: string }): string {
  try {
    if (config.WEB_AUTH_REDIRECT) return new URL(config.WEB_AUTH_REDIRECT).host;
  } catch {
    // Checked at start; the default is used otherwise.
  }
  return DEFAULT_DOMAIN;
}

const iso = (t: bigint) => new Date(Number(t) * 1000).toISOString().replace(/\.000Z$/, "Z");

/**
 * The message a wallet signs, in the shape of Sign-In with Ethereum (EIP-4361) but in words of its
 * own: a wallet shows it as plain text, and it is not mistaken for a sign-in to some other site.
 */
export function walletMessage(p: {
  domain: string; purpose: WalletPurpose; address: string; chainId: bigint; nonce: string; issuedAt: bigint; expiresAt: bigint;
}): string {
  const [action, statement] = p.purpose === "sign-in"
    ? ["sign in to LONGYU MINE", "Sign in to your LONGYU MINE account."]
    : ["link a new X account to LONGYU MINE", "Link a new X account to your LONGYU MINE account."];
  return [
    `${p.domain} wants you to ${action} with your wallet:`,
    p.address,
    "",
    `${statement} This costs nothing and sends no transaction.`,
    "",
    `URI: https://${p.domain}`,
    `Chain ID: ${p.chainId}`,
    `Nonce: ${p.nonce}`,
    `Issued At: ${iso(p.issuedAt)}`,
    `Expiration Time: ${iso(p.expiresAt)}`,
  ].join("\n");
}

async function issueChallenge(
  q: Queryable,
  deps: Deps,
  p: { purpose: WalletPurpose; address: string; userId: string | null; client: string },
): Promise<{ message: string; nonce: string; expiresAt: bigint }> {
  const nonce = randomBytes(16).toString("hex");
  const now = deps.clock.now();
  const expiresAt = now + WALLET_CHALLENGE_TTL;
  const message = walletMessage({
    domain: messageDomain(deps.config), purpose: p.purpose, address: p.address, chainId: deps.config.CHAIN_ID, nonce, issuedAt: now, expiresAt,
  });
  await q.query(
    `INSERT INTO wallet_challenges (id, nonce, purpose, address, user_id, message, client, expires_at, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [uuid(), nonce, p.purpose, p.address, p.userId, message, p.client, expiresAt, now],
  );
  return { message, nonce, expiresAt };
}

/**
 * Spends a message in its own committed statement, before its signature is looked at: it works
 * once, whether or not the attempt passes. Only the address (and, to link X, the user) it was made
 * for can spend it.
 */
async function spendChallenge(
  deps: Deps,
  p: { nonce: string; purpose: WalletPurpose; address: string; userId: string | null },
): Promise<string> {
  const now = deps.clock.now();
  const row = (await deps.db.query<{ message: string; expires_at: bigint }>(
    `UPDATE wallet_challenges SET used_at = $5
     WHERE nonce = $1 AND purpose = $2 AND address = $3 AND user_id IS NOT DISTINCT FROM $4::uuid AND used_at IS NULL
     RETURNING message, expires_at`,
    [p.nonce, p.purpose, p.address, p.userId, now],
  )).rows[0];
  if (!row) throw forbidden("challenge_invalid");
  if (row.expires_at < now) throw forbidden("challenge_expired");
  return row.message;
}

/** Whether `address` signed `message` (personal_sign). Only a plain key's signature counts. */
async function signedBy(address: string, message: string, signature: string): Promise<boolean> {
  try {
    return await verifyMessage({ address: address as Hex, message, signature: signature as Hex });
  } catch {
    return false;
  }
}

export function registerWalletAuth(app: FastifyInstance, deps: Deps): void {
  /**
   * The message to sign to sign in with a wallet. The answer is the same for every address: it
   * never says whether an account uses it. A few per address and per client in 15 minutes.
   */
  app.post("/v1/auth/wallet/challenge", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const body = z.object({ address: Address }).parse(req.body);
    assertCountryAllowed(deps, req);
    const address = getAddress(body.address);
    const client = clientIp(deps, req);
    const recent = (await deps.db.query<{ by_address: bigint; by_client: bigint }>(
      `SELECT count(*) FILTER (WHERE address = $1)::bigint AS by_address, count(*) FILTER (WHERE client = $2)::bigint AS by_client
       FROM wallet_challenges WHERE purpose = 'sign-in' AND created_at > $3 AND (address = $1 OR client = $2)`,
      [address, client, deps.clock.now() - WALLET_LIMIT_WINDOW],
    )).rows[0]!;
    if (Number(recent.by_address) >= WALLET_SIGNINS_PER_ADDRESS || Number(recent.by_client) >= WALLET_SIGNINS_PER_CLIENT) {
      req.log.warn({ byAddress: Number(recent.by_address), byClient: Number(recent.by_client) }, "wallet sign-in refused: too many tries");
      throw tooMany("too_many_attempts", "Too many sign-in attempts. Try again in 15 minutes.");
    }
    return issueChallenge(deps.db, deps, { purpose: "sign-in", address, userId: null, client });
  });

  /**
   * Signs in with the wallet's signature of a sign-in message: opens a session on this install for
   * the account whose wallet it is, as a sign-in with X does. A banned account signs in as it does
   * with X (to appeal), and stays banned; a restricted one stays restricted.
   */
  app.post("/v1/auth/wallet/finish", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const body = z
      .object({
        address: Address,
        nonce: Nonce,
        signature: Signature,
        installId: z.string().min(8).max(128),
        platform: z.enum(["ios", "android", "web"]),
      })
      .parse(req.body);
    assertCountryAllowed(deps, req);
    if (body.platform === "web" && !deps.config.WEB_MINING) throw webMiningOff();
    const address = getAddress(body.address);
    const message = await spendChallenge(deps, { nonce: body.nonce, purpose: "sign-in", address, userId: null });
    if (!(await signedBy(address, message, body.signature))) {
      req.log.warn({ platform: body.platform }, "wallet sign-in refused: the signature is not the wallet's");
      throw forbidden("signature_invalid");
    }
    const session = await deps.db.tx(async (q) => {
      const owner = (await q.query<{ user_id: string }>("SELECT user_id FROM wallets WHERE address = $1", [address])).rows[0];
      if (!owner) return null;
      return { userId: owner.user_id, ...(await openSession(q, deps, { userId: owner.user_id, platform: body.platform, installId: body.installId })) };
    });
    if (!session) {
      req.log.info({ platform: body.platform }, "wallet sign-in refused: no account uses this wallet");
      throw notFound("no_account_for_wallet");
    }
    req.log.info({ platform: body.platform }, "wallet sign-in: session opened");
    const accessToken = await issueAccessToken(deps, { userId: session.userId, deviceId: session.deviceId });
    return { accessToken, refreshToken: session.refreshToken, newUser: false };
  });

  // --------------------------------------------------------- a new X account

  /** The account's wallet, for linking a new X account; banned accounts and accounts without one are refused. */
  const linkingUser = async (userId: string): Promise<{ user: UserRow; wallet: string }> => {
    const user = await loadUser(deps.db, userId);
    if (user.banned) throw forbidden("account_restricted");
    const wallet = (await deps.db.query<{ address: string }>("SELECT address FROM wallets WHERE user_id = $1", [user.id])).rows[0];
    if (!wallet) throw forbidden("wallet_required", "Set up your wallet first");
    return { user, wallet: wallet.address };
  };

  /** The message the account's wallet signs before a new X account is linked. Asking again cancels the last one. */
  app.post("/v1/auth/x/link/challenge", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const auth = await authenticate(deps, req);
    const { user, wallet } = await linkingUser(auth.userId);
    const client = clientIp(deps, req);
    return deps.db.tx(async (q) => {
      await q.query(
        "UPDATE wallet_challenges SET used_at = $2 WHERE user_id = $1 AND purpose = 'x-link' AND used_at IS NULL",
        [user.id, deps.clock.now()],
      );
      return { address: wallet, ...(await issueChallenge(q, deps, { purpose: "x-link", address: wallet, userId: user.id, client })) };
    });
  });

  /**
   * Starts linking a new X account: with the wallet's signature of the message above, the X page
   * to open, as /v1/auth/x/start answers. The callback then hands the app a ticket for /link/finish.
   */
  app.post("/v1/auth/x/link/start", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (req) => {
    const auth = await authenticate(deps, req);
    const body = z
      .object({ appChallenge: AppChallenge, client: z.enum(["app", "web"]).default("app"), nonce: Nonce, signature: Signature })
      .parse(req.body);
    assertCountryAllowed(deps, req);
    if (body.client === "web" && !deps.config.WEB_MINING) throw webMiningOff();
    const { user, wallet } = await linkingUser(auth.userId);
    const message = await spendChallenge(deps, { nonce: body.nonce, purpose: "x-link", address: wallet, userId: user.id });
    if (!(await signedBy(wallet, message, body.signature))) {
      req.log.warn("X link refused: the signature is not the account's wallet's");
      throw forbidden("signature_invalid");
    }
    const authorizeUrl = await beginXLogin(deps, { purpose: "x-link", userId: user.id, appChallenge: body.appChallenge, client: body.client });
    return { authorizeUrl };
  });

  /**
   * Redeems the ticket of a link this user started: the X account approved at X becomes the one the
   * account signs in with, unless another account already uses it. Everything else on the account
   * stays as it is, a restriction included. The account's phones are told.
   */
  app.post("/v1/auth/x/link/finish", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const auth = await authenticate(deps, req);
    const body = z.object({ ticket: LoginToken, appVerifier: AppVerifier }).parse(req.body);
    assertCountryAllowed(deps, req);
    const now = deps.clock.now();
    const ip = clientIp(deps, req);
    type Linked = { changed: boolean; xUsername: string; avatarUrl: string | null };
    const result = await deps.db.tx(async (q): Promise<Linked | { error: HttpError }> => {
      const account = await redeemTicket(q, deps, { ticket: body.ticket, appVerifier: body.appVerifier, purpose: "x-link", userId: auth.userId });
      // Commit the failed check (the ticket stays used) and report it.
      if (!account) return { error: forbidden("ticket_invalid") };
      const user = (await q.query<UserRow>("SELECT * FROM users WHERE id = $1 FOR UPDATE", [auth.userId])).rows[0];
      if (!user) return { error: unauthorized("user_not_found") };
      if (user.banned) return { error: forbidden("account_restricted") };
      if (account.id === user.x_id) {
        await q.query("UPDATE users SET x_username = $1, avatar_url = $2 WHERE id = $3", [account.username, account.avatar, user.id]);
        return { changed: false, xUsername: account.username, avatarUrl: account.avatar };
      }
      const taken = await q.query("SELECT 1 FROM users WHERE x_id = $1", [account.id]);
      if (taken.rows.length > 0) return { error: conflict("x_in_use", "This X account is already used by another LONGYU account") };
      // Named for restriction by its X username and not marked yet: marked now, before the name changes.
      if (user.restricted_at === null && isRestricted(deps, user)) {
        await q.query("UPDATE users SET restricted_at = $2, restricted_day = $3 WHERE id = $1 AND restricted_at IS NULL", [user.id, now, currentDay(deps)]);
      }
      await q.query(
        `INSERT INTO x_account_changes (id, user_id, from_x_id, from_username, to_x_id, to_username, device_id, ip, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [uuid(), user.id, user.x_id, user.x_username, account.id, account.username, auth.deviceId, ip, now],
      );
      await q.query("UPDATE users SET x_id = $1, x_username = $2, avatar_url = $3 WHERE id = $4", [account.id, account.username, account.avatar, user.id]);
      return { changed: true, xUsername: account.username, avatarUrl: account.avatar };
    });
    if ("error" in result) {
      req.log.warn({ error: result.error.code }, "X link refused");
      throw result.error;
    }
    if (result.changed) {
      req.log.info("X link: the account signs in with a new X account");
      // Every device of the account hears about it: a change the owner did not make must not pass unnoticed.
      const tokens = (await deps.db.query<{ token: string }>("SELECT token FROM push_tokens WHERE user_id = $1", [auth.userId])).rows;
      await deps.push
        .send(tokens.map((t) => ({ to: t.token, title: "X account changed", body: "Your LONGYU MINE account now signs in with a different X account. If this was not you, contact support now." })))
        .catch(() => undefined);
    }
    return result;
  });
}
