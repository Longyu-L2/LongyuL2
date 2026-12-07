/** LONGYU's own tokens are marked official, and other tokens that pass for them carry a warning. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { siteOf } from "../src/app.ts";
import { ConfigSchema } from "../src/config.ts";
import type { TokenRow } from "../src/queries.ts";
import { passesForLongyu, readsAs, searchPage, standing, tokenPage, tokensPage } from "../src/web/pages.ts";

const LONG = "0xc6D2B2483EC93C15109FCe43d21Ac05919031655";
const site = (official = LONG) => siteOf(ConfigSchema.parse({ RPC_URL: "http://node.invalid", CHAIN_ID: "668800", OFFICIAL_TOKENS: official }));
const row = (address: string, name: string | null, symbol: string | null): TokenRow =>
  ({ address: address.toLowerCase(), kind: "erc20", name, symbol, decimals: 18, first_block: 1n, holders: 1n, transfers: 1n });
const FAKE = "0x00000000000000000000000000000000000071c0";
const page = (t: TokenRow) => String(tokenPage(site(), t, { supply: 0n, tab: "transfers", page: 1, transfers: [], holders: [] }));

test("names that pass for LONG or LONGYU, in any case, spacing or look-alike letters", () => {
  assert.equal(readsAs("L0ng Yu"), "LONGYU");
  assert.equal(readsAs("ＬＯＮＧ"), "LONG");
  assert.equal(readsAs("LОNG"), "LONG"); // Cyrillic О
  for (const [name, symbol] of [["Long", "X"], ["X", "long"], ["X", "$LONG"], ["Wrapped Long", "wLONG"], ["Longyu Coin", "LYC"], ["X", "L0NG"], ["long yu", "Z"], ["X", "tLONG"]] as [string, string][]) {
    assert.ok(passesForLongyu({ name, symbol }), `${name} / ${symbol}`);
  }
  for (const [name, symbol] of [["Longevity", "LGV"], ["Long Meme", "LMEME"], ["Belong", "BLG"], [null, null]] as [string | null, string | null][]) {
    assert.ok(!passesForLongyu({ name, symbol }), `${name} / ${symbol}`);
  }
});

test("look-alikes found in review read as LONG or LONGYU", () => {
  const names = ["Iongyu", "Iong", "LÖNG", "ŁONG", "lon9yu", "LON6", "LONGYV", "!ongyu", "xLONG", "LONGX", "sLONG", "LONG Token", "LONG Coin", "ꓡꓳꓠꓖ", "Ⲟ".replace("Ⲟ", "LⲞNG"), "ᏞᎾNᏀ".replace("Ꮎ", "O")];
  for (const n of names) assert.ok(passesForLongyu({ name: n, symbol: "X" }), n);
  // LONGYU Swap's own pool token is not an imitation; a stranger's "LONGYU" token still is.
  const s = site();
  assert.equal(standing(s, row(FAKE, "LONGYU Swap LP", "LONGYU-LP")), null);
  assert.equal(standing(s, row(FAKE, "LONGYU Swap", "LONG")), "imitation");
});

test("the official token is marked; an imitation gets a warning naming the real address; others get nothing", () => {
  assert.equal(standing(site(), row(LONG, "LONGYU", "LONG")), "official");
  assert.equal(standing(site(), row(FAKE, "LONGYU", "LONG")), "imitation");
  assert.equal(standing(site(), row(FAKE, "Tether", "USDT")), null);
  // Without OFFICIAL_TOKENS nothing is marked.
  assert.equal(standing(site(""), row(FAKE, "LONGYU", "LONG")), null);

  const real = page(row(LONG, "LONGYU", "LONG"));
  assert.ok(real.includes("Official LONGYU token"));
  assert.ok(!real.includes("Not LONGYU's token"));

  const fake = page(row(FAKE, "LONGYU", "LONG"));
  assert.ok(fake.includes("Not LONGYU&#39;s token") || fake.includes("Not LONGYU's token"));
  assert.ok(fake.includes(LONG.toLowerCase()));
  assert.ok(!fake.includes("Official LONGYU token"));

  assert.ok(!page(row(FAKE, "Tether", "USDT")).includes("LONGYU"));

  const list = String(tokensPage(site(), [row(LONG, "LONGYU", "LONG"), row(FAKE, "Long Yu", "LONG"), row("0x" + "1".repeat(40), "Tether", "USDT")], 1));
  assert.equal(list.split(">Official<").length - 1, 1);
  assert.equal(list.split(">Not official<").length - 1, 1);
  const found = String(searchPage("long", [row(LONG, "LONGYU", "LONG"), row(FAKE, "LONG", "LONG")], site()));
  assert.equal(found.split(">Official<").length - 1, 1);
  assert.equal(found.split(">Not official<").length - 1, 1);
});

test("OFFICIAL_TOKENS takes addresses only", () => {
  assert.throws(() => ConfigSchema.parse({ RPC_URL: "http://node.invalid", CHAIN_ID: "668800", OFFICIAL_TOKENS: "LONG" }));
  assert.deepEqual(site(` ${LONG} , `).official, [LONG.toLowerCase()]);
});

test("address pages: LONG's is marked before it is a listed token; an imitation's warns", async () => {
  const { addressPage } = await import("../src/web/pages.ts");
  const base = { balance: 0n, isContract: true, txCount: 0n, creation: null, tab: "txs" as const, page: 1, txs: [], transfers: [], holdings: [] };
  const real = String(addressPage(site(), LONG.toLowerCase(), { ...base, token: null }));
  assert.ok(real.includes("Official LONGYU token"));
  const fake = String(addressPage(site(), FAKE, { ...base, token: row(FAKE, "LONG", "LONG") }));
  assert.ok(fake.includes("did not create it"));
  assert.ok(!fake.includes("Official LONGYU token"));
  assert.ok(!String(addressPage(site(), FAKE, { ...base, token: row(FAKE, "Tether", "USDT") })).includes("did not create it"));
});

test("OFFICIAL_NOTE shows on the official token's pages and ends every imitation warning", async () => {
  const { addressPage } = await import("../src/web/pages.ts");
  const NOTE = "Official LONG is in its mining phase and not tradable yet.";
  const noted = siteOf(ConfigSchema.parse({ RPC_URL: "http://node.invalid", CHAIN_ID: "668800", OFFICIAL_TOKENS: LONG, OFFICIAL_NOTE: NOTE }));
  const tp = (t: TokenRow) => String(tokenPage(noted, t, { supply: 0n, tab: "transfers", page: 1, transfers: [], holders: [] }));
  const base = { balance: 0n, isContract: true, txCount: 0n, creation: null, tab: "txs" as const, page: 1, txs: [], transfers: [], holdings: [] };
  assert.ok(tp(row(LONG, "LONGYU", "LONG")).includes(NOTE));
  assert.ok(tp(row(FAKE, "LONG", "LONG")).includes(NOTE));
  assert.ok(!tp(row(FAKE, "Tether", "USDT")).includes(NOTE));
  assert.ok(String(addressPage(noted, LONG.toLowerCase(), { ...base, token: null })).includes(NOTE));
  assert.ok(String(addressPage(noted, FAKE, { ...base, token: row(FAKE, "LONG", "LONG") })).includes(NOTE));
  assert.ok(!page(row(LONG, "LONGYU", "LONG")).includes(NOTE));

  // Another of LONGYU's own tokens (the Genesis collection) is marked official, gets no warning, and
  // does not carry LONG's note; imitation warnings still name LONG.
  const GENESIS = "0xeAfd490DA1a0e7970f9869D3ae3df4CA63CA1e9F";
  const both = siteOf(ConfigSchema.parse({ RPC_URL: "http://node.invalid", CHAIN_ID: "668800", OFFICIAL_TOKENS: `${LONG},${GENESIS}`, OFFICIAL_NOTE: NOTE }));
  const genesisPage = String(tokenPage(both, { ...row(GENESIS, "LONGYU Genesis", "GENESIS"), kind: "erc721" }, { supply: 1n, tab: "transfers", page: 1, transfers: [], holders: [] }));
  assert.ok(genesisPage.includes("Official LONGYU Genesis NFT"));
  assert.ok(!genesisPage.includes("Official LONGYU token"));
  assert.ok(String(tokenPage(both, row(LONG, "LONGYU", "LONG"), { supply: 0n, tab: "transfers", page: 1, transfers: [], holders: [] })).includes("Official LONGYU token"));
  assert.ok(!genesisPage.includes("did not create it"));
  assert.ok(!genesisPage.includes(NOTE));
  assert.ok(!String(addressPage(both, GENESIS.toLowerCase(), { ...base, token: null })).includes(NOTE));
  assert.ok(String(tokenPage(both, row(LONG, "LONGYU", "LONG"), { supply: 0n, tab: "transfers", page: 1, transfers: [], holders: [] })).includes(NOTE));
  const fakePage = String(tokenPage(both, row(FAKE, "LONG", "LONG"), { supply: 0n, tab: "transfers", page: 1, transfers: [], holders: [] }));
  assert.ok(fakePage.includes(`The only official LONG is <a class="mono break" href="/token/${LONG.toLowerCase()}`) || fakePage.includes(LONG.toLowerCase()));
  assert.ok(!fakePage.includes(GENESIS.toLowerCase()));
});

test("a token made with LONGYU Launch says so; others and imitations do not", () => {
  const tp = (t: TokenRow, launched: boolean) => String(tokenPage(site(), t, { supply: 0n, launched, tab: "transfers", page: 1, transfers: [], holders: [] }));
  assert.ok(tp(row(FAKE, "Pearl", "PEARL"), true).includes("Made with LONGYU Launch"));
  assert.ok(!tp(row(FAKE, "Pearl", "PEARL"), false).includes("Made with LONGYU Launch"));
  assert.ok(!tp(row(FAKE, "LONG", "LONG"), true).includes("Made with LONGYU Launch"));
});

test("LONGYU's own working tokens carry a plain tick: WBNB, and pools the swap's factory made, never a name alone", async () => {
  const { madeByFactory, decodeAddressResult } = await import("../src/tokens.ts");
  const WBNB = "0x4200000000000000000000000000000000000006";
  const POOL = "0x57ae40c1e343442b9cffc1bc992c5eb5d27b2bfd";
  const FAKE_POOL = "0x9999999999999999999999999999999999999999";
  const FACTORY = "0xbcb5dfd7f8fbcb63ef4438e62f3b8456f08ee693";
  const T0 = "0x1111111111111111111111111111111111111111";
  const s = site();
  const list = (rows: TokenRow[]) => String(tokensPage(s, rows, 1));
  // WBNB from the start: the tick, without the official words.
  const wbnb = list([row(WBNB, "Wrapped BNB", "WBNB")]);
  assert.match(wbnb, /class="verified" title="Verified: part of LONGYU"/);
  assert.doesNotMatch(wbnb, /verified official/);
  // A token named like a pool gets nothing until the factory says it made it.
  assert.doesNotMatch(list([row(FAKE_POOL, "LONGYU Swap LP", "LONGYU-LP")]), /class="verified"/);

  const word = (a: string) => `0x${a.slice(2).padStart(64, "0")}`;
  const rpc = (pairs: Record<string, string>) => ({
    batchSettled: async (calls: { params: unknown[] }[]) => calls.map((c) => {
      const { to, data } = c.params[0] as { to: string; data: string };
      if (data === "0x0dfe1681") return { ok: true as const, value: word(T0) };
      if (data === "0xd21220a7") return { ok: true as const, value: word(WBNB) };
      if (to === FACTORY && data.startsWith("0xe6a43905")) return { ok: true as const, value: word(pairs[`${T0}${WBNB}`] ?? "0x0000000000000000000000000000000000000000") };
      return { ok: false as const, error: new Error("no") };
    }),
  });
  const fake = rpc({ [`${T0}${WBNB}`]: POOL }) as never;
  assert.equal(await madeByFactory(fake, FACTORY, POOL), true);
  assert.equal(await madeByFactory(fake, FACTORY, FAKE_POOL), false);
  assert.equal(decodeAddressResult(`0x${"ff".repeat(32)}`), null);
  s.verified?.add(POOL);
  const page = String(tokenPage(s, row(POOL, "LONGYU Swap LP", "LONGYU-LP"), { supply: 1n, tab: "transfers", page: 1, transfers: [], holders: [] }));
  assert.match(page, /class="verified" title="Verified: part of LONGYU"/);
  assert.doesNotMatch(page, /Official LONGYU/);
});

test("an earlier LONGYU token replaced one for one is marked replaced, never as an imitation", () => {
  const NEW = "0x227d09Ed52A9aaB1c58CeA205E31DFc7d7cb7D13";
  const s = siteOf(ConfigSchema.parse({ RPC_URL: "http://node.invalid", CHAIN_ID: "668800", OFFICIAL_TOKENS: NEW, REPLACED_TOKENS: LONG }));
  assert.equal(standing(s, row(LONG, "LONGYU", "LONG")), "replaced");
  assert.equal(standing(s, row(NEW, "LONGYU", "LONG")), "official");
  assert.equal(standing(s, row(FAKE, "LONGYU", "LONG")), "imitation");
  const html = String(tokenPage(s, row(LONG, "LONGYU", "LONG"), { supply: 0n, tab: "transfers", page: 1, transfers: [], holders: [] }));
  assert.match(html, /Replaced\.<\/strong> This is LONGYU's earlier LONG/);
  assert.match(html, new RegExp(NEW.toLowerCase()));
  assert.doesNotMatch(html, /did not create it/);
});
