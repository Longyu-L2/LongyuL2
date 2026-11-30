/** Sign-in with the account's wallet, and linking a new X account to a signed-in account. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { cleanup } from "../src/jobs/chain-jobs.ts";
import { isRestricted } from "../src/restrictions.ts";
import { pkceChallenge } from "../src/services/external.ts";
import { loadUser } from "../src/context.ts";
import { X_ACCOUNT_COOLOFF } from "../src/modules/auth.ts";
import {
  WALLET_CHALLENGE_TTL, WALLET_LIMIT_WINDOW, WALLET_SIGNINS_PER_ADDRESS, WALLET_SIGNINS_PER_CLIENT, messageDomain, walletMessage,
} from "../src/modules/wallet-auth.ts";
import { auth, call, changeWallet, makeEnv, readyUser, signUp, siwe, xAccount, xCallback, xTicket, type TestEnv, type TestUser } from "./helpers.ts";

type Key = ReturnType<typeof privateKeyToAccount>;
type Challenge = { message: string; nonce: string; expiresAt: string; error?: string };
type Session = { accessToken: string; refreshToken: string; newUser: boolean; error?: string };

const count = async (env: TestEnv, table: string) =>
  Number((await env.deps.db.query<{ n: bigint }>(`SELECT count(*)::bigint AS n FROM ${table}`)).rows[0]!.n);

const me = async (env: TestEnv, token: string) =>
  (await call<{ id: string; xUsername: string; banned: boolean; wallet: string | null; error?: string }>(env, "GET", "/v1/me", undefined, auth({ token }))).json;

/** A request from one client address, as the per-client limit counts it. */
async function from<T>(env: TestEnv, ip: string, url: string, body: unknown): Promise<{ status: number; json: T }> {
  const res = await env.app.inject({ method: "POST", url, payload: body as never, headers: { "content-type": "application/json" }, remoteAddress: ip });
  return { status: res.statusCode, json: JSON.parse(res.body) as T };
}

const challenge = (env: TestEnv, address: string, headers: Record<string, string> = {}) =>
  call<Challenge>(env, "POST", "/v1/auth/wallet/challenge", { address }, headers);

