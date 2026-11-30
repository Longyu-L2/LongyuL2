const fs = require("fs");
const path = require("path");
const { getDefaultConfig } = require("expo/metro-config");

/**
 * The variant APP_VARIANT picks (app.config.ts), for the app's code as process.env.EXPO_PUBLIC_APP_VARIANT.
 * A release build fixes it into the bundle and leaves out what only the other variants use: the mainnet
 * app (production) holds no testnet text or addresses. Set here, before the bundler starts its workers.
 */
const VARIANTS = ["development", "testnet", "production"];
const variant = process.env.APP_VARIANT || "development";
if (!VARIANTS.includes(variant)) throw new Error(`APP_VARIANT must be one of ${VARIANTS.join(", ")}`);
process.env.EXPO_PUBLIC_APP_VARIANT = variant;

const config = getDefaultConfig(__dirname);

/**
 * The web build loads viem with the wallet, as one chunk (src/lib/crypto.ts, see load-crypto.ts).
 * viem's contract calls load their CCIP reader with import(), which would make a chunk of its own,
 * and the bundler moves whatever two chunks share into the chunk every page loads first: for this
 * one, most of viem. The reader is in the wallet's chunk already, so on the web that import loads
 * the wallet's chunk instead, and crypto.ts exports what it reads. Metro keeps one answer per folder
 * and name, so this is done only while call.js is the one file of its folder that names the reader;
 * otherwise the import is left as it is, which costs a larger first load and nothing else.
 */
const CRYPTO = path.join(__dirname, "src/lib/crypto.ts");
const CCIP = "../../utils/ccip.js";
const viemCalls = path.join(path.dirname(require.resolve("viem/package.json")), "_esm", "actions", "public");
const ccipFromCallOnly = (() => {
  try {
    const naming = fs.readdirSync(viemCalls).filter((f) => f.endsWith(".js") && fs.readFileSync(path.join(viemCalls, f), "utf8").includes(CCIP));
    return naming.length === 1 && naming[0] === "call.js" && fs.readFileSync(path.join(viemCalls, "call.js"), "utf8").includes(`import('${CCIP}')`);
  } catch {
    return false;
  }
})();
const ccipImport = (origin, moduleName) => ccipFromCallOnly && moduleName === CCIP && path.relative(viemCalls, path.dirname(origin)) === "";

/**
 * Design preview (LONGYU_PREVIEW=1, web only): screens render in a browser against sample data, so
 * the UI can be reviewed and screenshotted without a phone, a backend or device keys. The device
 * layer (src/lib/core.web.ts in a browser) is swapped for src/preview/core.ts. Android and iOS
 * builds never take this path, and neither does the public web build: the swap applies to the web
 * platform alone and only with the variable set.
 */
const swaps =
  process.env.LONGYU_PREVIEW === "1"
    ? {
        "src/lib/core.ts": "src/preview/core.ts",
        "src/lib/core.web.ts": "src/preview/core.ts",
      }
    : {};

config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (platform === "web" && ccipImport(context.originModulePath, moduleName)) return { type: "sourceFile", filePath: CRYPTO };
  const resolved = context.resolveRequest(context, moduleName, platform);
  if (platform === "web" && resolved.type === "sourceFile") {
    const swap = swaps[path.relative(__dirname, resolved.filePath).split(path.sep).join("/")];
    if (swap) return { type: "sourceFile", filePath: path.join(__dirname, swap) };
  }
  return resolved;
};

module.exports = config;
