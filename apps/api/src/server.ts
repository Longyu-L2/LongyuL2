import { mkdirSync } from "node:fs";
import type { Address, Hex, LocalAccount } from "viem";
import { buildApp } from "./app.ts";
import { loadConfig, type Config } from "./config.ts";
import type { Deps } from "./context.ts";
import { createPgDb, createPgliteDb } from "./db/index.ts";
import { migrate } from "./db/migrate.ts";
import { rewardParams } from "./invites.ts";
import { startJobs } from "./jobs/runner.ts";
import { systemClock } from "./lib/util.ts";
import { androidKeyAttestation, googleRevocationList } from "./services/android-attestation.ts";
import { createAttestation, PlayIntegrity } from "./services/attestation.ts";
import { createViemChain } from "./services/chain.ts";
import {
  DevX, devCaptcha, expoPush, localFileStore, logNotifier, noX, s3Client, s3FileStore, telegramNotifier, turnstile, webPushSender, xOAuth,
  type FileStore, type XProvider,
} from "./services/external.ts";
import { kmsAccount, kmsClient, localAccount, remoteAccounts, type RemoteAccounts } from "./services/signer.ts";
import { createWithdrawalChain } from "./services/withdrawals.ts";
import { createL1Watch, parseL1Watch } from "./services/l1.ts";
import { createChainMonitor } from "./services/monitor.ts";
import { createChainChecker } from "./services/chain-check.ts";
import { createPaymentChain, paymentConfig } from "./services/payments.ts";
import { twitterApiFollows } from "./services/x-follows.ts";
import { createNodeChain } from "./services/node-chain.ts";
import { nodeProof } from "./services/node-proof.ts";

async function signer(config: Config, key: Hex | undefined, kmsKeyId: string | undefined): Promise<LocalAccount | undefined> {
  if (kmsKeyId) {
    if (!config.KMS_REGION) throw new Error("KMS_REGION is required with KMS keys");
    return kmsAccount(kmsClient(config.KMS_REGION), kmsKeyId);
  }
  if (key && config.NODE_ENV === "production") throw new Error("raw private keys are not allowed in production; use the signer service or KMS");
  return key ? localAccount(key) : undefined;
}

/**
 * The publisher, relayer and faucet-signer accounts. With SIGNER_URL they are the signer service's:
 * it holds the keys and must be bound to this chain, distributor and faucet, or the API does not
 * start. Otherwise KMS keys, or raw keys outside production.
 */
export async function signers(config: Config, fetchImpl?: typeof fetch): Promise<RemoteAccounts> {
  if (config.SIGNER_URL || config.SIGNER_TOKEN) {
    if (!config.SIGNER_URL || !config.SIGNER_TOKEN) throw new Error("SIGNER_URL and SIGNER_TOKEN are set together");
    if (config.PUBLISHER_KEY || config.RELAYER_KEY || config.FAUCET_SIGNER_KEY || config.WATCH_KEY || config.GENESIS_SIGNER_KEY || config.NODE_PASS_SIGNER_KEY || config.NODE_MIRROR_KEY) {
      throw new Error("SIGNER_URL replaces the signing keys");
    }
    return remoteAccounts({
      url: config.SIGNER_URL,
      token: config.SIGNER_TOKEN,
      chainId: Number(config.CHAIN_ID),
      distributor: config.DISTRIBUTOR_ADDRESS as Address,
      faucet: config.FAUCET_ADDRESS as Address | undefined,
      genesis: config.GENESIS_ADDRESS as Address | undefined,
      // With Nodes on, the signer must sign for this sale on its chain, and mirror to this mirror.
      ...(config.NODES_ENABLED
        ? { nodeSale: config.NODE_SALE_ADDRESS as Address | undefined, nodeSaleChainId: config.NODE_SALE_CHAIN_ID, nodeMirror: config.NODE_MIRROR_ADDRESS as Address | undefined }
        : {}),
      fetch: fetchImpl,
    });
  }
  return {
    publisher: await signer(config, config.PUBLISHER_KEY as Hex | undefined, config.KMS_PUBLISHER_KEY_ID),
    relayer: await signer(config, config.RELAYER_KEY as Hex | undefined, config.KMS_RELAYER_KEY_ID),
    faucetSigner: await signer(config, config.FAUCET_SIGNER_KEY as Hex | undefined, config.KMS_FAUCET_SIGNER_KEY_ID),
    watch: await signer(config, config.WATCH_KEY as Hex | undefined, undefined),
    genesisSigner: await signer(config, config.GENESIS_SIGNER_KEY as Hex | undefined, undefined),
    nodePassSigner: await signer(config, config.NODE_PASS_SIGNER_KEY as Hex | undefined, undefined),
    nodeMirror: await signer(config, config.NODE_MIRROR_KEY as Hex | undefined, undefined),
  };
}