const finish = (env: TestEnv, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  call<Session>(env, "POST", "/v1/auth/wallet/finish", { installId: "install-wallet-1", platform: "android", ...body }, headers);

/** The whole sign-in as the app does it: ask for the message, sign it with `key`, send it back. */
async function walletSignIn(env: TestEnv, key: Key, extra: Record<string, unknown> = {}) {
  const c = await challenge(env, key.address);
  assert.equal(c.status, 200, JSON.stringify(c.json));
  const signature = await key.signMessage({ message: c.json.message });
  return finish(env, { address: key.address, nonce: c.json.nonce, signature, ...extra });
}

// ---------------------------------------------------------------- the message

test("challenge: a readable message for the address, the same answer whether or not an account uses it", async () => {
  const env = await makeEnv();
  try {
    const u = await readyUser(env, "alice", false);
    const stranger = privateKeyToAccount(generatePrivateKey());
    const known = await challenge(env, u.wallet.address);
    const unknown = await challenge(env, stranger.address);
    for (const [r, key] of [[known, u.wallet], [unknown, stranger]] as const) {
      assert.equal(r.status, 200);
      assert.deepEqual(Object.keys(r.json).sort(), ["expiresAt", "message", "nonce"]);
      assert.match(r.json.nonce, /^[0-9a-f]{32}$/);
      assert.equal(BigInt(r.json.expiresAt), env.clock.now() + WALLET_CHALLENGE_TTL);
      const lines = r.json.message.split("\n");
      assert.equal(lines[0], "mine.longyu.network wants you to sign in to LONGYU MINE with your wallet:");
      assert.equal(lines[1], key.address);
      assert.ok(r.json.message.includes("This costs nothing and sends no transaction."));
      assert.ok(lines.includes("Chain ID: 31337"));
      assert.ok(lines.includes(`Nonce: ${r.json.nonce}`));
      assert.ok(lines.includes(`Issued At: ${new Date(Number(env.clock.now()) * 1000).toISOString().replace(".000Z", "Z")}`));
      assert.ok(lines.some((l) => l.startsWith("Expiration Time: ")));
    }
    assert.notEqual(known.json.nonce, unknown.json.nonce);
    // Lower case is taken and given back checksummed; a wrong checksum or something else is refused.
    const lower = await challenge(env, u.wallet.address.toLowerCase());
    assert.equal(lower.json.message.split("\n")[1], u.wallet.address);
    const badSum = u.wallet.address.slice(0, 2) + [...u.wallet.address.slice(2)].map((c) => (/[a-f]/.test(c) ? c.toUpperCase() : /[A-F]/.test(c) ? c.toLowerCase() : c)).join("");
    for (const address of [badSum, "0x1234", "alice", undefined]) assert.equal((await challenge(env, address as string)).status, 400, String(address));
    assert.equal((await challenge(env, u.wallet.address, { "cf-ipcountry": "KP" })).json.error, "region_blocked");
  } finally {
    await env.close();
  }
});

test("the message names the web app's own address when it is set, and its purpose", () => {
  assert.equal(messageDomain({}), "mine.longyu.network");
  assert.equal(messageDomain({ WEB_AUTH_REDIRECT: "https://mine-testnet.longyu.network/" }), "mine-testnet.longyu.network");
  const p = { domain: "mine.longyu.network", address: "0x0000000000000000000000000000000000000001", chainId: 668800n, nonce: "ab".repeat(16), issuedAt: 1_800_000_000n, expiresAt: 1_800_000_300n };
  assert.equal(walletMessage({ ...p, purpose: "sign-in" }), [
    "mine.longyu.network wants you to sign in to LONGYU MINE with your wallet:",
    "0x0000000000000000000000000000000000000001",
    "",
    "Sign in to your LONGYU MINE account. This costs nothing and sends no transaction.",
    "",
    "URI: https://mine.longyu.network",
    "Chain ID: 668800",
    `Nonce: ${"ab".repeat(16)}`,
    "Issued At: 2027-01-15T08:00:00Z",
    "Expiration Time: 2027-01-15T08:05:00Z",
  ].join("\n"));
  assert.match(walletMessage({ ...p, purpose: "x-link" }), /^mine\.longyu\.network wants you to link a new X account to LONGYU MINE with your wallet:\n/);
});

// ----------------------------------------------------------------- sign-in

test("finish: the account's wallet opens a session on this install, without asking X", async () => {
  const env = await makeEnv();
  try {
    const u = await readyUser(env, "alice", false);
    const asked = env.x.exchanges.length;
    const r = await walletSignIn(env, u.wallet);
    assert.deepEqual([r.status, r.json.newUser], [200, false]);
    const profile = await me(env, r.json.accessToken);
    assert.deepEqual([profile.id, profile.xUsername, profile.wallet], [(await me(env, u.token)).id, "alice", u.wallet.address]);
    assert.equal(env.x.exchanges.length, asked);
    // The session renews as any other, and this install is a device of the account.
    assert.equal((await call(env, "POST", "/v1/auth/refresh", { refreshToken: r.json.refreshToken })).status, 200);
    const devices = (await env.deps.db.query<{ install_id: string; platform: string }>("SELECT install_id, platform FROM devices ORDER BY created_at, install_id")).rows;
    assert.deepEqual(devices.map((d) => [d.install_id, d.platform]).sort(), [["install-alice", "android"], ["install-wallet-1", "android"]]);

    // The install it signed in with X on stays the same device, with its check.
    const same = await walletSignIn(env, u.wallet, { installId: u.installId });
    assert.equal(same.status, 200);
    assert.equal(await count(env, "devices"), 2);
    assert.equal((await call<{ deviceAttested: boolean }>(env, "GET", "/v1/me", undefined, auth({ token: same.json.accessToken }))).json.deviceAttested, true);
    assert.equal(await count(env, "users"), 1);
  } finally {
    await env.close();
  }
});

test("finish: a message works once, for five minutes, and only for the address it was made for", async () => {
  const env = await makeEnv();
  try {
    const u = await readyUser(env, "alice", false);
    const v = await readyUser(env, "bob", false);
    // Replay.
    const c = await challenge(env, u.wallet.address);
    const signature = await u.wallet.signMessage({ message: c.json.message });
    const body = { address: u.wallet.address, nonce: c.json.nonce, signature };
    assert.equal((await finish(env, body)).status, 200);
    const replay = await finish(env, body);
    assert.deepEqual([replay.status, replay.json.error], [403, "challenge_invalid"]);
    // Two at the same moment: one session.
    const race = await challenge(env, u.wallet.address);
    const raceBody = { address: u.wallet.address, nonce: race.json.nonce, signature: await u.wallet.signMessage({ message: race.json.message }) };
    assert.deepEqual((await Promise.all([finish(env, raceBody), finish(env, raceBody)])).map((r) => r.status).sort(), [200, 403]);
    assert.equal(await count(env, "refresh_tokens"), 2 + 2);

    // Expiry: good at five minutes, refused a second later, and spent by the refusal.
    const onTime = await challenge(env, u.wallet.address);
    const late = await challenge(env, u.wallet.address);
    env.clock.advance(WALLET_CHALLENGE_TTL);
    assert.equal((await finish(env, { address: u.wallet.address, nonce: onTime.json.nonce, signature: await u.wallet.signMessage({ message: onTime.json.message }) })).status, 200);
    env.clock.advance(1n);
    const lateBody = { address: u.wallet.address, nonce: late.json.nonce, signature: await u.wallet.signMessage({ message: late.json.message }) };
    const expired = await finish(env, lateBody);
    assert.deepEqual([expired.status, expired.json.error], [403, "challenge_expired"]);
    assert.equal((await finish(env, lateBody)).json.error, "challenge_invalid");

    // A message made for one address is not spent by, and does not work for, another.
    const forU = await challenge(env, u.wallet.address);
    const asV = await finish(env, { address: v.wallet.address, nonce: forU.json.nonce, signature: await v.wallet.signMessage({ message: forU.json.message }) });
    assert.deepEqual([asV.status, asV.json.error], [403, "challenge_invalid"]);
    const asU = await finish(env, { address: u.wallet.address, nonce: forU.json.nonce, signature: await u.wallet.signMessage({ message: forU.json.message }) });
    assert.equal(asU.status, 200);
    assert.equal((await me(env, asU.json.accessToken)).id, (await me(env, u.token)).id);

    // An unknown nonce, and malformed input, before anything is looked up.
    assert.equal((await finish(env, { ...body, nonce: "0".repeat(32) })).json.error, "challenge_invalid");
    const fresh = await challenge(env, u.wallet.address);
    const good = { address: u.wallet.address, nonce: fresh.json.nonce, signature: await u.wallet.signMessage({ message: fresh.json.message }) };
    for (const bad of [
      { ...good, nonce: "short" }, { ...good, nonce: fresh.json.nonce.toUpperCase() }, { ...good, signature: "0x1234" }, { ...good, signature: undefined },
      { ...good, address: "0x1234" }, { ...good, installId: "short" }, { ...good, platform: "desktop" },
    ]) {
      assert.equal((await finish(env, bad)).status, 400, JSON.stringify(bad).slice(0, 80));
    }
    assert.equal((await finish(env, good)).status, 200, "none of those spent it");
  } finally {
    await env.close();
  }
});

test("finish: a signature from any other key is refused and spends the message", async () => {
  const env = await makeEnv();
  try {
    const u = await readyUser(env, "alice", false);
    const v = await readyUser(env, "bob", false);
    const thief = privateKeyToAccount(generatePrivateKey());
    for (const signer of [thief, v.wallet]) {
      const c = await challenge(env, u.wallet.address);
      const body = { address: u.wallet.address, nonce: c.json.nonce, signature: await signer.signMessage({ message: c.json.message }) };
      const r = await finish(env, body);
      assert.deepEqual([r.status, r.json.error], [403, "signature_invalid"]);
      // The right signature after a wrong one: the message is gone.
      const right = await finish(env, { ...body, signature: await u.wallet.signMessage({ message: c.json.message }) });
      assert.equal(right.json.error, "challenge_invalid");
    }
    // The wallet's signature of some other text (another nonce's message, or a message of its own).
    const c = await challenge(env, u.wallet.address);
    const other = await challenge(env, u.wallet.address);
    const r = await finish(env, { address: u.wallet.address, nonce: c.json.nonce, signature: await u.wallet.signMessage({ message: other.json.message }) });
    assert.equal(r.json.error, "signature_invalid");
    const s = await challenge(env, u.wallet.address);
    const own = await finish(env, { address: u.wallet.address, nonce: s.json.nonce, signature: await u.wallet.signMessage({ message: `${s.json.message}\nand more` }) });
    assert.equal(own.json.error, "signature_invalid");
    assert.equal(await count(env, "refresh_tokens"), 2, "no session but the two sign-ups'");
  } finally {
    await env.close();
  }
});

test("finish: a wallet no account uses, or uses no longer, signs nobody in", async () => {
  const env = await makeEnv();
  try {
    const stranger = privateKeyToAccount(generatePrivateKey());
    const r = await walletSignIn(env, stranger);
    assert.deepEqual([r.status, r.json.error], [404, "no_account_for_wallet"]);
    // An account that has not linked a wallet yet cannot be reached by one.
    await signUp(env, "carol");
    assert.equal((await walletSignIn(env, stranger)).json.error, "no_account_for_wallet");
    // A wallet the account replaced is no key to it any more; the new one is.
    const u = await readyUser(env, "alice", false);
    env.clock.advance(7n * 86_400n);
    const next = privateKeyToAccount(generatePrivateKey());
    assert.equal((await changeWallet(env, u, next)).status, 200);
    assert.equal((await walletSignIn(env, u.wallet)).json.error, "no_account_for_wallet");
    assert.equal((await walletSignIn(env, next)).status, 200);
    assert.equal(await count(env, "users"), 2);
  } finally {
    await env.close();
  }
});

test("finish: a banned account signs in as it does with X, to appeal, and stays banned", async () => {
  const env = await makeEnv();
  try {
    const u = await readyUser(env, "ban", false);
    await env.deps.db.query("UPDATE users SET banned = TRUE, tier = 0");
    const r = await walletSignIn(env, u.wallet);
    assert.equal(r.status, 200);
    const token = r.json.accessToken;
    assert.equal((await me(env, token)).banned, true);
    assert.equal((await call(env, "POST", "/v1/mining/challenge", {}, auth({ token }))).json.error, "account_restricted");
    assert.equal((await call(env, "POST", "/v1/auth/x/link/challenge", {}, auth({ token }))).json.error, "account_restricted");
    assert.equal((await call(env, "POST", "/v1/appeals", { message: "Please review my account." }, auth({ token }))).status, 200);
  } finally {
    await env.close();
  }
});

test("finish: a restricted account signs in and stays restricted", async () => {
  const env = await makeEnv();
  try {
    const u = await readyUser(env, "Kithe", false);
    const id = (await me(env, u.token)).id;
    await env.deps.db.query("UPDATE users SET restricted_at = $1, restricted_day = 0 WHERE id = $2", [env.clock.now(), id]);
    const r = await walletSignIn(env, u.wallet);
    assert.equal(r.status, 200);
    assert.equal((await call<{ restricted: boolean }>(env, "GET", "/v1/rewards", undefined, auth({ token: r.json.accessToken }))).json.restricted, true);
    assert.equal((await loadUser(env.deps.db, id)).restricted_at, env.clock.now());
  } finally {
    await env.close();
  }
});

test("finish: browsers only while web mining is on, and never from a blocked region", async () => {
  const env = await makeEnv();
  try {
    const u = await readyUser(env, "alice", false);
    const c = await challenge(env, u.wallet.address);
    const body = { address: u.wallet.address, nonce: c.json.nonce, signature: await u.wallet.signMessage({ message: c.json.message }) };
    const web = await finish(env, { ...body, platform: "web" });
    assert.deepEqual([web.status, web.json.error], [403, "web_mining_unavailable"]);
    assert.equal((await finish(env, body, { "cf-ipcountry": "KP" })).json.error, "region_blocked");
    assert.equal((await finish(env, body)).status, 200, "neither refusal spent the message");
  } finally {
    await env.close();
  }
  const on = await makeEnv({ env: { WEB_MINING: "true", WEB_AUTH_REDIRECT: "https://mine.example/", WEB_ORIGINS: "https://mine.example" } });
  try {
    const u = await readyUser(on, "alice", false);
    const c = await challenge(on, u.wallet.address);
    assert.equal(c.json.message.split("\n")[0], "mine.example wants you to sign in to LONGYU MINE with your wallet:");
    const r = await finish(on, { address: u.wallet.address, nonce: c.json.nonce, signature: await u.wallet.signMessage({ message: c.json.message }), platform: "web", installId: "browser-install-1" });
    assert.equal(r.status, 200);
    assert.equal((await on.deps.db.query("SELECT 1 FROM devices WHERE platform = 'web'")).rows.length, 1);
  } finally {
    await on.close();
  }
});

test("rate limits: a few messages per address and per client in 15 minutes", async () => {
  const env = await makeEnv();
  try {
    const target = privateKeyToAccount(generatePrivateKey());
    // Per address, from any clients.
    for (let i = 0; i < WALLET_SIGNINS_PER_ADDRESS; i++) {
      assert.equal((await from(env, `198.51.100.${i + 1}`, "/v1/auth/wallet/challenge", { address: target.address })).status, 200);
    }
    const over = await from<{ error: string }>(env, "198.51.100.200", "/v1/auth/wallet/challenge", { address: target.address });
    assert.deepEqual([over.status, over.json.error], [429, "too_many_attempts"]);
    assert.equal((await from(env, "198.51.100.200", "/v1/auth/wallet/challenge", { address: privateKeyToAccount(generatePrivateKey()).address })).status, 200);

    // Per client, for any addresses; an IPv6 client counts as its /64.
    for (let i = 1; i < WALLET_SIGNINS_PER_CLIENT; i++) {
      assert.equal((await from(env, `2001:db8:1:2::${i.toString(16)}`, "/v1/auth/wallet/challenge", { address: privateKeyToAccount(generatePrivateKey()).address })).status, 200);
    }
    assert.equal((await from(env, "2001:db8:1:2::ffff", "/v1/auth/wallet/challenge", { address: privateKeyToAccount(generatePrivateKey()).address })).status, 200);
    const busy = await from<{ error: string }>(env, "2001:db8:1:2:aaaa::1", "/v1/auth/wallet/challenge", { address: privateKeyToAccount(generatePrivateKey()).address });
    assert.deepEqual([busy.status, busy.json.error], [429, "too_many_attempts"]);
    assert.equal((await from(env, "2001:db8:1:3::1", "/v1/auth/wallet/challenge", { address: privateKeyToAccount(generatePrivateKey()).address })).status, 200);

    // A window later both are open again.
    env.clock.advance(WALLET_LIMIT_WINDOW);
    assert.equal((await from(env, "198.51.100.200", "/v1/auth/wallet/challenge", { address: target.address })).status, 200);
    assert.equal((await from(env, "2001:db8:1:2::1", "/v1/auth/wallet/challenge", { address: target.address })).status, 200);
  } finally {
    await env.close();
  }
});

test("rate limits: the routes have per-client limits of their own", async () => {
  // With the limiter on, as in production: the eleventh request in a minute from one client is refused.
  const { buildApp } = await import("../src/app.ts");
  const env2 = await makeEnv();
  const limited = await buildApp(env2.deps);
  try {
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await limited.inject({ method: "POST", url: "/v1/auth/wallet/challenge", payload: { address: privateKeyToAccount(generatePrivateKey()).address }, remoteAddress: "203.0.113.9" });
      codes.push(res.statusCode);
    }
    assert.deepEqual([codes.slice(0, 10).every((c) => c === 200), codes[10]], [true, 429]);
    const fin: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await limited.inject({ method: "POST", url: "/v1/auth/wallet/finish", payload: {}, remoteAddress: "203.0.113.10" });
      fin.push(res.statusCode);
    }
    assert.deepEqual([fin.slice(0, 10).every((c) => c === 400), fin[10]], [true, 429]);
  } finally {
    await limited.close();
    await env2.close();
  }
});

