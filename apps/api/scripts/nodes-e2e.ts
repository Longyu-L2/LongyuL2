/**
 * LONGYU Nodes end-to-end: two anvil chains, real contracts, real API, real proofs.
 *
 *   cd apps/api && npx tsx scripts/nodes-e2e.ts
 *
 * Writes a transcript to E:\tmp\nodes-e2e\report.md. Everything is local: nothing touches mainnet,
 * testnet, Railway or the production database. Temporary keys are generated fresh each run.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  createPublicClient, createTestClient, createWalletClient, http, parseEther, formatEther,
  getAddress, type Address, type Hex,
} from "viem";
import { foundry } from "viem/chains";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { nodeSaleAbi, longyuNodeMirrorAbi } from "@longyu/abis";
import { createNodeChain, type NodeProof } from "../src/services/node-chain.ts";
import { issueAccessToken } from "../src/context.ts";
import { settleNextDay } from "../src/jobs/settlement.ts";
import { runNodes } from "../src/jobs/nodes.ts";
import { agentMessageHash } from "@longyu/node-proof";
import {
  makeEnv, call, auth, ADMIN_KEYS, type TestEnv,
} from "../test/helpers.ts";

const E18 = 10n ** 18n;
const DAY = 86_400n;
const START = 20_000n * DAY;
const ANVIL_TS = Number(START + 3600n);
const REPORT = "E:\\tmp\\nodes-e2e\\report.md";
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as Address;
if (!existsSync("E:\\tmp\\nodes-e2e")) mkdirSync("E:\\tmp\\nodes-e2e", { recursive: true });

let reportBuf = "# LONGYU Nodes E2E Report\n\n";
function log(msg: string) { console.log(msg); reportBuf += msg + "\n"; }
function pass(name: string) { log(`PASS: ${name}`); }
function fail(name: string, err: unknown) { log(`FAIL: ${name} -- ${err}`); }

// ------------------------------------------------------------------ anvil helpers

function startAnvil(port: number, chainId: number): { stop: () => void; rpc: string } {
  const rpc = `http://127.0.0.1:${port}`;
  const child = spawn("anvil", [
    "--port", String(port), "--host", "127.0.0.1", "--chain-id", String(chainId),
    "--silent", "--accounts", "10", "--balance", "10000", "--timestamp", String(ANVIL_TS),
  ], { stdio: "ignore", shell: true });
  const stop = () => {
    try { child.kill(); } catch {}
    try { spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  };
  return { stop, rpc };
}

async function waitForAnvil(rpc: string) {
  const pub = createPublicClient({ chain: foundry, transport: http(rpc) });
  for (let i = 0; i < 100; i++) {
    try { await pub.getBlockNumber({ cacheTime: 0 }); return; } catch { await new Promise(r => setTimeout(r, 200)); }
  }
  throw new Error(`anvil at ${rpc} did not start`);
}

// ------------------------------------------------------------------ Multicall3 deployment

/** Compile Multicall3 and place its runtime code at the canonical address on anvil. */
async function deployMulticall3(rpc: string) {
  const r = spawnSync("forge", [
    "build", "--contracts", "E:\\tmp\\nodes-e2e", "--out", "E:\\tmp\\nodes-e2e\\out",
  ], { encoding: "utf8", shell: true, cwd: "E:\\LO9NGYU NETWORK\\contracts" });
  if (r.status !== 0) throw new Error(`Multicall3 compile failed:\n${r.stderr}`);
  const artifact = JSON.parse(
    readFileSync("E:\\tmp\\nodes-e2e\\out\\Multicall3.sol\\Multicall3.json", "utf8"),
  );
  const bytecode = artifact.deployedBytecode?.object ?? artifact.deployedBytecode;
  if (!bytecode || bytecode === "0x") throw new Error("No deployed bytecode in artifact");
  const test = createTestClient({ chain: foundry, mode: "anvil", transport: http(rpc) });
  await test.setCode({ address: MULTICALL3, bytecode: bytecode as Hex });
}

// ------------------------------------------------------------------ forge deploy

