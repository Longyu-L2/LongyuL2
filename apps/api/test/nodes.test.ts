/** LONGYU Nodes: the sale's figures, the pass, the admins' account facts and the free and discount lists (docs/NODES.md). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { concat, encodeAbiParameters, getAddress, keccak256, recoverAddress, stringToBytes, verifyTypedData, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { clearNodeCache } from "../src/modules/nodes.ts";
import { nodePassTypedData } from "../src/services/node-chain.ts";
import {
  ADMIN_KEYS, DAY, NODE_LICENCE, NODE_MIRROR, NODE_OPS, NODE_PASS_KEY, NODE_SALE, NODE_VAULT, START, auth, call, makeEnv, raw, readyUser, type TestEnv, type TestUser,
} from "./helpers.ts";
import { USDT, agent, giveNode, member, minedOn, nodesEnv, ownerOf, userIdOf } from "./node-helpers.ts";

const admin = (name: "alice" | "bob") => ({ "x-admin-key": ADMIN_KEYS[name] });
const PASS_SIGNER = privateKeyToAccount(NODE_PASS_KEY).address;
const POOL = (300_000_000n * 10n ** 18n).toString();

type PassBody = { wallet: string; kind: 0 | 1; discountBps: number; quantity: number; nonce: string; deadline: number };
type Pass = { pass: PassBody; signature: Hex; sale: string; chainId: number; seasonId: number | null; price: { usdt: string; bnbWei: string } | null };
const pass = (env: TestEnv, u: TestUser, kind: "buy" | "free" = "buy", quantity?: number) =>
  call<Pass & { error?: string }>(env, "POST", "/v1/nodes/pass", { kind, ...(quantity === undefined ? {} : { quantity }) }, auth(u));
const mine = (env: TestEnv, u: TestUser) => call<Record<string, unknown>>(env, "GET", "/v1/nodes", undefined, auth(u));

/** The pass's EIP-712 digest, built by hand as NodeSale builds it. */
function passDigest(sale: Hex, p: PassBody): Hex {
  const domainType = keccak256(stringToBytes("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"));
  const domain = keccak256(encodeAbiParameters(
    [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "address" }],
    [domainType, keccak256(stringToBytes("LONGYU Node Sale")), keccak256(stringToBytes("1")), 56n, sale],
  ));
  const passType = keccak256(stringToBytes("Pass(address wallet,uint8 kind,uint16 discountBps,uint16 quantity,uint256 nonce,uint256 deadline)"));
  const struct = keccak256(encodeAbiParameters(
    [{ type: "bytes32" }, { type: "address" }, { type: "uint8" }, { type: "uint16" }, { type: "uint16" }, { type: "uint256" }, { type: "uint256" }],
    [passType, p.wallet as Hex, p.kind, p.discountBps, p.quantity, BigInt(p.nonce), BigInt(p.deadline)],
  ));
  return keccak256(concat(["0x1901", domain, struct]));
}
const signedByPassKey = async (r: Pass) => (await recoverAddress({ hash: passDigest(NODE_SALE, r.pass), signature: r.signature })) === PASS_SIGNER;

test("nodes: off by default, everything says so and nothing is given", async () => {
  const env = await makeEnv();
  try {
    const stats = await call(env, "GET", "/v1/nodes/stats");
    assert.deepEqual(stats.json, {
      enabled: false, sale: null, seasons: [], free: { cap: 0, claimed: 0 }, licences: 0, online: 0, vault: null, ops: null, rewardsTotal: "0", rewardPool: POOL, nodeTerm: null,
    });
    const u = await readyUser(env, "a");
    const r = await mine(env, u);
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.blocked, r.json.offer, r.json.canBuy, r.json.licences, r.json.nodes, r.json.boostTodayBps, r.json.wallet],
      ["sale_off", null, 0, [], [], 0, u.wallet.address]);
    assert.deepEqual([r.json.rewards, r.json.operatorRewards], [{ today: "0", total: "0" }, { today: "0", total: "0" }]);
    assert.deepEqual([(await pass(env, u)).status, (await pass(env, u)).json.error], [403, "nodes_off"]);
    const a = agent(env);
    assert.deepEqual([(await a.hello(u.wallet.address)).status, (await a.hello(u.wallet.address)).json], [403, { error: "nodes_off" }]);
    assert.equal((await call(env, "POST", "/v1/nodes/approve", { node: a.address }, auth(u))).json.error, "nodes_off");
    assert.deepEqual((await call(env, "GET", "/v1/nodes/operators")).json, { operators: [] });
    const status = await call<{ nodeBps: number }>(env, "GET", "/v1/mining/status", undefined, auth(u));
    assert.equal(status.json.nodeBps, 0);
  } finally {
    await env.close();
  }
});

