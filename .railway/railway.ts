/**
 * LONGYU testnet on Railway, as infrastructure as code (Railway CLI 5.42.1 or newer):
 *
 *   railway link            # once, to the Railway project
 *   railway config plan     # shows what would change
 *   railway config apply    # applies it after a confirmation
 *
 * Code reaches Railway with `railway up --service <name>` from the repository root (each service
 * builds its Dockerfile from the uploaded folder). Set REPOSITORY to build from GitHub instead.
 *
 * Services: Postgres, the API (which also runs the background jobs), the signer (which holds the
 * API's three signing keys), the chain (op-geth, op-node, op-batcher, op-proposer), the public RPC
 * gateway, LONGYU Scan (the explorer), the web pages, LONGYU MINE for browsers and OpenZeppelin Monitor. Every value marked preserve() is a secret or a
 * deployment-specific setting entered once in Railway (dashboard or `railway variables --set`); it never
 * lives in this repository. A variable Railway holds but this file does not declare would be deleted
 * on apply, which is why optional settings are declared too.
 */
import { bucket, defineRailway, github, postgres, preserve, project, service, volume } from "railway/iac";

/** A GitHub repository to build from ("owner/name"), or "" to deploy uploads with `railway up`. */
export const REPOSITORY: string = "";
export const BRANCH = "main";
const L2_CHAIN_ID = "668801";
/** The address wallets use: the `rpc` service behind Cloudflare. */
const PUBLIC_RPC_URL = "https://rpc-testnet.longyu.network";
/** LONGYU Scan behind Cloudflare. */
const PUBLIC_EXPLORER_URL = "https://scan-testnet.longyu.network";
/** The project's website. Since 21 November 2026 the mainnet project serves it; testnet pages link to it. */
const PUBLIC_SITE_URL = "https://longyu.network";
/** The pages of the `web` service behind Cloudflare. */
const PUBLIC_WEB_URL = "https://testnet.longyu.network";
/** The API behind Cloudflare. */
const PUBLIC_API_URL = "https://api-testnet.longyu.network";
/** LONGYU MINE in a browser: the `mine` service behind Cloudflare. */
const PUBLIC_MINE_URL = "https://mine-testnet.longyu.network";

const source = REPOSITORY ? github(REPOSITORY, { branch: BRANCH }) : undefined;
/** Where Railway placed the project's volumes; moving a volume is destructive, so it is pinned. */
const VOLUME_REGION = "us-east4-eqdc4a";
const dockerfile = (path: string, watch: string[]) => ({ builder: "DOCKERFILE" as const, dockerfilePath: path, watchPatterns: watch });

