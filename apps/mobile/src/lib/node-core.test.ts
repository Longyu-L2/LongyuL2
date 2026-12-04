import { test } from "node:test";
import assert from "node:assert/strict";
import { en, LANGUAGES } from "./i18n.ts";
import {
  agoText,
  blockedKey,
  buyGas,
  checkPass,
  clampQuantity,
  countdownParts,
  feeGas,
  hostingName,
  idsText,
  licencesShown,
  maxBuyGas,
  maxWeiFor,
  MAX_DISCOUNT_BPS,
  MAX_PER_PASS,
  NODE_DAILY_REWARD,
  nextSeason,
  nodeLinks,
  nodesKey,
  nodeStep,
  nodeSummary,
  nodeTotals,
  offerKey,
  openSeason,
  operatorFull,
  operatorsShown,
  percentText,
  priceAfter,
  runByText,
  runGroups,
  percentOff,
  seasonKey,
  seasonNo,
  seasonLeft,
  serverState,
  shownServers,
  soldShare,
  usdtText,
  type NodeLicence,
  type NodeServer,
  type NodesAccount,
} from "./node-core.ts";

const E18 = 10n ** 18n;
const WALLET = "0x8C0a6E6827BA2bd65D35366ee734cD69f02bF463";
const SALE = "0x5a1e000000000000000000000000000000000de5";
const SERVER = "0x7f3c1b2a9d4e5f60718293a4b5c6d7e8f9012345";
const OPERATOR = "0x1111111111111111111111111111111111111111";
const NOW = 1_800_000_000;
const SIG = `0x${"ab".repeat(65)}`;

const season = (over: Partial<NodesAccount["seasons"][number]> = {}) => ({ id: 1, start: NOW - 86_400, end: NOW + 86_400 * 10, cap: 1000, sold: 312, priceUsd: (15n * E18).toString(), open: true, ...over });
const node = (tokenId: number, over: Partial<NodeLicence> = {}): NodeLicence => ({
  tokenId, season: 1, kind: "paid", txHash: `0x${"c3".repeat(32)}`, mirrorTxHash: null, runBy: null, uptimeToday: 0.5,
  rewards: { today: (100n * E18).toString(), total: (1000n * E18).toString() }, ...over,
});
const account = (over: Partial<NodesAccount> = {}): NodesAccount => ({
  enabled: true,
  sale: { address: SALE, licence: "0x10de000000000000000000000000000000000001", chainId: 56, usdt: "0x55d398326f99059fF775485246999027B3197955" },
  seasons: [season()],
  free: { cap: 200, claimed: 120 },
  online: 300,
  vault: null,
  ops: null,
  offer: { kind: "full", discountBps: 0 },
  blocked: null,
  canBuy: 10,
  wallet: WALLET,
  licences: [],
  nodes: [],
  boostTodayBps: 0,
  ...over,
});
const server = (over: Partial<NodeServer> = {}): NodeServer => ({ address: SERVER, status: "active", version: "0.1.0", firstSeen: NOW - 86_400, lastSeen: NOW - 60, lastProofAt: NOW - 60, uptimeToday: 0.95, ...over });
const answer = (over: Record<string, unknown> = {}, pass: Record<string, unknown> = {}) => ({
  pass: { wallet: WALLET, kind: 0, discountBps: 0, quantity: 3, nonce: "42", deadline: NOW + 600, ...pass },
  signature: SIG,
  sale: SALE,
  chainId: 56,
  seasonId: 1,
  price: { usdt: (45n * E18).toString(), bnbWei: "72580645161290322" },
  ...over,
});
const want = { wallet: WALLET, sale: SALE, chainId: 56, kind: "buy" as const, quantity: 3, now: NOW };

