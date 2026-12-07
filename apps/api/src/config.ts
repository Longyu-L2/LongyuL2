import { createECDH } from "node:crypto";
import { z } from "zod";
import { parseL1Watch } from "./services/l1.ts";
import { paymentConfig } from "./services/payments.ts";

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "must be a 0x address");
const privateKey = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be a 32-byte hex key");
const bool = z
  .string()
  .optional()
  .transform((v) => v === "true" || v === "1");

export const ConfigSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(8080),
  /** Postgres URL. When absent, an in-process PGlite database is used (development only). */
  DATABASE_URL: z.string().optional(),
  PGLITE_DIR: z.string().optional(),

  JWT_SECRET: z.string().min(32),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400 * 31).default(900),
  SIWE_DOMAIN: z.string().default("longyu.network"),

  RPC_URL: z.string().url(),
  CHAIN_ID: z.coerce.bigint(),
  DISTRIBUTOR_ADDRESS: address,
  FAUCET_ADDRESS: address.optional(),
  /** The LONGYU Genesis collection. Unset: no mint passes. */
  GENESIS_ADDRESS: address.optional(),
  /** A wallet needs at least this much BNB on LONGYU for a pass (default 0.001 BNB). It is a balance, not a price: nothing is paid. */
  GENESIS_MIN_BALANCE_WEI: z.coerce.bigint().refine((v) => v >= 0n && v <= 10n ** 18n, "between 0 and 1 BNB").default(1_000_000_000_000_000n),
  /** Different wallets one network may get passes for in a day. */
  GENESIS_PER_IP_PER_DAY: z.coerce.number().int().positive().max(100).default(3),
  /** true: no new passes (the fast stop; the collection's owner can also stop it on-chain). */
  GENESIS_PAUSED: bool,
  /**
   * LONGYU Nodes (docs/NODES.md): the sale on BNB Smart Chain, the servers' proofs and the mining
   * boost a Node earns. Off by default; on, it needs the sale and Node contracts, the sale's first
   * block and L1_RPC_URL (BSC, with eth_getLogs).
   */
  NODES_ENABLED: bool,
  /**
   * Node owner rewards and operator fees join the daily mining root and are claimed with mining. Only
   * once the mining distributor's per-user bound covers them (10,100 LONG a day); off, they are counted
   * per Node and paid at the TGE.
   */
  NODE_REWARDS_CLAIMABLE: bool,
  /**
   * The chain snapshot new Node servers start from: an object in an S3-compatible bucket (R2), handed out
   * by GET /v1/node-snapshot as a link signed for an hour. Without the endpoint and keys there is none.
   */
  SNAPSHOT_S3_ENDPOINT: z.string().url().optional(),
  SNAPSHOT_S3_BUCKET: z.string().default("longyu-snapshots"),
  SNAPSHOT_S3_KEY_ID: z.string().min(8).optional(),
  SNAPSHOT_S3_SECRET: z.string().min(16).optional(),
  SNAPSHOT_OBJECT: z.string().default("mainnet-latest.tar.zst"),
  NODE_SALE_ADDRESS: address.optional(),
  NODE_LICENCE_ADDRESS: address.optional(),
  /**
   * Seasons that carry on as another: "1:2" shows season 2 as the rest of season 1 (its number, its
   * sold Nodes and its price before the new one), for a season replaced on the sale to lower its price.
   */
  NODE_SEASON_FOLDS: z.string().regex(/^(\d{1,3}:\d{1,3}(,\d{1,3}:\d{1,3})*)?$/, "pairs like 1:2").default(""),
  /** The chain the sale is on: BNB Smart Chain (56), the only one allowed in production; another id points at a local chain. */
  NODE_SALE_CHAIN_ID: z.coerce.number().int().positive().default(56),
  /** The Liquidity Vault and the ops address, as shown on the public page; read from the sale when unset. */
  NODE_VAULT_ADDRESS: address.optional(),
  NODE_OPS_ADDRESS: address.optional(),
  /** Signs Node passes (development only; refused in production like the other raw keys). With SIGNER_URL it is the signer's. */
  NODE_PASS_SIGNER_KEY: privateKey.optional(),
  /**
   * The boost a Node adds to its holder's mining on a day, in bps: proportional to the day's uptime,
   * full at NODE_FULL_UPTIME_BPS, nothing only at zero. The reward rules' boost cap still applies.
   */
  NODE_BOOST_BPS: z.coerce.number().int().min(0).max(10_000).default(10_000),
  NODE_FULL_UPTIME_BPS: z.coerce.number().int().min(1).max(10_000).default(10_000),
  NODE_MIN_UPTIME_BPS: z.coerce.number().int().min(0).max(10_000).default(0),
  /** One proof slot, in seconds; a day holds a whole number of them. */
  NODE_SLOT_SECONDS: z.coerce.number().int().min(60).max(3_600).refine((v) => 86_400 % v === 0, "a number of seconds that divides a day").default(300),
  /** How far behind LONGYU's safe head a proof's block may be (2,400 blocks: 10 minutes). */
  NODE_MAX_LAG_BLOCKS: z.coerce.number().int().min(1).max(1_000_000).default(2_400),
  /** The free list holds at most NODE_FREE_COUNT accounts in all, the discount list NODE_DISCOUNT_COUNT, at NODE_DISCOUNT_BPS off one Node. */
  NODE_FREE_COUNT: z.coerce.number().int().min(0).max(6_200).default(200),
  NODE_DISCOUNT_COUNT: z.coerce.number().int().min(0).max(10_000).default(1_000),
  NODE_DISCOUNT_BPS: z.coerce.number().int().min(0).max(3_000).default(3_000),
  /**
   * Node rewards (docs/NODES.md, "Node rewards"): the most LONG one Node earns in a day (at full
   * uptime; less below it, by the same rule as the boost), counted at settlement until NODE_REWARD_POOL
   * is used up. With NODE_REWARDS_CLAIMABLE they join the mining roots and are claimed with mining. In wei of LONG.
   */
  NODE_DAILY_REWARD: z.coerce.bigint().refine((v) => v >= 0n && v <= 10n ** 24n, "between 0 and 1,000,000 LONG").default(500n * 10n ** 18n),
  NODE_REWARD_POOL: z.coerce.bigint().refine((v) => v >= 0n && v <= 750_000_000n * 10n ** 18n, "between 0 and 750,000,000 LONG").default(300_000_000n * 10n ** 18n),
  /**
   * The most LONG mining ever pays, all days together (Node rewards have NODE_REWARD_POOL). Each day's
   * settlement pays at most an even share of what is left over the mining days left, so mining that
   * grows faster earns less per miner rather than more in total. In wei of LONG.
   */
  MINING_POOL: z.coerce.bigint().refine((v) => v >= 0n && v <= 750_000_000n * 10n ** 18n, "between 0 and 750,000,000 LONG").default(150_000_000n * 10n ** 18n),
  /**
   * Community operators: an approved server with hosting on runs at most NODE_OPERATOR_MAX Nodes, and
   * keeps NODE_OPERATOR_FEE_BPS of the Node reward of each one it runs for someone else.
   */
  NODE_OPERATOR_MAX: z.coerce.number().int().min(1).max(1_000).default(100),
  /** Closed days of full uptime in a row before an operator is listed for others. 0 = listed at once. */
  NODE_LIST_AFTER_DAYS: z.coerce.number().int().min(0).max(30).default(0),
  NODE_OPERATOR_FEE_BPS: z.coerce.number().int().min(0).max(5_000).default(1_000),
  /**
   * The Node term: each Node earns its Node reward (the holder's part and any operator's fee) on at most
   * NODE_TERM_DAYS mining days in a row. Its term starts on the first mining day that begins on or after
   * NODE_TERM_FROM (unix seconds) on which it earned a Node reward. Unset NODE_TERM_FROM: no term.
   */
  NODE_TERM_DAYS: z.coerce.number().int().min(1).max(3_650).default(90),
  NODE_TERM_FROM: z.coerce.bigint().refine((v) => v > 0n, "unix seconds").optional(),
  /** LongyuNodeMirror on LONGYU: every Node recorded is mirrored there, in the same wallet, by the mirror key. */
  NODE_MIRROR_ADDRESS: address.optional(),
  /** The mirror's minter key (development only; refused in production like the other raw keys). With SIGNER_URL it is the signer's. */
  NODE_MIRROR_KEY: privateKey.optional(),
  /** The BSC block the sale was deployed in: the indexer starts there. */
  NODE_SALE_START_BLOCK: z.coerce.bigint().refine((v) => v >= 0n, "a block number").optional(),
  EXPLORER_URL: z.string().default("https://scan-testnet.longyu.network"),
  PUBLIC_RPC_URL: z.string().optional(),
  CHAIN_NAME: z.string().min(1).max(64).default("LONGYU Testnet"),
  /** LONGYU's gas token is BNB bridged from BSC: "tBNB" on the testnet, "BNB" on mainnet. */
  NATIVE_SYMBOL: z.enum(["tBNB", "BNB"]).default("tBNB"),
  /** Gas sent by each faucet drip, in wei of the native token (default 0.0002 BNB, enough for hundreds of transactions). */
  FAUCET_DRIP_WEI: z.coerce.bigint().refine((v) => v > 0n && v <= 10n ** 18n, "between 1 wei and 1 BNB").default(200_000_000_000_000n),

  /**
   * Who signs for the publisher, relayer and faucet signer. One of: the signer service (apps/signer,
   * reached over the private network), AWS KMS key IDs, or raw keys (development only, refused in
   * production). The signer service holds the keys; this API then holds none.
   */
  SIGNER_URL: z.string().url().optional(),
  SIGNER_TOKEN: z.string().min(32).optional(),
  PUBLISHER_KEY: privateKey.optional(),
  RELAYER_KEY: privateKey.optional(),
  FAUCET_SIGNER_KEY: privateKey.optional(),
  /** Signs Genesis mint passes (development only; production uses the signer service). */
  GENESIS_SIGNER_KEY: privateKey.optional(),
  /** Outside production only: the guardian-only key of the automatic watch. With SIGNER_URL it is the signer's. */
  WATCH_KEY: privateKey.optional(),
  KMS_REGION: z.string().optional(),
  KMS_PUBLISHER_KEY_ID: z.string().optional(),
  KMS_RELAYER_KEY_ID: z.string().optional(),
  KMS_FAUCET_SIGNER_KEY_ID: z.string().optional(),

  BSC_RPC_URL: z.string().url().default("https://bsc-dataseed.bnbchain.org"),
  /**
   * Business payments through PaymentRouter on BSC (optional). The watcher needs an RPC that serves
   * eth_getLogs (BNB's public dataseed endpoints do not); it defaults to BSC_RPC_URL.
   */
  PAYMENT_ROUTER_ADDRESS: address.optional(),
  /** Block the router was deployed in: its constructor's TreasurySet event must be read. */
  PAYMENT_START_BLOCK: z.coerce.bigint().optional(),
  /** The treasury multisig. Payments made while the router pointed elsewhere go to review. */
  TREASURY_ADDRESS: address.optional(),
  PAYMENT_RPC_URL: z.string().url().optional(),
  PAYMENT_CHAIN_ID: z.coerce.bigint().default(56n),
  /** SYMBOL:address:decimals, comma-separated; "native" is BNB. Default: BSC-USD (USDT) and BNB. */
  PAYMENT_TOKENS: z.string().default("USDT:0x55d398326f99059fF775485246999027B3197955:18,BNB:native:18"),
  /** "finalized" (BSC fast finality) or a number of confirmations. */
  PAYMENT_FINALITY: z.string().default("finalized"),
  /**
   * Set when mining has moved to another network, as the address of its miner: no new sessions start
   * here, and the apps are told where to go. Sessions already running finish and are paid.
   */
  MINING_MOVED_TO: z.string().url().refine((v) => v.startsWith("https://"), "an https address").optional(),
  /**
   * The end of mining, for good (unix seconds; a UTC midnight, so the last mining day is the one before
   * it). From then no session starts, a session still running is cut there, and the days from then on
   * are settled without miners. Unset: mining has no end.
   */
  MINING_SEASON_END: z.coerce.bigint().refine((v) => v > 0n, "unix seconds").optional(),
  /**
   * true: social tasks in the apps (follow LONGYU on X, repost and like its posts, post an invite).
   * Each finished task adds TASK_BOOST_BPS to mining for TASK_BOOST_HOURS, counted on the mining day
   * it was finished on, within the boost cap of the reward rules.
   */
  SOCIAL_TASKS: bool,
  /** twitterapi.io API key: reads LONGYU's followers on X to check the follow task. Unset: no follow task. */
  TWITTERAPI_KEY: z.string().regex(/^[A-Za-z0-9_-]{16,200}$/, "a twitterapi.io API key").optional(),
  /** LONGYU's X account, without the @. */
  X_ACCOUNT: z.string().regex(/^[A-Za-z0-9_]{1,15}$/, "an X username without @").default("LongyuNetwork"),
  /** LONGYU's posts to repost and like, as X post ids, comma-separated, newest first (empty: none). */
  X_TASK_POSTS: z.string().regex(/^(\d{1,20}(,\d{1,20})*)?$/, "X post ids, comma-separated").default(""),
  /**
   * LONGYU's Telegram group and channel: a join task each, for apps that ask for them. Empty: no task.
   * The channel only by default: the group is linked from the landing page instead.
   */
  TELEGRAM_GROUP_URL: z.string().regex(/^(https:\/\/t\.me\/[A-Za-z0-9_]{5,32})?$/, "a t.me link").default(""),
  TELEGRAM_CHANNEL_URL: z.string().regex(/^(https:\/\/t\.me\/[A-Za-z0-9_]{5,32})?$/, "a t.me link").default("https://t.me/LongyuNetwork_BNB"),
  TASK_BOOST_BPS: z.coerce.number().int().min(1).max(2_500).default(500),
  /**
   * Free bonuses on a mining day (bonuses.ts), in the boost like the tasks', within the reward rules'
   * boost cap: CHECK_BONUS_BPS for each chain check the day's session counted, at most
   * CHECK_BONUS_CAP_BPS, and ANDROID_BONUS_BPS when the session ran on the Android app. 0: off.
   */
  CHECK_BONUS_BPS: z.coerce.number().int().min(0).max(1_000).default(0),
  CHECK_BONUS_CAP_BPS: z.coerce.number().int().min(0).max(5_000).default(0),
  ANDROID_BONUS_BPS: z.coerce.number().int().min(0).max(2_500).default(0),
  /**
   * The Android app's latest release, which apps from 1.1.2 on compare themselves with: newer than theirs
   * shows "Update available", below ANDROID_MIN_CODE shows "Update needed". Code 0: nothing announced.
   */
  ANDROID_LATEST_VERSION: z.string().regex(/^(\d{1,3}\.\d{1,3}\.\d{1,3})?$/, "a version like 1.1.2").default(""),
  ANDROID_LATEST_CODE: z.coerce.number().int().min(0).max(1_000_000).default(0),
  ANDROID_MIN_CODE: z.coerce.number().int().min(0).max(1_000_000).default(0),
  ANDROID_DOWNLOAD_URL: z.string().url().refine((v) => v.startsWith("https://"), "https").default("https://mine.longyu.network/download/android"),
  TASK_BOOST_HOURS: z.coerce.number().int().min(1).max(24).default(6),
  /** X usernames of accounts restricted for bad behaviour (restrictions.ts), comma-separated (empty: none). */
  RESTRICTED_X_USERNAMES: z.string().regex(/^(@?[A-Za-z0-9_]{1,15}(,@?[A-Za-z0-9_]{1,15})*)?$/, "X usernames, comma-separated").default(""),
  /** X usernames whose restriction is lifted (restrictions.ts), comma-separated (empty: none). */
  LIFTED_X_USERNAMES: z.string().regex(/^(@?[A-Za-z0-9_]{1,15}(,@?[A-Za-z0-9_]{1,15})*)?$/, "X usernames, comma-separated").default(""),
  /** Sign-up countries (ISO codes) whose restricted accounts are lifted, except KEPT_X_USERNAMES (restrictions.ts). */
  LIFTED_COUNTRIES: z.string().regex(/^([A-Z]{2}(,[A-Z]{2})*)?$/, "two-letter country codes, comma-separated").default(""),
  /** X usernames that LIFTED_COUNTRIES never lifts, comma-separated. */
  KEPT_X_USERNAMES: z.string().regex(/^(@?[A-Za-z0-9_]{1,15}(,@?[A-Za-z0-9_]{1,15})*)?$/, "X usernames, comma-separated").default(""),
  /**
   * The invite post's wordings, as a JSON array of strings, each holding {x} (the account) and
   * {link} (the invite) once. Unset: the plain ones in tasks.ts.
   */
  X_SHARE_TEXTS: z
    .string()
    .max(50_000)
    .optional()
    .transform((v, ctx) => {
      if (v === undefined) return undefined;
      let list: unknown;
      try {
        list = JSON.parse(v);
      } catch {
        list = null;
      }
      const ok = Array.isArray(list) && list.length >= 1 && list.length <= 200 &&
        list.every((t) => typeof t === "string" && t.length <= 220 && t.split("{x}").length === 2 && t.split("{link}").length === 2);
      if (!ok) {
        ctx.addIssue({ code: "custom", message: "a JSON array of up to 200 texts, each with {x} and {link} once" });
        return z.NEVER;
      }
      return list as string[];
    }),
  /** Telegram bot and chat that receive order and payment notices (both or neither; otherwise they are logged). */
  TELEGRAM_BOT_TOKEN: z.string().regex(/^[0-9]{5,20}:[A-Za-z0-9_-]{20,100}$/, "a bot token from @BotFather").optional(),
  TELEGRAM_CHAT_ID: z.string().regex(/^(-?[0-9]{1,20}|@[A-Za-z0-9_]{5,32})$/, "a numeric chat id or @channel").optional(),
  BABT_ADDRESS: address.default("0x2B09d47D550061f995A3b5C6F0Fd58005215D7c8"),

  TURNSTILE_SECRET: z.string().optional(),
  /** LONGYU Launch (TokenLauncher) on LONGYU: the creators of the tokens it made may upload their logos. Unset: no uploads. */
  TOKEN_LAUNCHER: address.optional(),
  /**
   * true: no human check anywhere. Browsers set up and start sessions without one, and phones are
   * never asked for one. Sign-in with X and the phone's device proof still apply.
   */
  HUMAN_CHECK_OFF: bool,
  /**
   * Sign-in with X (OAuth 2.0, confidential client). The redirect URI is this API's own
   * /v1/auth/x/callback, exactly as registered in the X developer app. All three are required in
   * production; without them nobody can sign in.
   */
  X_CLIENT_ID: z.string().min(1).max(200).optional(),
  X_CLIENT_SECRET: z.string().min(1).max(200).optional(),
  X_REDIRECT_URI: z.string().url().optional(),
  /**
   * The most sign-ins completed at X in one UTC day. Each one is a billed read of the account, so
   * past this number the callback refuses to call X until the next day.
   */
  X_DAILY_SIGNIN_LIMIT: z.coerce.number().int().min(1).max(1_000_000).default(5000),
  /** Where the callback sends the app once X has answered: the app's own link, never a web page. */
  APP_AUTH_REDIRECT: z.string().max(200).default("longyumine://auth"),
  /**
   * Mining in a browser, for people without the Android app. A browser cannot prove what device it
   * runs on, so a web miner passes the human check at every session instead of the device check.
   * Off by default; turning it off again stops web sign-ins and web sessions at once.
   */
  WEB_MINING: bool,
  /**
   * Where the callback sends a browser that signed in from the web app: the web app's own address,
   * which must also be listed in WEB_ORIGINS. Required with WEB_MINING.
   */
  WEB_AUTH_REDIRECT: z.string().max(200).optional(),
  /**
   * Session reminders in a browser (Web Push): the VAPID key pair, in base64url as
   * `npx web-push generate-vapid-keys` prints it, and the contact the push services are given (a
   * mailto: or https address). All three or none; without them browsers are offered no reminders.
   */
  WEB_PUSH_PUBLIC_KEY: z.string().regex(/^[A-Za-z0-9_-]{87}$/, "a VAPID public key (65 bytes, base64url)").optional(),
  WEB_PUSH_PRIVATE_KEY: z.string().regex(/^[A-Za-z0-9_-]{43}$/, "a VAPID private key (32 bytes, base64url)").optional(),
  WEB_PUSH_SUBJECT: z.string().max(200).regex(/^(mailto:[^\s@:/]+@[^\s@/]+|https:\/\/[^\s/]+(\/\S*)?)$/, "a mailto: or https address").optional(),
  /**
   * The invite bonus: each invited account that mines on a day raises its inviter's weight that
   * day (see invites.ts). Off by default; turning it off again ends the bonus from the next
   * settlement on, and days already settled stay as they were.
   */
  INVITE_REWARD: bool,
  VERIFICATION_WEBHOOK_SECRET: z.string().min(16).optional(),

  /** Comma-separated "name:sha256(key)" pairs for admin API access. */
  ADMIN_KEYS: z.string().default(""),
  /**
   * The second factor for admins: comma-separated "name:secret" pairs, the secret in base32 as an
   * authenticator app holds it. With it set, an admin signs in with key and code (POST
   * /v1/admin/login) and acts with the session that gives; the key alone then opens only the
   * read-only stats and health.
   */
  ADMIN_TOTP: z.string().max(2000).regex(/^([^:,]+:[A-Z2-7]{16,64})?(,[^:,]+:[A-Z2-7]{16,64})*$/, "name:BASE32SECRET pairs").default(""),
  /**
   * The admin gate: with it set, /admin and /v1/admin answer 404 to anyone without it. A browser
   * opens /admin/open/<ADMIN_GATE> once (it leaves a cookie for 30 days); a script sends x-admin-gate.
   */
  ADMIN_GATE: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/, "32 to 128 letters, digits, _ or -").optional(),
  /** How long an admin session lasts, in seconds (at most 12 hours). */
  ADMIN_SESSION_SECONDS: z.coerce.number().int().min(300).max(43_200).default(14_400),
  /** sha256 of a read-only key for uptime monitors; it opens /v1/admin/health and nothing else. */
  MONITOR_KEY_SHA256: z.string().regex(/^[0-9a-f]{64}$/, "lower-case hex sha256").optional(),
  /**
   * The chain monitor (services/monitor.ts), shown in the admin console and sent as alerts. Each part
   * is checked only when its setting is there. CHAIN_MONITOR=mainnet turns on the bridge, governance
   * and public-site checks with mainnet's addresses.
   */
  CHAIN_MONITOR: z.enum(["off", "mainnet"]).default("off"),
  /** The watchtower's health page. */
  WATCHTOWER_URL: z.string().url().optional(),
  /** op-geth's Prometheus metrics (http://op-geth.railway.internal:6060/debug/metrics/prometheus) and its volume's size. */
  NODE_METRICS_URL: z.string().url().optional(),
  NODE_VOLUME_GB: z.coerce.number().int().min(1).max(100_000).default(250),
  /** Bytes a block adds to the node's disk, for the disk estimate (measured on mainnet: about 5,100). */
  NODE_BYTES_PER_BLOCK: z.coerce.number().int().min(100).max(1_000_000).default(5_100),
  /** The archive node's JSON-RPC, to see how far behind it is. */
  ARCHIVE_RPC_URL: z.string().url().optional(),
  /** The watchtower's NEW_ACCOUNTS_PER_DAY: a day's sign-ups near it are an alert, since the watchtower would stop that root. */
  NEW_ACCOUNTS_LIMIT: z.coerce.number().int().min(1).default(50_000),
  /** Sign-ups in one hour above this are reported (a farm, or a post going far). */
  SIGNUP_ALERT_PER_HOUR: z.coerce.number().int().min(1).default(1_500),
  /** Publisher and relayer gas balances below this (in the chain's native token) raise a warning. */
  ALERT_MIN_GAS_BALANCE: z.string().regex(/^\d{1,9}(\.\d{1,18})?$/).default("0.002"),
  /**
   * The chain's batcher and proposer pay gas on the L1 and stop without it, while the chain keeps
   * making blocks. With both set, the health check reads their balances: the L1's RPC, and
   * comma-separated "name:address" pairs such as "batcher:0x…,proposer:0x…".
   */
  L1_RPC_URL: z.string().url().optional(),
  /** A second L1 endpoint, from another provider: reads and sends go there when L1_RPC_URL fails. */
  L1_RPC_FALLBACK_URL: z.string().url().optional(),
  /**
   * The rollup's L2OutputOracle on the L1. With L1_RPC_URL, phones rebuild a state root posted there
   * to start a session, and report the newer ones they check while it runs (modules/phone-work.ts).
   */
  L1_OUTPUT_ORACLE: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  /**
   * Withdrawals from the app's wallets to BSC, finished by LONGYU (jobs/withdrawals.ts): the signer's
   * finisher key proves and finalizes each one that paid its bridge fee, so nothing is left to do on
   * the bridge page. WITHDRAW_FEE_TO is where the fee goes on LONGYU (the Safe there), WITHDRAW_FEE_WEI
   * the least it must be, WITHDRAW_START_BLOCK the LONGYU block the watcher starts from. Needs
   * L1_RPC_URL, L1_OUTPUT_ORACLE, L1_PORTAL and the signer service with a finisher key.
   */
  WITHDRAW_FINISH: bool,
  L1_PORTAL: address.optional(),
  WITHDRAW_START_BLOCK: z.coerce.bigint().refine((v) => v >= 0n, "a block number").optional(),
  WITHDRAW_FEE_TO: address.optional(),
  WITHDRAW_FEE_WEI: z.coerce.bigint().refine((v) => v > 0n, "wei above zero").default(100_000_000_000_000n),
  /**
   * LONGYU finishes every BNB withdrawal, paid or not, so none waits on its owner: those from before
   * WITHDRAW_START_BLOCK too. An unpaid one must be at least WITHDRAW_FREE_MIN_WEI (dust is not worth
   * BSC gas), and at most WITHDRAW_FREE_PER_DAY unpaid ones are taken on per UTC day; paid ones first.
   */
  WITHDRAW_FINISH_ALL: bool,
  WITHDRAW_FREE_MIN_WEI: z.coerce.bigint().refine((v) => v >= 0n, "wei").default(10_000_000_000_000n),
  WITHDRAW_FREE_PER_DAY: z.coerce.number().int().min(0).default(300),
  /** Zero bits the session puzzle asks for; 0 turns the puzzle off. Each bit doubles the average work. */
  WORK_BITS: z.coerce.number().int().min(0).max(24).default(15),
  /** Devices that must do the phone work to start a session (android, ios, web, or none); others may. */
  PHONE_WORK_PLATFORMS: z.string().regex(/^(none|(android|ios|web)(,(android|ios|web))*)$/).default("web"),
  L1_WATCH: z.string().max(600).optional(),
  /** L1 balances below this (in the L1's native token) raise a warning; below a fifth of it they are critical. */
  L1_MIN_GAS_BALANCE: z.string().regex(/^\d{1,9}(\.\d{1,18})?$/).default("0.01"),
  /**
   * Which proxies may set X-Forwarded-For: "false" (none, the default), or comma-separated
   * addresses/CIDRs such as Cloudflare's published ranges. Never "true" on an origin reachable
   * from the internet, or clients can choose their own IP.
   */
  TRUST_PROXY: z.string().default("false"),
  /**
   * Shared secret that Cloudflare adds to every request (a Transform Rule setting the
   * x-longyu-origin header). With it set, requests without it are refused (except /health), and the
   * client address and country come from Cloudflare's headers. Use it on hosts whose origin is
   * reachable from the internet, such as Railway.
   */
  ORIGIN_SECRET: z.string().min(32).optional(),
  /** Reject requests without the CDN country header (on by default in production). */
  REQUIRE_COUNTRY: z.string().optional(),
  /** Origins allowed to call the API from a browser (the web claim page), comma-separated. */
  WEB_ORIGINS: z.string().default(""),
  /** Secret for deterministic per-day decisions (pulse checks). Defaults to a derivative of JWT_SECRET. */
  PULSE_SECRET: z.string().optional(),
  /** Risk rules: accounts on one network address in a day, failed device checks, and how regular start times may be. */
  RISK_IP_CLUSTER_LIMIT: z.coerce.number().int().min(1).max(100_000).default(20),
  RISK_ATTESTATION_FAILURES: z.coerce.number().int().min(1).max(1000).default(5),
  RISK_TIMING_STDDEV_SECONDS: z.coerce.number().min(0).max(3600).default(30),
  /** Wallet-sweep rule: this many accounts sending to one destination within the window raises flags. */
  SWEEP_MIN_ACCOUNTS: z.coerce.number().int().min(2).max(1000).default(5),
  SWEEP_WINDOW_DAYS: z.coerce.number().int().min(1).max(90).default(14),
  /** Destinations never flagged (bridges, exchanges, other known services), comma-separated. */
  SWEEP_ALLOWLIST: z.string().default(""),
  /** ISO country codes that may not mine (mainland China and sanctioned regions by default). */
  BLOCKED_COUNTRIES: z.string().default("CN,KP,IR,CU,SY"),

  /** Local folder for data files when no bucket is set (development only). */
  DATA_DIR: z.string().default("./data"),
  /** Public base URL of the data files. Written on-chain with every root, so it must last. */
  PUBLIC_DATA_BASE_URL: z.string().url().default("http://localhost:8080/data"),
  /** S3-compatible bucket for data files (a Railway bucket, Cloudflare R2 or AWS S3). Required in production. */
  STORAGE_BUCKET: z.string().optional(),
  /** "auto" for a Railway bucket or R2, or the AWS region. */
  STORAGE_REGION: z.string().default("auto"),
  /** The bucket's S3 endpoint (Railway: its ENDPOINT variable; R2: https://<account id>.r2.cloudflarestorage.com). Omit for AWS S3. */
  STORAGE_ENDPOINT: z.string().url().optional(),
  /**
   * false (the default): the bucket is private, as every Railway bucket is, and this API serves the
   * files at /data/roots/, so PUBLIC_DATA_BASE_URL must be this API's own public address plus /data.
   * true: the bucket is readable by anyone at PUBLIC_DATA_BASE_URL (R2 with a public domain).
   */
  STORAGE_PUBLIC_READ: bool,
  STORAGE_ACCESS_KEY_ID: z.string().optional(),
  STORAGE_SECRET_ACCESS_KEY: z.string().optional(),

  ANDROID_PACKAGE: z.string().default("app.longyu.mine"),
  /**
   * SHA-256 of the Android app's signing certificate (hex, colons allowed; several comma-separated
   * during a key rotation). Enables hardware key attestation for the APK distributed outside Google Play.
   */
  ANDROID_SIGNING_CERT_SHA256: z
    .string()
    .regex(/^\s*[0-9A-Fa-f]{2}(:?[0-9A-Fa-f]{2}){31}\s*(,\s*[0-9A-Fa-f]{2}(:?[0-9A-Fa-f]{2}){31}\s*)*$/, "SHA-256 hex digests, comma-separated")
    .optional(),
  GOOGLE_SERVICE_ACCOUNT_JSON: z.string().optional(),
  APPLE_TEAM_ID: z.string().optional(),
  APPLE_BUNDLE_ID: z.string().default("app.longyu.mine"),
  /** The Node support chat's service key (optional; without it the chat endpoint is not registered). */
  SUPPORT_CHAT_KEY: z.string().min(10).optional(),

  /** Accept "dev:<nonce>" attestation tokens. Refused in production. */
  ALLOW_DEV_ATTESTATION: bool,
  /** Enable the development identity-verification provider. Refused in production. */
  ALLOW_DEV_VERIFICATION: bool,
  /** Sign in as any X account with a "dev:<id>:<username>" code, without X. Refused in production. */
  ALLOW_DEV_X_LOGIN: bool,
  /** Run background jobs in this process. */
  RUN_JOBS: bool,
});