test("nodes: settings are checked when Nodes are on", async () => {
  const { loadConfig } = await import("../src/config.ts");
  const base = {
    JWT_SECRET: "test-secret-0123456789-0123456789-xyz", RPC_URL: "http://127.0.0.1:1", CHAIN_ID: "31337",
    DISTRIBUTOR_ADDRESS: "0x000000000000000000000000000000000000D157", NODE_ENV: "test",
  };
  assert.throws(() => loadConfig({ ...base, NODES_ENABLED: "true" }), /NODES_ENABLED needs NODE_SALE_ADDRESS, NODE_LICENCE_ADDRESS, NODE_SALE_START_BLOCK, L1_RPC_URL/);
  const on = { ...base, NODES_ENABLED: "true", NODE_SALE_ADDRESS: NODE_SALE, NODE_LICENCE_ADDRESS: NODE_LICENCE, NODE_SALE_START_BLOCK: "1", L1_WATCH: "batcher:0x0000000000000000000000000000000000000B47" };
  assert.throws(() => loadConfig({ ...on, L1_RPC_URL: "https://bsc-dataseed.bnbchain.org" }), /eth_getLogs/);
  const c = loadConfig({ ...on, L1_RPC_URL: "https://bsc.example" });
  assert.deepEqual(
    [c.NODE_BOOST_BPS, c.NODE_FULL_UPTIME_BPS, c.NODE_MIN_UPTIME_BPS, c.NODE_SLOT_SECONDS, c.NODE_MAX_LAG_BLOCKS, c.NODE_FREE_COUNT, c.NODE_DISCOUNT_COUNT, c.NODE_DISCOUNT_BPS],
    [10_000, 10_000, 0, 300, 2_400, 200, 1_000, 3_000],
  );
  assert.deepEqual([c.NODE_DAILY_REWARD, c.NODE_REWARD_POOL, c.NODE_OPERATOR_MAX, c.NODE_OPERATOR_FEE_BPS], [500n * 10n ** 18n, 300_000_000n * 10n ** 18n, 100, 1_000]);
  assert.throws(() => loadConfig({ ...base, NODE_SLOT_SECONDS: "7" }));
  assert.throws(() => loadConfig({ ...base, NODE_FULL_UPTIME_BPS: "9000", NODE_MIN_UPTIME_BPS: "9500" }), /NODE_MIN_UPTIME_BPS/);
  assert.throws(() => loadConfig({ ...base, NODE_DISCOUNT_BPS: "3001" }));
  // The pass and mirror keys are raw keys: refused next to the signer service, as the others are.
  const key = `0x${"1d".repeat(32)}`;
  assert.throws(() => loadConfig({ ...base, SIGNER_URL: "http://signer.railway.internal:8080", SIGNER_TOKEN: "t".repeat(40), NODE_PASS_SIGNER_KEY: key }), /SIGNER_URL replaces/);
  assert.throws(() => loadConfig({ ...base, SIGNER_URL: "http://signer.railway.internal:8080", SIGNER_TOKEN: "t".repeat(40), NODE_MIRROR_KEY: key }), /SIGNER_URL replaces/);
});

test("nodes: a season replaced at a lower price shows as the season it carries on", async () => {
  const { env, chain } = await nodesEnv({ NODE_SEASON_FOLDS: "1:2" });
  try {
    // Season 1 ended early after 58 Nodes; season 2 sells the rest at 15% off until the same end.
    chain.addSeason({ start: START - DAY, end: START, cap: 58, sold: 58, priceUsd: 15n * USDT });
    chain.addSeason({ start: START, end: START + 3n * DAY, cap: 942, sold: 10, priceUsd: 1275n * USDT / 100n });
    chain.addSeason({ start: START + 3n * DAY, end: START + 10n * DAY, cap: 1_500, priceUsd: 19n * USDT });
    const seasons = (await call<{ seasons: Record<string, unknown>[] }>(env, "GET", "/v1/nodes/stats")).json.seasons;
    assert.deepEqual(seasons.map((s) => [s.id, s.n, s.cap, s.sold, s.priceUsd, s.fullPriceUsd]), [
      [2, 1, 1_000, 68, (1275n * USDT / 100n).toString(), (15n * USDT).toString()],
      [3, 2, 1_500, 0, (19n * USDT).toString(), null],
    ]);
  } finally {
    await env.close();
  }
});

