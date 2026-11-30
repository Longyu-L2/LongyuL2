/** What the LONGYU Nodes tests share: an environment with Nodes on, a signing server, and quick records. */
import { randomUUID } from "node:crypto";
import { getAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { agentMessageHash } from "@longyu/node-proof";
import type { NodeProof } from "../src/services/node-chain.ts";
import { FakeNodeChain, NODES_ENV, START, auth, call, makeEnv, type TestEnv, type TestUser } from "./helpers.ts";

export const USDT = 10n ** 18n;
export const PER_DAY = 288n;

export async function nodesEnv(extra: Record<string, string> = {}, opts: { nodeProof?: NodeProof } = {}) {
  const chain = new FakeNodeChain();
  const env = await makeEnv({ env: { ...NODES_ENV, ...extra }, nodes: chain, ...opts });
  return { env, chain };
}

type Kind = "hello" | "challenge" | "proof";

/** A server's node key, and requests signed as the node software signs them. */
export function agent(env: TestEnv, key: Hex = generatePrivateKey()) {
  const account = privateKeyToAccount(key);
  /** `as` signs with another key; `ts` dates it; `after` changes the body once it is signed. */
  const send = async <T = Record<string, unknown>>(
    kind: Kind,
    fields: Record<string, unknown> = {},
    o: { as?: Hex; ts?: number; after?: Record<string, unknown> } = {},
  ) => {
    const body = { node: account.address, ts: o.ts ?? Number(env.clock.now()), ...fields };
    const signer = o.as ? privateKeyToAccount(o.as) : account;
    const sig = await signer.signMessage({ message: { raw: agentMessageHash(kind, body) } });
    return call<T>(env, "POST", `/v1/node-agent/${kind}`, { ...body, ...o.after, sig });
  };
  return {
    account,
    address: account.address,
    send,
    hello: (owner: string, version = "1.0.0") => send<{ status: string; licence?: { tokenId: number; season: number }; hosted?: number }>("hello", { owner, version }),
    challenge: () => send<{ slot: number; nonce: Hex; address: Address; expiresAt: number }>("challenge"),
  };
}
export type Agent = ReturnType<typeof agent>;

/** Answers the server's open challenge with a good proof at LONGYU's safe head (the fake check's form). */
export async function prove(env: TestEnv, chain: FakeNodeChain, a: Agent, fields: Record<string, unknown> = {}) {
  const c = await a.challenge();
  if (c.status !== 200) return c as unknown as { status: number; json: { ok: boolean; reason?: string; uptimeToday: number; error?: string } };
  const n = chain.l2Safe;
  const b = chain.l2Blocks.get(n) ?? chain.addBlock(n);
  return a.send<{ ok: boolean; reason?: string; uptimeToday: number; error?: string }>("proof", {
    nonce: c.json.nonce, blockNumber: Number(n), blockHash: b.hash, accountProof: [b.stateRoot, c.json.address],
    sync: { l1Head: 1, safeL2: Number(n), unsafeL2: Number(n) + 4 }, ...fields,
  });
}

export const userIdOf = async (env: TestEnv, u: TestUser): Promise<string> =>
  (await env.deps.db.query<{ user_id: string }>("SELECT user_id FROM wallets WHERE address = $1", [u.wallet.address])).rows[0]!.user_id;

/** A server that said hello for the user's wallet and that the user approved. */
export async function approvedServer(env: TestEnv, u: TestUser): Promise<Agent> {
  const a = agent(env);
  const h = await a.hello(u.wallet.address);
  if (h.status !== 200) throw new Error(`hello failed: ${JSON.stringify(h.json)}`);
  const r = await call(env, "POST", "/v1/nodes/approve", { node: a.address }, auth(u));
  if (r.status !== 200) throw new Error(`approve failed: ${JSON.stringify(r.json)}`);
  return a;
}

/** Records a Node as the indexer does. */
export async function giveNode(env: TestEnv, owner: { userId: string | null; wallet: Address }, tokenId: bigint, o: { kind?: "free" | "paid"; season?: number } = {}) {
  await env.deps.db.query(
    `INSERT INTO node_licenses (token_id, wallet, user_id, season, kind, tx_hash, log_index, block_number, created_at, mirror_wanted_at)
     VALUES ($1,$2,$3,$4,$5,$6,0,1,$7,$7)`,
    [tokenId, getAddress(owner.wallet), owner.userId, o.season ?? 1, o.kind ?? "paid", `0x${tokenId.toString(16).padStart(64, "0")}`, env.clock.now()],
  );
}
export const ownerOf = async (env: TestEnv, u: TestUser) => ({ userId: await userIdOf(env, u), wallet: u.wallet.address });

/** A server row as approval leaves it, for tests that only need it to exist. */
export async function serverOf(env: TestEnv, owner: { userId: string; wallet: Address }, o: { hosting?: string } = {}): Promise<Address> {
  const address = privateKeyToAccount(generatePrivateKey()).address;
  await env.deps.db.query(
    `INSERT INTO nodes (address, owner_wallet, user_id, status, version, first_seen, last_seen, approved_at, hosting, hosting_name, hosting_since)
     VALUES ($1,$2,$3,'active','1.0.0',$4,$4,$4,$5,$6,$7)`,
    [address, getAddress(owner.wallet), owner.userId, START, !!o.hosting, o.hosting ?? null, o.hosting ? START : null],
  );
  return address;
}

/** Marks a server's slots from..to (not including to) up, as accepted proofs would. */
export async function upSlots(env: TestEnv, server: string, from: bigint, to: bigint) {
  await env.deps.db.query(
    `INSERT INTO node_challenges (id, node, slot, day, nonce, address, created_at, expires_at, answered_at, outcome)
     SELECT gen_random_uuid(), $1, s, s / $4, '0x' || md5(s::text) || md5(s::text), '0x0000000000000000000000000000000000000001', 0, 0, 0, 'accepted'
     FROM generate_series($2::bigint, $3::bigint - 1) AS s`,
    [server, from, to, PER_DAY],
  );
}

/** A Node run on a server over slots from..to (null: still running). */
export async function runOn(
  env: TestEnv,
  tokenId: bigint,
  server: string,
  o: { mode?: "own" | "operator"; owner?: string | null; operator?: string | null; from: bigint; to?: bigint | null },
) {
  await env.deps.db.query(
    `INSERT INTO node_runs (id, token_id, server, mode, owner_user, operator_user, from_slot, to_slot, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0)`,
    [randomUUID(), tokenId, server, o.mode ?? "own", o.owner ?? null, o.operator ?? null, o.from, o.to ?? null],
  );
}

/** Mining sessions credited to these days, from the user's own device. */
export async function minedOn(env: TestEnv, userId: string, days: bigint[]) {
  if (!days.length) return;
  await env.deps.db.query(
    `INSERT INTO mining_sessions (id, user_id, device_id, started_at, credited_day, ip, wallet_address)
     SELECT gen_random_uuid(), $1, (SELECT id FROM devices WHERE user_id = $1 LIMIT 1), $2 + d * 86400 + 60, d, '10.0.0.1', (SELECT address FROM wallets WHERE user_id = $1)
     FROM unnest($3::bigint[]) AS d`,
    [userId, START, days],
  );
}

let members = 0;
/** An account made straight in the database, with the history the admins' account facts read. */
export async function member(
  env: TestEnv,
  o: { joinedAt?: bigint; days?: bigint[]; tier?: number; claimed?: boolean; referredBy?: string; tasks?: number; banned?: boolean; restricted?: boolean },
): Promise<{ id: string; wallet: Address }> {
  const id = randomUUID();
  const n = ++members;
  const wallet = privateKeyToAccount(generatePrivateKey()).address;
  await env.deps.db.query(
    `INSERT INTO users (id, x_id, x_username, handle, tier, referral_code, referred_by, banned, banned_day, restricted_at, restricted_day, created_at)
     VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [id, `m${n}-${id}`, `member${n}_${id.slice(0, 4)}`, o.tier ?? 1, `R${n}${id.slice(0, 6)}`, o.referredBy ?? null, o.banned ?? false, o.banned ? 0 : null,
      o.restricted ? 1 : null, o.restricted ? 0 : null, o.joinedAt ?? START + 60n],
  );
  await env.deps.db.query("INSERT INTO wallets (user_id, address, linked_at, change_available_at) VALUES ($1,$2,0,0)", [id, wallet]);
  await env.deps.db.query(
    "INSERT INTO devices (id, user_id, platform, install_id, attested_at, created_at, last_seen_at) VALUES ($1,$2,'android',$3,1,0,0)",
    [randomUUID(), id, `install-member-${id}`],
  );
  await minedOn(env, id, o.days ?? []);
  if (o.claimed ?? true) await env.deps.db.query("INSERT INTO claimed_onchain (address, cumulative) VALUES ($1, 1)", [wallet]);
  for (let i = 0; i < (o.tasks ?? 0); i++) {
    await env.deps.db.query("INSERT INTO social_tasks (user_id, task, opened_at, done_at, day) VALUES ($1,$2,0,1,0)", [id, `like-${i + 1}`]);
  }
  return { id, wallet };
}
