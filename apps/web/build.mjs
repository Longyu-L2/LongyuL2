// Bundles the claim page (src/main.ts), the pay page (src/pay.ts), the bridge page (src/bridge.ts), the swap
// page (src/swap.ts), the launch page (src/launch.ts), the LONGYU Genesis page (src/genesis.ts) and the Safe
// page (src/safe.ts) into dist/ with the API URL baked in. Usage: API_URL=https://api.example node build.mjs
// (node build.mjs --out <folder> writes somewhere other than dist/).
//
// NETWORK picks the network the pages are for: testnet (the default) or mainnet. Its profile in
// src/networks.json (BSC's chain, LONGYU's chain id and name, the symbols, what is open) is fixed
// into every page and script, and the other network's values appear nowhere in the build. On mainnet,
// which opens as a mining period, LONG is locked in wallets until the TGE: the bridge moves BNB only
// (L1_TOKEN is not read, and L2_TOKEN only by the swap page), the swap page lists LONG as not tradable
// yet and trades other tokens, and the Safe page does not list the faucet's calls. CHAIN_ID, when set,
// must be the profile's LONGYU chain id.
//   NETWORK             testnet or mainnet (default testnet)
//   TOKEN_NAME, TOKEN_SYMBOL  the reward token on the claim page (default the profile's: tLONG, or LONG)
//
// The bridge page's settings are read only from these variables. Its addresses are never guessed: when one is
// missing or invalid, the page says it is unavailable and no action works.
// Use the proxy addresses from the network's l1-deployments.json (chain/testnet/), not the implementations.
//   L1_PORTAL           OptimismPortalProxy on BSC
//   L1_OUTPUT_ORACLE    L2OutputOracleProxy on BSC
//   L1_STANDARD_BRIDGE  L1StandardBridgeProxy on BSC
//   L1_TOKEN            the mined token, the BEP-20 on BSC (testnet only)
//   L2_TOKEN            the mined token on LONGYU (the OptimismMintableERC20 created by the factory predeploy)
//   L2_RPC_URL          LONGYU RPC, https
//   L1_RPC_URL          BSC RPC, https (default the profile's public node, l1.rpc in src/networks.json)
//   EXPLORER_URL        LONGYU explorer, for transaction links (optional; also used by the claim page)
//
// The claim page links to LONGYU MINE when it is given its address; without it, no link shows.
//   MINE_URL            LONGYU MINE in a browser, https (optional)
//
// The swap page reads L2_TOKEN, L2_RPC_URL and EXPLORER_URL too, and the two LONGYU Swap addresses recorded in
// the network's README (chain/testnet/, chain/mainnet/). It closes the same way when one is missing or invalid.
// It trades any token against BNB: L2_TOKEN is the one it lists (as not tradable yet on mainnet), and
// TOKEN_LAUNCHER, when set, adds the tokens made with LONGYU Launch.
//   SWAP_ROUTER         LONGYU Swap router on LONGYU
//   SWAP_FACTORY        LONGYU Swap factory on LONGYU
//
// The launch page is built only when TOKEN_LAUNCHER is set, and a page links to it only then. It reads
// L2_RPC_URL and EXPLORER_URL too. A value that is set and is not an address stops the build.
//   TOKEN_LAUNCHER      LONGYU Launch (TokenLauncher) on LONGYU (optional)
//
// The Safe page reads L2_RPC_URL, L1_RPC_URL and EXPLORER_URL. It holds no contract address: a signer types
// the Safe's address or opens a link that carries it.
//
// The LONGYU Genesis page (the free mint) is built only when GENESIS_ADDRESS is set. It reads the collection
// at L2_RPC_URL, asks API_URL for each mint pass (after Cloudflare's human check, with the profile's site key)
// and links EXPLORER_URL and the bridge (BRIDGE_URL). A value that is set and is not an address stops the build.
//   PAYMENT_ROUTER      The PaymentRouter on BNB Smart Chain: the only contract the pay page pays, whatever the
//                       API's answer names (unset: the pay page refuses every payment)
//   GENESIS_ADDRESS     LONGYU Genesis (LongyuGenesis) on LONGYU (optional)
//   HUMAN_CHECK_OFF     true: the Genesis page asks for passes without Cloudflare's human check; set it
//                       only together with the API's own HUMAN_CHECK_OFF=true
//
// API_URL, L2_RPC_URL and L1_RPC_URL are also written into the pages' Content-Security-Policy: the pay, bridge,
// swap, Genesis and Safe pages may send requests to those addresses and to no other. One that is set and is
// not an https address (http only on localhost) stops the build. The swap and launch pages show token logos
// from API_URL (and the launch page uploads them there), so their policy names it for images too.
//
// The swap, launch, bridge and Genesis pages share a bar that links the first three, the explorer
// (EXPLORER_URL) and the site (SITE_URL). Where they have names of their own, the bar and the landing and
// developer pages link those: Swap to DEX_URL/, Launch to DEX_URL/launch, Bridge to BRIDGE_URL/ (the
// server's HOST_PAGES serves them there). Unset, the links stay as they were.
//   DEX_URL             https://dex.longyu.network (optional)
//   BRIDGE_URL          https://bridge.longyu.network (optional)
//
// The blog (src/blog/) is built on mainnet with the landing page, when BLOG_URL is set: its index, its posts
// and their RSS feed, with the build's addresses written in, served on the names in the server's BLOG_HOSTS.
//   BLOG_URL            The blog's own address, https://blog.longyu.network
//
// The landing page (src/landing.html) and the developer page (src/developers.html), served on the names in
// the server's LANDING_HOSTS, link to everything else, so they are built only when all of these are set:
// SITE_URL, APP_URL, MINE_URL, EXPLORER_URL, L2_RPC_URL and CHAIN_ID. The landing page reads the block height
// at L2_RPC_URL and sends requests nowhere else; the developer page sends none.
//   SITE_URL            The landing page's own address, https://longyu.network
//   APP_URL             These pages' address, https://testnet.longyu.network
//   GITHUB_URL, X_URL, TELEGRAM_URL   Links that show only when they are set (optional)
// The developer page lists L2_TOKEN, SWAP_ROUTER, SWAP_FACTORY, TOKEN_LAUNCHER, L1_STANDARD_BRIDGE, L1_PORTAL
// and L1_TOKEN, each only when it is set.
import { build } from "esbuild";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The networks a build can be for, read by the pages through src/profile.ts. */
export const PROFILES = JSON.parse(readFileSync(new URL("./src/networks.json", import.meta.url), "utf8"));