test("nodes: the public figures, read from the sale on BSC", async () => {
  const { env, chain } = await nodesEnv({ NODE_MIRROR_ADDRESS: NODE_MIRROR });
  try {
    chain.addSeason({ start: START - DAY, end: START + 30n * DAY, cap: 1_000, sold: 12, priceUsd: 15n * USDT });
    chain.addSeason({ start: START + 40n * DAY, end: START + 80n * DAY, cap: 1_500, priceUsd: 19n * USDT });
    chain.addSeason({ start: START + 80n * DAY, end: START + 120n * DAY, cap: 1_500, priceUsd: 25n * USDT });
    Object.assign(chain.snapshot, { freeClaimed: 3, totalSupply: 15, vaultBnb: 7n * 10n ** 17n, vaultUsdt: 140n * USDT });
    const r = await call(env, "GET", "/v1/nodes/stats");
    assert.deepEqual(r.json, {
      enabled: true,
      sale: { address: NODE_SALE, licence: NODE_LICENCE, chainId: 56, usdt: "0x55d398326f99059fF775485246999027B3197955", mirror: NODE_MIRROR },
      seasons: [
        { id: 1, n: 1, start: Number(START - DAY), end: Number(START + 30n * DAY), cap: 1_000, sold: 12, priceUsd: (15n * USDT).toString(), fullPriceUsd: null, open: true },
        { id: 2, n: 2, start: Number(START + 40n * DAY), end: Number(START + 80n * DAY), cap: 1_500, sold: 0, priceUsd: (19n * USDT).toString(), fullPriceUsd: null, open: false },
        { id: 3, n: 3, start: Number(START + 80n * DAY), end: Number(START + 120n * DAY), cap: 1_500, sold: 0, priceUsd: (25n * USDT).toString(), fullPriceUsd: null, open: false },
      ],
      free: { cap: 200, claimed: 3 },
      licences: 15,
      online: 0,
      vault: { address: NODE_VAULT, bnb: (7n * 10n ** 17n).toString(), usdt: (140n * USDT).toString() },
      ops: { address: NODE_OPS },
      rewardsTotal: "0",
      rewardPool: POOL,
      nodeTerm: null,
    });
    // A season ended early has its cap cut to what it sold: it is no longer open.
    chain.snapshot.seasons[0]!.cap = 12;
    clearNodeCache(env.deps);
    assert.equal(((await call<{ seasons: { open: boolean }[] }>(env, "GET", "/v1/nodes/stats")).json.seasons[0]!).open, false);
    chain.snapshot.seasons[0]!.cap = 1_000;
    clearNodeCache(env.deps);
    await call(env, "GET", "/v1/nodes/stats");
    // Read at most every 30 seconds; BSC out of reach, the last reading stands.
    chain.snapshot.paused = true;
    chain.saleDown = true;
    env.clock.advance(31n);
    assert.equal(((await call<{ seasons: { open: boolean }[] }>(env, "GET", "/v1/nodes/stats")).json.seasons[0]!).open, true);
    chain.saleDown = false;
    clearNodeCache(env.deps);
    const paused = await call<{ seasons: { open: boolean }[] }>(env, "GET", "/v1/nodes/stats");
    assert.deepEqual(paused.json.seasons.map((s) => s.open), [false, false, false]);
    // Never read at all: what the API knows itself.
    clearNodeCache(env.deps);
    chain.saleDown = true;
    const blind = await call<Record<string, unknown>>(env, "GET", "/v1/nodes/stats");
    assert.deepEqual([blind.json.seasons, blind.json.vault, blind.json.free, blind.json.licences], [[], null, { cap: 200, claimed: 0 }, 0]);
  } finally {
    await env.close();
  }
});