test("cleanup drops wallet messages a day after they expire", async () => {
  const env = await makeEnv();
  try {
    const key = privateKeyToAccount(generatePrivateKey());
    await challenge(env, key.address);
    env.clock.advance(WALLET_CHALLENGE_TTL + 86_400n);
    await cleanup(env.deps);
    assert.equal(await count(env, "wallet_challenges"), 1);
    env.clock.advance(1n);
    await challenge(env, key.address);
    await cleanup(env.deps);
    assert.equal(await count(env, "wallet_challenges"), 1);
  } finally {
    await env.close();
  }
});

// ------------------------------------------------------- a new X account

/** The wallet's signature of a link message, as the app sends it to /link/start. */
async function linkProof(env: TestEnv, u: TestUser, signer: Key = u.wallet) {
  const c = await call<{ message: string; nonce: string; address: string; error?: string }>(env, "POST", "/v1/auth/x/link/challenge", {}, auth(u));
  assert.equal(c.status, 200, JSON.stringify(c.json));
  return { nonce: c.json.nonce, signature: await signer.signMessage({ message: c.json.message }), message: c.json.message, address: c.json.address };
}

/** Starts a link, as the app does: a verifier it keeps, and the wallet's proof. */
async function startLink(env: TestEnv, u: TestUser, proof?: { nonce: string; signature: string }) {
  const appVerifier = randomBytes(32).toString("base64url");
  const p = proof ?? (await linkProof(env, u));
  const r = await call<{ authorizeUrl: string; error?: string }>(env, "POST", "/v1/auth/x/link/start", {
    appChallenge: pkceChallenge(appVerifier), nonce: p.nonce, signature: p.signature,
  }, auth(u));
  return { ...r, appVerifier, state: r.json.authorizeUrl ? new URL(r.json.authorizeUrl).searchParams.get("state")! : "" };
}