/** The profile NETWORK names: testnet when it is empty. */
export function profileFor(network) {
  const name = (network ?? "").trim() || "testnet";
  if (!Object.hasOwn(PROFILES, name)) throw new Error(`NETWORK must be testnet or mainnet, not "${name}"`);
  return PROFILES[name];
}

/** Every page a build can make. */
const PAGES = ["index.html", "pay.html", "bridge.html", "swap.html", "launch.html", "safe.html", "faucet.html", "genesis.html"];

/**
 * The pages a network's build makes: the swap page only where it is open, the launch page only when
 * TOKEN_LAUNCHER is set, the Genesis page only when GENESIS_ADDRESS is set. A TOKEN_LAUNCHER or a
 * GENESIS_ADDRESS that is not an address throws.
 */
export function pagesFor(profile, settings = {}) {
  const launcher = (settings.TOKEN_LAUNCHER ?? "").trim();
  if (launcher && !/^0x[0-9a-fA-F]{40}$/.test(launcher)) throw new Error("TOKEN_LAUNCHER must be a contract address");
  const genesis = (settings.GENESIS_ADDRESS ?? "").trim();
  if (genesis && !/^0x[0-9a-fA-F]{40}$/.test(genesis)) throw new Error("GENESIS_ADDRESS must be a contract address");
  return PAGES.filter((page) => (page !== "swap.html" || profile.swap) && (page !== "launch.html" || launcher !== "") && (page !== "faucet.html" || Boolean(profile.faucet)) && (page !== "genesis.html" || genesis !== ""));
}

/** The BSC testnet node the bridge and Safe pages read when L1_RPC_URL is empty: DEFAULT_L1_RPC in src/bridge-core.ts. */
export const DEFAULT_L1_RPC = PROFILES.testnet.l1.rpc;