export async function createDeps(config: Config): Promise<Deps> {
  const db = config.DATABASE_URL ? createPgDb(config.DATABASE_URL) : await createPgliteDb(config.PGLITE_DIR);
  await migrate(db, systemClock.now());

  const accounts = await signers(config);
  const chain = createViemChain({
    rpcUrl: config.RPC_URL,
    chainId: config.CHAIN_ID,
    chainName: config.CHAIN_NAME,
    nativeSymbol: config.NATIVE_SYMBOL,
    distributor: config.DISTRIBUTOR_ADDRESS as Address,
    faucet: config.FAUCET_ADDRESS as Address | undefined,
    genesis: config.GENESIS_ADDRESS as Address | undefined,
    ...accounts,
    bscRpcUrl: config.BSC_RPC_URL,
    babtAddress: config.BABT_ADDRESS as Address,
  });

  const playIntegrity = config.GOOGLE_SERVICE_ACCOUNT_JSON
    ? new PlayIntegrity(config.ANDROID_PACKAGE, JSON.parse(config.GOOGLE_SERVICE_ACCOUNT_JSON))
    : undefined;
  const appAttest = config.APPLE_TEAM_ID
    ? { teamId: config.APPLE_TEAM_ID, bundleId: config.APPLE_BUNDLE_ID, allowDevelopment: config.NODE_ENV !== "production" }
    : undefined;

  return {
    config,
    db,
    clock: systemClock,
    chain,
    schedule: await chain.readSchedule(),
    rewards: rewardParams(config),
    attestation: createAttestation({ allowDev: config.ALLOW_DEV_ATTESTATION, playIntegrity, androidKey: androidKey(config), appAttest }),
    // Without a secret, production passes no human check (only development has the test token).
    captcha: config.TURNSTILE_SECRET ? turnstile(config.TURNSTILE_SECRET) : config.NODE_ENV === "production" ? { verify: async () => false } : devCaptcha,
    x: xProvider(config),
    notifier: config.TELEGRAM_BOT_TOKEN && config.TELEGRAM_CHAT_ID ? telegramNotifier(config.TELEGRAM_BOT_TOKEN, config.TELEGRAM_CHAT_ID) : logNotifier,
    push: expoPush(),
    webPush: config.WEB_PUSH_PUBLIC_KEY && config.WEB_PUSH_PRIVATE_KEY && config.WEB_PUSH_SUBJECT
      ? webPushSender({ publicKey: config.WEB_PUSH_PUBLIC_KEY, privateKey: config.WEB_PUSH_PRIVATE_KEY, subject: config.WEB_PUSH_SUBJECT })
      : undefined,
    files: fileStore(config),
    payments: payments(config),
    l1: config.L1_RPC_URL && config.L1_WATCH ? createL1Watch({ rpcUrl: config.L1_RPC_URL, accounts: parseL1Watch(config.L1_WATCH) }) : undefined,
    monitor: createChainMonitor(config),
    chainCheck: config.L1_RPC_URL && config.L1_OUTPUT_ORACLE
      ? createChainChecker({ l1RpcUrl: config.L1_RPC_URL, oracle: config.L1_OUTPUT_ORACLE as Address, l2RpcUrl: config.RPC_URL })
      : undefined,
    xFollows: config.TWITTERAPI_KEY ? twitterApiFollows({ apiKey: config.TWITTERAPI_KEY, account: config.X_ACCOUNT }) : undefined,
    withdrawals: withdrawals(config, accounts),
    ...nodes(config, accounts),
  };
}

/**
 * LONGYU Nodes, when NODES_ENABLED: the sale on BSC (L1_RPC_URL, with its fallback), LONGYU for the
 * proofs and the mirror, the pass key and the mirror key (the signer service's with SIGNER_URL, raw
 * keys outside production otherwise), and the proof check of packages/node-proof.
 */