/** Start, X's approval as `account`, and the ticket the app comes back with. */
async function linkTicket(env: TestEnv, u: TestUser, account: { id: string; username: string }) {
  const flow = await startLink(env, u);
  assert.equal(flow.status, 200, JSON.stringify(flow.json));
  const back = await xCallback(env, flow.state, account);
  assert.ok(back.ticket, `${back.status} ${back.location ?? back.body}`);
  return { ticket: back.ticket!, appVerifier: flow.appVerifier };
}

const linkFinish = (env: TestEnv, u: { token: string }, t: { ticket: string; appVerifier: string }) =>
  call<{ changed: boolean; xUsername: string; avatarUrl: string | null; error?: string }>(env, "POST", "/v1/auth/x/link/finish", t, auth(u));

test("link: a session alone is not enough; the account's wallet signs first", async () => {
  const env = await makeEnv();
  try {
    const u = await readyUser(env, "alice", false);
    const v = await readyUser(env, "bob", false);
    assert.equal((await call(env, "POST", "/v1/auth/x/link/challenge", {})).status, 401);
    assert.equal((await call(env, "POST", "/v1/auth/x/link/start", { appChallenge: "A".repeat(43), nonce: "0".repeat(32), signature: `0x${"1".repeat(130)}` })).status, 401);

    const c = await linkProof(env, u);
    assert.equal(c.address, u.wallet.address);
    assert.match(c.message, /^mine\.longyu\.network wants you to link a new X account to LONGYU MINE with your wallet:\n/);
    const logins = await count(env, "x_logins");

    // No proof, a proof by another key, another account's proof, a sign-in message instead.
    assert.equal((await call(env, "POST", "/v1/auth/x/link/start", { appChallenge: "A".repeat(43) }, auth(u))).status, 400);
    const thief = await startLink(env, u, await linkProof(env, u, privateKeyToAccount(generatePrivateKey())));
    assert.deepEqual([thief.status, thief.json.error], [403, "signature_invalid"]);
    const theirs = await linkProof(env, v);
    assert.equal((await startLink(env, u, theirs)).json.error, "challenge_invalid");
    const signIn = await challenge(env, u.wallet.address);
    const asSignIn = await startLink(env, u, { nonce: signIn.json.nonce, signature: await u.wallet.signMessage({ message: signIn.json.message }) });
    assert.equal(asSignIn.json.error, "challenge_invalid");
    // A link message does not sign anyone in either.
    const asLink = await linkProof(env, u);
    assert.equal((await finish(env, { address: u.wallet.address, nonce: asLink.nonce, signature: asLink.signature })).json.error, "challenge_invalid");
    // Asking for a new message cancels the last one; each works once and for five minutes.
    const first = await linkProof(env, u);
    const second = await linkProof(env, u);
    assert.equal((await startLink(env, u, first)).json.error, "challenge_invalid");
    assert.equal((await startLink(env, u, second)).status, 200);
    assert.equal((await startLink(env, u, second)).json.error, "challenge_invalid");
    const late = await linkProof(env, u);
    env.clock.advance(WALLET_CHALLENGE_TTL + 1n);
    assert.equal((await startLink(env, u, late)).json.error, "challenge_expired");
    assert.equal(await count(env, "x_logins"), logins + 1, "only the good proof sent anyone to X");
    const row = (await env.deps.db.query<{ purpose: string; user_id: string }>("SELECT purpose, user_id FROM x_logins WHERE purpose <> 'sign-in'")).rows[0]!;
    assert.deepEqual(row, { purpose: "x-link", user_id: (await me(env, u.token)).id });

    // The wallet must be the one the account has now.
    env.clock.advance(7n * 86_400n);
    const before = await linkProof(env, u);
    assert.equal((await changeWallet(env, u, privateKeyToAccount(generatePrivateKey()))).status, 200);
    assert.equal((await startLink(env, u, before)).json.error, "challenge_invalid");
    // An account without a wallet has nothing to prove it with.
    const w = await signUp(env, "carol");
    assert.deepEqual([(await call(env, "POST", "/v1/auth/x/link/challenge", {}, auth(w))).json.error], ["wallet_required"]);
  } finally {
    await env.close();
  }
});