// The settings that hold the addresses each page's script sends requests to. A wallet is reached inside
// the browser and is not one of them. The claim page (index.html) reads the RPC address in the API's
// answer, which is the public RPC (L2_RPC_URL), and the reward data from the API's own data files.
const CONTACTS = {
  // Claim: the API (its data files are served from it too) and the RPC it names, which is the public one.
  "index.html": ["API_URL", "L2_RPC_URL"],
  "pay.html": ["API_URL"],
  // The faucet asks the API; Cloudflare's human check is named in the page's own policy.
  "faucet.html": ["API_URL"],
  // The Genesis page reads the collection at the RPC and asks the API for mint passes; like the
  // faucet's, its human check is named in the page's own policy.
  "genesis.html": ["L2_RPC_URL", "API_URL"],
  "bridge.html": ["L2_RPC_URL", "L1_RPC_URL"],
  "swap.html": ["L2_RPC_URL", "API_URL"],
  "launch.html": ["L2_RPC_URL", "API_URL"],
  "safe.html": ["L2_RPC_URL", "L1_RPC_URL"],
  "landing.html": ["L2_RPC_URL"],
  // It hands the network to a wallet and copies text: nothing leaves the page.
  "developers.html": [],
  // Text and tables only.
  "tokenomics.html": [],
};

// As a page's policy has it before the build narrows it.
const ANY_ADDRESS = "connect-src https: http://localhost:*;";
/** Logos served with the pages: BNB's, and the wallets' in the connect dialog (wallet-modal-core.ts WALLET_ICON). */
export const WALLET_ICONS = ["bnb.png", "wallet-metamask.png", "wallet-trust.svg", "wallet-coinbase.png", "wallet-okx.png", "wallet-rabby.png"];
const OWN_IMAGES = "img-src 'self';";

// The pages that show images from elsewhere: token logos from the API; on the launch page the logo
// being chosen, which it shows from the file before anything is sent; and the icons browser wallets
// announce to the wallet dialog, which are data: images.
const IMAGES = {
  "swap.html": ["API_URL", "data:"],
  "launch.html": ["API_URL", "blob:", "data:"],
  "bridge.html": ["data:"],
  "genesis.html": ["data:"],
};

/**
 * One address as a connect-src source: its origin and nothing after it.
 * Throws for what no page accepts or what would widen the policy: no URL, not https (http only on
 * localhost), a name and password, or a host that is not a plain name.
 */