test("nodes: a pass for the account's own wallet, with its quantity and a nonce never used before, signed as the sale checks it", async () => {
  const { env, chain } = await nodesEnv();
  try {
    chain.addSeason({ start: START - DAY, end: START + 30n * DAY, cap: 1_000, sold: 990, priceUsd: 15n * USDT });
    const u = await readyUser(env, "a");
    const view = await mine(env, u);
    assert.deepEqual([view.json.blocked, view.json.offer, view.json.canBuy], [null, { kind: "full", discountBps: 0 }, 10]);
    const r = await pass(env, u);
    assert.equal(r.status, 200);
    const deadline = Number(env.clock.now() + 900n);
    assert.deepEqual({ ...r.json.pass, nonce: undefined }, { wallet: u.wallet.address, kind: 0, discountBps: 0, quantity: 1, nonce: undefined, deadline });
    assert.match(r.json.pass.nonce, /^\d{1,78}$/);
    assert.ok(BigInt(r.json.pass.nonce) < 2n ** 256n);
    assert.deepEqual([r.json.sale, r.json.chainId, r.json.seasonId], [NODE_SALE, 56, 1]);
    assert.deepEqual(r.json.price, { usdt: (15n * USDT).toString(), bnbWei: ((15n * USDT) / 600n).toString() });
    assert.match(r.json.signature, /^0x[0-9a-f]{130}$/);
    // The exact bytes NodeSale hashes: domain ("LONGYU Node Sale", "1", 56, the sale) and the Pass type.
    assert.equal(await signedByPassKey(r.json), true);
    const typed = nodePassTypedData(NODE_SALE, { ...r.json.pass, wallet: r.json.pass.wallet as Hex, nonce: BigInt(r.json.pass.nonce), deadline: BigInt(deadline) });
    assert.equal(await verifyTypedData({ address: PASS_SIGNER, ...typed, signature: r.json.signature }), true);
    // Not good for another wallet, quantity, discount or nonce.
    for (const other of [
      { ...r.json.pass, wallet: privateKeyToAccount(`0x${"7".repeat(64)}`).address }, { ...r.json.pass, quantity: 2 },
      { ...r.json.pass, discountBps: 3_000 }, { ...r.json.pass, nonce: (BigInt(r.json.pass.nonce) + 1n).toString() },
    ]) {
      assert.notEqual(await recoverAddress({ hash: passDigest(NODE_SALE, other), signature: r.json.signature }), PASS_SIGNER);
    }
    // Several in one pass, priced for them all; never more than the season has left.
    const three = await pass(env, u, "buy", 3);
    assert.deepEqual([three.json.pass.quantity, three.json.price?.usdt], [3, (45n * USDT).toString()]);
    assert.equal(await signedByPassKey(three.json), true);
    assert.notEqual(three.json.pass.nonce, r.json.pass.nonce);
    const over = await pass(env, u, "buy", 11);
    assert.deepEqual([over.status, over.json.error], [400, "quantity_too_large"]);
    chain.snapshot.seasons[0]!.sold = 998;
    clearNodeCache(env.deps);
    assert.equal((await mine(env, u)).json.canBuy, 2);
    assert.equal((await pass(env, u, "buy", 3)).json.error, "quantity_too_large");
    assert.equal((await pass(env, u, "buy", 2)).status, 200);
    const kept = (await env.deps.db.query<{ wallet: string; kind: number; quantity: number; nonce: string }>("SELECT wallet, kind, quantity, nonce FROM node_passes ORDER BY created_at, quantity")).rows;
    assert.deepEqual(kept.map((p) => [p.wallet, p.kind, p.quantity]), [[u.wallet.address, 0, 1], [u.wallet.address, 0, 2], [u.wallet.address, 0, 3]]);
    assert.equal(new Set(kept.map((p) => p.nonce)).size, 3);
  } finally {
    await env.close();
  }
});

test("nodes: with the BNB price feed unusable, a buy is priced in USDT only", async () => {
  const { env, chain } = await nodesEnv();
  try {
    chain.addSeason({ start: START - DAY, end: START + 30n * DAY, cap: 1_000, priceUsd: 15n * USDT });
    chain.feedDown = true;
    const u = await readyUser(env, "a");
    const r = await pass(env, u);
    assert.deepEqual([r.status, r.json.price], [200, { usdt: (15n * USDT).toString(), bnbWei: "0" }]);
  } finally {
    await env.close();
  }
});

test("nodes: an account may hold several Nodes, up to the wallet limit the sale counts (its free one included)", async () => {
  const { env, chain } = await nodesEnv();
  try {
    chain.addSeason({ start: START - DAY, end: START + 30n * DAY, cap: 1_000, priceUsd: 15n * USDT });
    chain.snapshot.maxPerWallet = 3;
    const u = await readyUser(env, "a");
    const owner = await ownerOf(env, u);
    const key = u.wallet.address.toLowerCase();
    await giveNode(env, owner, 1n, { kind: "free", season: 0 });
    await giveNode(env, owner, 2n);
    chain.bought.set(key, 2);
    const view = await mine(env, u);
    assert.deepEqual([view.json.blocked, view.json.canBuy], [null, 1]);
    assert.deepEqual((view.json.licences as { tokenId: number; kind: string }[]).map((l) => [l.tokenId, l.kind]), [[1, "free"], [2, "paid"]]);
    assert.equal((await pass(env, u, "buy", 2)).json.error, "quantity_too_large");
    assert.equal((await pass(env, u)).status, 200);
    // The sale has minted a third to the wallet, before the indexer has recorded it.
    chain.bought.set(key, 3);
    clearNodeCache(env.deps);
    const full = await mine(env, u);
    assert.deepEqual([full.json.blocked, full.json.offer, full.json.canBuy], ["wallet_full", null, 0]);
    assert.deepEqual([(await pass(env, u)).status, (await pass(env, u)).json.error], [409, "wallet_full"]);
    // BSC out of reach: the last readings stand.
    chain.saleDown = true;
    env.clock.advance(31n);
    assert.equal((await mine(env, u)).json.blocked, "wallet_full");
  } finally {
    await env.close();
  }
});