function nodes(config: Config, accounts: RemoteAccounts): Pick<Deps, "nodes" | "nodeProof" | "nodePassSigner"> {
  if (!config.NODES_ENABLED) return {};
  return {
    nodes: createNodeChain({
      l1RpcUrl: config.L1_RPC_URL!,
      l1FallbackUrl: config.L1_RPC_FALLBACK_URL,
      saleChainId: config.NODE_SALE_CHAIN_ID,
      l2RpcUrl: config.RPC_URL,
      l2ChainId: config.CHAIN_ID,
      sale: config.NODE_SALE_ADDRESS! as Address,
      licence: config.NODE_LICENCE_ADDRESS! as Address,
      mirror: config.NODE_MIRROR_ADDRESS as Address | undefined,
      mirrorAccount: accounts.nodeMirror,
    }),
    nodeProof,
    nodePassSigner: accounts.nodePassSigner,
  };
}

/**
 * The withdrawal finisher, when WITHDRAW_FINISH is on and the signer holds a finisher key bound to
 * this portal. A finisher missing or bound elsewhere leaves withdrawals to the bridge page (and the
 * job's health check says so) rather than stopping the API.
 */
function withdrawals(config: Config, accounts: RemoteAccounts) {
  if (!config.WITHDRAW_FINISH) return undefined;
  const f = accounts.finisher;
  if (!f || f.portal.toLowerCase() !== config.L1_PORTAL!.toLowerCase()) {
    console.error(JSON.stringify({ event: "withdraw_finish_off", reason: f ? "the signer's finisher is bound to another portal" : "the signer has no finisher key" }));
    return undefined;
  }
  return createWithdrawalChain({
    l1RpcUrl: config.L1_RPC_URL!,
    l1FallbackUrl: config.L1_RPC_FALLBACK_URL,
    l1ChainId: f.chainId,
    l2RpcUrl: config.RPC_URL,
    l2ChainId: Number(config.CHAIN_ID),
    portal: config.L1_PORTAL! as Address,
    outputOracle: config.L1_OUTPUT_ORACLE! as Address,
    account: f.account,
  });
}

/**
 * X itself when its settings are present. The development stand-in only when asked for by name and
 * never in production; with neither, sign-in is refused rather than quietly replaced.
 */
export function xProvider(config: Config): XProvider {
  if (config.X_CLIENT_ID && config.X_CLIENT_SECRET && config.X_REDIRECT_URI) {
    return xOAuth({ clientId: config.X_CLIENT_ID, clientSecret: config.X_CLIENT_SECRET, redirectUri: config.X_REDIRECT_URI });
  }
  if (config.NODE_ENV === "production") throw new Error("X sign-in is not configured");
  if (config.ALLOW_DEV_X_LOGIN) return new DevX(config.X_REDIRECT_URI ?? `http://localhost:${config.PORT}/v1/auth/x/callback`);
  return noX;
}

function androidKey(config: Config) {
  if (!config.ANDROID_SIGNING_CERT_SHA256) return undefined;
  return androidKeyAttestation({
    packageName: config.ANDROID_PACKAGE,
    signingCertDigests: config.ANDROID_SIGNING_CERT_SHA256.split(","),
    revocation: googleRevocationList(),
  });
}

function payments(config: Config) {
  const cfg = paymentConfig(config);
  return cfg ? createPaymentChain({ rpcUrl: config.PAYMENT_RPC_URL ?? config.BSC_RPC_URL, chainId: cfg.chainId, finality: cfg.finality }) : undefined;
}

export function fileStore(config: Config): FileStore {
  if (config.STORAGE_BUCKET) {
    const client = s3Client({
      bucket: config.STORAGE_BUCKET,
      region: config.STORAGE_REGION,
      endpoint: config.STORAGE_ENDPOINT,
      accessKeyId: config.STORAGE_ACCESS_KEY_ID,
      secretAccessKey: config.STORAGE_SECRET_ACCESS_KEY,
    });
    return s3FileStore(client, config.STORAGE_BUCKET, config.PUBLIC_DATA_BASE_URL);
  }
  mkdirSync(config.DATA_DIR, { recursive: true });
  return localFileStore(config.DATA_DIR, config.PUBLIC_DATA_BASE_URL);
}

async function main(): Promise<void> {
  const config = loadConfig();
  const deps = await createDeps(config);
  const app = await buildApp(deps, { logger: true });
  if (deps.x === noX) app.log.warn("X_CLIENT_ID, X_CLIENT_SECRET and X_REDIRECT_URI are not set: nobody can sign in");
  if (deps.x instanceof DevX) app.log.warn("ALLOW_DEV_X_LOGIN is on: anyone can sign in as any X account");
  if (config.RUN_JOBS) startJobs(deps, (msg, err) => app.log.error({ err }, msg));
  await app.listen({ host: "0.0.0.0", port: config.PORT });
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop()!)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
