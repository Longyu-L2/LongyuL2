import { z } from "zod";
import { privateKeyToAddress } from "viem/accounts";
import type { Address, Hex } from "viem";

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "must be a 0x address");
const privateKey = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be a 32-byte hex key");
const wei = (fallback: string) =>
  z
    .string()
    .regex(/^\d{1,30}$/, "must be a whole number of wei")
    .default(fallback)
    .transform((v) => BigInt(v));

export const ConfigSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  /** Railway's private network is IPv6, so the default listens on every address. The service has no public domain. */
  HOST: z.string().default("::"),
  /** The API's bearer token. */
  SIGNER_TOKEN: z.string().min(32),
  CHAIN_ID: z.coerce.number().int().positive(),
  /** Until the distributor's address is set, no transaction is signed. */
  DISTRIBUTOR_ADDRESS: address.optional(),
  FAUCET_ADDRESS: address.optional(),
  /** The LONGYU Genesis collection: the only contract the pass key signs for. */
  GENESIS_ADDRESS: address.optional(),

  PUBLISHER_KEY: privateKey.optional(),
  RELAYER_KEY: privateKey.optional(),
  FAUCET_SIGNER_KEY: privateKey.optional(),
  /** Signs Genesis mint passes, one wallet each, and nothing else. It holds no funds. */
  GENESIS_SIGNER_KEY: privateKey.optional(),
  /** Holds only the distributor's guardian role: vetoes a root the API did not compute and pauses claims. */
  WATCH_KEY: privateKey.optional(),
  /**
   * Finishes withdrawals from LONGYU on the L1: proves and finalizes them on the OptimismPortal and
   * pays that gas, nothing else. The withdrawn BNB always goes to the withdrawal's own recipient.
   */
  FINISHER_KEY: privateKey.optional(),
  /** The OptimismPortal on the L1: the finisher's only target. */
  PORTAL_ADDRESS: address.optional(),
  /** The L1 the portal is on (BSC). */
  FINISHER_CHAIN_ID: z.coerce.number().int().positive().default(56),
  /** A proof takes about 300,000 gas and a finalization about 200,000. */
  FINISHER_MAX_GAS: z.coerce.number().int().positive().max(2_000_000).default(1_000_000),
  FINISHER_MAX_FEE_PER_GAS_WEI: wei("1000000000"),
  /** The most the finisher may commit to fees in one UTC day: 0.02 BNB is hundreds of withdrawals at the usual gas price. */
  FINISHER_MAX_DAILY_FEE_WEI: wei("20000000000000000"),

  /** Limits on one transaction. */
  MAX_GAS: z.coerce.number().int().positive().default(5_000_000),
  MAX_FEE_PER_GAS_WEI: wei("1000000000"),
  MAX_DATA_BYTES: z.coerce.number().int().positive().max(131_072).default(131_072),
  /** The most each transaction key may commit to fees (gas limit times fee cap) in one UTC day. */
  MAX_DAILY_FEE_WEI: wei("10000000000000000"),
  /**
   * The watch has no daily allowance, so nobody can use it up by asking for signatures that are never
   * sent and leave the watch unable to stop a root. Its own caps bound each transaction instead: a veto
   * or a pause needs under 100,000 gas.
   */
  WATCH_MAX_GAS: z.coerce.number().int().positive().max(1_000_000).default(200_000),
  WATCH_MAX_FEE_PER_GAS_WEI: wei("100000000"),

  /** Voucher limits. Keep them at or under the faucet contract's own. */
  FAUCET_MAX_AMOUNT_WEI: wei("1000000000000000"),
  FAUCET_MAX_DAILY_WEI: wei("50000000000000000"),
  VOUCHER_MAX_TTL_SECONDS: z.coerce.number().int().positive().max(3600).default(900),
  /**
   * Passes signed in one UTC day. The mint has no daily cap (the founders' decision, 27 November 2026):
   * this is twice the whole supply, since a pass whose mint did not go through may be asked for again,
   * and it only stops a runaway caller. One mint per wallet and the supply are enforced by the collection.
   */
  GENESIS_MAX_DAILY_PASSES: z.coerce.number().int().positive().default(200_000),

  /** The LONGYU Node sale on BNB Smart Chain: the only contract Node passes are signed for. */
  NODE_SALE_ADDRESS: address.optional(),
  /** The chain the sale is on: BNB Smart Chain. */
  NODE_SALE_CHAIN_ID: z.coerce.number().int().positive().default(56),
  /**
   * Signs Node passes (the sale's EIP-712 Pass) and nothing else. It holds no funds; the sale itself
   * holds a pass to its own wallet, the free Nodes to their cap and a discount to 30%.
   */
  NODE_PASS_SIGNER_KEY: privateKey.optional(),
  /** A pass lasts at most this long. The API gives 15 minutes; the rest is room for the two clocks. */
  NODE_PASS_MAX_TTL_SECONDS: z.coerce.number().int().positive().max(3600).default(1200),
  /** The most Nodes one pass buys (the app's MAX_PER_PASS); a wallet has no limit and buys again for more. */
  NODE_PASS_MAX_QUANTITY: z.coerce.number().int().min(1).max(1000).default(50),
  /**
   * Passes signed in one UTC day, all kinds, and those with a discount. A pass that was not used may be
   * asked for again, so both are well above the Nodes there are (6,200) and the discounts (1,000):
   * they only stop a runaway caller, and keep it from handing out discounts by the thousand.
   */
  NODE_PASS_MAX_DAILY: z.coerce.number().int().positive().default(50_000),
  NODE_PASS_MAX_DAILY_DISCOUNTED: z.coerce.number().int().positive().default(5_000),
  /** LongyuNodeMirror on this chain (LONGYU): the mirror minter's only target. */
  NODE_MIRROR_ADDRESS: address.optional(),
  /** Mints and moves Node mirrors to follow BSC, and nothing else. It pays that gas from a small float. */
  NODE_MIRROR_KEY: privateKey.optional(),
  /** Mirror transactions signed in one UTC day: more than there are Nodes. */
  NODE_MIRROR_MAX_DAILY_TXS: z.coerce.number().int().positive().default(10_000),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Blank values mean "not set", never an empty secret.
  const config = ConfigSchema.parse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== "")));
  if (config.FINISHER_KEY && !config.PORTAL_ADDRESS) throw new Error("FINISHER_KEY needs PORTAL_ADDRESS");
  const keys = [
    config.PUBLISHER_KEY, config.RELAYER_KEY, config.FAUCET_SIGNER_KEY, config.WATCH_KEY, config.FINISHER_KEY, config.GENESIS_SIGNER_KEY,
    config.NODE_PASS_SIGNER_KEY, config.NODE_MIRROR_KEY,
  ].filter((k): k is string => !!k).map((k) => k.toLowerCase());
  if (new Set(keys).size !== keys.length) throw new Error("each role needs its own key");
  const token = config.SIGNER_TOKEN.toLowerCase();
  if (keys.some((k) => k === token || k.slice(2) === token)) throw new Error("SIGNER_TOKEN must not be a signing key");
  const contracts = [config.DISTRIBUTOR_ADDRESS, config.FAUCET_ADDRESS, config.GENESIS_ADDRESS, config.NODE_MIRROR_ADDRESS].filter((a): a is string => !!a).map((a) => a.toLowerCase());
  if (new Set(contracts).size !== contracts.length) throw new Error("DISTRIBUTOR_ADDRESS, FAUCET_ADDRESS, GENESIS_ADDRESS and NODE_MIRROR_ADDRESS must differ");
  return config;
}

export interface Addresses {
  publisher?: Address;
  relayer?: Address;
  faucetSigner?: Address;
  watch?: Address;
  finisher?: Address;
  genesisSigner?: Address;
  nodePassSigner?: Address;
  mirrorMinter?: Address;
}

/** The public addresses of the configured keys. */
export function addresses(config: Config): Addresses {
  const of = (key: string | undefined) => (key ? privateKeyToAddress(key as Hex) : undefined);
  return {
    publisher: of(config.PUBLISHER_KEY),
    relayer: of(config.RELAYER_KEY),
    faucetSigner: of(config.FAUCET_SIGNER_KEY),
    watch: of(config.WATCH_KEY),
    finisher: of(config.FINISHER_KEY),
    genesisSigner: of(config.GENESIS_SIGNER_KEY),
    nodePassSigner: of(config.NODE_PASS_SIGNER_KEY),
    mirrorMinter: of(config.NODE_MIRROR_KEY),
  };
}