test("nodes: a pass is refused for every reason the design lists", async () => {
  const { env, chain } = await nodesEnv();
  try {
    const u = await readyUser(env, "a");
    const id = await userIdOf(env, u);
    const refused = async (code: string, status: number, kind: "buy" | "free" = "buy") => {
      const r = await pass(env, u, kind);
      assert.deepEqual([r.status, r.json.error], [status, code], code);
    };
    // No open season for a buy; no free Node without a place on the free list.
    await refused("no_open_season", 409);
    await refused("not_eligible", 403, "free");
    assert.equal((await pass(env, u, "free", 2)).json.error, "quantity_too_large");
    chain.addSeason({ start: START - DAY, end: START + 30n * DAY, cap: 1_000, priceUsd: 15n * USDT });
    // Paused, or BSC out of reach.
    chain.snapshot.paused = true;
    await refused("nodes_off", 403);
    assert.equal((await mine(env, u)).json.blocked, "sale_off");
    chain.snapshot.paused = false;
    chain.saleDown = true;
    await refused("nodes_unavailable", 503);
    chain.saleDown = false;
    clearNodeCache(env.deps);
    // Banned, restricted, not past the device check.
    for (const [sql, blocked] of [
      ["UPDATE users SET banned = TRUE WHERE id = $1", "banned"],
      ["UPDATE users SET restricted_at = 1 WHERE id = $1", "restricted"],
      ["UPDATE users SET tier = 0 WHERE id = $1", "not_checked"],
    ] as const) {
      await env.deps.db.query(sql, [id]);
      await refused("not_eligible", 403);
      assert.deepEqual([(await mine(env, u)).json.blocked, (await mine(env, u)).json.offer, (await mine(env, u)).json.canBuy], [blocked, null, 0]);
      await env.deps.db.query("UPDATE users SET banned = FALSE, restricted_at = NULL, tier = 2 WHERE id = $1", [id]);
    }
    await env.deps.db.query("UPDATE devices SET attested_at = NULL WHERE user_id = $1", [id]);
    await refused("not_eligible", 403);
    await env.deps.db.query("UPDATE devices SET attested_at = $2 WHERE user_id = $1", [id, env.clock.now()]);
    // A buy at the season's price has no device or daily limit: a second account on the same phone
    // buys too, and an account may ask again and again (a buy that did not go through is tried again).
    assert.equal((await pass(env, u)).status, 200);
    const b = await readyUser(env, "b", true, u.installId);
    assert.equal((await pass(env, b)).status, 200);
    for (let i = 1; i < 15; i++) assert.equal((await pass(env, u)).status, 200);
  } finally {
    await env.close();
  }
});

test("nodes: without the pass key the sale is off for this API", async () => {
  const { env, chain } = await nodesEnv({ NODE_PASS_SIGNER_KEY: "" });
  try {
    chain.addSeason({ start: START - DAY, end: START + 30n * DAY, cap: 1_000, priceUsd: 15n * USDT });
    const u = await readyUser(env, "a");
    assert.deepEqual([(await pass(env, u)).status, (await pass(env, u)).json.error], [403, "nodes_off"]);
    assert.equal((await mine(env, u)).json.blocked, "sale_off");
  } finally {
    await env.close();
  }
});

const lists = (env: TestEnv, by: "alice" | "bob", free: string[], discount: string[] = []) =>
  call<Record<string, unknown> & { id: string; error?: string }>(env, "POST", "/v1/admin/nodes/allocations", { free, discount }, admin(by));
const approve = (env: TestEnv, by: "alice" | "bob", id: string) =>
  call<Record<string, unknown> & { error?: string }>(env, "POST", `/v1/admin/nodes/allocations/${id}/approve`, {}, admin(by));

