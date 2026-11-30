import { test } from "node:test";
import assert from "node:assert/strict";
import { ConfigError, loadConfig } from "../src/config.ts";

const OWNER = "0x8C0a6E6827BA2bd65D35366ee734cD69f02bF463";

test("config: only the owner wallet is needed; the rest has defaults for chain/node", () => {
  const c = loadConfig({ OWNER_WALLET: OWNER });
  assert.equal(c.OWNER_WALLET, OWNER);
  assert.equal(c.API_URL, "https://api.longyu.network");
  assert.equal(c.L2_RPC, "http://op-geth:8545");
  assert.equal(c.OP_NODE_RPC, "http://op-node:8547");
  assert.equal(c.L2_CHAIN_ID, 668800);
  assert.equal(c.SLOT_SECONDS, 300);
  assert.equal(c.DATA_DIR, "/data");
  assert.equal(c.NODE_KEY, undefined);
  assert.equal(c.STATUS_HOST, "127.0.0.1");
  assert.equal(c.STATUS_PORT, 9090);
});

test("config: the owner wallet in any case, with its checksum written out", () => {
  assert.equal(loadConfig({ OWNER_WALLET: OWNER.toLowerCase() }).OWNER_WALLET, OWNER);
  assert.equal(loadConfig({ OWNER_WALLET: `0x${OWNER.slice(2).toUpperCase()}` }).OWNER_WALLET, OWNER);
  assert.equal(loadConfig({ OWNER_WALLET: ` ${OWNER} ` }).OWNER_WALLET, OWNER);
});

test("config: a missing or wrong owner wallet is refused with what to fix", () => {
  const refuse = (env: Record<string, string>, message: RegExp) =>
    assert.throws(() => loadConfig(env), (e: unknown) => e instanceof ConfigError && /chain\/node\/\.env/.test(e.message) && message.test(e.message), JSON.stringify(env));
  refuse({}, /OWNER_WALLET is required: your LONGYU wallet address/);
  refuse({ OWNER_WALLET: "   " }, /OWNER_WALLET is required/);
  refuse({ OWNER_WALLET: "0x1234" }, /OWNER_WALLET must be your LONGYU wallet address: 0x followed by 40/);
  refuse({ OWNER_WALLET: `${OWNER}0` }, /OWNER_WALLET must be your LONGYU wallet address/);
  refuse({ OWNER_WALLET: `0x${"0".repeat(40)}` }, /not the zero address/);
  // One letter's case changed: the checksum shows the typo.
  refuse({ OWNER_WALLET: OWNER.replace("C0a", "c0a") }, /OWNER_WALLET has a typo/);
});

test("config: other settings are checked", () => {
  const base = { OWNER_WALLET: OWNER };
  assert.throws(() => loadConfig({ ...base, API_URL: "ftp://api.longyu.network" }), /API_URL must start with http/);
  assert.throws(() => loadConfig({ ...base, L2_RPC: "op-geth:8545" }), /L2_RPC must start with http:\/\/ or https:\/\//);
  assert.throws(() => loadConfig({ ...base, OP_NODE_RPC: "the op-node" }), /OP_NODE_RPC must be the URL of op-node/);
  assert.throws(() => loadConfig({ ...base, SLOT_SECONDS: "10" }), /SLOT_SECONDS/);
  assert.throws(() => loadConfig({ ...base, NODE_KEY: "0x1234" }), /NODE_KEY must be a 32-byte hex key/);
  assert.throws(() => loadConfig({ ...base, STATUS_PORT: "70000" }), /STATUS_PORT/);
  assert.equal(loadConfig({ ...base, API_URL: "https://api.longyu.network///" }).API_URL, "https://api.longyu.network");
  // Blank values are not set.
  const c = loadConfig({ ...base, NODE_KEY: "", API_URL: " " });
  assert.equal(c.NODE_KEY, undefined);
  assert.equal(c.API_URL, "https://api.longyu.network");
});
