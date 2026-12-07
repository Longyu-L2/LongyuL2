import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

/** Loads a module afresh as a build of that variant would see it (metro.config.js sets the variable). */
function loadAs<T>(file: string, variant: string | undefined): T {
  const saved = process.env.EXPO_PUBLIC_APP_VARIANT;
  if (variant === undefined) delete process.env.EXPO_PUBLIC_APP_VARIANT;
  else process.env.EXPO_PUBLIC_APP_VARIANT = variant;
  const id = require.resolve(file);
  delete require.cache[id];
  try {
    return require(id) as T;
  } finally {
    delete require.cache[id];
    if (saved === undefined) delete process.env.EXPO_PUBLIC_APP_VARIANT;
    else process.env.EXPO_PUBLIC_APP_VARIANT = saved;
  }
}

type Strings = typeof import("./i18n.ts");
type Chains = typeof import("./chains.ts");
const NOT_TESTNET = [undefined, "development", "testnet"];
const TESTNET_TEXT = /testnet|tlong|tbnb|monetary|测试网|測試網|货币价值|貨幣價值|faucet|668801/i;
const app = path.join(__dirname, "..");

test("only the production variant is the mainnet app", () => {
  for (const v of NOT_TESTNET) assert.equal(loadAs<typeof import("./variant.ts")>("./variant.ts", v).MAINNET, false, String(v));
  assert.equal(loadAs<typeof import("./variant.ts")>("./variant.ts", "production").MAINNET, true);
});

test("the testnet app keeps its label, its notice and its texts", () => {
  for (const v of NOT_TESTNET) {
    const { LANGUAGES, en, zhHans, zhHant } = loadAs<Strings>("./i18n.ts", v);
    assert.equal(en.networkTag, "Testnet");
    assert.equal(en.rewardValueNotice, "Testnet rewards have no monetary value.");
    assert.equal(en.verifyBody, "Required before mainnet conversion");
    assert.equal(zhHans.networkTag, "测试网");
    assert.equal(zhHant.networkTag, "測試網");
    for (const [lang, table] of Object.entries(LANGUAGES)) {
      assert.ok(table.networkTag && table.rewardValueNotice, lang);
      assert.equal(table.lockedUntilTge, "", lang);
    }
  }
});

test("the mainnet app has no testnet text in any language, and says mined LONG is locked until the TGE", () => {
  const { LANGUAGES, en } = loadAs<Strings>("./i18n.ts", "production");
  assert.equal(en.lockedUntilTge, "Locked until the TGE");
  for (const [lang, table] of Object.entries(LANGUAGES)) {
    assert.equal(table.networkTag, "", lang);
    assert.equal(table.rewardValueNotice, "", lang);
    assert.ok(table.lockedUntilTge.includes("TGE"), lang);
    for (const [k, value] of Object.entries(table)) assert.doesNotMatch(value, TESTNET_TEXT, `${lang}.${k}`);
  }
});

test("the chain check reads the variant's network", () => {
  for (const v of NOT_TESTNET) {
    assert.deepEqual(loadAs<Chains>("./chains.ts", v).chainCheck, {
      l2RpcUrl: "https://rpc-testnet.longyu.network",
      l1RpcUrl: "https://bsc-testnet-rpc.publicnode.com",
      l1RpcFallbacks: [],
      outputOracle: "0x2dC53f20F511Bf079167Ef013d6107787E620fE3",
    });
  }
  assert.deepEqual(loadAs<Chains>("./chains.ts", "production").chainCheck, {
    l2RpcUrl: "https://rpc.longyu.network",
    l1RpcUrl: "https://bsc-rpc.publicnode.com",
    l1RpcFallbacks: ["https://bsc-dataseed.bnbchain.org", "https://bsc.drpc.org"],
    outputOracle: "0x77fF9CDD8B92869D428956695dE0e2d94a75aDC8",
  });
});

test("the wallet's chains are the variant's, and only the mainnet app has the bridge built in", () => {
  for (const v of NOT_TESTNET) {
    const { walletChains } = loadAs<Chains>("./chains.ts", v);
    assert.deepEqual([walletChains.bsc.chainId, walletChains.bsc.explorer], [97, "https://testnet.bscscan.com"]);
    assert.deepEqual([walletChains.longyu.chainId, walletChains.bridge], [668801, null]);
    assert.equal(walletChains.bridgePage, "https://testnet.longyu.network/bridge.html");
    assert.equal(walletChains.withdrawFee, null);
  }
  const { walletChains } = loadAs<Chains>("./chains.ts", "production");
  assert.deepEqual(walletChains, {
    bsc: { key: "bsc", chainId: 56, rpcUrl: "https://bsc-rpc.publicnode.com", fallbackRpcUrls: ["https://bsc-dataseed.bnbchain.org", "https://bsc.drpc.org"], explorer: "https://bscscan.com", l1Fee: false },
    longyu: { key: "longyu", chainId: 668800, rpcUrl: "https://rpc.longyu.network", explorer: "https://explorer.longyu.network", l1Fee: true },
    bridge: "0xA44A484bfDBfB97951A172fC798389Dd37599a5a",
    bridgePage: "https://bridge.longyu.network",
    // The bridge fee goes to the founders' Safe on LONGYU.
    withdrawFee: { to: "0x8C0a6E6827BA2bd65D35366ee734cD69f02bF463", amount: 10n ** 14n },
  });
  // The bridge the mainnet record lists.
  const record = readFileSync(path.join(app, "..", "..", "..", "chain", "mainnet", "README.md"), "utf8");
  const listed = (name: string, chain: string, address: string) =>
    record.split("\n").some((line) => line.startsWith(`| ${name}`) && line.includes(`| ${chain} | \`${address}\` |`));
  assert.ok(listed("L1StandardBridge", "BSC", walletChains.bridge!));
});

test("the testnet label and notice are drawn only when the build is not the mainnet app", () => {
  const source = (file: string) => readFileSync(path.join(app, file), "utf8");
  const uses = (text: string, key: string) => text.split("\n").filter((line) => line.includes(`t("${key}")`));
  const mine = uses(source("app/(tabs)/mine.tsx"), "networkTag");
  const signIn = uses(source("app/(onboarding)/sign-in.tsx"), "rewardValueNotice");
  assert.equal(mine.length, 1);
  assert.equal(signIn.length, 2);
  for (const line of [...mine, ...signIn]) assert.match(line, /\{MAINNET \? null : </, line.trim());
  assert.match(source("components/Rewards.tsx"), /if \(!MAINNET\) return null;\n[^]*t\("lockedUntilTge"\)/);
});

test("metro.config.js hands APP_VARIANT to the app's code, and refuses an unknown one", () => {
  const config = path.join(app, "..", "metro.config.js");
  const saved = { APP_VARIANT: process.env.APP_VARIANT, EXPO_PUBLIC_APP_VARIANT: process.env.EXPO_PUBLIC_APP_VARIANT };
  const run = (variant: string | undefined) => {
    if (variant === undefined) delete process.env.APP_VARIANT;
    else process.env.APP_VARIANT = variant;
    delete require.cache[require.resolve(config)];
    require(config);
    return process.env.EXPO_PUBLIC_APP_VARIANT;
  };
  try {
    assert.equal(run("production"), "production");
    assert.equal(run("testnet"), "testnet");
    assert.equal(run(undefined), "development");
    assert.throws(() => run("staging"), /APP_VARIANT must be one of/);
  } finally {
    delete require.cache[require.resolve(config)];
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