export function connectSource(name, value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an https address`);
  }
  const local = url.protocol === "http:" && url.hostname === "localhost";
  if (url.protocol !== "https:" && !local) throw new Error(`${name} must be an https address (http only on localhost)`);
  if (url.username || url.password) throw new Error(`${name} must not carry a name and password`);
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(url.hostname)) throw new Error(`${name}: "${url.hostname}" is not a host name`);
  // On a developer's machine the API and the nodes move between ports.
  return local ? "http://localhost:*" : url.origin;
}

/** A page's connect-src sources from the build's settings, or null for a page whose policy is not narrowed. */
export function connectSources(page, settings, profile = PROFILES.testnet) {
  if (!Object.hasOwn(CONTACTS, page)) return null;
  const sources = new Set();
  for (const name of CONTACTS[page]) {
    const value = (settings[name] ?? "").trim() || (name === "L1_RPC_URL" ? profile.l1.rpc : "");
    if (value) sources.add(connectSource(name, value));
    // With an empty API_URL the pay page asks the address it was served from; the others show no logos.
    else if (name === "API_URL" && page === "pay.html") sources.add("'self'");
    // A page without its RPC address stays closed and sends nothing.
  }
  return sources.size ? [...sources] : ["'none'"];
}

/** A page's img-src sources besides its own files, or null for a page that shows none from elsewhere. */
export function imageSources(page, settings) {
  if (!Object.hasOwn(IMAGES, page)) return null;
  const sources = new Set();
  for (const name of IMAGES[page]) {
    if (name === "blob:" || name === "data:") sources.add(name);
    else if ((settings[name] ?? "").trim()) sources.add(connectSource(name, settings[name].trim()));
  }
  return [...sources];
}

/**
 * A page as it is published: its policy names the addresses it was built with in place of any https
 * address, and the images it shows from elsewhere.
 */
export function publishedPage(page, html, settings, profile = PROFILES.testnet) {
  const sources = connectSources(page, settings, profile);
  if (!sources) return html;
  if (html.split(ANY_ADDRESS).length !== 2) throw new Error(`${page}: its Content-Security-Policy has no connect-src to narrow`);
  let out = html.replace(ANY_ADDRESS, `connect-src ${sources.join(" ")};`);
  const images = imageSources(page, settings);
  if (images) {
    if (out.split(OWN_IMAGES).length !== 2) throw new Error(`${page}: its Content-Security-Policy has no img-src to widen`);
    out = out.replace(OWN_IMAGES, `img-src ${["'self'", ...images].join(" ")};`);
  }
  return out;
}

// The pages with the shared bar, and the optional names of their own.
export const SHELL_PAGES = ["swap.html", "launch.html", "bridge.html", "genesis.html"];
const SHELL_SITES = ["DEX_URL", "BRIDGE_URL"];

/**
 * Where the bar's Swap, Launch and Bridge go: the pages' own names when they are set, else the pages
 * next to `base` (the page's own folder, or APP_URL on the landing page). A name set that is not an
 * https address with no path throws.
 */
export function shellLinks(settings, base = ".") {
  const site = (name) => ((settings[name] ?? "").trim() ? httpsAddress(name, settings[name].trim(), true) : "");
  const dex = site("DEX_URL");
  const bridge = site("BRIDGE_URL");
  return {
    SWAP_HREF: dex ? `${dex}/` : `${base}/swap.html`,
    LAUNCH_HREF: dex ? `${dex}/launch` : `${base}/launch.html`,
    BRIDGE_HREF: bridge ? `${bridge}/` : `${base}/bridge.html`,
  };
}

/**
 * A page with the shared bar, its links written in: {{SWAP_HREF}}, {{LAUNCH_HREF}}, {{BRIDGE_HREF}},
 * {{HOME_HREF}} (the site, or the pages' front page without SITE_URL), and {{EXPLORER_URL}},
 * {{DEX_URL}}, {{BRIDGE_URL}} on lines marked data-optional with that name, which are left out when it
 * is not set. Run after networkPage with "keep"; a name left over throws.
 */
export function shellPage(html, settings, page) {
  const setting = (name) => (settings[name] ?? "").trim();
  const values = { ...shellLinks(settings) };
  values.HOME_HREF = setting("SITE_URL") ? `${httpsAddress("SITE_URL", setting("SITE_URL"), true)}/` : "./";
  for (const name of SHELL_SITES) if (setting(name)) values[name] = httpsAddress(name, setting(name), true);
  // The explorer link shows when the explorer's address is one; the pages say so on their own when it is not.
  const explorer = setting("EXPLORER_URL").replace(/\/+$/, "");
  try {
    const url = new URL(explorer);
    if (url.protocol === "https:" && !url.username && !url.password) values.EXPLORER_URL = explorer;
  } catch {
    // not an address: no link
  }
  const lines = [];
  for (const line of html.split("\n")) {
    const optional = / data-optional="([A-Z0-9_]+)"/.exec(line);
    if (!optional) lines.push(line);
    else if (![...SHELL_SITES, "EXPLORER_URL"].includes(optional[1])) throw new Error(`${page}: ${optional[1]} is not an optional value`);
    else if (Object.hasOwn(values, optional[1])) lines.push(line.replace(optional[0], ""));
  }
  return lines.join("\n").replace(/\{\{([A-Z0-9_]+)\}\}/g, (whole, name) => {
    if (!Object.hasOwn(values, name)) throw new Error(`${page}: no value for ${name}`);
    return escapeHtml(values[name]);
  });
}

// The addresses the landing page links to: each is a site's address with nothing after it.
const LANDING_SITES = ["SITE_URL", "APP_URL", "MINE_URL", "EXPLORER_URL"];
// Links the landing page shows only when they are set.
const LANDING_LINKS = ["GITHUB_URL", "X_URL", "TELEGRAM_URL"];
// Contract addresses the developer page lists, each only when it is set.
const LANDING_ADDRESSES = ["L2_TOKEN", "SWAP_ROUTER", "SWAP_FACTORY", "TOKEN_LAUNCHER", "L1_STANDARD_BRIDGE", "L1_PORTAL", "L1_TOKEN"];

const escapeHtml = (text) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The profile's values a page names as {{L1_NAME}} and the like. */
function profileValues(profile) {
  return {
    L1_NAME: profile.l1.name,
    L1_SHORT: profile.l1.short,
    L1_CHAIN_ID: String(profile.l1.id),
    L1_EXPLORER: profile.l1.explorer,
    L2_NAME: profile.l2.name,
    L2_CHAIN_ID: String(profile.l2.id),
    NATIVE: profile.native,
    TOKEN: profile.token.symbol,
  };
}

/**
 * A page for the build's network. A line marked data-network="testnet" (or "mainnet") is kept only
 * on that network, and a line marked data-page="launch.html" only when the build makes that page
 * (`pages`), each without its mark; the profile's values are written in. With `rest` "throw", a
 * {{NAME}} left over stops the build; with "keep" it is left for landingPage.
 */
export function networkPage(html, profile, page, rest = "throw", pages = pagesFor(profile)) {
  const values = profileValues(profile);
  const lines = [];
  for (const line of html.split("\n")) {
    const only = / data-network="([a-z]+)"/.exec(line);
    const linked = / data-page="([a-z]+\.html)"/.exec(line);
    if (only && !Object.hasOwn(PROFILES, only[1])) throw new Error(`${page}: data-network="${only[1]}" is not a network`);
    if (linked && !PAGES.includes(linked[1])) throw new Error(`${page}: data-page="${linked[1]}" is not a page`);
    if (only && only[1] !== profile.network) continue;
    if (linked && !pages.includes(linked[1])) continue;
    lines.push(line.replace(only?.[0] ?? "", "").replace(linked?.[0] ?? "", ""));
  }
  const out = lines.join("\n").replace(/\{\{([A-Z0-9_]+)\}\}/g, (whole, name) => {
    if (Object.hasOwn(values, name)) return escapeHtml(values[name]);
    if (rest === "throw") throw new Error(`${page}: no value for ${name}`);
    return whole;
  });
  // A page never links to one this build does not make.
  for (const other of PAGES) {
    if (!pages.includes(other) && out.includes(other)) throw new Error(`${page}: links to ${other}, which this build does not make`);
  }
  return out;
}

function httpsAddress(name, value, site) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an https address`);
  }
  if (url.protocol !== "https:") throw new Error(`${name} must be an https address`);
  if (url.username || url.password) throw new Error(`${name} must not carry a name and password`);
  if (site && url.origin !== value) throw new Error(`${name} must be an https address with no path, like https://longyu.network`);
  return value;
}