test("link: the new X account becomes the account's sign-in, everything else stays, and the phones are told", async () => {
  const env = await makeEnv();
  try {
    const u = await readyUser(env, "alice", false);
    const id = (await me(env, u.token)).id;
    assert.equal((await call(env, "POST", "/v1/push/register", { token: "ExponentPushToken[alice-phone]" }, auth(u))).status, 200);
    const before = await loadUser(env.deps.db, id);
    const fresh = xAccount("alice_new");
    const r = await linkFinish(env, u, await linkTicket(env, u, fresh));
    assert.deepEqual([r.status, r.json.changed, r.json.xUsername], [200, true, "alice_new"]);
    const after = await loadUser(env.deps.db, id);
    assert.deepEqual([after.x_id, after.x_username], [fresh.id, "alice_new"]);
    assert.deepEqual(
      [after.handle, after.tier, after.referral_code, after.created_at, after.banned, after.restricted_at],
      [before.handle, before.tier, before.referral_code, before.created_at, before.banned, before.restricted_at],
    );
    assert.equal((await me(env, u.token)).wallet, u.wallet.address);
    const log = (await env.deps.db.query("SELECT from_x_id, from_username, to_x_id, to_username, ip FROM x_account_changes")).rows;
    assert.deepEqual(log, [{ from_x_id: u.xId, from_username: "alice", to_x_id: fresh.id, to_username: "alice_new", ip: "127.0.0.1" }]);
    assert.deepEqual(env.pushes.map((p) => [p.to, p.title]), [["ExponentPushToken[alice-phone]", "X account changed"]]);

    // Signing in with the new X account reaches the same account; the old one no longer does.
    const viaX = await call<Session>(env, "POST", "/v1/auth/x/finish", { ...(await xTicket(env, fresh)), installId: "install-new-phone", platform: "android" });
    assert.deepEqual([viaX.status, viaX.json.newUser], [200, false]);
    assert.equal((await me(env, viaX.json.accessToken)).id, id);
    const viaOld = await call<Session>(env, "POST", "/v1/auth/x/finish", { ...(await xTicket(env, xAccount("alice"))), installId: "install-old-x", platform: "android" });
    assert.notEqual((await me(env, viaOld.json.accessToken)).id, id);
    // So does the wallet.
    assert.equal((await me(env, (await walletSignIn(env, u.wallet)).json.accessToken)).id, id);

    // A wallet change now asks for the new X account, and the old one is refused.
    env.clock.advance(7n * 86_400n);
    const next = privateKeyToAccount(generatePrivateKey());
    const withOld = await changeWallet(env, u, next);
    assert.deepEqual([withOld.status, withOld.json.error], [403, "reauth_invalid"]);
    const current = { ...u, xId: fresh.id, name: "alice_new", wallet: next };
    env.clock.advance(X_ACCOUNT_COOLOFF);
    assert.equal((await changeWallet(env, current, next)).status, 200);

    // Linking the X account the account already has changes nothing.
    env.clock.advance(X_ACCOUNT_COOLOFF);
    const again = await linkFinish(env, u, await linkTicket(env, current, fresh));
    assert.deepEqual([again.status, again.json.changed], [200, false]);
    assert.equal(await count(env, "x_account_changes"), 1);
  } finally {
    await env.close();
  }
});

