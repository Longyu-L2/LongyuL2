// Steps 2 and 3 of ReplaceLongMainnet.s.sol, sent straight from Node so that every read is at the latest
// block: the public RPC keeps recent state only, and a forge script pinned to one block loses it while
// it reads tens of thousands of accounts.
//
//   LONG=0x… DISTRIBUTOR=0x… node script/replace-long.mjs               checks and plan only, sends nothing
//   … STEP=pause RUN=1 node script/replace-long.mjs                     pauses the distributor in use (watch key)
//   … STEP=finish RUN=1 node script/replace-long.mjs                    migrate and carryOver batches, both closed,
//                                                                       the mining key's roles given up
//
// LONG and DISTRIBUTOR are the new contracts, as the deployment printed them. The keys are read from the
// private keys file and never printed. REHEARSAL_* (local rehearsals only) point it at other contracts.
import { readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, parseAbi, formatEther, formatUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = process.env.RPC ?? "https://rpc.longyu.network";
const RUN = process.env.RUN === "1";
const STEP = process.env.STEP ?? "plan";
// LONGYU caps a transaction at 16,777,216 gas.
const BATCH = Number(process.env.BATCH ?? 200);
const GAS_CAP = 16_000_000n;
const OLD = process.env.REHEARSAL_OLD ?? "0x7BA5d08Bb31271AF4bDfB5F5073384cEB6d9d3e0";
const RETIRED = process.env.REHEARSAL_RETIRED ?? "0x39F71d572a8aeE7D2DDF6F94c01f47908304f8d2";
const OLD_LONG = process.env.REHEARSAL_OLD_LONG ?? "0xc6D2B2483EC93C15109FCe43d21Ac05919031655";
const TIMELOCK = process.env.REHEARSAL_TIMELOCK ?? "0x5767D430cbBc422c2B9E6a81390cF56C737B87Ab";
const KEY_ADDRESS = "0xC436309c1bff4ED19bdC0b83bec399c06B45e990";
const WATCH_ADDRESS = "0xC577C96e0C01a0252cB23cB01a6524b82583F6d1";
const MULTICALL = process.env.REHEARSAL_MULTICALL ?? "0xcA11bde05977b3631167028862bE2a173976CA11";
// keccak256("Claimed(address,uint256,uint256,uint64)") and keccak256("ClaimedCarriedOver(address,uint256)").
const CLAIMED = "0x3469dd5cb9d967e391fbd9b9a2aa9b98bd93572408f5f112a926ea72b1090256";
const ADMIN = "0x0000000000000000000000000000000000000000000000000000000000000000";
const NEW_LONG = process.env.LONG;
const NEW = process.env.DISTRIBUTOR;
const OUT = process.env.CLAIMERS_OUT ?? "E:/tmp/t750/claimers-long.json";

const chain = {
  id: 668800, name: "LONGYU", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [RPC] } },
  contracts: { multicall3: { address: MULTICALL } },
};
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 5, timeout: 60_000 }) });
const abi = parseAbi([
  "function paused() view returns (bool)", "function claimed(address) view returns (uint256)", "function totalClaimed() view returns (uint256)",
  "function carryOverComplete() view returns (bool)", "function hasRole(bytes32,address) view returns (bool)", "function asset() view returns (address)",
  "function predecessor() view returns (address)", "function carryOver(address[] accounts)", "function completeCarryOver()",
  "function renounceRole(bytes32 role, address account)", "function pause()",
  "function balanceOf(address) view returns (uint256)", "function totalSupply() view returns (uint256)", "function migrated() view returns (uint256)",
  "function mined() view returns (uint256)", "function allocated() view returns (uint256)", "function migrationComplete() view returns (bool)",
  "function replaces() view returns (address)", "function replacedDistributor() view returns (address)", "function MAX_SUPPLY() view returns (uint256)",
  "function migrate(address[] holders)", "function completeMigration()",
]);
const read = (address, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const fail = (why) => { console.error(`STOP: ${why}`); process.exit(1); };
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const long = (v) => formatUnits(v, 18);
const secrets = () => JSON.parse(readFileSync(`${process.env.USERPROFILE}/.longyu/mainnet-secrets.json`, "utf8"));

/** One value per account, read 500 at a time through Multicall3, at the latest block. */
async function each(address, functionName, accounts) {
  const parts = [];
  for (let i = 0; i < accounts.length; i += 500) parts.push(accounts.slice(i, i + 500));
  const out = [];
  for (let i = 0; i < parts.length; i += 4) {
    const got = await Promise.all(parts.slice(i, i + 4).map((part) =>
      pub.multicall({ contracts: part.map((a) => ({ address, abi, functionName, args: [a] })), allowFailure: false })));
    out.push(...got.flat());
  }
  return out;
}

/** Every address either distributor has paid: nobody else can hold LONG, which does not transfer yet. */
async function claimers() {
  if (process.env.CLAIMERS_FILE) return JSON.parse(readFileSync(process.env.CLAIMERS_FILE, "utf8")).accounts;
  const latest = Number(await pub.getBlockNumber());
  const found = new Set();
  for (let from = 0; from <= latest; from += 50_000) {
    const logs = await pub.request({ method: "eth_getLogs", params: [{ address: [OLD, RETIRED], topics: [CLAIMED], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${Math.min(from + 49_999, latest).toString(16)}` }] });
    for (const l of logs) found.add(`0x${l.topics[1].slice(26)}`.toLowerCase());
  }
  const accounts = [...found].sort();
  writeFileSync(OUT, JSON.stringify({ accounts }, null, 1) + "\n");
  return accounts;
}

// ---------------------------------------------------------------- pause
if (STEP === "pause") {
  if (await read(OLD, "paused")) { console.log("already paused"); process.exit(0); }
  if (!RUN) { console.log("plan only: the watch key would pause", OLD); process.exit(0); }
  const account = privateKeyToAccount(secrets().watch.privateKey);
  if (!same(account.address, WATCH_ADDRESS)) fail("the keys file's watch key is not the expected address");
  const wallet = createWalletClient({ account, chain, transport: http(RPC, { retryCount: 5 }) });
  const hash = await wallet.writeContract({ address: OLD, abi, functionName: "pause" });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  console.log(`pause: ${hash} ${r.status}; paused: ${await read(OLD, "paused")}`);
  process.exit(r.status === "success" ? 0 : 1);
}

// ---------------------------------------------------------------- checks
const accounts = (await claimers()).slice(0, Number(process.env.LIMIT ?? Infinity));
// What the wallets hold must be exactly what the distributor has paid. The balances change only with a
// claim, so once the distributor is paused one reading is final; before, claims still come in.
const oldPaused = await read(OLD, "paused");
const oldTotal = await read(OLD, "totalClaimed");
const balances = await each(OLD_LONG, "balanceOf", accounts);
const held = balances.reduce((s, b) => s + b, 0n);
const holders = accounts.filter((_, i) => balances[i] > 0n);
console.log(`${accounts.length} claimers, ${holders.length} hold LONG: ${long(held)}; the distributor has paid ${long(oldTotal)} (paused: ${oldPaused})`);
if (held !== oldTotal && !process.env.LIMIT) {
  if (oldPaused) fail("the wallets' LONG is not what the distributor has paid");
  console.log(`not paused yet: ${long(held > oldTotal ? held - oldTotal : oldTotal - held)} LONG claimed while reading`);
}
if (!NEW_LONG || !NEW) { console.log("plan only: no new contracts given (LONG, DISTRIBUTOR)"); process.exit(0); }

const state = {
  maximum: long(await read(NEW_LONG, "MAX_SUPPLY")),
  replaces: await read(NEW_LONG, "replaces"), replacedDistributor: await read(NEW_LONG, "replacedDistributor"),
  asset: await read(NEW, "asset"), predecessor: await read(NEW, "predecessor"),
  migrationComplete: await read(NEW_LONG, "migrationComplete"), carryOverComplete: await read(NEW, "carryOverComplete"),
  keyBalance: formatEther(await pub.getBalance({ address: KEY_ADDRESS })),
};
console.log(state);
if (state.maximum !== "750000000") fail("the new LONG's maximum is not 750,000,000");
if (!same(state.replaces, OLD_LONG) || !same(state.replacedDistributor, OLD)) fail("the new LONG does not replace the LONG in use");
if (!same(state.asset, NEW_LONG) || !same(state.predecessor, OLD)) fail("the new distributor is not the new LONG's, after the one in use");
for (const c of [NEW_LONG, NEW]) if (!(await read(c, "hasRole", [ADMIN, TIMELOCK]))) fail(`the timelock is not admin of ${c}`);
if (STEP !== "finish" || !RUN) { console.log("plan only: nothing sent (STEP=finish RUN=1 to send)"); process.exit(0); }
if (!oldPaused) fail("the distributor in use is not paused");

// ---------------------------------------------------------------- send
const account = privateKeyToAccount(secrets().miningDeployer.privateKey);
if (!same(account.address, KEY_ADDRESS)) fail("the keys file's mining key is not the expected address");
const wallet = createWalletClient({ account, chain, transport: http(RPC, { retryCount: 5, timeout: 60_000 }) });
let nonce = await pub.getTransactionCount({ address: KEY_ADDRESS, blockTag: "pending" });
const spentFrom = await pub.getBalance({ address: KEY_ADDRESS });
async function send(label, address, functionName, args) {
  const gas = await pub.estimateContractGas({ address, abi, functionName, args, account });
  if ((gas * 12n) / 10n > GAS_CAP) fail(`${label} needs ${gas} gas: use a smaller BATCH`);
  const hash = await wallet.writeContract({ address, abi, functionName, args, gas: (gas * 12n) / 10n, nonce: nonce++ });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (r.status !== "success") fail(`${label} reverted: ${hash}`);
  console.log(`${label}: ${hash} (gas ${r.gasUsed})`);
}

if (!state.migrationComplete) {
  if (!(await read(NEW_LONG, "hasRole", [ADMIN, KEY_ADDRESS]))) fail("the mining key is not admin of the new LONG");
  for (let i = 0; i < holders.length; i += BATCH) await send(`migrate ${i / BATCH + 1}`, NEW_LONG, "migrate", [holders.slice(i, i + BATCH)]);
  const moved = await read(NEW_LONG, "migrated");
  if (moved !== oldTotal && !process.env.LIMIT) fail(`created ${long(moved)} LONG but the distributor has paid ${long(oldTotal)}`);
  if (!process.env.LIMIT) await send("completeMigration", NEW_LONG, "completeMigration", []);
}
if (!state.carryOverComplete) {
  if (!(await read(NEW, "hasRole", [ADMIN, KEY_ADDRESS]))) fail("the mining key is not admin of the new distributor");
  for (let i = 0; i < accounts.length; i += BATCH * 2) await send(`carryOver ${i / (BATCH * 2) + 1}`, NEW, "carryOver", [accounts.slice(i, i + BATCH * 2)]);
  const copied = await read(NEW, "totalClaimed");
  if (copied !== oldTotal && !process.env.LIMIT) fail(`copied ${long(copied)} LONG of claims but the distributor has paid ${long(oldTotal)}`);
  if (!process.env.LIMIT) await send("completeCarryOver", NEW, "completeCarryOver", []);
}
if (process.env.LIMIT) { console.log("LIMIT set: stopped before closing"); process.exit(0); }
for (const c of [NEW_LONG, NEW]) if (await read(c, "hasRole", [ADMIN, KEY_ADDRESS])) await send(`renounceRole ${c}`, c, "renounceRole", [ADMIN, KEY_ADDRESS]);

// ---------------------------------------------------------------- final checks: every account, at the latest block
// One list at a time: the public RPC refuses too many large calls at once.
const newBalances = await each(NEW_LONG, "balanceOf", accounts);
const oldBalances = await each(OLD_LONG, "balanceOf", accounts);
const newClaimed = await each(NEW, "claimed", accounts);
const oldClaimed = await each(OLD, "claimed", accounts);
let differ = 0;
for (let i = 0; i < accounts.length; i++) if (newBalances[i] !== oldBalances[i] || newClaimed[i] !== oldClaimed[i]) differ++;
const result = {
  accountsChecked: accounts.length, accountsThatDiffer: differ,
  supply: long(await read(NEW_LONG, "totalSupply")), mined: long(await read(NEW_LONG, "mined")), allocated: long(await read(NEW_LONG, "allocated")),
  paidByTheOld: long(await read(OLD, "totalClaimed")), claimedOnTheNew: long(await read(NEW, "totalClaimed")),
  migrationComplete: await read(NEW_LONG, "migrationComplete"), carryOverComplete: await read(NEW, "carryOverComplete"),
  keyStillAdmin: (await read(NEW_LONG, "hasRole", [ADMIN, KEY_ADDRESS])) || (await read(NEW, "hasRole", [ADMIN, KEY_ADDRESS])),
  timelockAdmin: (await read(NEW_LONG, "hasRole", [ADMIN, TIMELOCK])) && (await read(NEW, "hasRole", [ADMIN, TIMELOCK])),
  newPaused: await read(NEW, "paused"),
  spentBnb: formatEther(spentFrom - (await pub.getBalance({ address: KEY_ADDRESS }))),
};
console.log(result);
if (differ || result.supply !== result.paidByTheOld || result.mined !== result.supply || result.allocated !== "0" || result.claimedOnTheNew !== result.paidByTheOld
  || !result.migrationComplete || !result.carryOverComplete || result.keyStillAdmin || !result.timelockAdmin || result.newPaused) fail("final checks");
console.log("FINISHED");