export default defineRailway(() => {
  const db = postgres("postgres");
  // The daily data files. A Railway bucket is private, so the API serves them at /data/roots/.
  // Same coast as the services; a bucket's region cannot be changed later.
  const data = bucket("longyu-data", { region: "iad" });

  // ------------------------------------------------------------------ chain
  // A full node with the path state scheme. 100 GB to start; Railway volumes grow online (Pro plan).
  const gethData = volume("op-geth-data", { sizeMB: 100_000, region: VOLUME_REGION });
  const geth = service("op-geth", {
    source,
    build: dockerfile("chain/railway/op-geth/Dockerfile", ["chain/railway/op-geth/**", "chain/testnet/genesis.json"]),
    deploy: { restartPolicyType: "ALWAYS" },
    // Never given a public domain: the public reaches the chain through the `rpc` gateway below.
    volumeMounts: { "/db": gethData },
    env: {
      L2_CHAIN_ID,
      GETH_CACHE_MB: "4096",
      GS_SEQUENCER_ADDRESS: preserve(),
      ENGINE_JWT_SECRET: preserve(),
      // Set only to relaunch the testnet from a new genesis: its SHA-256, which erases the old chain once.
      RESET_CHAIN_FOR_GENESIS: preserve(),
      // A chain snapshot an empty datadir starts from (Node servers use it; Railway's own op-geth never does).
      SNAPSHOT_URL: preserve(),
      // Set once on a verifier to export a snapshot for Node servers (with RCLONE_CONFIG_R2_*), then removed.
      SNAPSHOT_EXPORT_TO: preserve(),
      SNAPSHOT_EXPORT_EVERY_HOURS: preserve(),
    },
  });

  const node = service("op-node", {
    source,
    build: dockerfile("chain/railway/op-node/Dockerfile", ["chain/railway/op-node/**", "chain/testnet/rollup.json"]),
    deploy: { restartPolicyType: "ALWAYS" },
    env: {
      L1_RPC_URL: preserve(),
      L1_RPC_KIND: preserve(),
      L1_RPC_RATE_LIMIT: preserve(),
      L2_ENGINE_HOST: geth.env.RAILWAY_PRIVATE_DOMAIN,
      ENGINE_JWT_SECRET: geth.env.ENGINE_JWT_SECRET,
      GS_SEQUENCER_PRIVATE_KEY: preserve(),
      L1_RPC_MAX_CACHE_SIZE: preserve(),
    },
  });

  const batcher = service("op-batcher", {
    source,
    build: dockerfile("chain/railway/op-batcher/Dockerfile", ["chain/railway/op-batcher/**"]),
    deploy: { restartPolicyType: "ALWAYS" },
    env: {
      L1_RPC_URL: node.env.L1_RPC_URL,
      L2_RPC_HOST: geth.env.RAILWAY_PRIVATE_DOMAIN,
      ROLLUP_RPC_HOST: node.env.RAILWAY_PRIVATE_DOMAIN,
      // Post every 300 BSC blocks (about 2 minutes 15 seconds): cheap, and well inside the 1,200-block channel timeout.
      MAX_CHANNEL_DURATION: "300",
      GS_BATCHER_PRIVATE_KEY: preserve(),
    },
  });

  const proposer = service("op-proposer", {
    source,
    build: dockerfile("chain/railway/op-proposer/Dockerfile", ["chain/railway/op-proposer/**"]),
    deploy: { restartPolicyType: "ALWAYS" },
    env: {
      L1_RPC_URL: node.env.L1_RPC_URL,
      ROLLUP_RPC_HOST: node.env.RAILWAY_PRIVATE_DOMAIN,
      // Recovery only: another node's rollup RPC (see the entrypoint). Normally unset.
      ROLLUP_RPC_URL: preserve(),
      L2OO_ADDRESS: preserve(),
      GS_PROPOSER_PRIVATE_KEY: preserve(),
    },
  });

  // ------------------------------------------------------------ public RPC
  // The address wallets and apps use. It serves a fixed list of read and send methods, limits each
  // client address, and passes the rest to op-geth over the private network. Port 8080. Reached at
  // rpc-testnet.longyu.network, behind Cloudflare; with ORIGIN_SECRET set, its Railway domain answers 403.
  const rpc = service("rpc", {
    source,
    build: dockerfile("chain/railway/rpc/Dockerfile", ["chain/railway/rpc/**"]),
    healthcheck: "/health",
    healthcheckTimeout: 60,
    deploy: { restartPolicyType: "ALWAYS" },
    env: {
      PORT: "8080",
      UPSTREAM_URL: "http://${{op-geth.RAILWAY_PRIVATE_DOMAIN}}:8545",
      CHAIN_ID: L2_CHAIN_ID,
      // Set only behind Cloudflare: then requests without Cloudflare's secret header are refused.
      ORIGIN_SECRET: preserve(),
      // An archive node's JSON-RPC, served at /archive (mainnet: archive-geth). Unset here: no /archive.
      ARCHIVE_UPSTREAM_URL: preserve(),
      // Limits; each has a default in chain/railway/rpc/src/config.ts.
      RATE_PER_SECOND: preserve(),
      RATE_BURST: preserve(),
      MAX_BATCH: preserve(),
      MAX_BODY_BYTES: preserve(),
      MAX_RESPONSE_BYTES: preserve(),
      MAX_LOG_RANGE: preserve(),
      MAX_IN_FLIGHT: preserve(),
      MAX_IN_FLIGHT_PER_CLIENT: preserve(),
      UPSTREAM_TIMEOUT_MS: preserve(),
      ACCESS_LOG: preserve(),
    },
  });

  // ----------------------------------------------------------------- signer
  // Holds the publisher, relayer, faucet-voucher, watch, Node pass and mirror keys, and signs only what
  // apps/signer/src/policy.ts allows: proposeRoot, claimMany, vetoPendingRoot and pause, and drip on the
  // two contracts below, faucet vouchers, Node buy passes for the sale on BSC and Node mirrors on LONGYU,
  // each within limits. The API holds no key; it asks this service over the private network, with the token.
  // Never give this service a public domain. Seal the keys in the dashboard once they are set.
  // The limits keep the defaults in apps/signer/src/config.ts. Port 8080.
  const signer = service("signer", {
    source,
    build: dockerfile("apps/signer/Dockerfile", ["apps/signer/**", "packages/abis/**", "package.json", "package-lock.json"]),
    healthcheck: "/health",
    healthcheckTimeout: 60,
    deploy: { restartPolicyType: "ALWAYS" },
    env: {
      PORT: "8080",
      CHAIN_ID: L2_CHAIN_ID,
      SIGNER_TOKEN: preserve(),
      PUBLISHER_KEY: preserve(),
      RELAYER_KEY: preserve(),
      FAUCET_SIGNER_KEY: preserve(),
      // The automatic watch: a key with only the distributor's guardian role (veto and pause).
      WATCH_KEY: preserve(),
      // The withdrawal finisher: proves and finalizes paid withdrawals on the OptimismPortal on BSC
      // (PORTAL_ADDRESS), paying that gas from a small float, and signs nothing else.
      FINISHER_KEY: preserve(),
      PORTAL_ADDRESS: preserve(),
      // The L1 the portal is on: BSC (56) on mainnet, BSC testnet (97) on the testnet.
      FINISHER_CHAIN_ID: preserve(),
      // Until the mining contracts exist it starts without these and signs nothing.
      DISTRIBUTOR_ADDRESS: preserve(),
      FAUCET_ADDRESS: preserve(),
      // LONGYU Genesis: the pass key signs mint passes for this one collection, within a daily number.
      GENESIS_ADDRESS: preserve(),
      GENESIS_SIGNER_KEY: preserve(),
      // LONGYU Nodes: the pass key signs buy passes for the Node sale on BSC (NODE_SALE_ADDRESS on
      // NODE_SALE_CHAIN_ID), and the mirror key mints the mirror on LONGYU.
      NODE_SALE_ADDRESS: preserve(),
      NODE_SALE_CHAIN_ID: preserve(),
      NODE_PASS_SIGNER_KEY: preserve(),
      NODE_MIRROR_ADDRESS: preserve(),
      NODE_MIRROR_KEY: preserve(),
    },
  });

  // -------------------------------------------------------------------- API
  const api = service("api", {
    source,
    build: dockerfile("apps/api/Dockerfile", ["apps/api/**", "packages/**", "package.json", "package-lock.json"]),
    healthcheck: "/health",
    healthcheckTimeout: 60,
    deploy: { restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 10 },
    // Port 8080. Add api-testnet.longyu.network (behind Cloudflare) in the dashboard.
    env: {
      NODE_ENV: "production",
      PORT: "8080",
      RUN_JOBS: "true",
      DATABASE_URL: db.env.DATABASE_URL,
      // Railway resolves ${{...}} references inside values: op-geth over the private network.
      RPC_URL: "http://${{op-geth.RAILWAY_PRIVATE_DOMAIN}}:8545",
      CHAIN_ID: L2_CHAIN_ID,
      PUBLIC_RPC_URL,
      EXPLORER_URL: "https://scan-testnet.longyu.network",
      CHAIN_NAME: "LONGYU Testnet",
      NATIVE_SYMBOL: "tBNB",
      FAUCET_DRIP_WEI: "200000000000000",
      SIWE_DOMAIN: "longyu.network",
      // The origin is public on Railway: only requests carrying Cloudflare's secret header are served.
      TRUST_PROXY: "false",
      REQUIRE_COUNTRY: "true",
      // The pages that may call the API from a browser: the claim page and LONGYU MINE's web build.
      WEB_ORIGINS: `${PUBLIC_WEB_URL},${PUBLIC_MINE_URL}`,
      // Mining in a browser, which passes a human check before every session. "false" turns it off
      // at once (browsers are then refused; the Android app is unaffected).
      WEB_MINING: "true",
      // Where sign-in with X returns a browser to.
      WEB_AUTH_REDIRECT: `${PUBLIC_MINE_URL}/`,
      // The invite bonus: an invited account that mines raises its inviter's weight that day.
      // "false" ends it from the next settlement on.
      INVITE_REWARD: "true",
      STORAGE_REGION: "auto",
      // The bucket is private and the API serves its files: this is the API's own public address
      // plus /data (the API refuses to start otherwise). It is written on-chain with every root.
      STORAGE_PUBLIC_READ: "false",
      PUBLIC_DATA_BASE_URL: "https://api-testnet.longyu.network/data",
      // The signing keys are in the signer service; the API holds only the token that asks it.
      SIGNER_URL: "http://${{signer.RAILWAY_PRIVATE_DOMAIN}}:8080",
      SIGNER_TOKEN: signer.env.SIGNER_TOKEN,
      // Sign-in with X returns to the app by its own link.
      APP_AUTH_REDIRECT: "longyumine://auth",
      // Secrets and deployment-specific settings.
      ORIGIN_SECRET: preserve(),
      JWT_SECRET: preserve(),
      PULSE_SECRET: preserve(),
      ADMIN_KEYS: preserve(),
      MONITOR_KEY_SHA256: preserve(),
      // The same two addresses as on the signer: the API refuses to start if they differ.
      DISTRIBUTOR_ADDRESS: preserve(),
      FAUCET_ADDRESS: preserve(),
      TURNSTILE_SECRET: preserve(),
      // LONGYU Genesis mint passes: the collection (as on the signer), the BNB a wallet must hold on
      // LONGYU, wallets per network a day, and the switch that stops new passes.
      GENESIS_ADDRESS: preserve(),
      GENESIS_MIN_BALANCE_WEI: preserve(),
      GENESIS_PER_IP_PER_DAY: preserve(),
      GENESIS_PAUSED: preserve(),
      // Telegram join tasks (apps asking ?with=telegram): LONGYU's group and channel links.
      TELEGRAM_GROUP_URL: preserve(),
      TELEGRAM_CHANNEL_URL: preserve(),
      // The Android release apps from 1.1.2 compare themselves with (GET /v1/app/android).
      ANDROID_LATEST_VERSION: preserve(),
      ANDROID_LATEST_CODE: preserve(),
      ANDROID_MIN_CODE: preserve(),
      ANDROID_DOWNLOAD_URL: preserve(),
      // Session reminders in browsers (Web Push): the VAPID key pair and the contact the push
      // services are given, all three or none (unset: browsers are offered no reminders). The pair
      // comes from `npx web-push generate-vapid-keys`; the private key is a secret, set by hand.
      WEB_PUSH_PUBLIC_KEY: preserve(),
      WEB_PUSH_PRIVATE_KEY: preserve(),
      WEB_PUSH_SUBJECT: preserve(),
      // "true" turns the human check off everywhere (mainnet since 22 November 2026); unset here, so it stays on.
      HUMAN_CHECK_OFF: preserve(),
      // The address mining moved to: no new sessions start here. Set here since 24 November 2026
      // (https://mine.longyu.network); sessions already running finish and are paid.
      MINING_MOVED_TO: preserve(),
      // Social tasks (mainnet since 24 November 2026): on/off, the twitterapi.io key that checks the
      // follow (a secret, set by hand), the X account, the posts to repost and like, and the boost.
      SOCIAL_TASKS: preserve(),
      TWITTERAPI_KEY: preserve(),
      X_ACCOUNT: preserve(),
      X_TASK_POSTS: preserve(),
      TASK_BOOST_BPS: preserve(),
      TASK_BOOST_HOURS: preserve(),
      // The free bonuses (bonuses.ts): for each chain check a session counted, up to the cap, and for
      // a session on the Android app. Unset: 0, off.
      CHECK_BONUS_BPS: preserve(),
      CHECK_BONUS_CAP_BPS: preserve(),
      ANDROID_BONUS_BPS: preserve(),
      // X usernames of accounts restricted for bad behaviour (restrictions.ts), set by hand; unset: none.
      RESTRICTED_X_USERNAMES: preserve(),
      LIFTED_X_USERNAMES: preserve(),
      LIFTED_COUNTRIES: preserve(),
      KEPT_X_USERNAMES: preserve(),
      // The invite post's wordings (a JSON array, set by hand on mainnet); unset: the plain ones in the code.
      X_SHARE_TEXTS: preserve(),
      // Admin second factor (name:BASE32 pairs, a secret set by hand) and session length.
      ADMIN_TOTP: preserve(),
      ADMIN_SESSION_SECONDS: preserve(),
      // The admin gate (a secret set by hand): without it /admin and /v1/admin answer 404.
      ADMIN_GATE: preserve(),
      // The chain monitor (mainnet: CHAIN_MONITOR=mainnet with the watchtower, node metrics and archive addresses).
      CHAIN_MONITOR: preserve(),
      WATCHTOWER_URL: preserve(),
      NODE_METRICS_URL: preserve(),
      NODE_VOLUME_GB: preserve(),
      NODE_BYTES_PER_BLOCK: preserve(),
      ARCHIVE_RPC_URL: preserve(),
      NEW_ACCOUNTS_LIMIT: preserve(),
      SIGNUP_ALERT_PER_HOUR: preserve(),
      // LONGYU Launch (TokenLauncher): its creators may upload their tokens' logos. Unset on the testnet.
      TOKEN_LAUNCHER: preserve(),
      // The phones' work at the start of a session (modules/phone-work.ts): the output oracle on BSC
      // testnet (chain/testnet/l1-deployments.json), read through L1_RPC_URL. Browsers and the Android
      // app (1.0.4 and later, published 21 November 2026) must do it; earlier APKs must be updated.
      L1_OUTPUT_ORACLE: "0x2dC53f20F511Bf079167Ef013d6107787E620fE3",
      WORK_BITS: "15",
      PHONE_WORK_PLATFORMS: "web,android",
      // The X developer app: its OAuth 2.0 client, and this API's /v1/auth/x/callback as registered there.
      X_CLIENT_ID: preserve(),
      X_CLIENT_SECRET: preserve(),
      X_REDIRECT_URI: "https://api-testnet.longyu.network/v1/auth/x/callback",
      // X bills each completed sign-in (about $0.01): past this many in one UTC day the API stops
      // calling X until the next day. 5000 is at most about $50 a day.
      X_DAILY_SIGNIN_LIMIT: "5000",
      // Order and payment notices (both or neither).
      TELEGRAM_BOT_TOKEN: preserve(),
      TELEGRAM_CHAT_ID: preserve(),
      VERIFICATION_WEBHOOK_SECRET: preserve(),
      STORAGE_BUCKET: "${{longyu-data.BUCKET}}",
      STORAGE_ENDPOINT: "${{longyu-data.ENDPOINT}}",
      STORAGE_ACCESS_KEY_ID: "${{longyu-data.ACCESS_KEY_ID}}",
      STORAGE_SECRET_ACCESS_KEY: "${{longyu-data.SECRET_ACCESS_KEY}}",
      GOOGLE_SERVICE_ACCOUNT_JSON: preserve(),
      ANDROID_PACKAGE: preserve(),
      ANDROID_SIGNING_CERT_SHA256: preserve(),
      APPLE_TEAM_ID: preserve(),
      APPLE_BUNDLE_ID: preserve(),
      BSC_RPC_URL: preserve(),
      BABT_ADDRESS: preserve(),
      BLOCKED_COUNTRIES: preserve(),
      ACCESS_TOKEN_TTL_SECONDS: preserve(),
      ALERT_MIN_GAS_BALANCE: preserve(),
      // The batcher's and the proposer's gas on BSC, read by the health check.
      L1_RPC_URL: preserve(),
      L1_RPC_FALLBACK_URL: preserve(),
      L1_WATCH: preserve(),
      // Withdrawals to BSC finished for their bridge fee (jobs/withdrawals.ts), with the signer's finisher.
      WITHDRAW_FINISH: preserve(),
      L1_PORTAL: preserve(),
      WITHDRAW_START_BLOCK: preserve(),
      WITHDRAW_FEE_TO: preserve(),
      WITHDRAW_FEE_WEI: preserve(),
      // Every withdrawal finished, paid or not, none waiting on its owner.
      WITHDRAW_FINISH_ALL: preserve(),
      WITHDRAW_FREE_MIN_WEI: preserve(),
      WITHDRAW_FREE_PER_DAY: preserve(),
      L1_MIN_GAS_BALANCE: preserve(),
      RISK_IP_CLUSTER_LIMIT: preserve(),
      RISK_ATTESTATION_FAILURES: preserve(),
      RISK_TIMING_STDDEV_SECONDS: preserve(),
      SWEEP_MIN_ACCOUNTS: preserve(),
      SWEEP_WINDOW_DAYS: preserve(),
      SWEEP_ALLOWLIST: preserve(),
      PAYMENT_ROUTER_ADDRESS: preserve(),
      PAYMENT_START_BLOCK: preserve(),
      TREASURY_ADDRESS: preserve(),
      PAYMENT_RPC_URL: preserve(),
      PAYMENT_CHAIN_ID: preserve(),
      PAYMENT_TOKENS: preserve(),
      PAYMENT_FINALITY: preserve(),
      // LONGYU Nodes (docs/NODES.md), off until NODES_ENABLED=true: the sale and Node contracts on BSC and
      // the sale's first block (read through L1_RPC_URL, which must serve eth_getLogs), the Liquidity
      // Vault and ops addresses shown, the boost and Node reward rules, the free and discount lists, community
      // operators, and the Node mirror on LONGYU. The signing keys are on the signer service.
      NODES_ENABLED: preserve(),
      // true once the mining distributor's per-user bound covers Node rewards: they are then claimed with mining.
      NODE_REWARDS_CLAIMABLE: preserve(),
      NODE_SALE_ADDRESS: preserve(),
      NODE_SALE_CHAIN_ID: preserve(),
      NODE_LICENCE_ADDRESS: preserve(),
      NODE_SALE_START_BLOCK: preserve(),
      NODE_VAULT_ADDRESS: preserve(),
      NODE_OPS_ADDRESS: preserve(),
      NODE_BOOST_BPS: preserve(),
      NODE_FULL_UPTIME_BPS: preserve(),
      NODE_MIN_UPTIME_BPS: preserve(),
      NODE_SLOT_SECONDS: preserve(),
      NODE_MAX_LAG_BLOCKS: preserve(),
      NODE_FREE_COUNT: preserve(),
      NODE_DISCOUNT_COUNT: preserve(),
      NODE_DISCOUNT_BPS: preserve(),
      NODE_DAILY_REWARD: preserve(),
      NODE_REWARD_POOL: preserve(),
      MINING_POOL: preserve(),
      NODE_OPERATOR_MAX: preserve(),
      // Closed days at the full uptime a server needs to be listed, on top of proving in the last hour (default 0).
      NODE_LIST_AFTER_DAYS: preserve(),
      // The Node support chat's service key; without it there is no chat endpoint.
      SUPPORT_CHAT_KEY: preserve(),
      // The chain snapshot for new Node servers (R2), handed out signed by GET /v1/node-snapshot.
      SNAPSHOT_S3_ENDPOINT: preserve(),
      SNAPSHOT_S3_BUCKET: preserve(),
      SNAPSHOT_S3_KEY_ID: preserve(),
      SNAPSHOT_S3_SECRET: preserve(),
      SNAPSHOT_OBJECT: preserve(),
      NODE_OPERATOR_FEE_BPS: preserve(),
      NODE_SEASON_FOLDS: preserve(),
      NODE_MIRROR_ADDRESS: preserve(),
      // The Node term: each Node earns its Node reward on NODE_TERM_DAYS days in a row (default 90), from
      // the first day on or after NODE_TERM_FROM (unix seconds) it earned one. Unset NODE_TERM_FROM: no term.
      NODE_TERM_DAYS: preserve(),
      NODE_TERM_FROM: preserve(),
      // The end of mining for good (unix seconds, a UTC midnight): no session starts from then. Unset: no end.
      MINING_SEASON_END: preserve(),
      // Not read by the API. Declared so that an apply leaves the variable as it is.
      OTP_PEPPER: preserve(),
    },
  });

  // ------------------------------------------------------------ explorer
  // LONGYU Scan: indexer and website in one service, port 4000. It keeps its tables in its own
  // database on the same Postgres server, created on first start. An index belongs to one genesis:
  // a relaunch of the chain gets a new database name. Add scan-testnet.longyu.network (behind
  // Cloudflare) in the dashboard.
  const explorer = service("explorer", {
    source,
    build: dockerfile("apps/explorer/Dockerfile", ["apps/explorer/**", "packages/abis/**", "package.json", "package-lock.json"]),
    healthcheck: "/health",
    healthcheckTimeout: 120,
    deploy: { restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 10 },
    env: {
      NODE_ENV: "production",
      PORT: "4000",
      DATABASE_URL: db.env.DATABASE_URL,
      EXPLORER_DATABASE: "explorer_2",
      // Blocks without transactions are deleted after a day; the node still serves them.
      PRUNE_EMPTY_AFTER_HOURS: "24",
      RPC_URL: "http://${{op-geth.RAILWAY_PRIVATE_DOMAIN}}:8545",
      CHAIN_ID: L2_CHAIN_ID,
      CHAIN_NAME: "LONGYU Testnet",
      NATIVE_SYMBOL: "tBNB",
      PUBLIC_RPC_URL,
      L1_EXPLORER_URL: "https://testnet.bscscan.com",
      // The gas tracker's comparison with BSC: its public RPC and a Chainlink BNB/USD feed there (unset: no comparison).
      L1_RPC_URL: preserve(),
      BNB_USD_FEED: preserve(),
      BRIDGE_URL: `${PUBLIC_WEB_URL}/bridge.html`,
      SWAP_URL: `${PUBLIC_WEB_URL}/swap.html`,
      // The menu and the footer link to each of these that is set; GITHUB_URL once the repository is public.
      WEBSITE_URL: PUBLIC_SITE_URL,
      MINE_URL: PUBLIC_MINE_URL,
      DEVELOPERS_URL: `${PUBLIC_SITE_URL}/developers`,
      GITHUB_URL: preserve(),
      // Contract verification. "false" stops new verifications; sources verified before stay on their pages.
      VERIFICATION: "true",
      // Set only behind Cloudflare: then requests without Cloudflare's secret header are refused, and
      // rate limits apply per visitor. Railway's own proxy hides visitors, so TRUST_PROXY cannot do it.
      ORIGIN_SECRET: preserve(),
      TRUST_PROXY: preserve(),
      KNOWN_ADDRESSES: preserve(),
      X_URL: preserve(),
      // The explorer's own address, old names sent there with a 308, and the card shown when a link is shared.
      CANONICAL_URL: preserve(),
      REDIRECT_HOSTS: preserve(),
      SHARE_IMAGE_URL: preserve(),
      // The official token and the note shown with it and on imitations; tokens made with LONGYU Launch
      // and their logos from the API. Set on mainnet; unset here.
      OFFICIAL_TOKENS: preserve(),
      REPLACED_TOKENS: preserve(),
      OFFICIAL_NOTE: preserve(),
      TOKEN_LAUNCHER: preserve(),
      // LONGYU Swap's factory: pools it made carry the verified tick beside WBNB.
      SWAP_FACTORY: preserve(),
      TOKEN_LOGO_API: preserve(),
    },
  });

  // -------------------------------------------------------------------- web
  // The claim, pay, bridge, swap and Safe pages as fixed files, port 8080. Their settings are fixed into
  // the files when the image builds, so a changed value takes effect on the next deploy. All are public
  // values; the bridge addresses are the proxies in chain/testnet/l1-deployments.json. The pay page
  // stays closed (PAGES): the testnet takes no payments, so the API never issues an order to pay.
  // The Safe page is for the multisig signers: no page links to it. Reached at testnet.longyu.network.
  // The bare domain is a second name of this service and serves the landing page, which is built from
  // the same settings and links to the pages, the miner and the explorer. www only sends its visitors
  // to the bare domain.
  const web = service("web", {
    source,
    build: dockerfile("apps/web/Dockerfile", ["apps/web/**", "packages/abis/**", "package.json", "package-lock.json"]),
    healthcheck: "/health",
    healthcheckTimeout: 60,
    deploy: { restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 10 },
    env: {
      PORT: "8080",
      // The network the pages are built for (apps/web/src/networks.json): this project is the testnet.
      NETWORK: "testnet",
      PAGES: "claim,bridge,swap,safe",
      LANDING_HOSTS: "longyu.network",
      REDIRECT_HOSTS: "www.longyu.network",
      REDIRECT_TO: PUBLIC_SITE_URL,
      SITE_URL: PUBLIC_SITE_URL,
      APP_URL: PUBLIC_WEB_URL,
      // The landing page links to each of these that is set; GITHUB_URL once the repository is public.
      GITHUB_URL: preserve(),
      X_URL: preserve(),
      // The community chat, in the landing page's footer.
      TELEGRAM_URL: preserve(),
      // The swap and bridge pages' own names, and LONGYU Launch (no launch page on mainnet since
      // 22 November 2026). Unset here.
      DEX_URL: preserve(),
      BRIDGE_URL: preserve(),
      TOKEN_LAUNCHER: preserve(),
      // The blog's own address (mainnet): the blog is built with the landing page when it is set.
      BLOG_URL: preserve(),
      // The PaymentRouter on BNB Smart Chain: the only contract the pay page pays, whatever the API answers.
      PAYMENT_ROUTER: preserve(),
      // The LONGYU Genesis collection: the free mint page (/genesis) is built only when it is set.
      GENESIS_ADDRESS: preserve(),
      // true: the Genesis page asks for passes without Cloudflare's check (with the API's HUMAN_CHECK_OFF).
      HUMAN_CHECK_OFF: preserve(),
      L1_PORTAL: "0xB1ba2E8af7137c607987F1c8d89c0f8b0c7D2623",
      L1_OUTPUT_ORACLE: "0x2dC53f20F511Bf079167Ef013d6107787E620fE3",
      L1_STANDARD_BRIDGE: "0xbd5585161c5E9797D2102e775D9C5439aB51279a",
      // tLONG on BSC testnet, and its bridged copy on LONGYU.
      L1_TOKEN: "0x88d5B1946BaB654e31Fbf0bcc3D022e995aB129C",
      L2_TOKEN: "0xF4769160D6dc78F66f61F0eA1638E65d43610163",
      // LONGYU Swap on LONGYU (chain/testnet/README.md).
      SWAP_ROUTER: "0xed3Eb7fe322424C14cc356Ab182021cAb8dCf01A",
      SWAP_FACTORY: "0xfE5372cA129113bf12EC70D1EE4A7cBB14f172B0",
      L2_RPC_URL: PUBLIC_RPC_URL,
      EXPLORER_URL: PUBLIC_EXPLORER_URL,
      // A keyed BSC testnet endpoint for the page's reads; the default is a free public one.
      L1_RPC_URL: preserve(),
      // The claim page: the API behind Cloudflare, and the mining contracts of 19 November 2026 with
      // the distributor that replaced the first one on 21 November 2026 (chain/testnet/README.md). REWARD_TOKEN is the bridged tLONG, the same as L2_TOKEN.
      API_URL: "https://api-testnet.longyu.network",
      CHAIN_ID: L2_CHAIN_ID,
      CHAIN_NAME: "LONGYU Testnet",
      NATIVE_SYMBOL: "tBNB",
      RPC_URL: PUBLIC_RPC_URL,
      REWARD_TOKEN: "0xF4769160D6dc78F66f61F0eA1638E65d43610163",
      DISTRIBUTOR: "0x35ACf3fDc2592E218FAb449697b499b5d156D886",
      // The claim page links to where rewards are earned, and so does the landing page.
      MINE_URL: PUBLIC_MINE_URL,
    },
  });

  // ------------------------------------------------------------------- mine
  // LONGYU MINE for browsers (phones without the Android app, computers, Apple devices): the app's
  // web build as fixed files, and the Android app's download at /download/android. Port 8080. The
  // two public settings are fixed into the files when the image builds and also tell the server
  // which API the page may call. The APK is not in the repository: copy the current one into
  // apps/mobile/site/downloads/ before `railway up` (apps/mobile/BUILD.md). Reached at
  // mine-testnet.longyu.network, behind Cloudflare.
  const mine = service("mine", {
    source,
    build: dockerfile("apps/mobile/site/Dockerfile", ["apps/mobile/**"]),
    healthcheck: "/health",
    healthcheckTimeout: 60,
    deploy: { restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 10 },
    env: {
      PORT: "8080",
      APP_VARIANT: "testnet",
      EXPO_PUBLIC_API_URL: PUBLIC_API_URL,
      // Cloudflare Turnstile's site key (public; the secret is the API's TURNSTILE_SECRET).
      EXPO_PUBLIC_TURNSTILE_SITE_KEY: "0x4AAAAAAGIOJPdO99oNB7bQ",
      // The Node sale contract and USDT on BSC, fixed into the web build when the image builds.
      EXPO_PUBLIC_NODE_SALE: preserve(),
      EXPO_PUBLIC_NODE_USDT: preserve(),
      // Set only behind Cloudflare: then requests without Cloudflare's secret header are refused.
      ORIGIN_SECRET: preserve(),
      // Since 24 November 2026 the testnet miner is retired: every address is sent to
      // https://mine.longyu.network. Its image is the 21 November build, which keeps its chain check
      // at /chain-check.json, hence LONGYU_CHAIN_CHECK. Delete MOVED_TO to serve the app again.
      // The APK fetched at build time and checked (apps/mobile/site/fetch-apk.mjs), instead of uploaded.
      APK_URL: preserve(),
      APK_SHA256: preserve(),
      MOVED_TO: preserve(),
      LONGYU_CHAIN_CHECK: preserve(),
    },
  });

  // ------------------------------------------------------------- monitoring
  const monitorData = volume("monitor-data", { sizeMB: 1_000, region: VOLUME_REGION });
  const monitor = service("monitor", {
    source,
    build: dockerfile("ops/monitor/Dockerfile", ["ops/monitor/**", "packages/abis/src/**"]),
    deploy: { restartPolicyType: "ALWAYS" },
    volumeMounts: { "/app/data": monitorData },
    env: {
      LONGYU_TESTNET_RPC_URL: "http://${{op-geth.RAILWAY_PRIVATE_DOMAIN}}:8545",
      BSC_TESTNET_RPC_URL: preserve(),
      BSC_RPC_URL: preserve(),
      // Alerts go to the Telegram chat named in ops/monitor/deployment.json.
      TELEGRAM_BOT_TOKEN: preserve(),
      // Not read by the monitor. Declared so that an apply leaves the variable as it is.
      RESEND_API_KEY: preserve(),
    },
  });

  return project("longyu-testnet", {
    resources: [db, data, gethData, geth, node, batcher, proposer, rpc, signer, api, explorer, web, mine, monitorData, monitor],
  });
});