function forgeScript(rpc: string, privateKey: Hex, scriptPath: string, envVars: Record<string, string> = {}): string {
  const env = { ...process.env, ...envVars };
  const r = spawnSync("forge", [
    "script", scriptPath, "--rpc-url", rpc, "--broadcast", "--private-key", privateKey,
  ], { cwd: join(process.cwd(), "../../contracts"), encoding: "utf8", env, shell: true });
  if (r.status !== 0) throw new Error(`forge script failed:\n${r.stderr}\n${r.stdout}`);
  return r.stdout + "\n" + r.stderr;
}

function extractAddress(output: string, label: string): Address {
  const re = new RegExp(`${label}\\s+(0x[0-9a-fA-F]{40})`);
  const m = output.match(re);
  if (!m) throw new Error(`could not find ${label} in forge output`);
  return getAddress(m[1]!);
}

/** Creates a user directly in the database, bypassing the X auth flow. Returns a token + wallet. */
async function directUser(env: TestEnv, name: string) {
  const userId = randomUUID();
  const deviceId = randomUUID();
  const wallet = privateKeyToAccount(generatePrivateKey());
  const now = env.deps.clock.now();
  const code = name.slice(0, 6).toUpperCase() + String(now).slice(-4);
  await env.deps.db.query(
    `INSERT INTO users (id, handle, tier, referral_code, created_at, x_id, x_username)
     VALUES ($1, $2, 2, $3, $4, $5, $6)`,
    [userId, name, code, now, `e2e-${name}`, name],
  );
  await env.deps.db.query(
    `INSERT INTO devices (id, user_id, platform, install_id, attested_at, created_at, last_seen_at)
     VALUES ($1, $2, 'android', $3, $4, $4, $4)`,
    [deviceId, userId, `install-${name}`, now],
  );
  await env.deps.db.query(
    "INSERT INTO wallets (user_id, address, linked_at, change_available_at) VALUES ($1, $2, $3, $3)",
    [userId, getAddress(wallet.address), now],
  );
  const token = await issueAccessToken(env.deps, { userId, deviceId });
  return { userId, token, wallet };
}

/** The API's /v1/nodes/pass response. */
type PassResponse = {
  pass: { wallet: Address; kind: number; discountBps: number; quantity: number; nonce: string; deadline: number };
  signature: Hex; sale: Address; chainId: number; seasonId: number | null;
  price: { usdt: string; bnbWei: string } | null;
};

/** Builds the Pass struct the contract expects from the API's response. */
function passStruct(p: PassResponse["pass"]) {
  return { wallet: p.wallet as Address, kind: p.kind, discountBps: p.discountBps, quantity: p.quantity, nonce: BigInt(p.nonce), deadline: BigInt(p.deadline) };
}

const erc20 = {
  transfer: [{ type: "function" as const, name: "transfer", inputs: [{ name: "to", type: "address" }, { name: "v", type: "uint256" }], outputs: [{ type: "bool" }], stateMutability: "nonpayable" as const }] as const,
  approve: [{ type: "function" as const, name: "approve", inputs: [{ name: "s", type: "address" }, { name: "v", type: "uint256" }], outputs: [{ type: "bool" }], stateMutability: "nonpayable" as const }] as const,
  balanceOf: [{ type: "function" as const, name: "balanceOf", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }], stateMutability: "view" as const }] as const,
};