test("a pass is used only when every part of it is what this build expects, its quantity too", () => {
  const ok = checkPass(answer(), want);
  assert.deepEqual(ok?.pass, { wallet: WALLET, kind: 0, discountBps: 0, quantity: 3, nonce: "42", deadline: NOW + 600 });
  // Addresses compare without their checksum's case; a nonce may come as a whole number or a uint256 string.
  assert.ok(checkPass(answer({ sale: SALE.toUpperCase().replace("0X", "0x") }, { wallet: WALLET.toLowerCase() }), want));
  assert.equal(checkPass(answer({}, { nonce: 7 }), want)?.pass.nonce, "7");
  assert.equal(checkPass(answer({}, { nonce: "1".repeat(77) }), want)?.pass.nonce, "1".repeat(77));
  assert.ok(checkPass(answer({}, { discountBps: MAX_DISCOUNT_BPS, quantity: 1 }), { ...want, quantity: 1 }));
  const refused: [string, unknown][] = [
    ["another wallet", answer({}, { wallet: "0x000000000000000000000000000000000000bEEF" })],
    ["another sale", answer({ sale: "0x000000000000000000000000000000000000dEaD" })],
    ["another chain", answer({ chainId: 97 })],
    ["a free pass for a buy", answer({}, { kind: 1 })],
    ["another quantity than asked", answer({}, { quantity: 2 })],
    ["no quantity", answer({}, { quantity: undefined })],
    ["more than a pass may buy", answer({}, { quantity: MAX_PER_PASS + 1 })],
    ["a discount on several Nodes", answer({}, { discountBps: 3000 })],
    ["more off than the sale allows", answer({}, { discountBps: MAX_DISCOUNT_BPS + 1, quantity: 1 })],
    ["no nonce", answer({}, { nonce: undefined })],
    ["a nonce that is not a number", answer({}, { nonce: "0x2a" })],
    ["a negative nonce", answer({}, { nonce: -1 })],
    ["out of time", answer({}, { deadline: NOW + 30 })],
    ["no signature", answer({ signature: "0x" })],
    ["no season", answer({ seasonId: null })],
    ["season 0 is not on sale", answer({ seasonId: 0 })],
    ["nothing", null],
    ["no pass", { ...answer(), pass: undefined }],
  ];
  for (const [why, a] of refused) assert.equal(checkPass(a, why === "more off than the sale allows" ? { ...want, quantity: 1 } : want), null, why);
  // A free claim is one Node, kind 1, with no discount and no season.
  const free = { ...want, kind: "free" as const, quantity: 1 };
  assert.equal(checkPass(answer({ seasonId: null, price: null }, { kind: 1, quantity: 1 }), free)?.seasonId, null);
  assert.equal(checkPass(answer({ seasonId: null }, { kind: 1, quantity: 2 }), free), null);
  assert.equal(checkPass(answer({ seasonId: null }, { kind: 1, quantity: 1, discountBps: 3000 }), free), null);
});

test("what the account can do: claim, buy several at its price, or why not, whether it holds Nodes or not", () => {
  assert.deepEqual(nodeStep(account({ enabled: false })), { kind: "off" });
  assert.deepEqual(nodeStep(account({ blocked: "not_checked", offer: null })), { kind: "blocked", key: "nodeBlockedNotChecked" });
  assert.deepEqual(nodeStep(account({ blocked: "wallet_full", licences: [node(1)] })), { kind: "blocked", key: "nodeWalletFull" });
  assert.deepEqual(nodeStep(account({ offer: null })), { kind: "blocked", key: "nodeNotEligible" });
  assert.deepEqual(nodeStep(account({ offer: { kind: "free", discountBps: 0 } })), { kind: "claim" });
  assert.deepEqual(nodeStep(account({ offer: { kind: "free", discountBps: 0 }, free: { cap: 200, claimed: 200 } })), { kind: "wait", key: "nodeFreeGone", season: null });
  const full = nodeStep(account({ licences: [node(1), node(2)], canBuy: 8 }));
  assert.ok(full.kind === "buy");
  assert.deepEqual([full.price, full.max], [15n * E18, 8], "an account that holds Nodes may buy more");
  const off = nodeStep(account({ offer: { kind: "discount", discountBps: 3000 } }));
  assert.ok(off.kind === "buy");
  assert.deepEqual([off.price, off.max], [105n * 10n ** 17n, 1], "the discount is for one Node");
  assert.equal(usdtText(off.price), "10.5 USDT");
  // An API that offers more than the sale allows is held to the sale's cap; what is left of the season caps a buy too.
  const greedy = nodeStep(account({ offer: { kind: "discount", discountBps: 9000 } }));
  assert.equal(greedy.kind === "buy" && greedy.discountBps, MAX_DISCOUNT_BPS);
  const late = nodeStep(account({ seasons: [season({ sold: 997 })] }));
  assert.equal(late.kind === "buy" && late.max, 3);
  assert.deepEqual(nodeStep(account({ canBuy: 0 })), { kind: "blocked", key: "nodeWalletFull" });
  assert.equal((nodeStep(account({ canBuy: 250 })) as { max: number }).max, MAX_PER_PASS);
  assert.deepEqual(nodeStep(account({ seasons: [season({ open: false })] })), { kind: "wait", key: "nodeNoSeason", season: null });
  const soldOut = nodeStep(account({ seasons: [season({ sold: 1000 })] }));
  assert.equal(soldOut.kind === "wait" && soldOut.key, "nodeSoldOut");
  assert.equal(offerKey({ kind: "discount", discountBps: 3000 }), "nodeOfferDiscount");
  assert.equal(offerKey(null), null);
  assert.deepEqual([clampQuantity(0, 5), clampQuantity(7, 5), clampQuantity(3, 5), clampQuantity(Number.NaN, 5), clampQuantity(2, 0)], [1, 5, 3, 1, 1]);
});