test("link: an X account another LONGYU account uses is refused (x_in_use)", async () => {
  const env = await makeEnv();
  try {
    const u = await readyUser(env, "alice", false);
    const v = await signUp(env, "bob");
    const t = await linkTicket(env, u, { id: v.xId, username: "bob" });
    const r = await linkFinish(env, u, t);
    assert.deepEqual([r.status, r.json.error], [409, "x_in_use"]);
    assert.equal((await me(env, u.token)).xUsername, "alice");
    assert.equal((await me(env, v.token)).xUsername, "bob");
    assert.equal(await count(env, "x_account_changes"), 0);
    assert.equal(env.pushes.length, 0);
    assert.equal((await linkFinish(env, u, t)).json.error, "ticket_invalid", "the refused ticket is spent");
  } finally {
    await env.close();
  }
});

test("link: its ticket works once, for the user who started it, with the verifier, and never signs anyone in", async () => {
  const env = await makeEnv();
  try {
    const u = await readyUser(env, "alice", false);
    const v = await readyUser(env, "bob", false);
    const next = xAccount("alice_next");
    // Past the wallet's first cooldown, so a wallet-change flow can start.
    env.clock.advance(7n * 86_400n);
    // A sign-in or wallet-change ticket is not a link ticket.
    assert.equal((await linkFinish(env, u, await xTicket(env, next))).json.error, "ticket_invalid");
    assert.equal((await linkFinish(env, u, await xTicket(env, { id: u.xId, username: u.name }, "wallet-change", auth(u)))).json.error, "ticket_invalid");
    // A link ticket is no sign-in.
    env.clock.advance(X_ACCOUNT_COOLOFF);
    const asSignIn = await call<Session>(env, "POST", "/v1/auth/x/finish", { ...(await linkTicket(env, u, next)), installId: "install-x", platform: "android" });
    assert.deepEqual([asSignIn.status, asSignIn.json.error], [403, "ticket_invalid"]);
    // Another user's ticket, a wrong verifier (which spends it), a late one.
    env.clock.advance(X_ACCOUNT_COOLOFF);
    assert.equal((await linkFinish(env, v, await linkTicket(env, u, next))).json.error, "ticket_invalid");
    env.clock.advance(X_ACCOUNT_COOLOFF);
    const wrong = await linkTicket(env, u, next);
    assert.equal((await linkFinish(env, u, { ticket: wrong.ticket, appVerifier: "A".repeat(43) })).json.error, "ticket_invalid");
    assert.equal((await linkFinish(env, u, wrong)).json.error, "ticket_invalid");
    env.clock.advance(X_ACCOUNT_COOLOFF);
    const late = await linkTicket(env, u, next);
    env.clock.advance(301n);
    assert.equal((await linkFinish(env, u, late)).json.error, "ticket_invalid");
    assert.equal((await me(env, u.token)).xUsername, "alice");
    // The real thing, once.
    env.clock.advance(X_ACCOUNT_COOLOFF);
    const good = await linkTicket(env, u, next);
    assert.equal((await linkFinish(env, u, good)).json.changed, true);
    assert.equal((await linkFinish(env, u, good)).json.error, "ticket_invalid");
    assert.equal(await count(env, "users"), 2);
  } finally {
    await env.close();
  }
});