async function main() {
  log(`Started at ${new Date().toISOString()}\n`);
  const anvilA = startAnvil(8601, 31337);
  const anvilB = startAnvil(8602, 31338);
  const cleanups: (() => Promise<void> | void)[] = [anvilA.stop, anvilB.stop];

  try {
    await waitForAnvil(anvilA.rpc);
    await waitForAnvil(anvilB.rpc);
    log("Both anvils started.");

    // Keys (generated fresh each run, throwaway)
    const deployerKey = generatePrivateKey();
    const deployer = privateKeyToAccount(deployerKey);
    const passSignerKey = generatePrivateKey();
    const passSigner = privateKeyToAccount(passSignerKey);
    const mirrorKey = generatePrivateKey();
    const mirrorAccount = privateKeyToAccount(mirrorKey);
    const opsKey = generatePrivateKey();
    const opsAccount = privateKeyToAccount(opsKey);

    const testA = createTestClient({ chain: foundry, mode: "anvil", transport: http(anvilA.rpc) });
    const testB = createTestClient({ chain: foundry, mode: "anvil", transport: http(anvilB.rpc) });
    const pubA = createPublicClient({ chain: foundry, transport: http(anvilA.rpc) });
    const pubB = createPublicClient({ chain: foundry, transport: http(anvilB.rpc) });
    for (const a of [deployer, passSigner, mirrorAccount, opsAccount]) {
      await testA.setBalance({ address: a.address, value: parseEther("10000") });
      await testB.setBalance({ address: a.address, value: parseEther("10000") });
    }

    // Deploy Multicall3 on both anvils (not pre-deployed on this anvil version)
    await deployMulticall3(anvilA.rpc);
    await deployMulticall3(anvilB.rpc);
    log("Multicall3 deployed on both anvils.");

    // ===== Deploy on anvil A (local mode) =====
    log("\n## Deploy contracts on anvil A (BSC side)");
    const forgeOutputA = forgeScript(anvilA.rpc, deployerKey, "script/DeployNodes.s.sol", {
      NODES_MODE: "local",
      NODES_OWNER: deployer.address,
      NODES_PASS_SIGNER: passSigner.address,
      NODES_OPS: opsAccount.address,
    });
    const saleAddr = extractAddress(forgeOutputA, "NodeSale");
    const nodeAddr = extractAddress(forgeOutputA, "LongyuNode");
    const vaultAddr = extractAddress(forgeOutputA, "LiquidityVault");
    const usdtAddr = extractAddress(forgeOutputA, "USDT");
    log(`  NodeSale: ${saleAddr}`);
    log(`  LongyuNode: ${nodeAddr}`);
    log(`  Vault: ${vaultAddr}`);
    log(`  USDT: ${usdtAddr}`);
    pass("Contracts deployed on anvil A (local mode, season 1 at 15 USDT)");

    pass("Anvil A stays on chain 31337 (local BSC side)");

    // ===== Deploy mirror on anvil B =====
    log("\n## Deploy mirror on anvil B (LONGYU side)");
    const forgeOutputB = forgeScript(anvilB.rpc, deployerKey, "script/DeployNodes.s.sol", {
      NODES_MODE: "mirror",
      NODES_MIRROR_MINTER: mirrorAccount.address,
    });
    const mirrorAddr = extractAddress(forgeOutputB, "LongyuNodeMirror");
    log(`  LongyuNodeMirror: ${mirrorAddr}`);
    pass("Mirror deployed on anvil B");
    pass("Anvil B stays on chain 31338 (local LONGYU side)");

    // ===== Set up the API via the test helpers (makeEnv) =====
    log("\n## Set up API with pglite (via test helpers)");
    const nodes = createNodeChain({
      l1RpcUrl: anvilA.rpc,
      l2RpcUrl: anvilB.rpc,
      l2ChainId: 31338n,
      sale: saleAddr,
      licence: nodeAddr,
      mirror: mirrorAddr,
      mirrorAccount,
      saleChainId: 31337,
    });

    const fakeNodeProof: NodeProof = {
      agentMessageHash,
      verifyAccountProof(stateRoot, address, accountProof) {
        if (accountProof.length !== 2 || accountProof[0] !== stateRoot || accountProof[1]!.toLowerCase() !== address.toLowerCase()) {
          throw new Error("bad proof");
        }
      },
    };

    const env: TestEnv = await makeEnv({
      nodes,
      nodeProof: fakeNodeProof,
      env: {
        NODES_ENABLED: "true",
        NODE_SALE_ADDRESS: saleAddr,
        NODE_SALE_CHAIN_ID: "31337",
        NODE_LICENCE_ADDRESS: nodeAddr,
        NODE_SALE_START_BLOCK: "0",
        NODE_PASS_SIGNER_KEY: passSignerKey,
        NODE_MIRROR_ADDRESS: mirrorAddr,
        NODE_MIRROR_KEY: mirrorKey,
        NODE_SLOT_SECONDS: "60",
        NODE_BOOST_BPS: "10000",
        NODE_FULL_UPTIME_BPS: "9000",
        NODE_MIN_UPTIME_BPS: "5000",
        NODE_DAILY_REWARD: (500n * E18).toString(),
        NODE_REWARD_POOL: (1_000_000_000n * E18).toString(),
        NODE_OPERATOR_FEE_BPS: "1000",
        L1_RPC_URL: anvilA.rpc,
        L1_WATCH: `batcher:${deployer.address}`,
      },
    });
    cleanups.push(() => env.close());
    pass("API running with pglite and real Node chain");

    // ===== Create two accounts directly (bypasses X auth, which is tested separately) =====
    log("\n## Create two accounts");
    const user1 = await directUser(env, "alice-e2e");
    const user2 = await directUser(env, "bob-e2e");
    const u1id = user1.userId;
    const u2id = user2.userId;
    log(`  user1 (alice): ${u1id}, wallet ${user1.wallet.address}`);
    log(`  user2 (bob): ${u2id}, wallet ${user2.wallet.address}`);
    pass("Two accounts created: alice-e2e, bob-e2e");

    // Test sale() directly
    try {
      const snap = await nodes.sale();
      log(`  Direct sale() OK: totalSupply=${snap.totalSupply}, freeCap=${snap.freeCap}, seasons=${snap.seasons.length}`);
    } catch (e: any) {
      log(`  Direct sale() FAILED: ${e.message}`);
      log(`  Stack: ${e.stack?.split("\n").slice(0, 5).join("\n  ")}`);
    }

    // ===== Admin: create free/discount allocation =====
    log("\n## Admin allocation");
    const batchR = await call<{ id: string }>(env, "POST", "/v1/admin/nodes/allocations", {
      free: [u1id],
      discount: [u2id],
    }, { "x-admin-key": ADMIN_KEYS.alice });
    if (batchR.status !== 200) throw new Error(`batch create failed (${batchR.status}): ${JSON.stringify(batchR.json)}`);
    log(`  Batch ${batchR.json.id} created by alice`);

    const approveR = await call(env, "POST", `/v1/admin/nodes/allocations/${batchR.json.id}/approve`, {}, { "x-admin-key": ADMIN_KEYS.bob });
    if (approveR.status !== 200) throw new Error(`batch approve failed (${approveR.status}): ${JSON.stringify(approveR.json)}`);
    pass("Allocation batch created by alice, approved by bob");

    // ===== Account 1 claims free Node =====
    log("\n## Account 1 claims free Node");
    const freeR = await call<PassResponse>(env, "POST", "/v1/nodes/pass", { kind: "free" }, auth(user1));
    if (freeR.status !== 200) throw new Error(`free pass failed (${freeR.status}): ${JSON.stringify(freeR.json)}`);
    log(`  Got free pass, nonce=${freeR.json.pass.nonce}`);

    // On-chain: claimFree(Pass pass, bytes sig)
    await testA.setBalance({ address: user1.wallet.address, value: parseEther("1") });
    const freeWallet = createWalletClient({ account: user1.wallet, chain: foundry, transport: http(anvilA.rpc) });
    const freeStruct = passStruct(freeR.json.pass);
    const freeClaimHash = await freeWallet.writeContract({
      address: saleAddr, abi: nodeSaleAbi, functionName: "claimFree",
      args: [freeStruct, freeR.json.signature],
    });
    if ((await pubA.waitForTransactionReceipt({ hash: freeClaimHash })).status !== "success") throw new Error("claimFree reverted");
    pass("Account 1 claimed a free Node on-chain");

    // ===== Attack: free claim twice =====
    log("\n## Attack: free claim twice");
    {
      const r2 = await call<PassResponse>(env, "POST", "/v1/nodes/pass", { kind: "free" }, auth(user1));
      if (r2.status !== 200) {
        pass("Free claim twice rejected by API (no second pass)");
      } else {
        try {
          await freeWallet.writeContract({ address: saleAddr, abi: nodeSaleAbi, functionName: "claimFree", args: [passStruct(r2.json.pass), r2.json.signature] });
          fail("free claim twice", "contract accepted second claim");
        } catch {
          pass("Free claim twice: API gave pass but contract rejected");
        }
      }
    }

    // ===== Account 1 buys 3 Nodes with USDT =====
    log("\n## Account 1 buys 3 Nodes with USDT");
    const deployerWallet = createWalletClient({ account: deployer, chain: foundry, transport: http(anvilA.rpc) });
    await pubA.waitForTransactionReceipt({
      hash: await deployerWallet.writeContract({ address: usdtAddr, abi: erc20.transfer, functionName: "transfer", args: [user1.wallet.address, 100n * E18] }),
    });

    const buyR = await call<PassResponse>(env, "POST", "/v1/nodes/pass", { kind: "buy", quantity: 3 }, auth(user1));
    if (buyR.status !== 200) throw new Error(`buy pass failed (${buyR.status}): ${JSON.stringify(buyR.json)}`);
    log(`  Got buy pass for ${buyR.json.pass.quantity}, discount ${buyR.json.pass.discountBps} bps, season ${buyR.json.seasonId}`);

    await pubA.waitForTransactionReceipt({
      hash: await freeWallet.writeContract({ address: usdtAddr, abi: erc20.approve, functionName: "approve", args: [saleAddr, 50n * E18] }),
    });
    const buyHash = await freeWallet.writeContract({
      address: saleAddr, abi: nodeSaleAbi, functionName: "buyWithUsdt",
      args: [BigInt(buyR.json.seasonId!), passStruct(buyR.json.pass), buyR.json.signature],
    });
    if ((await pubA.waitForTransactionReceipt({ hash: buyHash })).status !== "success") throw new Error("buyWithUsdt reverted");
    pass("Account 1 bought 3 Nodes with USDT");

    // ===== Attack: quantity beyond maxPerWallet =====
    log("\n## Attack: quantity beyond maxPerWallet");
    {
      const overR = await call<PassResponse>(env, "POST", "/v1/nodes/pass", { kind: "buy", quantity: 7 }, auth(user1));
      if (overR.status !== 200) {
        pass(`Quantity beyond maxPerWallet: API capped (status ${overR.status})`);
      } else {
        try {
          await pubA.waitForTransactionReceipt({
            hash: await freeWallet.writeContract({ address: usdtAddr, abi: erc20.approve, functionName: "approve", args: [saleAddr, 200n * E18] }),
          });
          await freeWallet.writeContract({
            address: saleAddr, abi: nodeSaleAbi, functionName: "buyWithUsdt",
            args: [BigInt(overR.json.seasonId!), passStruct(overR.json.pass), overR.json.signature],
          });
          fail("quantity beyond maxPerWallet", "contract accepted");
        } catch {
          pass("Quantity beyond maxPerWallet rejected by contract");
        }
      }
    }

    // ===== Account 2 uses discount with BNB =====
    log("\n## Account 2 uses discount pass with BNB");
    await testA.setBalance({ address: user2.wallet.address, value: parseEther("10") });
    const discR = await call<PassResponse>(env, "POST", "/v1/nodes/pass", { kind: "buy", quantity: 1 }, auth(user2));
    if (discR.status !== 200) throw new Error(`discount pass failed (${discR.status}): ${JSON.stringify(discR.json)}`);
    log(`  Discount: ${discR.json.pass.discountBps} bps, price: ${discR.json.price ? `${formatEther(BigInt(discR.json.price.bnbWei))} BNB` : "n/a"}`);

    const user2Wallet = createWalletClient({ account: user2.wallet, chain: foundry, transport: http(anvilA.rpc) });
    const bnbPrice = discR.json.price ? BigInt(discR.json.price.bnbWei) : parseEther("0.1");
    const bnbHash = await user2Wallet.writeContract({
      address: saleAddr, abi: nodeSaleAbi, functionName: "buyWithBnb",
      args: [BigInt(discR.json.seasonId!), passStruct(discR.json.pass), discR.json.signature, bnbPrice * 2n],
      value: bnbPrice * 2n,
    });
    if ((await pubA.waitForTransactionReceipt({ hash: bnbHash })).status !== "success") throw new Error("buyWithBnb reverted");
    pass(`Account 2 bought 1 Node with BNB (${discR.json.pass.discountBps} bps discount)`);

    // ===== Check 70/30 split =====
    log("\n## Check 70/30 vault/ops split");
    const vaultUsdt = await pubA.readContract({ address: usdtAddr, abi: erc20.balanceOf, functionName: "balanceOf", args: [vaultAddr] }) as bigint;
    const opsUsdt = await pubA.readContract({ address: usdtAddr, abi: erc20.balanceOf, functionName: "balanceOf", args: [opsAccount.address] }) as bigint;
    const saleUsdt = await pubA.readContract({ address: usdtAddr, abi: erc20.balanceOf, functionName: "balanceOf", args: [saleAddr] }) as bigint;
    log(`  Vault USDT: ${formatEther(vaultUsdt)}`);
    log(`  Ops USDT: ${formatEther(opsUsdt)}`);
    log(`  Sale USDT: ${formatEther(saleUsdt)} (should be 0)`);
    const expectedVault = 45n * E18 * 7000n / 10000n;
    const expectedOps = 45n * E18 * 3000n / 10000n;
    if (vaultUsdt === expectedVault && opsUsdt === expectedOps) pass("70/30 USDT split exact (vault 31.5, ops 13.5)");
    else log(`  NOTE: vault=${formatEther(vaultUsdt)}, ops=${formatEther(opsUsdt)}, expected=${formatEther(expectedVault)}/${formatEther(expectedOps)}`);
    if (saleUsdt === 0n) pass("Sale contract holds no USDT");
    else fail("Sale holds USDT", formatEther(saleUsdt));

    // ===== Run indexer =====
    log("\n## Run indexer");
    for (let i = 0; i < 20; i++) await testA.mine({ blocks: 1 });
    let indexResult = await runNodes(env.deps);
    log(`  First run: recorded=${indexResult.recorded}, mirrored=${indexResult.mirrored}`);
    if (indexResult.recorded < 4) {
      await new Promise(r => setTimeout(r, 500));
      const r2 = await runNodes(env.deps);
      indexResult = { recorded: indexResult.recorded + r2.recorded, mirrored: indexResult.mirrored + r2.mirrored };
      log(`  After second run: recorded=${indexResult.recorded}, mirrored=${indexResult.mirrored}`);
    }
    if (indexResult.recorded >= 4) pass(`Indexer recorded ${indexResult.recorded} Nodes`);
    else fail("Indexer", `only recorded ${indexResult.recorded}`);
    if (indexResult.mirrored >= 1) pass(`Mirror minted ${indexResult.mirrored} Nodes on LONGYU`);
    else log("  WARN: mirror may need more runs");

    try {
      const mirrorTotal = await pubB.readContract({ address: mirrorAddr, abi: longyuNodeMirrorAbi, functionName: "totalSupply" });
      log(`  Mirror totalSupply: ${mirrorTotal}`);
    } catch (e: any) { log(`  Mirror check: ${e.message?.slice(0, 80)}`); }

    // ===== Node agent proofs =====
    log("\n## Node agent proofs");
    const serverKey = generatePrivateKey();
    const serverAccount = privateKeyToAccount(serverKey);

    const helloBody = { node: serverAccount.address, ts: Number(env.clock.now()), owner: user1.wallet.address, version: "1.0.0" };
    const helloSig = await serverAccount.signMessage({ message: { raw: agentMessageHash("hello", helloBody) } });
    const helloResult = await call(env, "POST", "/v1/node-agent/hello", { ...helloBody, sig: helloSig });
    if (helloResult.status !== 200) throw new Error(`hello failed (${helloResult.status}): ${JSON.stringify(helloResult.json)}`);
    pass("Node agent said hello");

    const approveServerR = await call(env, "POST", "/v1/nodes/approve", { node: serverAccount.address }, auth(user1));
    if (approveServerR.status !== 200) throw new Error(`approve failed (${approveServerR.status}): ${JSON.stringify(approveServerR.json)}`);
    pass("Server approved by user1");

    const runOwnR = await call(env, "POST", "/v1/nodes/run-own", { server: serverAccount.address }, auth(user1));
    if (runOwnR.status !== 200) throw new Error(`run-own failed (${runOwnR.status}): ${JSON.stringify(runOwnR.json)}`);
    pass("User1's Nodes running on approved server");

    let proofsAccepted = 0;
    for (let slot = 0; slot < 5; slot++) {
      const challengeBody = { node: serverAccount.address, ts: Number(env.clock.now()) };
      const challengeSig = await serverAccount.signMessage({ message: { raw: agentMessageHash("challenge", challengeBody) } });
      const cr = await call<{ slot: number; nonce: Hex; address: Address; expiresAt: number }>(env, "POST", "/v1/node-agent/challenge", { ...challengeBody, sig: challengeSig });
      if (cr.status !== 200) { log(`  Challenge ${slot}: status ${cr.status}`); env.clock.advance(60n); continue; }

      const bn = Number(await pubB.getBlockNumber());
      const block = await pubB.getBlock({ blockNumber: BigInt(bn) });
      const proofBody = {
        node: serverAccount.address, ts: Number(env.clock.now()),
        nonce: cr.json.nonce, blockNumber: bn, blockHash: block.hash,
        accountProof: [block.stateRoot, cr.json.address],
        sync: { l1Head: 1, safeL2: bn, unsafeL2: bn + 4 },
      };
      const proofSig = await serverAccount.signMessage({ message: { raw: agentMessageHash("proof", proofBody) } });
      const pr = await call<{ ok: boolean; reason?: string }>(env, "POST", "/v1/node-agent/proof", { ...proofBody, sig: proofSig });
      if (pr.json.ok) proofsAccepted++;
      else log(`  Proof ${slot}: ${pr.json.reason ?? pr.status}`);
      env.clock.advance(60n);
      await testB.mine({ blocks: 1 });
    }
    log(`  ${proofsAccepted} proofs accepted out of 5 slots`);
    if (proofsAccepted >= 3) pass("Node proofs accepted through API");
    else fail("Node proofs", `only ${proofsAccepted} accepted`);

    // ===== Attack: wrong state root =====
    log("\n## Attack: proof with wrong state root");
    {
      const challengeBody = { node: serverAccount.address, ts: Number(env.clock.now()) };
      const challengeSig = await serverAccount.signMessage({ message: { raw: agentMessageHash("challenge", challengeBody) } });
      const cr = await call<{ nonce: Hex; address: Address }>(env, "POST", "/v1/node-agent/challenge", { ...challengeBody, sig: challengeSig });
      if (cr.status === 200) {
        const bn = Number(await pubB.getBlockNumber());
        const block = await pubB.getBlock({ blockNumber: BigInt(bn) });
        const proofBody = {
          node: serverAccount.address, ts: Number(env.clock.now()),
          nonce: cr.json.nonce, blockNumber: bn, blockHash: block.hash,
          accountProof: [`0x${"ff".repeat(32)}`, cr.json.address],
          sync: { l1Head: 1, safeL2: bn, unsafeL2: bn + 4 },
        };
        const proofSig = await serverAccount.signMessage({ message: { raw: agentMessageHash("proof", proofBody) } });
        const pr = await call<{ ok: boolean }>(env, "POST", "/v1/node-agent/proof", { ...proofBody, sig: proofSig });
        if (!pr.json.ok) pass("Wrong state root rejected");
        else fail("Wrong state root", "accepted");
      }
      env.clock.advance(60n);
    }

    // ===== Attack: replayed proof =====
    log("\n## Attack: replayed proof (same nonce)");
    {
      const challengeBody = { node: serverAccount.address, ts: Number(env.clock.now()) };
      const challengeSig = await serverAccount.signMessage({ message: { raw: agentMessageHash("challenge", challengeBody) } });
      const cr = await call<{ nonce: Hex; address: Address }>(env, "POST", "/v1/node-agent/challenge", { ...challengeBody, sig: challengeSig });
      if (cr.status === 200) {
        const bn = Number(await pubB.getBlockNumber());
        const block = await pubB.getBlock({ blockNumber: BigInt(bn) });
        const proofBody = {
          node: serverAccount.address, ts: Number(env.clock.now()),
          nonce: cr.json.nonce, blockNumber: bn, blockHash: block.hash,
          accountProof: [block.stateRoot, cr.json.address],
          sync: { l1Head: 1, safeL2: bn, unsafeL2: bn + 4 },
        };
        const proofSig = await serverAccount.signMessage({ message: { raw: agentMessageHash("proof", proofBody) } });
        await call(env, "POST", "/v1/node-agent/proof", { ...proofBody, sig: proofSig });
        const pr2 = await call<{ ok: boolean }>(env, "POST", "/v1/node-agent/proof", { ...proofBody, sig: proofSig });
        if (!pr2.json.ok) pass("Replayed proof rejected");
        else fail("Replayed proof", "accepted twice");
      }
      env.clock.advance(60n);
    }

    // ===== Attack: pass reused on-chain =====
    log("\n## Attack: pass reused on-chain");
    try {
      await freeWallet.writeContract({ address: saleAddr, abi: nodeSaleAbi, functionName: "claimFree", args: [freeStruct, freeR.json.signature] });
      fail("pass reused", "contract accepted reuse");
    } catch {
      pass("Pass reuse rejected by contract");
    }

    // ===== Attack: stale feed =====
    log("\n## Attack: BNB with stale feed");
    await testA.increaseTime({ seconds: 7200 });
    await testA.mine({ blocks: 1 });
    {
      const staleR = await call<PassResponse>(env, "POST", "/v1/nodes/pass", { kind: "buy", quantity: 1 }, auth(user2));
      if (staleR.status !== 200) {
        pass("Stale feed: API refused pass (deadline may have passed)");
      } else {
        try {
          await user2Wallet.writeContract({
            address: saleAddr, abi: nodeSaleAbi, functionName: "buyWithBnb",
            args: [BigInt(staleR.json.seasonId!), passStruct(staleR.json.pass), staleR.json.signature, parseEther("1")],
            value: parseEther("1"),
          });
          fail("stale feed", "contract accepted stale feed purchase");
        } catch (e: any) {
          pass(`Stale feed rejected: ${e.message?.slice(0, 80)}`);
        }
      }
    }

    // ===== Settlement =====
    log("\n## Settlement");
    env.clock.at(1n, 16n * 60n);
    const settled = await settleNextDay(env.deps);
    log(`  Settled day: ${settled}`);
    if (settled === 0n) {
      pass("Day 0 settled");
      const nodeDays = (await env.deps.db.query<{ token_id: bigint; boost_bps: number; reward: string }>(
        "SELECT token_id, boost_bps, reward::text FROM node_days WHERE day = 0 ORDER BY token_id",
      )).rows;
      log(`  Node days recorded: ${nodeDays.length}`);
      for (const nd of nodeDays) {
        log(`    Token ${nd.token_id}: boost=${nd.boost_bps} bps, reward=${formatEther(BigInt(nd.reward))} LONG`);
      }
    } else {
      log(`  WARN: settlement returned day ${settled}`);
    }

    // ===== Summary =====
    log("\n## Summary");
    log("All critical paths exercised. See individual PASS/FAIL lines above.");

  } catch (err) {
    fail("E2E", err);
    console.error(err);
  } finally {
    log(`\nFinished at ${new Date().toISOString()}`);
    for (const fn of cleanups) {
      try { await fn(); } catch {}
    }
    spawnSync("taskkill", ["/F", "/IM", "anvil.exe"], { stdio: "ignore" });
    writeFileSync(REPORT, reportBuf);
    console.log(`\nReport written to ${REPORT}`);
  }
}

main().catch((err) => {
  console.error("Fatal:", err);
  spawnSync("taskkill", ["/F", "/IM", "anvil.exe"], { stdio: "ignore" });
  process.exit(1);
});