test("why an account cannot buy is said in the app's words, and an unknown reason is the general one", () => {
  assert.equal(blockedKey("wallet_full"), "nodeWalletFull");
  assert.equal(blockedKey("sale_off"), "nodeSaleOff");
  assert.equal(blockedKey("banned"), "nodeBlockedBanned");
  assert.equal(blockedKey("restricted"), "nodeBlockedRestricted");
  for (const other of ["constructor", "toString", "has_licence", "nope", null]) assert.equal(blockedKey(other), "nodeNotEligible", String(other));
});

test("seasons: the open one, the next one, what is left, the share sold, and season 0 by its number", () => {
  const seasons = [season({ id: 2, open: false, start: NOW + 5000 }), season({ id: 1 }), season({ id: 3, open: false, start: NOW + 9000 })];
  assert.equal(openSeason(seasons)?.id, 1);
  assert.equal(openSeason([season({ open: false })]), null);
  assert.equal(nextSeason(seasons, NOW)?.id, 2);
  assert.equal(seasonLeft(season()), 688);
  assert.equal(seasonLeft(season({ sold: 1200 })), 0);
  assert.equal(soldShare(season({ sold: 250 })), 0.25);
  assert.equal(soldShare({ cap: 0, sold: 3 }), 0);
  assert.equal(seasonKey(0), "nodeSeasonN");
  assert.equal(seasonKey(2), "nodeSeasonN");
});

test("prices: a discount is cut from the season price, BNB goes with at most 1% on top, and gas grows with the quantity", () => {
  assert.equal(priceAfter("15000000000000000000", 0), 15n * E18);
  assert.equal(priceAfter(35n * E18, 3000), 245n * 10n ** 17n);
  assert.equal(priceAfter("not a number", 3000), 0n);
  assert.equal(maxWeiFor(100n), 101n);
  assert.equal(maxWeiFor(101n), 103n, "the 1% is rounded up");
  assert.equal(maxWeiFor(0n), 0n);
  assert.ok(buyGas(3) > buyGas(1) && maxBuyGas(3) > maxBuyGas(1) && maxBuyGas(1) > buyGas(1));
  assert.equal(feeGas("usdt", 2) > feeGas("bnb", 2), true, "a USDT buy may need its approval too");
});

test("the account's Nodes: totals, newest first, grouped by how they run, and their links", () => {
  const nodes = [node(318, { runBy: { mode: "own", server: SERVER, operatorName: null }, uptimeToday: 1 }), node(501, { runBy: { mode: "operator", server: OPERATOR, operatorName: "Harbour Lights" }, uptimeToday: 0.5 }), node(412, { runBy: { mode: "own", server: SERVER.toUpperCase().replace("0X", "0x"), operatorName: null }, uptimeToday: 0 })];
  assert.deepEqual(nodeTotals(nodes), { count: 3, today: 300n * E18, total: 3000n * E18, uptime: 0.5 });
  assert.deepEqual(nodeTotals([]), { count: 0, today: 0n, total: 0n, uptime: 0 });
  assert.deepEqual(nodeTotals([node(1, { rewards: { today: "x", total: "-1" } })]).today, 0n);
  assert.deepEqual(licencesShown(nodes).map((n) => n.tokenId), [501, 412, 318]);
  assert.deepEqual(runGroups([...nodes, node(620)]).map((g) => [g.key, g.vars?.name ?? null, g.ids]), [
    ["nodeRunsOwn", null, [318, 412]],
    ["nodeRunsOperator", "Harbour Lights", [501]],
    ["nodeRunsNone", null, [620]],
  ]);
  assert.equal(idsText([318], "and"), "#318");
  assert.equal(idsText([318, 412, 501], "and"), "#318, #412 and #501");
  assert.equal(nodesKey(1), "nodeCountOne");
  assert.equal(nodesKey(3), "nodeCount");

  const explorers = { bsc: "https://bscscan.com", longyu: "https://explorer.longyu.network" };
  const licence = { licence: "0x10de000000000000000000000000000000000001" };
  assert.deepEqual(nodeLinks(node(318), licence, explorers), { bsc: "https://bscscan.com/nft/0x10de000000000000000000000000000000000001/318", longyu: null });
  // Mirrored: LONGYU Scan's page of the mirror collection when the API names it, else the mirror's transaction.
  const mirrored = node(318, { mirrorTxHash: `0x${"e4".repeat(32)}` });
  assert.equal(nodeLinks(mirrored, { ...licence, mirror: "0x10de000000000000000000000000000000000002" }, explorers).longyu, "https://explorer.longyu.network/token/0x10de000000000000000000000000000000000002");
  assert.equal(nodeLinks(mirrored, licence, explorers).longyu, `https://explorer.longyu.network/tx/0x${"e4".repeat(32)}`);
  assert.deepEqual(nodeLinks(mirrored, null, explorers).bsc, `https://bscscan.com/tx/0x${"c3".repeat(32)}`);
  assert.deepEqual(nodeLinks(node(1, { txHash: "nope", mirrorTxHash: "0x12" }), { licence: "javascript:alert(1)", mirror: "javascript:" }, explorers), { bsc: null, longyu: null });
});