export type Config = Omit<z.infer<typeof ConfigSchema>, "REQUIRE_COUNTRY"> & { REQUIRE_COUNTRY: boolean };

/** Schemes a browser handles itself: sending a sign-in ticket to one would hand it to a web page. */
const WEB_SCHEMES = ["http:", "javascript:", "data:", "file:", "blob:", "about:", "vbscript:", "ftp:", "ws:", "wss:", "view-source:"];

/**
 * The sign-in callback redirects here and nowhere else, adding only "?ticket=" or "?error=". It must
 * be a link the app owns: its own scheme, or an https link the app has claimed.
 */
function checkAppRedirect(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("APP_AUTH_REDIRECT must be a link such as longyumine://auth");
  }
  if (WEB_SCHEMES.includes(url.protocol) || url.search || url.hash || url.username || url.password || /[\s?#]/.test(value)) {
    throw new Error("APP_AUTH_REDIRECT must be the app's own link (its scheme, or https), with no query");
  }
}

/**
 * The callback sends web sign-ins here and nowhere else, adding only "#ticket=" or "#error=". It
 * must be the web app's own https address (plain http only on the same machine, outside production),
 * and one of the origins allowed to call this API.
 */
function checkWebRedirect(value: string, origins: string, production: boolean): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("WEB_AUTH_REDIRECT must be the web app's address, such as https://mine.longyu.network/");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local && !production)) {
    throw new Error("WEB_AUTH_REDIRECT must be an https address");
  }
  if (url.search || url.hash || url.username || url.password || /[\s?#]/.test(value)) {
    throw new Error("WEB_AUTH_REDIRECT must have no query, fragment or credentials");
  }
  if (!origins.split(",").map((s) => s.trim()).includes(url.origin)) {
    throw new Error(`WEB_AUTH_REDIRECT's origin (${url.origin}) must be listed in WEB_ORIGINS, or the web app cannot call this API`);
  }
}