test("link: a restricted account stays restricted under its new X account", async () => {
  const env = await makeEnv();
  try {
    const restrict = (names: string) => ((env.deps.config as { RESTRICTED_X_USERNAMES: string }).RESTRICTED_X_USERNAMES = names);
    // Marked already.
    const k = await readyUser(env, "Kithe", false);
    const kid = (await me(env, k.token)).id;
    const at = env.clock.now();
    await env.deps.db.query("UPDATE users SET restricted_at = $1, restricted_day = 0 WHERE id = $2", [at, kid]);
    assert.equal((await linkFinish(env, k, await linkTicket(env, k, xAccount("kithe_fresh")))).json.changed, true);
    const kAfter = await loadUser(env.deps.db, kid);
    assert.deepEqual([kAfter.x_username, kAfter.restricted_at, kAfter.restricted_day], ["kithe_fresh", at, 0n]);
    assert.equal(isRestricted(env.deps, kAfter), true);
    assert.equal((await call<{ restricted: boolean }>(env, "GET", "/v1/rewards", undefined, auth(k))).json.restricted, true);

    // Named on the list but not marked yet: marked as the name changes, so the new name does not slip past it.
    const m = await readyUser(env, "Mallory", false);
    const mid = (await me(env, m.token)).id;
    restrict("mallory");
    assert.equal((await loadUser(env.deps.db, mid)).restricted_at, null);
    env.clock.advance(60n);
    assert.equal((await linkFinish(env, m, await linkTicket(env, m, xAccount("not_mallory")))).json.changed, true);
    const mAfter = await loadUser(env.deps.db, mid);
    assert.deepEqual([mAfter.x_username, mAfter.restricted_at], ["not_mallory", env.clock.now()]);
    assert.equal(isRestricted(env.deps, mAfter), true);

    // Someone not on the list is not marked by linking.
    const o = await readyUser(env, "other", false);
    assert.equal((await linkFinish(env, o, await linkTicket(env, o, xAccount("other_new")))).json.changed, true);
    assert.equal((await loadUser(env.deps.db, (await me(env, o.token)).id)).restricted_at, null);
  } finally {
    await env.close();
  }
});

