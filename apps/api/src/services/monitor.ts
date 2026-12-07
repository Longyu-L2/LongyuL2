/**
 * The chain monitor: what could hurt the chain, its bridge or its users, checked from outside the
 * services that do the work. Shown in the admin console (with the rest of the health checks) and sent
 * as alerts by the alerts job.
 *
 * - Chain: blocks being made, batches reaching BSC (safe head), finality, state roots posted on BSC,
 *   the node's disk, the archive node.
 * - Bridge: the watchtower's own report, pauses, deleted state roots, large outflows from the portal.
 * - Governance: every setting that controls the bridge or LONG (upgrade rights, owners, proposer,
 *   challenger, batcher, the Safes' signers and the timelocks' delays) against a baseline; any change
 *   is critical until an admin accepts it. A Safe that executes a transaction is reported.
 * - Services: the public sites and the RPC.
 * - Users and admins: sign-ups near the watchtower's daily limit, sign-up spikes, failed admin sign-ins.
 */
import { createPublicClient, fallback, formatEther, http, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import type { Config } from "../config.ts";
import type { Queryable } from "../db/index.ts";

export type Level = "ok" | "warn" | "critical";
export interface MonitorCheck {
  group: "Chain" | "Bridge" | "Governance" | "Services" | "Users";
  name: string;
  status: Level;
  detail: string;
}

export interface ChainMonitor {
  checks(db: Queryable, now: bigint): Promise<MonitorCheck[]>;
  /** Takes the current settings as the new baseline, after a change the founders made on purpose. */
  accept(db: Queryable, admin: string, now: bigint): Promise<void>;
}

/** Mainnet's contracts (chain/mainnet/l1-deployments.json and README.md). */
export const MAINNET = {
  l1: {
    portal: "0x09BD641f8A55cDC49851f828cb392134c9aE35eb",
    oracle: "0x77fF9CDD8B92869D428956695dE0e2d94a75aDC8",
    systemConfig: "0xf10c227C8782a6533372865b9a483aBF3ed28758",
    superchainConfig: "0x8e99cEFb35E9a839d4fFF141c947269df9931A38",
    proxyAdmin: "0x5767D430cbBc422c2B9E6a81390cF56C737B87Ab",
    safe: "0x426Ff9521BfA16A413162eeE550CB6560Ba41074",
    timelock: "0x590415ECB7cd1784E56E2c3af9e3D9e0dEB3E722",
    proxies: {
      "deposit portal": "0x09BD641f8A55cDC49851f828cb392134c9aE35eb",
      "L1 standard bridge": "0xA44A484bfDBfB97951A172fC798389Dd37599a5a",
      "output oracle": "0x77fF9CDD8B92869D428956695dE0e2d94a75aDC8",
      "system config": "0xf10c227C8782a6533372865b9a483aBF3ed28758",
      "superchain config": "0x8e99cEFb35E9a839d4fFF141c947269df9931A38",
      "NFT bridge": "0x1DeFB23c785724Add34433FA808dBDD84340025f",
      "token factory": "0x7875d4cCdEF8858689b86f3d3FDA8B5e05F1c880",
      "dispute game factory": "0xECFB7636FeBa4FB38C4783b70B2274b9975f9c4D",
      "delayed WETH": "0x5839866B31E021B97b4AFb7Fff007E8b58f4947C",
      "anchor state registry": "0x33f5b50F810A1E7D975de606D4bB222D34c14F97",
      "protocol versions": "0x6Ff7734F8C4478a0Fe3791546587b7010519585f",
    } as Record<string, Address>,
  },
  l2: {
    safe: "0x8C0a6E6827BA2bd65D35366ee734cD69f02bF463",
    timelock: "0x5767D430cbBc422c2B9E6a81390cF56C737B87Ab",
    proxyAdmin: "0x4200000000000000000000000000000000000018",
    long: "0x227d09Ed52A9aaB1c58CeA205E31DFc7d7cb7D13",
    vault: "0xDEB3DEAeC58168ac2e0e74005e18C7D8ccA07559",
    distributor: "0xB3A7209510a71CB66FB84E698b8703E40cb2f55f",
  },
  sites: [
    "https://longyu.network/",
    "https://app.longyu.network/",
    "https://bridge.longyu.network/",
    "https://dex.longyu.network/",
    "https://explorer.longyu.network/",
    "https://mine.longyu.network/health",
  ],
  rpc: "https://rpc.longyu.network",
  chainId: 668800,
} as const;

const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3739a9c5d5b4e8b9c7d9a8" as Hex;
const ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103" as Hex;

const abi = parseAbi([
  "function owner() view returns (address)",
  "function batcherHash() view returns (bytes32)",
  "function unsafeBlockSigner() view returns (address)",
  "function gasLimit() view returns (uint64)",
  "function proposer() view returns (address)",
  "function challenger() view returns (address)",
  "function finalizationPeriodSeconds() view returns (uint256)",
  "function guardian() view returns (address)",
  "function paused() view returns (bool)",
  "function latestOutputIndex() view returns (uint256)",
  "function nextOutputIndex() view returns (uint256)",
  "function getL2Output(uint256) view returns ((bytes32 outputRoot, uint128 timestamp, uint128 l2BlockNumber))",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function nonce() view returns (uint256)",
  "function getMinDelay() view returns (uint256)",
  "function isUnlocked() view returns (bool)",
  "function distributor() view returns (address)",
  "function maxDailyIncrease() view returns (uint256)",
]);

const lower = (v: unknown): string => (typeof v === "string" ? v.toLowerCase() : Array.isArray(v) ? v.map(lower).join(",") : String(v));
const mins = (s: bigint) => (s < 120n ? `${s} s` : s < 7200n ? `${s / 60n} min` : `${s / 3600n} h`);
const level = (critical: boolean, warn: boolean): Level => (critical ? "critical" : warn ? "warn" : "ok");
const bnb = (wei: bigint) => Number(formatEther(wei)).toFixed(4);

async function getState<T>(db: Queryable, key: string): Promise<T | null> {
  const row = (await db.query<{ value: T }>("SELECT value FROM monitor_state WHERE key = $1", [key])).rows[0];
  return row ? row.value : null;
}
async function setState(db: Queryable, key: string, value: unknown, now: bigint): Promise<void> {
  await db.query(
    "INSERT INTO monitor_state (key, value, updated_at) VALUES ($1, $2, $3) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at",
    [key, JSON.stringify(value), now],
  );
}

type Baseline = { values: Record<string, string>; at: string; by: string };

export function createChainMonitor(config: Config, fetchImpl: typeof fetch = fetch): ChainMonitor | null {
  if (config.CHAIN_MONITOR === "off") return null;
  const net = MAINNET;
  // A public BSC node now and then fails a whole batch: the second provider, when set, answers instead.
  const l1Http = (url: string) => http(url, { batch: true, timeout: 15_000, retryCount: 1 });
  const l1Transport = config.L1_RPC_URL && config.L1_RPC_FALLBACK_URL ? fallback([l1Http(config.L1_RPC_URL), l1Http(config.L1_RPC_FALLBACK_URL)]) : config.L1_RPC_URL ? l1Http(config.L1_RPC_URL) : null;
  const l1: PublicClient | null = l1Transport ? createPublicClient({ transport: l1Transport }) : null;
  const l2: PublicClient = createPublicClient({ transport: http(config.RPC_URL, { batch: true, timeout: 10_000, retryCount: 1 }) });
  const siteFailures = new Map<string, number>();
  let cached: { at: number; value: Promise<MonitorCheck[]> } | null = null;

  const get = async (url: string, init?: RequestInit) => {
    const res = await fetchImpl(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(10_000) });
    return res;
  };

  /** Every governance setting, by name, as text. A read that fails is left out (and reported). */
  async function settings(): Promise<{ values: Record<string, string>; failed: string[] }> {
    const values: Record<string, string> = {};
    const failed: string[] = [];
    const reads: [string, () => Promise<unknown>][] = [];
    if (l1) {
      for (const [name, proxy] of Object.entries(net.l1.proxies)) {
        reads.push([`${name}: implementation`, () => l1.getStorageAt({ address: proxy, slot: IMPLEMENTATION_SLOT })]);
        reads.push([`${name}: upgrade admin`, () => l1.getStorageAt({ address: proxy, slot: ADMIN_SLOT })]);
      }
      const r = (address: Address, functionName: string, label: string) =>
        reads.push([label, () => l1.readContract({ address, abi, functionName: functionName as never })]);
      r(net.l1.proxyAdmin, "owner", "BSC upgrade admin: owner");
      r(net.l1.systemConfig, "owner", "system config: owner");
      r(net.l1.systemConfig, "batcherHash", "system config: batcher");
      r(net.l1.systemConfig, "unsafeBlockSigner", "system config: block signer");
      r(net.l1.systemConfig, "gasLimit", "system config: gas limit");
      r(net.l1.oracle, "proposer", "output oracle: proposer");
      r(net.l1.oracle, "challenger", "output oracle: challenger");
      r(net.l1.oracle, "finalizationPeriodSeconds", "output oracle: withdrawal wait");
      r(net.l1.superchainConfig, "guardian", "bridge guardian");
      r(net.l1.safe, "getOwners", "BSC Safe: signers");
      r(net.l1.safe, "getThreshold", "BSC Safe: threshold");
      r(net.l1.timelock, "getMinDelay", "BSC timelock: delay");
    }
    const r2 = (address: Address, functionName: string, label: string) =>
      reads.push([label, () => l2.readContract({ address, abi, functionName: functionName as never })]);
    r2(net.l2.proxyAdmin, "owner", "LONGYU upgrade admin: owner");
    r2(net.l2.safe, "getOwners", "LONGYU Safe: signers");
    r2(net.l2.safe, "getThreshold", "LONGYU Safe: threshold");
    r2(net.l2.timelock, "getMinDelay", "LONGYU timelock: delay");
    r2(net.l2.long, "isUnlocked", "LONG: unlocked");
    r2(net.l2.vault, "distributor", "minting vault: distributor");
    r2(net.l2.distributor, "maxDailyIncrease", "distributor: daily cap");
    const results = await Promise.allSettled(reads.map(([, read]) => read()));
    results.forEach((res, i) => {
      const name = reads[i]![0];
      if (res.status === "fulfilled") values[name] = lower(res.value);
      else failed.push(name);
    });
    return { values, failed };
  }

  async function run(db: Queryable, now: bigint): Promise<MonitorCheck[]> {
    const out: MonitorCheck[] = [];
    const add = (group: MonitorCheck["group"], name: string, status: Level, detail: string): void => void out.push({ group, name, status, detail });
    const guard = async (group: MonitorCheck["group"], name: string, fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        add(group, name, "warn", `could not check: ${(e as Error).message.split("\n")[0]!.slice(0, 160)}`);
      }
    };

    // ------------------------------------------------------------------ chain
    await guard("Chain", "batches on BSC", async () => {
      const [latest, safe, finalized] = await Promise.all([l2.getBlock({ blockTag: "latest" }), l2.getBlock({ blockTag: "safe" }), l2.getBlock({ blockTag: "finalized" })]);
      const safeLag = latest.timestamp - safe.timestamp;
      const finalLag = latest.timestamp - finalized.timestamp;
      add("Chain", "batches on BSC", level(safeLag > 3600n, safeLag > 600n),
        `blocks up to ${mins(safeLag)} old are on BSC${safeLag > 600n ? ": the batcher is not posting (gas, BSC RPC); past 12 hours unposted blocks are dropped" : ""}`);
      add("Chain", "finality", level(finalLag > 3n * 3600n, finalLag > 3600n), `finalized up to ${mins(finalLag)} behind the newest block`);
    });
    if (l1) {
      await guard("Chain", "state roots on BSC", async () => {
        const next = await l1.readContract({ address: net.l1.oracle, abi, functionName: "nextOutputIndex" });
        if (next === 0n) return add("Chain", "state roots on BSC", "ok", "none posted yet");
        const o = await l1.readContract({ address: net.l1.oracle, abi, functionName: "getL2Output", args: [next - 1n] });
        const age = now - BigInt(o.timestamp);
        add("Chain", "state roots on BSC", level(age > 3600n, age > 1800n),
          `newest root ${mins(age)} ago (index ${next - 1n})${age > 1800n ? ": the proposer is not posting; withdrawals wait" : ""}`);
        // A state root count that goes down means roots were deleted: the watchtower found a wrong one, or the challenger key was used.
        const seen = await getState<{ max: string; droppedAt?: string; from?: string }>(db, "oracle.index");
        const max = seen ? BigInt(seen.max) : 0n;
        if (next < max) await setState(db, "oracle.index", { max: next.toString(), droppedAt: now.toString(), from: max.toString() }, now);
        else if (next > max) await setState(db, "oracle.index", { ...seen, max: next.toString() }, now);
        const dropped = seen?.droppedAt ? BigInt(seen.droppedAt) : next < max ? now : null;
        if (dropped !== null && now - dropped < 86_400n) add("Bridge", "deleted state roots", "critical", `state roots were deleted ${mins(now - dropped)} ago (count fell from ${seen?.from ?? max}): read the watchtower's log and check the proposer`);
        else add("Bridge", "deleted state roots", "ok", "none in the last day");
      });
    }
    // The node's disk: the larger of what its databases report and an estimate from the chain's height
    // (about 5.1 KB a block, measured on mainnet's first 1.18 million blocks). Railway also emails the
    // account at 80%, 95% and 100% of the volume.
    await guard("Chain", "node disk", async () => {
      let reported = 0;
      if (config.NODE_METRICS_URL) {
        const text = await get(config.NODE_METRICS_URL).then((r) => r.text(), () => "");
        for (const line of text.split("\n")) {
          const m = /^([a-z0-9_]+(?:disk_size|ancient_size))\s+([0-9.e+]+)$/.exec(line.trim());
          if (m) reported += Number(m[2]);
        }
      }
      const estimate = Number(await l2.getBlockNumber()) * config.NODE_BYTES_PER_BLOCK;
      const bytes = Math.max(reported, estimate);
      const used = bytes / (config.NODE_VOLUME_GB * 1e9);
      const perDay = 345_600 * config.NODE_BYTES_PER_BLOCK;
      const daysLeft = Math.floor((config.NODE_VOLUME_GB * 1e9 - bytes) / perDay);
      add("Chain", "node disk", level(used > 0.85 || daysLeft < 7, used > 0.7 || daysLeft < 21),
        `about ${(bytes / 1e9).toFixed(1)} of ${config.NODE_VOLUME_GB} GB (${Math.round(used * 100)}%), about ${daysLeft} days left at ${(perDay / 1e9).toFixed(1)} GB a day${used > 0.7 || daysLeft < 21 ? ": grow the op-geth volume (and the watchtower's verifier-geth)" : ""}`);
    });
    if (config.ARCHIVE_RPC_URL) {
      await guard("Chain", "archive node", async () => {
        const archive = createPublicClient({ transport: http(config.ARCHIVE_RPC_URL, { timeout: 10_000 }) });
        const [head, tip] = await Promise.all([archive.getBlock({ blockTag: "latest" }), l2.getBlock({ blockTag: "latest" })]);
        const lag = tip.timestamp - head.timestamp;
        add("Chain", "archive node", level(false, lag > 1800n), lag > 1800n ? `${mins(lag)} behind (still syncing, or stopped)` : `${mins(lag)} behind the newest block`);
      });
    }

    // ----------------------------------------------------------------- bridge
    if (config.WATCHTOWER_URL) {
      await guard("Bridge", "watchtower", async () => {
        let report: { status?: string; checks?: { name: string; status: string; detail: string }[] };
        try {
          const res = await get(config.WATCHTOWER_URL!);
          report = (await res.json()) as typeof report;
        } catch {
          return add("Bridge", "watchtower", "critical", "not answering: nothing is checking the state roots and mining roots");
        }
        const bad = (report.checks ?? []).filter((c) => c.status !== "ok");
        const status: Level = report.status === "critical" ? "critical" : report.status === "ok" ? "ok" : "warn";
        add("Bridge", "watchtower", status, bad.length ? bad.map((c) => `${c.name}: ${c.detail}`).join("; ").slice(0, 400) : "every check ok");
      });
    }
    if (l1) {
      await guard("Bridge", "bridge pause", async () => {
        const [superPaused, portalPaused] = await Promise.all([
          l1.readContract({ address: net.l1.superchainConfig, abi, functionName: "paused" }),
          l1.readContract({ address: net.l1.portal, abi, functionName: "paused" }),
        ]);
        add("Bridge", "bridge pause", superPaused || portalPaused ? "critical" : "ok", superPaused || portalPaused ? "the bridge is paused: no withdrawal can be proved or finalized" : "running");
      });
      await guard("Bridge", "bridge balance", async () => {
        const balance = await l1.getBalance({ address: net.l1.portal });
        // Hourly readings for the last day; an outflow is measured from the highest of them.
        const log = (await getState<{ at: string; wei: string }[]>(db, "portal.balance")) ?? [];
        const last = log.at(-1);
        if (!last || now - BigInt(last.at) >= 3600n) {
          log.push({ at: now.toString(), wei: balance.toString() });
          await setState(db, "portal.balance", log.filter((x) => now - BigInt(x.at) <= 86_400n + 3600n), now);
        }
        const high = log.reduce((m, x) => (BigInt(x.wei) > m ? BigInt(x.wei) : m), balance);
        const out = high - balance;
        const large = out > 5n * 10n ** 17n && out * 4n > high;
        add("Bridge", "bridge balance", large ? "critical" : "ok", `${bnb(balance)} BNB locked${out > 0n ? `; ${bnb(out)} BNB left in the last day` : ""}${large ? ": more than a quarter left in a day, check the withdrawals" : ""}`);
      });
    }

    // ------------------------------------------------------------- governance
    await guard("Governance", "contract settings", async () => {
      const { values, failed } = await settings();
      let base = await getState<Baseline>(db, "baseline");
      if (!base) {
        base = { values, at: now.toString(), by: "first run" };
        await setState(db, "baseline", base, now);
      }
      const changed = Object.entries(base.values).filter(([k, v]) => values[k] !== undefined && values[k] !== v).map(([k, v]) => `${k}: ${v} → ${values[k]}`);
      const added = Object.keys(values).filter((k) => base!.values[k] === undefined);
      if (changed.length) add("Governance", "contract settings", "critical", `changed since ${new Date(Number(base.at) * 1000).toISOString().slice(0, 16)}Z: ${changed.join("; ").slice(0, 600)}. If this was not you, act now; if it was, accept it.`);
      else add("Governance", "contract settings", failed.length ? "warn" : "ok", `${Object.keys(values).length} settings as accepted${failed.length ? `; could not read ${failed.join(", ")}` : ""}${added.length ? `; new: ${added.join(", ")}` : ""}`);
      const unlocked = values["LONG: unlocked"];
      if (unlocked === "true" && base.values["LONG: unlocked"] !== "true") add("Governance", "LONG lock", "critical", "LONG is unlocked: it can move and trade");
    });
    await guard("Governance", "Safe activity", async () => {
      const reads: Promise<bigint>[] = [l2.readContract({ address: net.l2.safe, abi, functionName: "nonce" })];
      if (l1) reads.push(l1.readContract({ address: net.l1.safe, abi, functionName: "nonce" }));
      const [l2Nonce, l1Nonce] = await Promise.all(reads);
      const seen = (await getState<{ l1?: string; l2?: string; changedAt?: string }>(db, "safe.nonces")) ?? {};
      const cur = { l1: l1Nonce?.toString(), l2: l2Nonce!.toString() };
      const moved = (seen.l1 !== undefined && cur.l1 !== undefined && cur.l1 !== seen.l1) || (seen.l2 !== undefined && cur.l2 !== seen.l2);
      const changedAt = moved ? now.toString() : seen.changedAt;
      if (moved || seen.l2 === undefined) await setState(db, "safe.nonces", { ...cur, changedAt }, now);
      const recent = changedAt !== undefined && now - BigInt(changedAt) < 2n * 86_400n;
      add("Governance", "Safe activity", recent ? "warn" : "ok",
        `${recent ? `a founders' Safe executed a transaction ${mins(now - BigInt(changedAt!))} ago; confirm it was yours. ` : ""}transactions so far: ${cur.l1 !== undefined ? `BSC ${cur.l1}, ` : ""}LONGYU ${cur.l2}`);
    });

    // --------------------------------------------------------------- services
    const sites: [string, () => Promise<boolean>][] = net.sites.map((url) => [url, async () => (await get(url)).status < 400] as [string, () => Promise<boolean>]);
    sites.push([net.rpc, async () => {
      const res = await get(net.rpc, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' });
      return ((await res.json()) as { result?: string }).result === `0x${net.chainId.toString(16)}`;
    }]);
    const down: string[] = [];
    let worst: Level = "ok";
    await Promise.all(sites.map(async ([url, probe]) => {
      const ok = await probe().catch(() => false);
      const n = ok ? 0 : (siteFailures.get(url) ?? 0) + 1;
      siteFailures.set(url, n);
      if (!ok) {
        down.push(url.replace(/^https:\/\//, "").replace(/\/(health)?$/, ""));
        // One miss can be the network; three in a row is an outage.
        worst = n >= 3 ? "critical" : worst === "critical" ? "critical" : "warn";
      }
    }));
    add("Services", "public sites and RPC", worst, down.length ? `not answering: ${down.join(", ")}` : `${sites.length} answering`);

    // ------------------------------------------------------- users and admins
    await guard("Users", "sign-ups", async () => {
      const day = now - (now % 86_400n);
      const r = (await db.query<{ today: number; hour: number }>(
        "SELECT (SELECT count(*) FROM users WHERE created_at >= $1)::int AS today, (SELECT count(*) FROM users WHERE created_at >= $2)::int AS hour",
        [day, now - 3600n],
      )).rows[0]!;
      const share = r.today / config.NEW_ACCOUNTS_LIMIT;
      add("Users", "new accounts today", level(share >= 0.9, share >= 0.6),
        `${r.today} today; the watchtower stops a day's root above ${config.NEW_ACCOUNTS_LIMIT}${share >= 0.6 ? ": raise its NEW_ACCOUNTS_PER_DAY and this NEW_ACCOUNTS_LIMIT together" : ""}`);
      add("Users", "sign-up rate", r.hour > config.SIGNUP_ALERT_PER_HOUR ? "warn" : "ok", `${r.hour} in the last hour${r.hour > config.SIGNUP_ALERT_PER_HOUR ? `: above ${config.SIGNUP_ALERT_PER_HOUR}, check for a farm (Risk flags)` : ""}`);
    });
    await guard("Users", "admin sign-ins", async () => {
      const r = (await db.query<{ failed: number }>("SELECT count(*)::int AS failed FROM admin_logins WHERE ok = false AND at > $1", [now - 3600n])).rows[0]!;
      add("Users", "admin sign-ins", level(r.failed >= 20, r.failed >= 5), `${r.failed} failed in the last hour`);
    });
    return out;
  }

  return {
    checks(db, now) {
      // The console and the alerts job ask often; one reading serves both for 25 seconds.
      if (!cached || Date.now() - cached.at > 25_000) {
        cached = { at: Date.now(), value: run(db, now) };
        cached.value.catch(() => (cached = null));
      }
      return cached.value;
    },
    async accept(db, admin, now) {
      const { values } = await settings();
      await setState(db, "baseline", { values, at: now.toString(), by: admin } satisfies Baseline, now);
      await setState(db, "safe.nonces", {}, now);
      await db.query("DELETE FROM monitor_state WHERE key = 'oracle.index'");
      cached = null;
    },
  };
}
