/**
 * LONGYU node agent: the node's identity and its proofs. Runs next to this server's op-geth and
 * op-node (chain/node/docker-compose.yml); see docs/NODES.md for what it does and chain/node/README.md
 * for running it.
 */
import { readFileSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
import { Agent } from "./agent.ts";
import { apiClient } from "./api.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { KeyError, loadNodeKey } from "./key.ts";
import { consoleLogger } from "./log.ts";
import { localNode } from "./rpc.ts";
import { statusServer } from "./status.ts";

const log = consoleLogger();
const version = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

function start(): void {
  // A wrong setting or an unreadable key is not something waiting fixes: say what to change, and stop.
  let config;
  let nodeKey;
  try {
    config = loadConfig();
    nodeKey = loadNodeKey(config.DATA_DIR, config.NODE_KEY);
  } catch (e) {
    if (e instanceof ConfigError || e instanceof KeyError) {
      log.error(e.message);
      process.exit(1);
    }
    throw e;
  }
  const account = privateKeyToAccount(nodeKey.key);

  log.info(`LONGYU node software ${version}. This server's address is ${account.address}; it runs the Node of wallet ${config.OWNER_WALLET}.`);
  if (nodeKey.source === "new") log.info(`Made this server's node key, kept at ${nodeKey.path}. Its address is what you approve in the LONGYU app.`);
  if (nodeKey.source === "env") log.info("Using the node key from NODE_KEY.");
  for (const note of nodeKey.notes) log.warn(note);

  // The API client reports the clock difference after each answer; the agent exists by then.
  const api = apiClient({ baseUrl: config.API_URL, account, owner: config.OWNER_WALLET, version, onClock: (s) => agent.clock(s) });
  const agent = new Agent({
    address: account.address,
    owner: config.OWNER_WALLET,
    version,
    chainId: config.L2_CHAIN_ID,
    slotSeconds: config.SLOT_SECONDS,
    apiUrl: config.API_URL,
    urls: { geth: config.L2_RPC, opNode: config.OP_NODE_RPC },
    api,
    node: localNode({ geth: config.L2_RPC, opNode: config.OP_NODE_RPC }),
    log,
  });

  const status = statusServer(() => agent.status);
  status.on("error", (e: NodeJS.ErrnoException) => {
    // The agent works without its status page.
    log.warn(`The status page could not start on ${config.STATUS_HOST}:${config.STATUS_PORT} (${e.code ?? e.message}); everything else runs as usual.`);
  });
  status.listen(config.STATUS_PORT, config.STATUS_HOST, () => log.info(`Status page: http://127.0.0.1:${config.STATUS_PORT}/status (on this server only).`));

  void agent.run();

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      log.info("Stopping.");
      status.close();
      process.exit(0);
    });
  }
}

// Whatever goes wrong later is logged and tried again: the agent never stops on its own.
process.on("unhandledRejection", (e) => log.error(`Unexpected problem: ${e instanceof Error ? e.message : String(e)}. The node software keeps running.`));
start();