/**
 * The landing page, or the developer page, with the build's addresses written into it, or null when
 * one it cannot do without is not set. A line marked data-optional="GITHUB_URL" is left out when that
 * link is not set. A value that is set and is not what the page can use throws, and so does a name
 * the page asks for that the build does not know.
 */
export function landingPage(html, settings, page = "landing.html", profile = PROFILES.testnet) {
  const setting = (name) => (settings[name] ?? "").trim();
  if ([...LANDING_SITES, "L2_RPC_URL", "CHAIN_ID"].some((name) => !setting(name))) return null;
  html = networkPage(html, profile, page, "keep", pagesFor(profile, settings));
  const values = { CHAIN_NAME: setting("CHAIN_NAME") || profile.l2.name, NATIVE_SYMBOL: setting("NATIVE_SYMBOL") || profile.native };
  for (const name of LANDING_SITES) values[name] = httpsAddress(name, setting(name), true);
  Object.assign(values, shellLinks(settings, values.APP_URL));
  connectSource("L2_RPC_URL", setting("L2_RPC_URL"));
  values.L2_RPC_URL = setting("L2_RPC_URL");
  if (!/^[1-9][0-9]{0,15}$/.test(setting("CHAIN_ID"))) throw new Error("CHAIN_ID must be a whole number");
  values.CHAIN_ID = setting("CHAIN_ID");
  for (const name of LANDING_LINKS) if (setting(name)) values[name] = httpsAddress(name, setting(name), false);
  for (const name of LANDING_ADDRESSES) {
    if (!setting(name)) continue;
    if (!/^0x[0-9a-fA-F]{40}$/.test(setting(name))) throw new Error(`${name} must be a contract address`);
    values[name] = setting(name);
  }
  const optionals = [...LANDING_LINKS, ...LANDING_ADDRESSES];
  const lines = [];
  for (const line of html.split("\n")) {
    const optional = / data-optional="([A-Z0-9_]+)"/.exec(line);
    if (!optional) lines.push(line);
    else if (!optionals.includes(optional[1])) throw new Error(`${page}: ${optional[1]} is not an optional value`);
    else if (Object.hasOwn(values, optional[1])) lines.push(line.replace(optional[0], ""));
  }
  return lines.join("\n").replace(/\{\{([A-Z0-9_]+)\}\}/g, (whole, name) => {
    if (!Object.hasOwn(values, name)) throw new Error(`${page}: no value for ${name}`);
    return escapeHtml(values[name]);
  });
}

