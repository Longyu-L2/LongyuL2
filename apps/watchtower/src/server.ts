/**
 * LONGYU's watchtower: runs apart from the API and the chain's own services, with keys of its own.
 * Every POLL_SECONDS it checks the state roots on BSC (challenger.ts) and the mining roots on LONGYU
 * (mining.ts), and serves the result at GET /health (503 while anything is critical).
 */
import { createServer } from "node:http";
import { addressOf, loadConfig } from "./config.ts";
import { dataFetcher, distributorView, oracleView, rpcRebuildView, verifierView } from "./chain.ts";
import { checkOutputs } from "./challenger.ts";
import { checkMining } from "./mining.ts";
import { fileCheckedSet, fileRootStore } from "./store.ts";
import { worst, type Check, type Log } from "./checks.ts";

const config = loadConfig();
const log: Log = (event, fields = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, ...fields }));
const now = () => BigInt(Math.floor(Date.now() / 1000));

const verifier = verifierView(config.VERIFIER_NODE_URL);
const fallback = config.FALLBACK_RPC_URL ? rpcRebuildView(config.FALLBACK_RPC_URL) : undefined;
/** The chain's node keeps proofs for 90,000 blocks; a root for a block older than this cannot be checked again. */
const KEEP_OLDER_THAN_BLOCKS = 80_000n;
const oracle = oracleView(config);
const distributor = config.DISTRIBUTOR_ADDRESS ? distributorView(config, config.DISTRIBUTOR_ADDRESS) : null;
const checked = fileCheckedSet(config.STATE_DIR);
const store = fileRootStore(config.STATE_DIR);
const fetchText = dataFetcher(config.DATA_ORIGINS, config.MAX_DATA_BYTES);

/** Settings that can be wrong only through a mistake: refuse to run rather than guard the wrong thing. */
async function preflight(): Promise<Check[]> {
  const checks: Check[] = [];
  const ids = await verifier.chainIds();
  if (ids.l1 !== config.L1_CHAIN_ID || ids.l2 !== config.L2_CHAIN_ID) {
    throw new Error(`the node follows ${ids.l2} on ${ids.l1}, not ${config.L2_CHAIN_ID} on ${config.L1_CHAIN_ID}`);
  }
  const challenger = addressOf(config.CHALLENGER_KEY);
  const onChain = await oracle.challenger();
  if (challenger && challenger.toLowerCase() !== onChain.toLowerCase()) throw new Error(`CHALLENGER_KEY is ${challenger}, but the oracle's challenger is ${onChain}`);
  if (!challenger) checks.push({ name: "challenger key", status: "warning", detail: `Not set: wrong state roots are reported, not deleted (the oracle's challenger is ${onChain}).` });
  if (distributor) {
    const ready = await distributor.guardianReady();
    if (ready === false) throw new Error(`GUARDIAN_KEY (${addressOf(config.GUARDIAN_KEY)}) does not hold the distributor's guardian role`);
    if (ready === null) checks.push({ name: "guardian key", status: "warning", detail: "Not set: wrong mining roots are reported, not vetoed." });
  } else {
    checks.push({ name: "mining roots", status: "warning", detail: "DISTRIBUTOR_ADDRESS is not set: the mining watch is off." });
  }
  return checks;
}

const failures = new Map<string, number>();
/**
 * A check that throws is a warning at first and critical after five minutes of failing. The reason
 * goes to the logs only: error texts can carry endpoint addresses, and /health is public.
 */
async function guarded(name: string, run: () => Promise<Check>): Promise<Check> {
  try {
    const c = await run();
    failures.delete(name);
    return c;
  } catch (e) {
    const n = (failures.get(name) ?? 0) + 1;
    failures.set(name, n);
    log("check_failed", { name, n, error: e instanceof Error ? e.message : String(e) });
    return { name, status: n * config.POLL_SECONDS >= 300 ? "critical" : "warning", detail: "Could not check; the reason is in the logs." };
  }
}

/** Its own node: one stuck behind BSC sees nothing new, and every check above it would be blind. */
async function nodeFresh(): Promise<Check> {
  const age = now() - (await verifier.safeHeadTime());
  const stale = config.NODE_STALE_SECONDS;
  const status = age >= 2n * stale ? "critical" : age >= stale ? "warning" : "ok";
  return { name: "own node", status, detail: status === "ok" ? "Up to date with BSC." : `Its newest block from BSC is ${age / 60n} minutes old.` };
}

const bnb = (wei: bigint) => (Number(wei / 10n ** 12n) / 1e6).toFixed(4);
const challengerAddress = addressOf(config.CHALLENGER_KEY);
const guardianAddress = addressOf(config.GUARDIAN_KEY);
/** The two keys' gas: below the minimum is a warning, below a fifth of it critical (not one action left). */
async function keysGas(): Promise<Check> {
  const notes: { status: "warning" | "critical"; text: string }[] = [];
  const judge = (balance: bigint, min: bigint, text: string) => {
    if (balance < min / 5n) notes.push({ status: "critical", text });
    else if (balance < min) notes.push({ status: "warning", text });
  };
  if (challengerAddress) {
    const b = await oracle.balance(challengerAddress);
    judge(b, config.CHALLENGER_MIN_BALANCE_WEI, `the challenger key has ${bnb(b)} BNB on BSC`);
  }
  if (distributor && guardianAddress) {
    const b = await distributor.balance(guardianAddress);
    judge(b, config.GUARDIAN_MIN_BALANCE_WEI, `the guardian key has ${bnb(b)} BNB on LONGYU`);
  }
  if (notes.length === 0) return { name: "keys' gas", status: "ok", detail: "The keys can pay for their actions." };
  return { name: "keys' gas", status: notes.some((n) => n.status === "critical") ? "critical" : "warning", detail: `Low: ${notes.map((n) => n.text).join("; ")}. Send BNB.` };
}