test("a server: online while its last proof is at most 15 minutes old, uptime never rounded up", () => {
  assert.equal(serverState(server(), NOW), "online");
  assert.equal(serverState(server({ lastProofAt: NOW - 15 * 60 }), NOW), "online");
  assert.equal(serverState(server({ lastProofAt: NOW - 15 * 60 - 1, lastSeen: NOW - 15 * 60 - 1 }), NOW), "offline");
  assert.equal(serverState(server({ lastProofAt: null }), NOW), "syncing", "recently seen without a proof is syncing");
  assert.equal(serverState(server({ lastProofAt: NOW - 15 * 60 - 1, lastSeen: NOW }), NOW), "online", "stale proof but recently seen is online");
  assert.equal(serverState(server({ lastProofAt: null, lastSeen: null }), NOW), "offline");
  assert.equal(serverState(server({ lastProofAt: null, lastSeen: NOW - 15 * 60 - 1 }), NOW), "offline");
  assert.equal(serverState(server({ status: "pending" }), NOW), "pending");
  assert.equal(percentText(0.899), "89%");
  assert.equal(percentText(0.9), "90%");
  assert.equal(percentText(0.29), "29%");
  assert.equal(percentText(1.4), "100%");
  assert.equal(percentText(Number.NaN), "0%");
  assert.equal(agoText(NOW, NOW - 30), null);
  assert.equal(agoText(NOW, NOW - 300), "5m");
  assert.equal(agoText(NOW, NOW - 7800), "2h 10m");
  assert.equal(agoText(NOW, NOW - 3 * 86_400 - 5), "3d");
  const shown = shownServers([server({ address: "a", status: "pending", lastSeen: NOW - 10 }), server({ address: "b", status: "revoked" }), server({ address: "c" }), server({ address: "d", status: "pending", lastSeen: NOW - 5 })]);
  assert.deepEqual(shown.map((n) => n.address), ["c", "d", "a"]);
});

test("the Mine tab's line about the account's Nodes", () => {
  const own = { mode: "own" as const, server: SERVER, operatorName: null };
  assert.deepEqual(nodeSummary(account({ licences: [node(9, { runBy: own })], nodes: [server({ uptimeToday: 0.5 })] }), NOW), { key: "nodeCardOnline", vars: { pct: "50%" } });
  assert.deepEqual(nodeSummary(account({ licences: [node(9, { runBy: own })], nodes: [server({ lastProofAt: NOW - 3600, lastSeen: NOW - 3600 })] }), NOW), { key: "nodeCardOffline" });
  assert.deepEqual(nodeSummary(account({ licences: [node(9)], nodes: [server({ status: "pending" })] }), NOW), { key: "nodeCardPending" });
  assert.deepEqual(nodeSummary(account({ licences: [node(9)] }), NOW), { key: "nodeCardSetUp", vars: { n: "9" } });
  assert.deepEqual(nodeSummary(account({ licences: [node(9, { runBy: { mode: "operator", server: OPERATOR, operatorName: "Harbour Lights" } })] }), NOW), { key: "nodeCardOperator", vars: { name: "Harbour Lights" } });
  assert.deepEqual(nodeSummary(account({ licences: [node(1, { uptimeToday: 1 }), node(2, { uptimeToday: 0.5 })] }), NOW), { key: "nodeCardMany", vars: { n: "2", pct: "75%" } });
  assert.deepEqual(nodeSummary(account({ offer: { kind: "free", discountBps: 0 } }), NOW), { key: "nodeCardFree" });
  assert.deepEqual(nodeSummary(account(), NOW), { key: "nodeCardSeason", vars: { n: "1", price: "15 USDT", left: "688" } });
  assert.deepEqual(nodeSummary(account({ offer: null }), NOW), { key: "nodeCardIntro" });
});