test("lists: one admin submits the free and discount lists, another approves; one free Node an account, the discount on one Node", async () => {
  const { env, chain } = await nodesEnv({ NODE_FREE_COUNT: "2", NODE_DISCOUNT_COUNT: "2" });
  try {
    chain.addSeason({ start: START - DAY, end: START + 30n * DAY, cap: 1_000, priceUsd: 15n * USDT });
    const [a, b, c] = [await readyUser(env, "a"), await readyUser(env, "b"), await readyUser(env, "c")];
    const [ia, ic] = [await userIdOf(env, a), await userIdOf(env, c)];
    const made = await lists(env, "alice", [ic], [ia]);
    assert.deepEqual({ ...made.json, id: undefined }, { id: undefined, status: "pending", free: 1, discount: 1 });
    // Not before it is approved, and never by the admin who made it.
    assert.deepEqual((await mine(env, c)).json.offer, { kind: "full", discountBps: 0 });
    assert.deepEqual([(await approve(env, "alice", made.json.id)).status, (await approve(env, "alice", made.json.id)).json.error], [403, "second_admin_required"]);
    assert.deepEqual((await approve(env, "bob", made.json.id)).json, { id: made.json.id, status: "approved" });
    assert.equal((await approve(env, "bob", made.json.id)).json.error, "allocation_not_pending");

    // Each account sees its own offer, and nothing else says who is on a list.
    assert.deepEqual((await mine(env, c)).json.offer, { kind: "free", discountBps: 0 });
    assert.deepEqual((await mine(env, a)).json.offer, { kind: "discount", discountBps: 3_000 });
    assert.deepEqual((await mine(env, b)).json.offer, { kind: "full", discountBps: 0 });
    const overview = await call<Record<string, unknown>>(env, "GET", "/v1/admin/nodes", undefined, admin("bob"));
    assert.deepEqual(overview.json, {
      licences: 0, free: { cap: 200, claimed: 0 }, nodes: { active: 0, pending: 0, online: 0 },
      runs: { total: 0, paid: 0, setUp: 0, notSetUp: 0, paidNotSetUp: 0, own: 0, operator: 0, proving: 0, helloOnly: 0, silent: 0 },
      servers: { proving: 0, helloOnly: 0, silent: 0 },
      notProving: { provingVersions: {}, helloOnly: { versions: {}, behind: {}, bscBehind: 0 }, silent: { versions: {}, lastSeen: {} } },
      allocations: [{ id: made.json.id, status: "approved", requestedBy: "alice", approvedBy: "bob", createdAt: Number(env.clock.now()), free: 1, discount: 1 }],
      rewardsTotal: "0", rewardPool: POOL,
    });
    assert.ok(!JSON.stringify(overview.json).includes(ia) && !JSON.stringify(await call(env, "GET", "/v1/nodes/stats")).includes(ia));

    const free = await pass(env, c, "free");
    assert.equal(free.status, 200);
    assert.deepEqual([free.json.pass.kind, free.json.pass.discountBps, free.json.pass.quantity, free.json.seasonId, free.json.price], [1, 0, 1, null, null]);
    assert.equal(await signedByPassKey(free.json), true);
    // The discount is for one Node: a pass for one carries it, a pass for several does not.
    const cut = await pass(env, a);
    assert.deepEqual([cut.json.pass.kind, cut.json.pass.discountBps, cut.json.pass.quantity, cut.json.price?.usdt], [0, 3_000, 1, ((15n * USDT * 7n) / 10n).toString()]);
    assert.equal(await signedByPassKey(cut.json), true);
    const two = await pass(env, a, "buy", 2);
    assert.deepEqual([two.json.pass.discountBps, two.json.price?.usdt], [0, (30n * USDT).toString()]);
    assert.equal((await pass(env, a, "free")).json.error, "not_eligible");
    assert.equal((await pass(env, b)).json.pass.discountBps, 0);
    // The daily limit guards only what is given away: past it the discount is dropped, a buy still goes ahead.
    for (let i = 2; i < 10; i++) await pass(env, a, "buy", 2);
    const capped = await pass(env, a);
    assert.deepEqual([capped.status, capped.json.pass.discountBps], [200, 0]);
    // Once the discounted Node is recorded the discount is used: more are at the full price.
    await giveNode(env, await ownerOf(env, a), 7n);
    await env.deps.db.query("UPDATE node_licenses SET discount_bps = 3000 WHERE token_id = 7");
    await env.deps.db.query("UPDATE node_allocations SET used_at = 1, used_token_id = 7 WHERE user_id = $1", [ia]);
    assert.deepEqual((await mine(env, a)).json.offer, { kind: "full", discountBps: 0 });
    // The free Node once an account: claimed by its wallet on-chain, or recorded here.
    chain.claimedFree.add(c.wallet.address.toLowerCase());
    assert.equal((await pass(env, c, "free")).json.error, "not_eligible");
    chain.claimedFree.clear();
    await giveNode(env, await ownerOf(env, c), 8n, { kind: "free", season: 0 });
    assert.equal((await pass(env, c, "free")).json.error, "not_eligible");
    assert.deepEqual((await mine(env, c)).json.offer, { kind: "full", discountBps: 0 });
    await env.deps.db.query("DELETE FROM node_licenses WHERE token_id = 8");
    // Once the free Nodes are all claimed, a place on the free list buys at the full price.
    chain.snapshot.freeClaimed = chain.snapshot.freeCap;
    clearNodeCache(env.deps);
    assert.deepEqual((await mine(env, c)).json.offer, { kind: "full", discountBps: 0 });
    assert.equal((await call(env, "GET", "/v1/admin/nodes")).status, 401);
    assert.equal((await call(env, "GET", "/v1/admin/nodes/candidates")).status, 401);
  } finally {
    await env.close();
  }
});