/** Telegram, when set: never logs the request's address, which holds the bot token. */
async function alert(text: string): Promise<void> {
  if (!config.ALERT_TELEGRAM_BOT_TOKEN) return;
  try {
    const res = await fetch(`https://api.telegram.org/bot${config.ALERT_TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: config.ALERT_TELEGRAM_CHAT_ID, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) log("alert_failed", { status: res.status });
  } catch (e) {
    log("alert_failed", { error: e instanceof Error ? e.name : "error" });
  }
}

const network = config.L1_CHAIN_ID === 56 ? "mainnet" : "testnet";
/** Warnings worth a person's attention as well as every critical. */
const LOUD_WARNINGS = new Set(["own node", "keys' gas"]);
let loudBefore = "";
let alertedAt = 0;
/** Tells a person when trouble starts or changes, again while it lasts, and when it is over. */
async function raise(checks: readonly Check[]): Promise<void> {
  const loud = checks.filter((c) => c.status === "critical" || (c.status === "warning" && LOUD_WARNINGS.has(c.name)));
  const key = loud.map((c) => `${c.name}:${c.status}`).join("|");
  if (loud.length === 0) {
    if (loudBefore) await alert(`LONGYU ${network} watchtower: all clear.`);
    loudBefore = "";
    return;
  }
  if (key === loudBefore && Date.now() - alertedAt < config.ALERT_REPEAT_SECONDS * 1000) return;
  loudBefore = key;
  alertedAt = Date.now();
  await alert([`LONGYU ${network} watchtower: ${worst(loud).toUpperCase()}`, ...loud.map((c) => `- ${c.name}: ${c.detail}`)].join("\n"));
}

let notes: Check[] = [];
let report: { status: string; checkedAt: string | null; checks: Check[] } = { status: "warning", checkedAt: null, checks: [{ name: "watchtower", status: "warning", detail: "Starting." }] };

async function tick(): Promise<void> {
  const checks = [
    await guarded("own node", nodeFresh),
    await guarded("state roots on BSC", () => checkOutputs({
      oracle, verifier, fallback, now, checked: checked.set, lateSeconds: config.OUTPUT_LATE_SECONDS, keepOlderThanBlocks: KEEP_OLDER_THAN_BLOCKS, warnAfterSeconds: config.OUTPUT_WARN_SECONDS, fallbackConfirms: config.FALLBACK_CONFIRMS, log,
    })),
    await guarded("keys' gas", keysGas),
  ];
  try {
    checked.save();
  } catch (e) {
    // Losing the record only means checking those roots again.
    log("save_failed", { error: e instanceof Error ? e.message : String(e) });
  }
  if (distributor) {
    checks.push(await guarded("mining roots", () => checkMining({
      distributor, store, fetchText, now, marginSeconds: config.VETO_MARGIN_SECONDS,
      newAccountsPerDay: config.NEW_ACCOUNTS_PER_DAY, freezesPerRoot: config.FREEZES_PER_ROOT, log,
    })));
    if (distributor.readsFromFallback()) {
      checks.push({ name: "mining reads", status: "warning", detail: "This node has not reached the distributor yet: the mining roots are read from the LONGYU RPC." });
    }
  }
  const all = [...notes, ...checks];
  const status = worst(all);
  if (status !== report.status) log("status", { status, checks: all.filter((c) => c.status !== "ok") });
  report = { status, checkedAt: new Date().toISOString(), checks: all };
  await raise(all);
}

const server = createServer((req, res) => {
  if (req.method === "GET" && (req.url === "/health" || req.url === "/")) {
    res.writeHead(report.status === "critical" ? 503 : 200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(report));
    return;
  }
  res.writeHead(404).end();
});
server.requestTimeout = 15_000;
server.headersTimeout = 10_000;

/** A setting that is wrong, as opposed to a node or endpoint not answering yet. */
const isMistake = (e: unknown) => e instanceof Error && /^(the node follows|CHALLENGER_KEY is|GUARDIAN_KEY \()/.test(e.message);

async function main(): Promise<void> {
  server.listen(config.PORT, config.HOST);
  // Its own node may still be starting: wait for it, and report that meanwhile.
  for (;;) {
    try {
      notes = await preflight();
      break;
    } catch (e) {
      if (isMistake(e)) throw e;
      const detail = "Waiting for its node or BSC; the reason is in the logs.";
      report = { status: "critical", checkedAt: new Date().toISOString(), checks: [{ name: "watchtower", status: "critical", detail }] };
      log("preflight_waiting", { error: e instanceof Error ? e.message : String(e) });
      await raise(report.checks);
      await new Promise((r) => setTimeout(r, config.POLL_SECONDS * 1000));
    }
  }
  log("listening", {
    port: config.PORT, l1: config.L1_CHAIN_ID, l2: config.L2_CHAIN_ID, oracle: config.L1_OUTPUT_ORACLE,
    distributor: config.DISTRIBUTOR_ADDRESS ?? null, challenger: addressOf(config.CHALLENGER_KEY), guardian: addressOf(config.GUARDIAN_KEY),
  });
  for (;;) {
    await tick();
    await new Promise((r) => setTimeout(r, config.POLL_SECONDS * 1000));
  }
}

main().catch((e) => {
  log("fatal", { error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