/** The two VAPID keys must be one P-256 pair, or every push service refuses what is sent. The message names neither key. */
function checkVapidKeys(publicKey: string, privateKey: string): void {
  const expected = Buffer.from(publicKey, "base64url");
  let derived: Buffer | null = null;
  try {
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(Buffer.from(privateKey, "base64url"));
    derived = ecdh.getPublicKey();
  } catch {
    derived = null;
  }
  if (!derived || !derived.equals(expected)) throw new Error("WEB_PUSH_PUBLIC_KEY and WEB_PUSH_PRIVATE_KEY must be one VAPID key pair");
}

/** The signer's token crosses this link on every request: plain http only where nobody else can listen. */
function checkSignerUrl(value: string): void {
  const url = new URL(value);
  const host = url.hostname;
  const privateHost = host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".internal");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && privateHost)) {
    throw new Error("SIGNER_URL must be https, or http on a private network name (*.internal) or this machine");
  }
  if (url.username || url.password || url.search || url.hash) throw new Error("SIGNER_URL must be a plain address, with no credentials or query");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Blank values (as left by copying .env.example) mean "not set", never an empty secret.
  const raw = ConfigSchema.parse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== "")));
  const config: Config = {
    ...raw,
    REQUIRE_COUNTRY: raw.REQUIRE_COUNTRY === undefined ? raw.NODE_ENV === "production" : raw.REQUIRE_COUNTRY === "true",
  };
  if (config.TRUST_PROXY === "true") throw new Error('TRUST_PROXY=true lets clients spoof their IP; list the proxy ranges instead');
  // A mistyped entry would never match a key, or break the comparison. The message names no entry's text.
  config.ADMIN_KEYS.split(",").filter(Boolean).forEach((entry, i) => {
    if (!/^[^:]+:[0-9a-f]{64}$/.test(entry)) {
      throw new Error(`ADMIN_KEYS: entry ${i + 1} must be name:sha256, the hash as 64 lower-case hex characters`);
    }
  });
  const admins = new Set(config.ADMIN_KEYS.split(",").filter(Boolean).map((e) => e.split(":")[0]));
  for (const entry of config.ADMIN_TOTP.split(",").filter(Boolean)) {
    if (!admins.has(entry.split(":")[0])) throw new Error("ADMIN_TOTP: every name must also be in ADMIN_KEYS");
  }
  const payments = paymentConfig(config);
  if (payments) {
    // Checked 2026-11-17: BNB's public dataseed endpoints answer eth_getLogs with "limit exceeded".
    if (new URL(config.PAYMENT_RPC_URL ?? config.BSC_RPC_URL).hostname.includes("bsc-dataseed")) {
      throw new Error("payments need an RPC that serves eth_getLogs; set PAYMENT_RPC_URL (BNB's public dataseed endpoints refuse it)");
    }
  }
  if (!config.STORAGE_ACCESS_KEY_ID !== !config.STORAGE_SECRET_ACCESS_KEY) {
    throw new Error("STORAGE_ACCESS_KEY_ID and STORAGE_SECRET_ACCESS_KEY are set together");
  }
  if (!config.TELEGRAM_BOT_TOKEN !== !config.TELEGRAM_CHAT_ID) throw new Error("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set together");
  if (!config.L1_RPC_URL !== !config.L1_WATCH) throw new Error("L1_RPC_URL and L1_WATCH are set together");
  if (config.L1_OUTPUT_ORACLE && !config.L1_RPC_URL) throw new Error("L1_OUTPUT_ORACLE needs L1_RPC_URL");
  if (config.WITHDRAW_FINISH) {
    const missing = (["L1_RPC_URL", "L1_OUTPUT_ORACLE", "L1_PORTAL", "WITHDRAW_START_BLOCK", "WITHDRAW_FEE_TO", "SIGNER_URL"] as const).filter((k) => config[k] === undefined);
    if (missing.length) throw new Error(`WITHDRAW_FINISH needs ${missing.join(", ")}`);
  }
  parseL1Watch(config.L1_WATCH);
  if (config.NODE_MIN_UPTIME_BPS > config.NODE_FULL_UPTIME_BPS) throw new Error("NODE_MIN_UPTIME_BPS must not be above NODE_FULL_UPTIME_BPS");
  if (config.NODES_ENABLED) {
    const missing = (["NODE_SALE_ADDRESS", "NODE_LICENCE_ADDRESS", "NODE_SALE_START_BLOCK", "L1_RPC_URL"] as const).filter((k) => config[k] === undefined);
    if (missing.length) throw new Error(`NODES_ENABLED needs ${missing.join(", ")}`);
    // The sale's events are read with eth_getLogs, which BNB's public dataseed endpoints refuse.
    for (const url of [config.L1_RPC_URL!, config.L1_RPC_FALLBACK_URL].filter((u): u is string => !!u)) {
      if (new URL(url).hostname.includes("bsc-dataseed")) throw new Error("NODES_ENABLED needs an L1_RPC_URL that serves eth_getLogs (BNB's public dataseed endpoints refuse it)");
    }
  }
  const rawKeys = [config.PUBLISHER_KEY, config.RELAYER_KEY, config.FAUCET_SIGNER_KEY, config.WATCH_KEY, config.GENESIS_SIGNER_KEY, config.NODE_PASS_SIGNER_KEY, config.NODE_MIRROR_KEY].some(Boolean);
  const kmsKeys = [config.KMS_PUBLISHER_KEY_ID, config.KMS_RELAYER_KEY_ID, config.KMS_FAUCET_SIGNER_KEY_ID].some(Boolean);
  if (!config.SIGNER_URL !== !config.SIGNER_TOKEN) throw new Error("SIGNER_URL and SIGNER_TOKEN are set together");
  if (config.SIGNER_URL) {
    checkSignerUrl(config.SIGNER_URL);
    // One place holds the keys. With the signer service, this API has none of its own.
    if (rawKeys || kmsKeys) throw new Error("SIGNER_URL replaces the signing keys: remove the raw keys and KMS key IDs");
  }
  if (!config.X_CLIENT_ID !== !config.X_CLIENT_SECRET) throw new Error("X_CLIENT_ID and X_CLIENT_SECRET are set together");
  if (config.X_CLIENT_ID && !config.X_REDIRECT_URI) throw new Error("X_REDIRECT_URI is required with X_CLIENT_ID");
  if (config.X_CLIENT_ID && config.ALLOW_DEV_X_LOGIN) throw new Error("ALLOW_DEV_X_LOGIN replaces X: remove it, or remove X_CLIENT_ID and X_CLIENT_SECRET");
  if (config.X_REDIRECT_URI) {
    const uri = new URL(config.X_REDIRECT_URI);
    if (!["https:", "http:"].includes(uri.protocol) || !uri.pathname.endsWith("/v1/auth/x/callback") || uri.search || uri.hash || uri.username || uri.password) {
      throw new Error("X_REDIRECT_URI must be this API's /v1/auth/x/callback URL, with no query");
    }
  }
  checkAppRedirect(config.APP_AUTH_REDIRECT);
  if (config.WEB_MINING && !config.WEB_AUTH_REDIRECT) throw new Error("WEB_AUTH_REDIRECT is required with WEB_MINING");
  if (config.WEB_AUTH_REDIRECT) checkWebRedirect(config.WEB_AUTH_REDIRECT, config.WEB_ORIGINS, config.NODE_ENV === "production");
  const webPush = [config.WEB_PUSH_PUBLIC_KEY, config.WEB_PUSH_PRIVATE_KEY, config.WEB_PUSH_SUBJECT];
  if (webPush.some(Boolean) && !webPush.every(Boolean)) throw new Error("WEB_PUSH_PUBLIC_KEY, WEB_PUSH_PRIVATE_KEY and WEB_PUSH_SUBJECT are set together");
  if (config.WEB_PUSH_PUBLIC_KEY && config.WEB_PUSH_PRIVATE_KEY) checkVapidKeys(config.WEB_PUSH_PUBLIC_KEY, config.WEB_PUSH_PRIVATE_KEY);
  if (config.NODE_ENV === "production") {
    if (config.ALLOW_DEV_ATTESTATION || config.ALLOW_DEV_VERIFICATION) {
      throw new Error("development attestation and verification are not allowed in production");
    }
    if (config.ALLOW_DEV_X_LOGIN) throw new Error("development X sign-in is not allowed in production");
    if (rawKeys) throw new Error("raw signing keys are not allowed in production; use the signer service (SIGNER_URL) or KMS");
    if (!config.SIGNER_URL && !(config.KMS_PUBLISHER_KEY_ID && config.KMS_RELAYER_KEY_ID)) {
      throw new Error("SIGNER_URL and SIGNER_TOKEN (or KMS key IDs for the publisher and relayer) are required in production");
    }
    if (!config.X_CLIENT_ID || !config.X_CLIENT_SECRET || !config.X_REDIRECT_URI) {
      throw new Error("X_CLIENT_ID, X_CLIENT_SECRET and X_REDIRECT_URI are required in production");
    }
    if (new URL(config.X_REDIRECT_URI).protocol !== "https:") throw new Error("X_REDIRECT_URI must be https in production");
    if (!config.DATABASE_URL) throw new Error("DATABASE_URL is required in production");
    // Passes are signed for the sale on BNB Smart Chain, and the Nodes counted are the ones bought there.
    if (config.NODE_SALE_CHAIN_ID !== 56) throw new Error("NODE_SALE_CHAIN_ID must be 56 (BNB Smart Chain) in production");
    if (!config.TURNSTILE_SECRET && !config.HUMAN_CHECK_OFF) throw new Error("TURNSTILE_SECRET is required in production (or HUMAN_CHECK_OFF=true)");
    // The faucet always asks for the human check.
    if (config.FAUCET_ADDRESS && !config.TURNSTILE_SECRET) throw new Error("TURNSTILE_SECRET is required in production with FAUCET_ADDRESS");
    // So is every Genesis pass, unless the human check is off everywhere.
    if (config.GENESIS_ADDRESS && !config.TURNSTILE_SECRET && !config.HUMAN_CHECK_OFF) throw new Error("TURNSTILE_SECRET is required in production with GENESIS_ADDRESS");
    // Data files must outlive any one server: their URLs are written on-chain.
    if (!config.STORAGE_BUCKET) throw new Error("STORAGE_BUCKET is required in production");
    const base = new URL(config.PUBLIC_DATA_BASE_URL);
    if (base.protocol !== "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)) {
      throw new Error("PUBLIC_DATA_BASE_URL must be a public https URL in production");
    }
    if (!config.STORAGE_PUBLIC_READ) {
      // A private bucket answers nobody directly. The address written on-chain must be the one this
      // API answers at, which is the host X returns sign-ins to.
      const own = `${new URL(config.X_REDIRECT_URI).origin}/data`;
      if (config.PUBLIC_DATA_BASE_URL.replace(/\/+$/, "") !== own) {
        throw new Error(`PUBLIC_DATA_BASE_URL must be ${own}: the bucket is private and this API serves its files (STORAGE_PUBLIC_READ=true only for a bucket with its own public address)`);
      }
    }
    // The origin is reachable from the internet: without the secret anyone can skip Cloudflare and
    // send its headers (client address, country) themselves.
    if (!config.ORIGIN_SECRET) throw new Error("ORIGIN_SECRET is required in production");
    // /v1/network hands the RPC address to every client; without this it would be the private RPC_URL.
    if (!config.PUBLIC_RPC_URL) throw new Error("PUBLIC_RPC_URL is required in production");
  }
  return config;
}