test("lists: refused ids are named; no id on both lists; the caps count every approved list", async () => {
  const { env } = await nodesEnv({ NODE_FREE_COUNT: "2", NODE_DISCOUNT_COUNT: "1" });
  try {
    const ok1 = await member(env, {});
    const ok2 = await member(env, {});
    const ok3 = await member(env, {});
    const banned = await member(env, { banned: true, tier: 0 });
    const restricted = await member(env, { restricted: true });
    const unchecked = await member(env, { tier: 0 });
    const nobody = "00000000-0000-4000-8000-00000000abcd";
    const refused = await lists(env, "alice", [ok1.id, banned.id, nobody], [restricted.id, unchecked.id]);
    assert.equal(refused.status, 400);
    assert.deepEqual(refused.json, { error: "allocation_refused", unknown: [nobody], banned: [banned.id], restricted: [restricted.id], notChecked: [unchecked.id], listed: [] });
    const overlap = await lists(env, "alice", [ok1.id], [ok1.id]);
    assert.deepEqual([overlap.status, overlap.json], [400, { error: "allocation_overlap", ids: [ok1.id] }]);
    assert.equal((await lists(env, "alice", [], [])).json.error, "allocation_empty");
    const big = await lists(env, "alice", [ok1.id, ok2.id, ok3.id]);
    assert.deepEqual([big.status, big.json], [400, { error: "allocation_too_large", free: { asked: 3, room: 2 }, discount: { asked: 0, room: 1 } }]);

    // Two lists made side by side: the second to be approved finds the first's places taken.
    const first = await lists(env, "alice", [ok1.id], [ok2.id]);
    const second = await lists(env, "alice", [ok3.id, ok1.id]);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal((await approve(env, "bob", first.json.id)).status, 200);
    const late = await approve(env, "bob", second.json.id);
    assert.deepEqual([late.status, late.json], [409, { error: "allocation_too_large", free: { asked: 2, room: 1 }, discount: { asked: 0, room: 0 } }]);
    // Already on an approved list of the same kind.
    const again = await lists(env, "alice", [ok1.id]);
    assert.deepEqual([again.json.error, again.json.listed], ["allocation_refused", [ok1.id]]);
    // A free place and a discount are separate: the one on the discount list may also be on a free list.
    const more = await lists(env, "alice", [ok2.id]);
    assert.equal(more.status, 200);
    assert.equal((await approve(env, "bob", more.json.id)).status, 200);
    assert.deepEqual((await lists(env, "alice", [ok3.id])).json, { error: "allocation_too_large", free: { asked: 1, room: 0 }, discount: { asked: 0, room: 0 } });
  } finally {
    await env.close();
  }
});

test("candidates: plain facts about each account with a wallet, a page at a time", async () => {
  const env = await makeEnv();
  try {
    env.clock.at(4n, 600n);
    const made = [
      await member(env, { days: [0n, 1n, 2n] }),
      await member(env, { days: [], claimed: false, tier: 0 }),
      await member(env, { days: [3n], banned: true, tier: 0 }),
      await member(env, { days: [1n, 3n], restricted: true }),
      await member(env, { days: [0n, 1n, 2n, 3n] }),
    ];
    // A watch flag still open is not clean; a hold an admin cleared is.
    await env.deps.db.query("INSERT INTO flags (id, user_id, kind, severity, status, day, created_at) VALUES (gen_random_uuid(), $1, 'ip_cluster', 'watch', 'open', 1, 0)", [made[4]!.id]);
    await env.deps.db.query("INSERT INTO flags (id, user_id, kind, severity, status, day, created_at) VALUES (gen_random_uuid(), $1, 'shared_device', 'hold', 'cleared', 1, 0)", [made[0]!.id]);
    await env.deps.db.query("UPDATE users SET x_id = 'email:' || id WHERE id = $1", [made[1]!.id]);
    type Row = { userId: string; xId: string | null; xUsername: string | null; wallet: string; joinedAt: number; daysMined: number; lastMinedDay: number | null; claimed: boolean; checked: boolean; clean: boolean };
    const page = (q: string) => call<{ rows: Row[]; next: string | null }>(env, "GET", `/v1/admin/nodes/candidates${q}`, undefined, admin("alice"));
    const all = (await page("")).json;
    assert.equal(all.next, null);
    const sorted = [...made].sort((x, y) => (x.id < y.id ? -1 : 1));
    assert.deepEqual(all.rows.map((r) => r.userId), sorted.map((m) => m.id));
    const by = new Map(all.rows.map((r) => [r.userId, r]));
    const fact = (i: number) => { const r = by.get(made[i]!.id)!; return [r.daysMined, r.lastMinedDay, r.claimed, r.checked, r.clean]; };
    assert.deepEqual(fact(0), [3, 2, true, true, true]);
    assert.deepEqual(fact(1), [0, null, false, false, true]);
    assert.deepEqual(fact(2), [1, 3, true, false, false]);
    assert.deepEqual(fact(3), [2, 3, true, true, false]);
    assert.deepEqual(fact(4), [4, 3, true, true, false]);
    const r0 = by.get(made[0]!.id)!;
    assert.deepEqual([r0.wallet, r0.joinedAt, typeof r0.xId, r0.xUsername !== null], [made[0]!.wallet, Number(START + 60n), "string", true]);
    assert.equal(by.get(made[1]!.id)!.xId, null);
    // Two at a time.
    const p1 = (await page("?limit=2")).json;
    assert.deepEqual([p1.rows.map((r) => r.userId), p1.next], [sorted.slice(0, 2).map((m) => m.id), sorted[1]!.id]);
    const p2 = (await page(`?limit=2&after=${p1.next}`)).json;
    const p3 = (await page(`?limit=2&after=${p2.next}`)).json;
    assert.deepEqual([...p2.rows, ...p3.rows].map((r) => r.userId), sorted.slice(2).map((m) => m.id));
    assert.equal(p3.next, null);
    assert.equal((await page("?limit=5001")).status, 400);
  } finally {
    await env.close();
  }
});

