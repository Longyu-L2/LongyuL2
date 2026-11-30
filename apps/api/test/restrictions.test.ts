import { test } from "node:test";
import assert from "node:assert/strict";
import { indexEvents, publishNext, relayClaims } from "../src/jobs/chain-jobs.ts";
import { settleNextDay } from "../src/jobs/settlement.ts";
import { clearRootCache } from "../src/modules/mining.ts";
import { applyRestrictions, restrictedNames } from "../src/restrictions.ts";
import { ADMIN_KEYS, E18, auth, call, makeEnv, mine, readyUser, type TestEnv } from "./helpers.ts";

async function cycle(env: TestEnv, day: bigint): Promise<void> {
  env.clock.at(day + 1n, 16n * 60n);
  assert.equal(await settleNextDay(env.deps), day);
  await publishNext(env.deps);
  env.clock.advance(12n * 3600n);
  await indexEvents(env.deps);
  clearRootCache();
}

const restrict = (env: TestEnv, names: string) => {
  (env.deps.config as { RESTRICTED_X_USERNAMES: string }).RESTRICTED_X_USERNAMES = names;
};

test("the list of restricted X usernames is read without @ and in any case", () => {
  assert.deepEqual(restrictedNames({ RESTRICTED_X_USERNAMES: "" }), []);
  assert.deepEqual(restrictedNames({ RESTRICTED_X_USERNAMES: "@Kithe,other_1" }), ["kithe", "other_1"]);
});

test("a restricted account still mines, but earns nothing, can claim nothing and forfeits what it had", async () => {
  const env = await makeEnv();
  try {
    const k = await readyUser(env, "Kithe");
    const o = await readyUser(env, "other");
    env.clock.at(0n, 3600n);
    for (const u of [k, o]) assert.equal((await mine(env, u)).status, 200);
    await cycle(env, 0n);
    // Day 0 is in the live root; Kithe asks for it, then is restricted before the relayer runs.
    const asked = await call<{ claimId: string }>(env, "POST", "/v1/rewards/claim", {}, auth(k));
    assert.equal(asked.status, 200);

    restrict(env, "@kithe");
    assert.equal(await applyRestrictions(env.deps), 1);
    assert.equal(await applyRestrictions(env.deps), 0, "marked once");
    assert.equal(await relayClaims(env.deps), 0);
    const claim = (await env.deps.db.query<{ status: string; error: string }>("SELECT status, error FROM claims WHERE id = $1", [asked.json.claimId])).rows[0];
    assert.deepEqual(claim, { status: "skipped", error: "restricted" });

    // Mining still works; the rate is nothing, and claiming says why.
    assert.equal((await mine(env, k)).status, 200);
    assert.equal((await mine(env, o)).status, 200);
    const status = await call<{ estimatedPerHour: string }>(env, "GET", "/v1/mining/status", undefined, auth(k));
    assert.equal(status.json.estimatedPerHour, "0");
    const refused = await call(env, "POST", "/v1/rewards/claim", {}, auth(k));
    assert.deepEqual([refused.status, refused.json.error], [403, "restricted_for_behaviour"]);
    assert.equal((await call(env, "GET", "/v1/rewards", undefined, auth(k))).json.restricted, true);
    assert.equal((await call(env, "GET", "/v1/rewards", undefined, auth(o))).json.restricted, false);
    // The public proof is refused too, so the contract cannot be called directly.
    assert.equal((await call(env, "GET", `/v1/rewards/proof/${k.wallet.address}`)).status, 404);
    assert.equal((await call(env, "GET", `/v1/rewards/proof/${o.wallet.address}`)).status, 200);

    // Day 1 pays the other miner in full and Kithe nothing; once the day-0 root is gone, Kithe's day 0 is forfeited.
    await cycle(env, 1n);
    await cycle(env, 2n);
    const ledger = async (address: string) =>
      (await env.deps.db.query<{ cumulative: string; frozen: boolean }>("SELECT cumulative::text, frozen FROM ledger_accounts WHERE address = $1", [address])).rows[0];
    assert.deepEqual(await ledger(k.wallet.address), { cumulative: "0", frozen: true });
    const other = (await ledger(o.wallet.address))!;
    assert.equal(other.frozen, false);
    assert.ok(BigInt(other.cumulative) >= 48n * E18, "two full days, and a streak");
    const r = await call<{ claimable: string; pending: string }>(env, "GET", "/v1/rewards", undefined, auth(k));
    assert.deepEqual([r.json.claimable, r.json.pending], ["0", "0"]);

    // A new X name does not lift it.
    restrict(env, "");
    await env.deps.db.query("UPDATE users SET x_username = 'renamed' WHERE x_username = 'Kithe'");
    assert.equal((await call(env, "POST", "/v1/rewards/claim", {}, auth(k))).json.error, "restricted_for_behaviour");
    const lookup = await call(env, "GET", "/v1/admin/lookup/x/renamed", undefined, { "x-admin-key": ADMIN_KEYS.alice });
    assert.deepEqual([lookup.json.found, lookup.json.restricted], [true, true]);
  } finally {
    await env.close();
  }
});