test("link: a banned account cannot link, and an account that was banned meanwhile is refused at the end", async () => {
  const env = await makeEnv();
  try {
    const u = await readyUser(env, "alice", false);
    const t = await linkTicket(env, u, xAccount("alice_new"));
    await env.deps.db.query("UPDATE users SET banned = TRUE");
    const r = await linkFinish(env, u, t);
    assert.deepEqual([r.status, r.json.error], [403, "account_restricted"]);
    assert.equal((await me(env, u.token)).xUsername, "alice");
    const start = await call(env, "POST", "/v1/auth/x/link/start", { appChallenge: "A".repeat(43), nonce: "0".repeat(32), signature: `0x${"1".repeat(130)}` }, auth(u));
    assert.deepEqual([start.status, start.json.error], [403, "account_restricted"]);
  } finally {
    await env.close();
  }
});

test("link: with web mining on, a browser links through the web app's own return address", async () => {
  const env = await makeEnv({ env: { WEB_MINING: "true", WEB_AUTH_REDIRECT: "https://mine.example/", WEB_ORIGINS: "https://mine.example" } });
  try {
    const u = await readyUser(env, "alice", false);
    const proof = await linkProof(env, u);
    const appVerifier = randomBytes(32).toString("base64url");
    const r = await call<{ authorizeUrl: string }>(env, "POST", "/v1/auth/x/link/start", { appChallenge: pkceChallenge(appVerifier), client: "web", ...proof }, auth(u));
    assert.equal(r.status, 200);
    const back = await xCallback(env, new URL(r.json.authorizeUrl).searchParams.get("state")!, xAccount("alice_web"));
    assert.match(back.location ?? "", /^https:\/\/mine\.example\/#ticket=[A-Za-z0-9_-]{43}$/);
    const ticket = back.location!.split("#ticket=")[1]!;
    assert.equal((await linkFinish(env, u, { ticket, appVerifier })).json.xUsername, "alice_web");
  } finally {
    await env.close();
  }
  const off = await makeEnv();
  try {
    const u = await readyUser(off, "alice", false);
    const proof = await linkProof(off, u);
    const r = await call(off, "POST", "/v1/auth/x/link/start", { appChallenge: "A".repeat(43), client: "web", ...proof }, auth(u));
    assert.deepEqual([r.status, r.json.error], [403, "web_mining_unavailable"]);
  } finally {
    await off.close();
  }
});

test("an account's first wallet link is unchanged, and makes the wallet a key to the account", async () => {
  const env = await makeEnv();
  try {
    const u = await signUp(env, "alice");
    assert.equal((await walletSignIn(env, u.wallet)).json.error, "no_account_for_wallet");
    const s = await siwe(env, u);
    assert.equal((await call(env, "POST", "/v1/wallet/link", s, auth(u))).status, 200);
    assert.equal((await walletSignIn(env, u.wallet)).status, 200);
  } finally {
    await env.close();
  }
});