test("community operators: how a Node runs, who has room, and a public name as the API takes it", () => {
  assert.deepEqual(runByText(null), { key: "nodeRunsNone" });
  assert.deepEqual(runByText({ mode: "own", server: SERVER, operatorName: null }), { key: "nodeRunsOwn" });
  assert.deepEqual(runByText({ mode: "operator", server: OPERATOR, operatorName: " Harbour Lights " }), { key: "nodeRunsOperator", vars: { name: "Harbour Lights" } });
  assert.deepEqual(runByText({ mode: "operator", server: OPERATOR, operatorName: null }), { key: "nodeRunsOperator", vars: { name: "0x1111…1111" } });
  assert.equal(operatorFull({ hosted: 100, capacity: 100 }), true);
  assert.equal(operatorFull({ hosted: 3, capacity: 0 }), true);
  assert.equal(operatorFull({ hosted: 99, capacity: 100 }), false);
  const op = (name: string, hosted: number, uptime7d: number, since = 0) => ({ server: name, name, hosted, capacity: 100, uptime7d, version: null, since });
  assert.deepEqual(operatorsShown([op("full", 100, 1), op("ok", 5, 0.95), op("best", 50, 0.99), op("older", 5, 0.95, -1)]).map((o) => o.server), ["best", "older", "ok", "full"]);
  assert.equal(hostingName("  Harbour   Lights "), "Harbour Lights");
  assert.equal(hostingName("nodes.by_mei-2"), "nodes.by_mei-2");
  for (const bad of ["ab", "x".repeat(33), "bell\u0007", "<script>", "", "节点运营者", "name!", "a/b"]) assert.equal(hostingName(bad), null, bad);
});

test("the Node's words: one name for it, the reward only ever as up to 500 a day, and nothing about who is given Nodes", () => {
  assert.equal(NODE_DAILY_REWARD, 500);
  const keys = ["nodeSeasonN", "nodeSaleOff", "nodeBlockedBanned", "nodeBlockedRestricted", "nodeBlockedNotChecked", "nodeWalletFull", "nodeNotEligible", "nodeFreeGone", "nodeNoSeason", "nodeSoldOut", "nodeOfferFree", "nodeOfferDiscount", "nodeOfferFull", "nodeCardOnline", "nodeCardOffline", "nodeCardPending", "nodeCardSetUp", "nodeCardFree", "nodeCardSeason", "nodeCardIntro", "nodeCardMany", "nodeCardOperator", "nodeCount", "nodeCountOne", "nodeRunsNone", "nodeRunsOwn", "nodeRunsOperator"];
  for (const k of keys) assert.ok(Object.prototype.hasOwnProperty.call(en, k), k);
  assert.match(en.nodeRule, /mining counts double.*Node.*online/i);
  for (const [lang, table] of Object.entries(LANGUAGES)) {
    for (const [k, v] of Object.entries(table)) {
      if (!k.startsWith("node")) continue;
      // Never an NFT or a licence, never the old fixed amount, and never why someone was given a Node.
      assert.doesNotMatch(v, /\bNFT\b|licen[cs]e|opBNB|\b200 LONG|loyal|忠诚|忠誠|忠实|忠實/i, `${lang}.${k}`);
    }
  }
});

test("countdownParts: days, hours, minutes and seconds left, never below zero", () => {
  const end = 1_000_000;
  assert.deepEqual(countdownParts(end, (end - (5 * 86_400 + 20 * 3600 + 14 * 60 + 3)) * 1000), { d: 5, h: 20, m: 14, s: 3 });
  assert.deepEqual(countdownParts(end, (end - 59.4) * 1000), { d: 0, h: 0, m: 0, s: 59 });
  assert.deepEqual(countdownParts(end, (end + 10) * 1000), { d: 0, h: 0, m: 0, s: 0 });
  assert.deepEqual(countdownParts(Number.NaN, 0), { d: 0, h: 0, m: 0, s: 0 });
});

test("a lowered season price: its percent off and the number it is shown with", () => {
  const E18n = 10n ** 18n;
  assert.equal(percentOff({ priceUsd: (1275n * E18n / 100n).toString(), fullPriceUsd: (15n * E18n).toString() }), 15);
  assert.equal(percentOff({ priceUsd: (15n * E18n).toString(), fullPriceUsd: null }), 0);
  assert.equal(percentOff({ priceUsd: (15n * E18n).toString(), fullPriceUsd: (12n * E18n).toString() }), 0);
  assert.equal(seasonNo({ id: 2, n: 1 }), 1);
  assert.equal(seasonNo({ id: 3 }), 3);
});
