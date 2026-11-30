import assert from "node:assert/strict";
import { test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { GENESIS_PASSES_PER_WALLET_PER_DAY } from "../src/modules/genesis.ts";
import { call, makeEnv, type FakeChain } from "./helpers.ts";

const GENESIS = "0x6666666666666666666666666666666666666666";
const MIN = 1_000_000_000_000_000n;
const wallet = () => privateKeyToAccount(generatePrivateKey()).address;
const pass = (env: Awaited<ReturnType<typeof makeEnv>>, address: string, headers: Record<string, string> = {}) =>
  call(env, "POST", "/v1/genesis/pass", { address, captchaToken: "dev-pass" }, headers);

test("genesis: no collection, no passes", async () => {
  const env = await makeEnv();
  try {
    assert.equal((await pass(env, wallet())).json.error, "genesis_unavailable");
  } finally {
    await env.close();
  }
});

test("genesis: a pass needs the human check, an open mint, a wallet that has not minted and 0.001 BNB on LONGYU", async () => {
  const env = await makeEnv({ env: { GENESIS_ADDRESS: GENESIS } });
  const chain = env.chain as FakeChain;
  try {
    const a = wallet();
    assert.equal((await call(env, "POST", "/v1/genesis/pass", { address: a, captchaToken: "nope" })).json.error, "captcha_failed");
    assert.equal((await pass(env, "0x123")).status, 400);
    assert.equal((await pass(env, a)).json.error, "genesis_low_balance");
    chain.genesis.balances.set(a.toLowerCase(), MIN - 1n);
    assert.equal((await pass(env, a)).json.error, "genesis_low_balance");

    chain.genesis.balances.set(a.toLowerCase(), MIN);
    const ok = await pass(env, a);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.contract, GENESIS);
    assert.equal(ok.json.wallet, a);
    assert.equal(ok.json.deadline, "1800000600");
    assert.match(String(ok.json.signature), /^0x[0-9a-f]{130}$/);
    assert.equal(ok.json.minBalance, MIN.toString());
    assert.deepEqual(chain.genesis.passes, [a]);

    chain.genesis.minted.add(a.toLowerCase());
    const again = await pass(env, a);
    assert.deepEqual([again.status, again.json.error], [409, "genesis_minted"]);

    const b = wallet();
    chain.genesis.balances.set(b.toLowerCase(), MIN);
    chain.genesis.open = false;
    assert.equal((await pass(env, b)).json.error, "genesis_closed");
    assert.equal(chain.genesis.passes.length, 1);
  } finally {
    await env.close();
  }
});

test("genesis: a few wallets per network a day, and a few passes per wallet", async () => {
  const env = await makeEnv({ env: { GENESIS_ADDRESS: GENESIS, GENESIS_PER_IP_PER_DAY: "2" } });
  const chain = env.chain as FakeChain;
  try {
    const funded = () => {
      const w = wallet();
      chain.genesis.balances.set(w.toLowerCase(), MIN);
      return w;
    };
    const [a, b, c] = [funded(), funded(), funded()];
    assert.equal((await pass(env, a)).status, 200);
    // Spoofed X-Forwarded-For headers do not get around the per-network limit.
    assert.equal((await pass(env, b, { "x-forwarded-for": "10.0.0.1" })).status, 200);
    const blocked = await pass(env, c, { "x-forwarded-for": "10.9.9.9" });
    assert.deepEqual([blocked.status, blocked.json.error], [429, "genesis_ip_limit"]);

    // A wallet that already has a pass may ask again (its mint may not have gone through), up to a limit.
    for (let i = 1; i < GENESIS_PASSES_PER_WALLET_PER_DAY; i++) assert.equal((await pass(env, a)).status, 200);
    assert.equal((await pass(env, a)).json.error, "genesis_wallet_limit");

    // A day later the network may ask for other wallets again.
    env.clock.advance(86_401n);
    assert.equal((await pass(env, c)).status, 200);
  } finally {
    await env.close();
  }
});

test("genesis: with HUMAN_CHECK_OFF a pass needs no human check; every other rule still applies", async () => {
  const env = await makeEnv({ env: { GENESIS_ADDRESS: GENESIS, HUMAN_CHECK_OFF: "true" } });
  const chain = env.chain as FakeChain;
  try {
    const a = wallet();
    assert.equal((await call(env, "POST", "/v1/genesis/pass", { address: a })).json.error, "genesis_low_balance");
    chain.genesis.balances.set(a.toLowerCase(), MIN);
    const ok = await call(env, "POST", "/v1/genesis/pass", { address: a });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.wallet, a);
    chain.genesis.minted.add(a.toLowerCase());
    assert.equal((await call(env, "POST", "/v1/genesis/pass", { address: a })).json.error, "genesis_minted");
  } finally {
    await env.close();
  }
});

test("genesis: without HUMAN_CHECK_OFF a pass without a human check is refused", async () => {
  const env = await makeEnv({ env: { GENESIS_ADDRESS: GENESIS } });
  try {
    const a = wallet();
    (env.chain as FakeChain).genesis.balances.set(a.toLowerCase(), MIN);
    assert.equal((await call(env, "POST", "/v1/genesis/pass", { address: a })).json.error, "captcha_failed");
  } finally {
    await env.close();
  }
});

test("genesis: GENESIS_PAUSED stops new passes at once", async () => {
  const env = await makeEnv({ env: { GENESIS_ADDRESS: GENESIS, GENESIS_PAUSED: "true" } });
  try {
    const a = wallet();
    (env.chain as FakeChain).genesis.balances.set(a.toLowerCase(), MIN);
    assert.equal((await pass(env, a)).json.error, "genesis_paused");
  } finally {
    await env.close();
  }
});