test("nodes: the chain snapshot is a redirect to the object, signed for an hour; none without the bucket's keys", async () => {
  const off = await nodesEnv();
  try {
    assert.equal((await raw(off.env, "/v1/node-snapshot")).status, 404);
  } finally {
    await off.env.close();
  }
  const { env } = await nodesEnv({
    SNAPSHOT_S3_ENDPOINT: "https://example-account.r2.cloudflarestorage.com",
    SNAPSHOT_S3_KEY_ID: "test-key-id-0001",
    SNAPSHOT_S3_SECRET: "test-secret-not-a-real-one-0000",
  });
  try {
    const r = await raw(env, "/v1/node-snapshot");
    assert.equal(r.status, 302);
    const to = new URL(String(r.headers.location));
    assert.equal(`${to.origin}${to.pathname}`, "https://example-account.r2.cloudflarestorage.com/longyu-snapshots/mainnet-latest.tar.zst");
    assert.equal(to.searchParams.get("X-Amz-Expires"), "3600");
    assert.match(to.searchParams.get("X-Amz-Credential")!, /^test-key-id-0001\/\d{8}\/auto\/s3\/aws4_request$/);
    assert.match(to.searchParams.get("X-Amz-Signature")!, /^[0-9a-f]{64}$/);
    // The secret never leaves the API.
    assert.ok(!String(r.headers.location).includes("test-secret"));
  } finally {
    await env.close();
  }
});

test("nodes: an admin turns hosting off for a server that stopped, and the Nodes it hosted are free to move", async () => {
  const { env } = await nodesEnv();
  try {
    const op = await readyUser(env, "op");
    // Stored as the API stores servers: checksummed.
    const server = getAddress("0x00000000000000000000000000000000000000c1");
    const opId = await userIdOf(env, op);
    await env.deps.db.query(
      `INSERT INTO nodes (address, owner_wallet, user_id, status, version, first_seen, last_seen, hosting, hosting_name, hosting_since, approved_at)
       VALUES ($1, $2, $3, 'active', '0.2.0', 0, 0, TRUE, 'Rack One', 0, 0)`,
      [server, op.wallet.address, opId],
    );
    const hostingOff = (headers: Record<string, string>, body: unknown = { server }) => call<{ ok?: boolean; changed?: boolean; error?: string }>(env, "POST", "/v1/admin/nodes/hosting-off", body, headers);
    // Not for anyone else.
    assert.equal((await hostingOff({})).status, 401);
    assert.equal((await hostingOff(auth(op))).status, 401);
    // An admin: hosting off, once.
    assert.deepEqual((await hostingOff(admin("alice"))).json, { ok: true, changed: true });
    assert.equal((await env.deps.db.query<{ hosting: boolean }>("SELECT hosting FROM nodes WHERE address = $1", [server])).rows[0]!.hosting, false);
    assert.deepEqual((await hostingOff(admin("alice"))).json, { ok: true, changed: false });
    assert.equal((await hostingOff(admin("alice"), { server: "0x00000000000000000000000000000000000000c2" })).status, 404);
  } finally {
    await env.close();
  }
});

test("nodes: a released Android app is a signed redirect into the bucket's android/ folder, by its file name only", async () => {
  const { env } = await nodesEnv({
    SNAPSHOT_S3_ENDPOINT: "https://example-account.r2.cloudflarestorage.com",
    SNAPSHOT_S3_KEY_ID: "test-key-id-0001",
    SNAPSHOT_S3_SECRET: "test-secret-not-a-real-one-0000",
  });
  try {
    const r = await raw(env, "/v1/release/longyu-mine-1.1.3-14.apk");
    assert.equal(r.status, 302);
    const to = new URL(String(r.headers.location));
    assert.equal(`${to.origin}${to.pathname}`, "https://example-account.r2.cloudflarestorage.com/longyu-snapshots/android/longyu-mine-1.1.3-14.apk");
    // Nothing else in the bucket can be asked for.
    for (const bad of ["mainnet-latest.tar.zst", "..%2Fmainnet-latest.tar.zst", "longyu-mine-1.1.3-14.apk.zst", "other.apk"]) {
      assert.equal((await raw(env, `/v1/release/${bad}`)).status, 404, bad);
    }
  } finally {
    await env.close();
  }
});