/** The blog's sources (src/blog/) and the names they are built as (BLOG_FILES in server.mjs). */
export const BLOG_PAGES = { "index.html": "blog.html", "mainnet-is-live.html": "blog-mainnet-is-live.html", "building-on-longyu.html": "blog-building-on-longyu.html", "running-a-longyu-node.html": "blog-running-a-longyu-node.html", "getting-started-on-longyu.html": "blog-getting-started-on-longyu.html", "lower-fees-than-bsc.html": "blog-lower-fees-than-bsc.html", "long-tokenomics.html": "blog-long-tokenomics.html", "rss.xml": "blog-rss.xml" };

/**
 * The blog's pages and feed with the build's addresses written in, the landing page's and BLOG_URL,
 * which must be an https address with no path. Null when the landing page's addresses are not all set.
 */
export function blogPages(read, settings, blogUrl, profile = PROFILES.mainnet) {
  const url = httpsAddress("BLOG_URL", blogUrl.trim(), true);
  const built = [];
  for (const [source, name] of Object.entries(BLOG_PAGES)) {
    const page = landingPage(read(source).replaceAll("{{BLOG_URL}}", url), settings, name, profile);
    if (page === null) return null;
    built.push([name, page]);
  }
  return built;
}

/** The settings of one network that cannot be another's: CHAIN_ID, when set, is the profile's LONGYU. */
export function checkNetwork(settings, profile) {
  const chainId = (settings.CHAIN_ID ?? "").trim();
  if (chainId && chainId !== String(profile.l2.id)) throw new Error(`CHAIN_ID ${chainId} is not LONGYU on ${profile.network} (${profile.l2.id}); set NETWORK`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = (name) => process.env[name] ?? "";
  const profile = profileFor(env("NETWORK"));
  const outAt = process.argv.indexOf("--out");
  const out = outAt > 0 && process.argv[outAt + 1] ? process.argv[outAt + 1] : "dist";
  const apiUrl = process.env.API_URL ?? "http://localhost:8080";
  const paymentRouter = env("PAYMENT_ROUTER");
  if (paymentRouter && !/^0x[0-9a-fA-F]{40}$/.test(paymentRouter)) throw new Error("PAYMENT_ROUTER must be a contract address");
  checkNetwork({ CHAIN_ID: env("CHAIN_ID") }, profile);
  // Before anything is bundled: a bad address stops the build here.
  const settings = { API_URL: apiUrl, L2_RPC_URL: env("L2_RPC_URL"), L1_RPC_URL: env("L1_RPC_URL") };
  const made = pagesFor(profile, { TOKEN_LAUNCHER: env("TOKEN_LAUNCHER"), GENESIS_ADDRESS: env("GENESIS_ADDRESS") });
  const shellSettings = { SITE_URL: env("SITE_URL"), EXPLORER_URL: env("EXPLORER_URL"), DEX_URL: env("DEX_URL"), BRIDGE_URL: env("BRIDGE_URL") };
  const pages = made.map((page) => {
    const source = readFileSync(`src/${page}`, "utf8");
    const html = SHELL_PAGES.includes(page) ? shellPage(networkPage(source, profile, page, "keep", made), shellSettings, page) : networkPage(source, profile, page, "throw", made);
    return [page, publishedPage(page, html, settings, profile)];
  });
  const landingSettings = {
    ...settings,
    SITE_URL: env("SITE_URL"),
    APP_URL: env("APP_URL"),
    MINE_URL: env("MINE_URL"),
    EXPLORER_URL: env("EXPLORER_URL"),
    CHAIN_ID: env("CHAIN_ID"),
    CHAIN_NAME: env("CHAIN_NAME"),
    NATIVE_SYMBOL: env("NATIVE_SYMBOL"),
    GITHUB_URL: env("GITHUB_URL"),
    X_URL: env("X_URL"),
    TELEGRAM_URL: env("TELEGRAM_URL"),
    L2_TOKEN: env("L2_TOKEN"),
    SWAP_ROUTER: env("SWAP_ROUTER"),
    SWAP_FACTORY: env("SWAP_FACTORY"),
    TOKEN_LAUNCHER: env("TOKEN_LAUNCHER"),
    L1_STANDARD_BRIDGE: env("L1_STANDARD_BRIDGE"),
    L1_PORTAL: env("L1_PORTAL"),
    L1_TOKEN: env("L1_TOKEN"),
    DEX_URL: env("DEX_URL"),
    BRIDGE_URL: env("BRIDGE_URL"),
  };
  const landing = landingPage(readFileSync("src/landing.html", "utf8"), landingSettings, "landing.html", profile);
  if (landing !== null) {
    pages.push(["landing.html", publishedPage("landing.html", landing, settings, profile)]);
    const developers = landingPage(readFileSync("src/developers.html", "utf8"), landingSettings, "developers.html", profile);
    pages.push(["developers.html", publishedPage("developers.html", developers, settings, profile)]);
    // LONG's supply plan: mainnet only, testnet tokens have none.
    if (profile.network === "mainnet") {
      const tokenomics = landingPage(readFileSync("src/tokenomics.html", "utf8"), landingSettings, "tokenomics.html", profile);
      pages.push(["tokenomics.html", publishedPage("tokenomics.html", tokenomics, settings, profile)]);
    }
  }
  const blog = profile.network === "mainnet" && landing !== null && env("BLOG_URL").trim()
    ? blogPages((source) => readFileSync(`src/blog/${source}`, "utf8"), landingSettings, env("BLOG_URL"), profile)
    : null;
  if (blog) pages.push(...blog);
  mkdirSync(out, { recursive: true });
  await build({
    entryPoints: {
      main: "src/main.ts",
      pay: "src/pay.ts",
      bridge: "src/bridge.ts",
      ...(made.includes("swap.html") ? { swap: "src/swap.ts" } : {}),
      ...(made.includes("launch.html") ? { launch: "src/launch.ts" } : {}),
      ...(made.includes("faucet.html") ? { faucet: "src/faucet.ts" } : {}),
      ...(made.includes("genesis.html") ? { genesis: "src/genesis.ts" } : {}),
      safe: "src/safe.ts",
      ...(landing === null ? {} : { landing: "src/landing.ts", developers: "src/developers.ts" }),
      ...(landing !== null && profile.network === "mainnet" ? { tokenomics: "src/tokenomics.ts" } : {}),
    },
    bundle: true,
    minify: true,
    format: "esm",
    target: "es2022",
    outdir: out,
    define: {
      // The network's profile (src/profile.ts). __NETWORK__ being set leaves the testnet fallback out.
      __NETWORK__: JSON.stringify(profile.network),
      __PROFILE__: JSON.stringify(profile),
      __API_URL__: JSON.stringify(apiUrl),
      // The only contract the pay page pays (src/pay-core.ts paymentProblem). Unset: the page pays nothing.
      __PAYMENT_ROUTER__: JSON.stringify(paymentRouter),
      // Baked-in network details so the page still works when the API is down.
      __FALLBACK_NETWORK__: JSON.stringify(process.env.CHAIN_ID ? {
        chainId: process.env.CHAIN_ID,
        chainName: process.env.CHAIN_NAME ?? profile.l2.name,
        rpcUrl: process.env.RPC_URL,
        explorerUrl: process.env.EXPLORER_URL ?? "",
        nativeCurrency: { name: "BNB", symbol: process.env.NATIVE_SYMBOL ?? profile.native, decimals: 18 },
        rewardToken: process.env.REWARD_TOKEN
          ? { address: process.env.REWARD_TOKEN, name: process.env.TOKEN_NAME ?? profile.token.name, symbol: process.env.TOKEN_SYMBOL ?? profile.token.symbol, decimals: 18 }
          : undefined,
        distributor: process.env.DISTRIBUTOR,
      } : null),
      // Checked by mineLinks in src/chain.ts.
      __MINE_URL__: JSON.stringify(env("MINE_URL")),
      // Checked by parseConfig in src/bridge-core.ts.
      __BRIDGE_CONFIG__: JSON.stringify({
        l1Portal: env("L1_PORTAL"),
        l1OutputOracle: env("L1_OUTPUT_ORACLE"),
        l1StandardBridge: env("L1_STANDARD_BRIDGE"),
        l1Token: env("L1_TOKEN"),
        l2Token: env("L2_TOKEN"),
        l2RpcUrl: env("L2_RPC_URL"),
        l1RpcUrl: env("L1_RPC_URL"),
        explorerUrl: env("EXPLORER_URL"),
      }),
      // Checked by parseSwapConfig in src/swap-core.ts.
      __SWAP_CONFIG__: JSON.stringify(profile.swap ? {
        router: env("SWAP_ROUTER"),
        factory: env("SWAP_FACTORY"),
        token: env("L2_TOKEN"),
        launcher: env("TOKEN_LAUNCHER"),
        rpcUrl: env("L2_RPC_URL"),
        explorerUrl: env("EXPLORER_URL"),
        // Where token logos are read: logoApi in src/swap-core.ts.
        apiUrl,
      } : null),
      // Checked by parseLaunchConfig in src/launch-core.ts.
      __LAUNCH_CONFIG__: JSON.stringify({
        launcher: env("TOKEN_LAUNCHER"),
        rpcUrl: env("L2_RPC_URL"),
        explorerUrl: env("EXPLORER_URL"),
        // The new token's "Add liquidity" link goes to the swap page only when it is built.
        swapPage: made.includes("swap.html"),
        // Where token logos are read and set.
        apiUrl,
      }),
      // Checked by parseGenesisConfig in src/genesis-core.ts.
      __GENESIS_CONFIG__: JSON.stringify({
        contract: env("GENESIS_ADDRESS"),
        rpcUrl: env("L2_RPC_URL"),
        explorerUrl: env("EXPLORER_URL"),
        // Where mint passes are asked for.
        apiUrl,
        // HUMAN_CHECK_OFF=true, as on the API: passes are given without Cloudflare's check.
        humanCheck: env("HUMAN_CHECK_OFF") !== "true",
      }),
      // Checked by parseSafeConfig in src/safe-core.ts.
      __SAFE_CONFIG__: JSON.stringify({
        l1RpcUrl: env("L1_RPC_URL"),
        l2RpcUrl: env("L2_RPC_URL"),
        explorerUrl: env("EXPLORER_URL"),
      }),
      // Checked by parseLandingConfig in src/landing-core.ts.
      __LANDING_CONFIG__: JSON.stringify({
        rpcUrl: env("L2_RPC_URL"),
        chainId: env("CHAIN_ID"),
        chainName: env("CHAIN_NAME") || profile.l2.name,
        explorerUrl: env("EXPLORER_URL"),
        symbol: env("NATIVE_SYMBOL") || profile.native,
      }),
    },
  });
  for (const [page, html] of pages) writeFileSync(`${out}/${page}`, html);
  // What every page may use (SHARED_FILES in server.mjs): the icons, the pages' stylesheet, the lockup,
  // and the fonts with the licence they are published under.
  for (const name of ["favicon.svg", "mark.svg", "lockup.svg", "app.css", ...WALLET_ICONS]) copyFileSync(`src/${name}`, `${out}/${name}`);
  for (const name of readdirSync("src/fonts")) if (/\.woff2$|^OFL\.txt$/.test(name)) copyFileSync(`src/fonts/${name}`, `${out}/${name}`);
  // The collection's artwork, the picture the contract draws (image()), goes with the page that shows it.
  if (made.includes("genesis.html")) copyFileSync("src/genesis.svg", `${out}/genesis.svg`);
  if (landing !== null) for (const name of ["share.png", "card-claim.png", "card-bridge.png", "card-swap.png", "card-scan.png", "card-explorer.png", "card-genesis.png"]) copyFileSync(`src/${name}`, `${out}/${name}`);
  if (blog) {
    copyFileSync("src/blog/blog.css", `${out}/blog.css`);
    for (const post of ["mainnet-is-live", "building-on-longyu", "getting-started-on-longyu", "lower-fees-than-bsc"]) copyFileSync(`src/blog/cover-${post}.png`, `${out}/blog-cover-${post}.png`);
  }
  console.log(`built ${out}/ for ${profile.network}${landing === null ? " (without the landing and developer pages: their addresses are not all set)" : ""}`);
}
