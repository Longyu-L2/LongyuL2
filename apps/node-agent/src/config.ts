/**
 * The agent's settings, from the environment. chain/node/install.sh writes them to chain/node/.env;
 * only OWNER_WALLET has no default.
 */
import { z } from "zod";
import { getAddress, type Address, type Hex } from "viem";

const url = (what: string) => z.string().url(`must be the URL of ${what}`).refine((v) => /^https?:\/\//.test(v), "must start with http:// or https://");

export const ConfigSchema = z.object({
  /** The LONGYU wallet that holds the Node this server runs (the one signed in to the LONGYU app). */
  OWNER_WALLET: z
    .string({ error: "is required: your LONGYU wallet address, from the LONGYU app" })
    .trim()
    .regex(/^0x[0-9a-fA-F]{40}$/, "must be your LONGYU wallet address: 0x followed by 40 letters and digits")
    .refine((v) => !/^0x0{40}$/.test(v), "must be your LONGYU wallet address, not the zero address")
    .refine((v) => v === v.toLowerCase() || v.slice(2) === v.slice(2).toUpperCase() || isChecksummed(v), "has a typo: its capital letters do not match the address. Copy it again from the LONGYU app")
    .transform((v) => getAddress(v) as Address),
  API_URL: url("the LONGYU API").default("https://api.longyu.network").transform((v) => v.replace(/\/+$/, "")),
  /** This server's own op-geth: every proof comes from it. */
  L2_RPC: url("op-geth").default("http://op-geth:8545"),
  /** This server's own op-node, which derives every block from the data on BSC. */
  OP_NODE_RPC: url("op-node").default("http://op-node:8547"),
  L2_CHAIN_ID: z.coerce.number().int().positive().default(668800),
  /** One slot: a challenge and its proof. The API counts uptime in slots of this length. */
  SLOT_SECONDS: z.coerce.number().int().min(60).max(3600).default(300),
  /** Where the node key is kept (a Docker volume). */
  DATA_DIR: z.string().min(1).default("/data"),
  /** A node key given directly, instead of the one kept in DATA_DIR. */
  NODE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be a 32-byte hex key (0x and 64 hex digits)").transform((v) => v as Hex).optional(),
  /** The status page. Inside Docker it listens on all of the container's addresses, published on 127.0.0.1 only. */
  STATUS_HOST: z.string().min(1).default("127.0.0.1"),
  STATUS_PORT: z.coerce.number().int().min(1).max(65535).default(9090),
});

function isChecksummed(v: string): boolean {
  try {
    return getAddress(v) === v;
  } catch {
    return false;
  }
}

export type Config = z.infer<typeof ConfigSchema>;

export class ConfigError extends Error {
  override name = "ConfigError";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Blank values mean "not set", never an empty key.
  const given = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== ""));
  const parsed = ConfigSchema.safeParse(given);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `${i.path.join(".") || "settings"} ${i.message}`);
    throw new ConfigError(`The settings in chain/node/.env need a fix:\n  ${lines.join("\n  ")}`);
  }
  return parsed.data;
}
