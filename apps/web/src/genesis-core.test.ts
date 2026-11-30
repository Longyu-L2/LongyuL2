import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { encodeEventTopics, getAddress, zeroAddress, type Address, type Hex, type Log } from "viem";
import { longyuGenesisAbi } from "@longyu/abis";
import { CANCELLED } from "./bridge-core.ts";
import {
  DAY,
  LOW_BALANCE,
  MIN_BALANCE,
  PASS_MESSAGES,
  PASS_OTHER_CONTRACT,
  PASS_OTHER_WALLET,
  PASS_UNREADABLE,
  dayText,
  formatCount,
  genesisLinks,
  ledeText,
  mintErrorMessage,
  mintedText,
  mintedToken,
  nextDay,
  isUnauthorized,
  checkSignedMint,
  sendUnsupported,
  WALLET_CANNOT_SEND,
  sendGas,
  sendGasPrice,
  walletFailed,
  walletNodeHelp,
  parseGenesisConfig,
  passErrorMessage,
  passFrom,
  passUsable,
  phaseAt,
  refusedOnChain,
  statusFrom,
  stepFor,
  timeLeft,
  todayFull,
  todayText,
  whenText,
  windowText,
  type GenesisStatus,
} from "./genesis-core.ts";

const CONTRACT: Address = "0x6666666666666666666666666666666666666666";
const WALLET: Address = getAddress("0x00000000000000000000000000000000000a11ce");
const RPC = "https://rpc.longyu.example";
const API = "https://api.longyu.example";
const raw = { contract: CONTRACT, rpcUrl: RPC, explorerUrl: "https://scan.longyu.example/", apiUrl: `${API}/` };
const contractSource = readFileSync(new URL("../../../contracts/src/LongyuGenesis.sol", import.meta.url), "utf8");
const apiSource = readFileSync(new URL("../../api/src/modules/genesis.ts", import.meta.url), "utf8");

// 2026-12-04 10:00:00 UTC, a Friday.
const AT = BigInt(Date.UTC(2026, 11, 4, 10, 0, 0) / 1000);
const status = (change: Partial<GenesisStatus> = {}): GenesisStatus => ({ minted: 12_345n, max: 100_000n, start: AT, end: AT + 7n * DAY, cap: 20_000n, mintedToday: 345n, ...change });

test("settings: a complete set is accepted, and nothing is guessed", () => {
  assert.deepEqual(parseGenesisConfig(raw), { ok: true, config: { contract: CONTRACT, rpcUrl: RPC, explorerUrl: "https://scan.longyu.example", apiUrl: API, humanCheck: true } });
  // The human check is on unless the build says it is off (HUMAN_CHECK_OFF=true, as on the API).
  const noCheck = parseGenesisConfig({ ...raw, humanCheck: false });
  assert.ok(noCheck.ok && noCheck.config.humanCheck === false);
  const plain = parseGenesisConfig({ ...raw, contract: ` ${CONTRACT} `, explorerUrl: "" });
  assert.deepEqual(plain, { ok: true, config: { contract: CONTRACT, rpcUrl: RPC, explorerUrl: null, apiUrl: API, humanCheck: true } });
  const local = parseGenesisConfig({ ...raw, apiUrl: "http://localhost:8080", rpcUrl: "http://localhost:8545" });
  assert.ok(local.ok && local.config.apiUrl === "http://localhost:8080");
  const refused = (change: Record<string, unknown>) => {
    const parsed = parseGenesisConfig({ ...raw, ...change });
    assert.ok(!parsed.ok);
    return parsed.problems;
  };
  assert.deepEqual(refused({ contract: "" }), ["GENESIS_ADDRESS is missing"]);
  assert.deepEqual(refused({ contract: "0x1234" }), ["GENESIS_ADDRESS is not a valid address"]);
  assert.deepEqual(refused({ contract: zeroAddress }), ["GENESIS_ADDRESS is not a valid address"]);
  // A wrongly checksummed address is not taken for another.
  assert.deepEqual(refused({ contract: "0x0F6f17ABD46463F2B431104e1895bBE6AA91d7bf" }), ["GENESIS_ADDRESS is not a valid address"]);
  assert.deepEqual(refused({ rpcUrl: "" }), ["L2_RPC_URL is missing"]);
  assert.deepEqual(refused({ rpcUrl: "http://rpc.longyu.example" }), ["L2_RPC_URL is not an https URL"]);
  assert.deepEqual(refused({ apiUrl: undefined }), ["API_URL is missing"]);
  assert.deepEqual(refused({ apiUrl: "http://api.longyu.example" }), ["API_URL is not an https URL"]);
  assert.deepEqual(refused({ apiUrl: "https://user:pw@api.longyu.example" }), ["API_URL is not an https URL"]);
  assert.deepEqual(refused({ explorerUrl: "javascript:alert(1)" }), ["EXPLORER_URL is not an https URL"]);
  assert.deepEqual(parseGenesisConfig(null), { ok: false, problems: ["GENESIS_ADDRESS is missing", "L2_RPC_URL is missing", "API_URL is missing"] });
});

test("window: soon, open, closed and sold out, as the contract decides them", () => {
  assert.equal(phaseAt(status(), AT - 1n), "soon");
  assert.equal(phaseAt(status(), AT), "open");
  assert.equal(phaseAt(status(), AT + 7n * DAY - 1n), "open");
  // The contract: open while block.timestamp < mintEnd.
  assert.equal(phaseAt(status(), AT + 7n * DAY), "closed");
  assert.equal(phaseAt(status({ minted: 100_000n }), AT + 1n), "soldout");
  assert.equal(phaseAt(status({ minted: 100_000n }), AT + 8n * DAY), "soldout");
  assert.match(contractSource, /block\.timestamp < mintStart \|\| block\.timestamp >= mintEnd\) revert MintNotOpen\(\)/);
  assert.match(contractSource, /function status\(\)[\s\S]*?returns \(uint256 minted, uint256 max, uint256 start, uint256 end, uint256 cap, uint256 mintedToday\)/);
  assert.deepEqual(statusFrom([1n, 2n, 3n, 4n, 5n, 6n]), { minted: 1n, max: 2n, start: 3n, end: 4n, cap: 5n, mintedToday: 6n });
});

test("window: today's cap holds only for the UTC day it was read on", () => {
  const full = status({ cap: 345n });
  assert.equal(todayFull(full, AT, AT + 60n), true);
  assert.equal(todayFull(status(), AT, AT + 60n), false);
  // Read at 23:59:59 UTC; at 00:00 the next day starts with a new count.
  const late = nextDay(AT) - 1n;
  assert.equal(todayFull(full, late, late + 1n), false);
  assert.equal(nextDay(AT), BigInt(Date.UTC(2026, 11, 5) / 1000));
  assert.equal(nextDay(nextDay(AT)), nextDay(AT) + DAY);
  assert.match(contractSource, /uint256 day = block\.timestamp \/ 1 days;/);
});

test("display: counts, moments in the visitor's time with UTC beside them, and the time left", () => {
  assert.equal(formatCount(0n), "0");
  assert.equal(formatCount(999n), "999");
  assert.equal(formatCount(12_345n), "12,345");
  assert.equal(formatCount(100_000n), "100,000");
  assert.equal(mintedText(0n), "None minted yet");
  assert.equal(mintedText(1n), "1 minted");
  assert.equal(mintedText(12_345n), "12,345 minted");

  assert.equal(whenText(AT, "Asia/Shanghai"), "4 Dec 2026, 18:00 (10:00 UTC)");
  assert.equal(whenText(AT, "UTC"), "4 Dec 2026, 10:00 UTC");
  // Another day in the visitor's time: the UTC day is named too.
  assert.equal(whenText(AT + 8n * 3600n, "Asia/Shanghai"), "5 Dec 2026, 02:00 (4 Dec, 18:00 UTC)");
  assert.equal(whenText(AT - 11n * 3600n, "America/New_York"), "3 Dec 2026, 18:00 (23:00 UTC)");
  assert.equal(whenText(BigInt(Date.UTC(2026, 8, 1, 0, 5) / 1000), "UTC"), "1 Sep 2026, 00:05 UTC");
  assert.equal(whenText(-1n), "–");
  assert.equal(whenText(2n ** 255n), "–");
  assert.equal(dayText(AT + 7n * DAY, "Asia/Shanghai"), "11 Dec 2026");
  assert.equal(dayText(2n ** 64n), "–");

  assert.equal(timeLeft(0n), "0 s");
  assert.equal(timeLeft(-5n), "0 s");
  assert.equal(timeLeft(45n), "45 s");
  assert.equal(timeLeft(61n), "2 min");
  assert.equal(timeLeft(4n * 3600n + 12n * 60n), "4 h 12 min");
  assert.equal(timeLeft(2n * DAY + 4n * 3600n), "2 d 4 h");
  assert.equal(timeLeft(2n ** 200n).endsWith(" d"), true);
});

test("display: the window's lines and the line under the title", () => {
  const s = status();
  assert.deepEqual(windowText(s, "soon", AT - 2n * DAY - 4n * 3600n, "Asia/Shanghai"), { when: "Opens 4 Dec 2026, 18:00 (10:00 UTC)", left: "In 2 d 4 h" });
  assert.deepEqual(windowText(s, "open", AT + 7n * DAY - 45n, "Asia/Shanghai"), { when: "Closes 11 Dec 2026, 18:00 (10:00 UTC)", left: "45 s left" });
  assert.deepEqual(windowText(s, "closed", AT + 8n * DAY, "UTC"), { when: "The mint has closed", left: "Closed 11 Dec 2026, 10:00 UTC" });
  assert.deepEqual(windowText(status({ minted: 100_000n }), "soldout", AT + DAY, "UTC"), { when: "The mint has closed", left: "All 100,000 have been minted." });

  const tail = "It comes with no utility and no promises: just a record that you were here early.";
  assert.equal(ledeText(null, null), `The first collection on LONGYU Testnet. Free to mint, one per wallet, for a short window. ${tail}`);
  assert.equal(ledeText(s, "open", "Asia/Shanghai"), `The first collection on LONGYU Testnet. Free to mint, one per wallet, until 11 Dec 2026. ${tail}`);
  assert.equal(ledeText(s, "soon", "UTC"), `The first collection on LONGYU Testnet. Free to mint, one per wallet, until 11 Dec 2026. ${tail}`);
  assert.equal(ledeText(s, "closed", "UTC"), `The first collection on LONGYU Testnet. It was free to mint, one per wallet, until 11 Dec 2026. ${tail}`);
  assert.match(ledeText(s, "soldout"), /until every one was minted\./);
  assert.equal(todayText(AT + 3600n, "Asia/Shanghai"), "Today's mints have all been taken. The next ones open 5 Dec 2026, 08:00 (00:00 UTC).");
  // The page's words promise nothing.
  for (const text of [ledeText(s, "open"), LOW_BALANCE, ...Object.values(PASS_MESSAGES)]) assert.doesNotMatch(text, /boost|reward|profit|value|airdrop|guarantee/i, text);
});

test("panel: one step at a time, the wallet's own token first", () => {
  const base = { phase: "open" as const, account: true, balance: MIN_BALANCE, mintedId: 0n, todayFull: false };
  assert.equal(stepFor(base), "ready");
  assert.equal(stepFor({ ...base, account: false, balance: null, mintedId: null }), "connect");
  assert.equal(stepFor({ ...base, phase: "soon", account: false, balance: null, mintedId: null }), "connect");
  assert.equal(stepFor({ ...base, balance: null }), "checking");
  assert.equal(stepFor({ ...base, mintedId: null }), "checking");
  // 0.001 BNB is enough; a wei less is not.
  assert.equal(stepFor({ ...base, balance: MIN_BALANCE - 1n }), "low");
  assert.equal(stepFor({ ...base, phase: "soon" }), "soon");
  assert.equal(stepFor({ ...base, phase: "soon", balance: 0n }), "low", "a wallet can get ready before the mint opens");
  assert.equal(stepFor({ ...base, todayFull: true }), "today");
  assert.equal(stepFor({ ...base, phase: "closed" }), "closed");
  assert.equal(stepFor({ ...base, phase: "soldout", account: false, balance: null, mintedId: null }), "closed");
  // A wallet that holds one sees it whatever the window, and whatever it holds.
  for (const phase of ["soon", "open", "closed", "soldout"] as const) assert.equal(stepFor({ ...base, phase, mintedId: 7n, balance: 0n, todayFull: true }), "minted", phase);
  assert.equal(stepFor({ ...base, account: false, mintedId: 7n }), "connect");
});

test("pass: taken only for the collection the page was built with and the wallet that asked", () => {
  const signature = `0x${"ab".repeat(65)}` as Hex;
  const answer = { contract: CONTRACT, wallet: WALLET, deadline: "1796382600", signature, minBalance: "1000000000000000" };
  assert.deepEqual(passFrom(answer, CONTRACT, WALLET), { ok: true, pass: { deadline: 1796382600n, signature } });
  // Addresses in any case, as the API writes them; the signature as the contract takes it.
  assert.deepEqual(passFrom({ ...answer, contract: CONTRACT.toUpperCase().replace("0X", "0x"), wallet: WALLET.toLowerCase(), signature: signature.toUpperCase().replace("0X", "0x") }, CONTRACT, WALLET), { ok: true, pass: { deadline: 1796382600n, signature } });
  assert.deepEqual(passFrom({ ...answer, minBalance: undefined }, CONTRACT, WALLET).ok, true);

  const refused = (change: Record<string, unknown>) => {
    const got = passFrom({ ...answer, ...change }, CONTRACT, WALLET);
    assert.ok(!got.ok);
    return got.error;
  };
  assert.equal(refused({ contract: "0x7777777777777777777777777777777777777777" }), PASS_OTHER_CONTRACT);
  assert.equal(refused({ contract: undefined }), PASS_OTHER_CONTRACT);
  assert.equal(refused({ contract: `${CONTRACT} ` }), PASS_OTHER_CONTRACT);
  assert.equal(refused({ contract: { toLowerCase: () => CONTRACT } }), PASS_OTHER_CONTRACT);
  assert.equal(refused({ wallet: getAddress("0x00000000000000000000000000000000000b0b00") }), PASS_OTHER_WALLET);
  assert.equal(refused({ wallet: null }), PASS_OTHER_WALLET);
  for (const deadline of [1796382600, "", "0", "-1", "1e9", "0x1234", "017", "1".repeat(21), " 1796382600"]) assert.equal(refused({ deadline }), PASS_UNREADABLE, String(deadline));
  for (const sig of [`0x${"ab".repeat(64)}`, `0x${"ab".repeat(66)}`, "ab".repeat(65), `0x${"zz".repeat(65)}`, null]) assert.equal(refused({ signature: sig }), PASS_UNREADABLE, String(sig));
  for (const body of [null, undefined, "text", 42, []]) assert.equal(passFrom(body, CONTRACT, WALLET).ok, false);
});

test("pass: one held from a cancelled try is used again while a minute is left", () => {
  const pass = { deadline: AT + 600n, signature: `0x${"ab".repeat(65)}` as Hex };
  assert.equal(passUsable(pass, AT), true);
  assert.equal(passUsable(pass, AT + 539n), true);
  assert.equal(passUsable(pass, AT + 540n), false);
  assert.equal(passUsable(pass, AT + 700n), false);
});

test("pass: every refusal the API can give has plain words", () => {
  // Every code POST /v1/genesis/pass throws (apps/api/src/modules/genesis.ts), and the region check before it.
  const codes = [...apiSource.matchAll(/\b(?:badRequest|forbidden|tooMany|conflict)\("([a-z_]+)"/g)].map((m) => m[1]!);
  assert.ok(codes.length >= 9, codes.join());
  for (const code of [...codes, "region_blocked", "region_unknown"]) {
    assert.ok(Object.hasOwn(PASS_MESSAGES, code), code);
    assert.equal(passErrorMessage(403, { error: code }), PASS_MESSAGES[code], code);
  }
  assert.equal(passErrorMessage(429, { error: "genesis_ip_limit" }), "This network already had today's passes. Come back tomorrow.");
  assert.equal(passErrorMessage(409, { error: "genesis_minted" }), "This wallet has already minted LONGYU Genesis.");
  assert.equal(passErrorMessage(403, { error: "genesis_low_balance" }), LOW_BALANCE);
  // A 429 without a mint code is the API's own rate limit.
  assert.equal(passErrorMessage(429, { error: "Too Many Requests" }), "Too many requests. Wait a minute and try again.");
  assert.equal(passErrorMessage(429, null), "Too many requests. Wait a minute and try again.");
  assert.equal(passErrorMessage(500, { error: "internal_error" }), "The mint service is busy. Try again in a minute.");
  assert.equal(passErrorMessage(400, { error: "invalid_request" }), "No pass this time. Try again in a minute.");
  assert.equal(passErrorMessage(403, { error: "constructor" }), "No pass this time. Try again in a minute.");
  assert.equal(passErrorMessage(403, "<html>"), "No pass this time. Try again in a minute.");
});

test("pass: the low-balance line says what it is and what it is not", () => {
  assert.equal(MIN_BALANCE, 1_000_000_000_000_000n);
  assert.equal(LOW_BALANCE, "You need at least 0.001 tBNB on LONGYU Testnet in this wallet. It's not a price: the mint is free, the tBNB stays in your wallet, and you pay only a tiny network fee.");
  // The API's default threshold is the page's.
  const config = readFileSync(new URL("../../api/src/config.ts", import.meta.url), "utf8");
  assert.match(config, /GENESIS_MIN_BALANCE_WEI:[^\n]*\.default\(1_000_000_000_000_000n\)/);
});

test("mint: the collection's refusals in plain words, a rejection in the wallet as on every page", () => {
  const refused = (errorName: string) => {
    const cause = Object.assign(new Error(`The contract reverted with ${errorName}()`), { name: "ContractFunctionRevertedError", data: { errorName } });
    return Object.assign(new Error("Execution reverted."), { shortMessage: "Execution reverted.", cause });
  };
  const errors = [...contractSource.matchAll(/^\s*error (\w+)\(\);/gm)].map((m) => m[1]!);
  for (const name of ["MintNotOpen", "PassExpired", "BadPass", "AlreadyMinted", "SoldOut", "DailyCapReached"]) {
    assert.ok(errors.includes(name), `${name} is one of the contract's errors`);
    assert.notEqual(mintErrorMessage(refused(name)), "Execution reverted.", name);
    assert.equal(refusedOnChain(refused(name)), true, name);
  }
  assert.equal(mintErrorMessage(refused("AlreadyMinted")), "This wallet has already minted LONGYU Genesis.");
  assert.equal(mintErrorMessage(refused("DailyCapReached")), "Today's mints have all been taken. Come back after 00:00 UTC.");
  assert.equal(mintErrorMessage(refused("PassExpired")), "The pass ran out before the mint went through. Do the human check again.");
  assert.equal(mintErrorMessage(refused("SoldOut")), "Every LONGYU Genesis has been minted.");
  // Only from the error itself, as a whole word.
  assert.equal(mintErrorMessage(new Error("BadPassword")), "BadPassword");
  assert.equal(mintErrorMessage(Object.assign(new Error("User rejected: SoldOut"), { code: 4001 })), CANCELLED);
  assert.equal(mintErrorMessage({ name: "UserRejectedRequestError", message: "x" }), CANCELLED);
  // Every minter holds 0.001 BNB, so a wallet that says the balance is short picked a fee of its own.
  assert.match(mintErrorMessage(new Error("insufficient funds for gas * price + value")), /doesn't cover the network fee it picked/);
  // The network failing, or the wallet refusing, is not the contract's refusal: a held pass is kept for them.
  assert.equal(refusedOnChain(Object.assign(new Error("HTTP request failed."), { name: "HttpRequestError" })), false);
  assert.equal(refusedOnChain(Object.assign(new Error("User rejected"), { code: 4001 })), false);
  assert.equal(refusedOnChain(null), false);
});

test("mint: the token is the collection's Transfer out of the zero address to the wallet", () => {
  const transfer = (address: Address, from: Address, to: Address, tokenId: bigint): Log =>
    ({ address, topics: encodeEventTopics({ abi: longyuGenesisAbi, eventName: "Transfer", args: { from, to, tokenId } }), data: "0x", blockHash: null, blockNumber: null, logIndex: null, transactionHash: null, transactionIndex: null, removed: false }) as unknown as Log;
  const other = getAddress("0x00000000000000000000000000000000000b0b00");
  assert.equal(mintedToken([transfer(CONTRACT, zeroAddress, WALLET, 12_346n)], CONTRACT, WALLET), 12_346n);
  assert.equal(mintedToken([transfer(CONTRACT.toUpperCase().replace("0X", "0x") as Address, zeroAddress, WALLET, 9n)], CONTRACT, WALLET.toLowerCase() as Address), 9n);
  // Another contract's event, another wallet's mint, or a transfer between wallets is not this mint.
  assert.equal(mintedToken([transfer("0x7777777777777777777777777777777777777777", zeroAddress, WALLET, 5n)], CONTRACT, WALLET), null);
  assert.equal(mintedToken([transfer(CONTRACT, zeroAddress, other, 5n)], CONTRACT, WALLET), null);
  assert.equal(mintedToken([transfer(CONTRACT, other, WALLET, 5n)], CONTRACT, WALLET), null);
  assert.equal(mintedToken([], CONTRACT, WALLET), null);
  assert.equal(mintedToken([transfer(CONTRACT, other, WALLET, 5n), transfer(CONTRACT, zeroAddress, WALLET, 6n)], CONTRACT, WALLET), 6n);
});

test("links: the collection, its tokens and a transaction on the explorer, or none without one", () => {
  const links = genesisLinks("https://explorer.longyu.network", CONTRACT);
  assert.equal(links.contract, `https://explorer.longyu.network/address/${CONTRACT}`);
  assert.equal(links.token, `https://explorer.longyu.network/token/${CONTRACT}`);
  assert.equal(links.tx("0xab"), "https://explorer.longyu.network/tx/0xab");
  const none = genesisLinks(null, CONTRACT);
  assert.deepEqual([none.contract, none.token, none.tx("0xab")], [null, null, null]);
});

test("a wallet's refusal as not authorized (4100) is recognised, also when wrapped", () => {
  assert.equal(isUnauthorized({ code: 4100, message: "The requested account and/or method has not been authorized by the user." }), true);
  assert.equal(isUnauthorized({ name: "TransactionExecutionError", cause: { name: "UnauthorizedProviderError", code: 4100 } }), true);
  assert.equal(isUnauthorized({ code: 4001, message: "User rejected the request." }), false);
  assert.equal(isUnauthorized(new Error("boom")), false);
  assert.equal(isUnauthorized(null), false);
});

test("a mint carries its gas and price, so a wallet neither estimates nor overprices it", () => {
  assert.equal(sendGas(135_767n), 169_708n);
  assert.equal(sendGasPrice(1_000_000n), 2_000_000n);
  assert.equal(sendGasPrice(0n), 2_000_000n);
  assert.equal(sendGasPrice(5_000_000n), 10_000_000n);
  // At that price a mint costs a tiny part of the 0.001 BNB a wallet must hold.
  assert.ok(sendGas(135_767n) * sendGasPrice(1_000_000n) < 1_000_000_000_000_000n / 1000n);
});

test("a wallet's own failure is told apart from the collection's refusal, and explained", () => {
  const wrapped = { name: "ContractFunctionExecutionError", shortMessage: 'The contract function "mint" reverted with the following reason: Internal JSON-RPC error.', cause: { code: -32603, message: "Internal JSON-RPC error." } };
  assert.equal(walletFailed(wrapped), true);
  assert.equal(walletFailed({ code: -32600, message: "requests must come through the public address" }), true);
  assert.equal(walletFailed({ name: "ContractFunctionRevertedError", data: { errorName: "AlreadyMinted" } }), false);
  assert.match(mintErrorMessage(wrapped), /could not send the mint/);
  assert.doesNotMatch(mintErrorMessage(wrapped), /reverted/);
  assert.match(mintErrorMessage({ code: -32603, message: "Internal JSON-RPC error.", cause: { message: "insufficient funds for gas * price + value" } }), /doesn't cover the network fee/);
  assert.match(walletNodeHelp("https://rpc.longyu.network"), /https:\/\/rpc\.longyu\.network/);
});

test("a wallet that hands the send to the node is recognised, and told plainly", () => {
  const forwarded = { code: -32603, message: "Internal JSON-RPC error.", cause: { code: -32601, message: "the method wallet_sendTransaction is not available on this endpoint" } };
  assert.equal(sendUnsupported(forwarded), true);
  assert.equal(sendUnsupported({ code: 4200, message: "Unsupported method" }), true);
  assert.equal(sendUnsupported({ code: 4001, message: "User rejected the request." }), false);
  assert.equal(mintErrorMessage(forwarded), WALLET_CANNOT_SEND);
});

test("a transaction the wallet only signed is sent only when it is exactly this mint, by this wallet, on LONGYU", async () => {
  const { privateKeyToAccount } = await import("viem/accounts");
  const owner = privateKeyToAccount(`0x${"11".repeat(32)}`);
  const other = privateKeyToAccount(`0x${"22".repeat(32)}`);
  const to = "0xeAfd490DA1a0e7970f9869D3ae3df4CA63CA1e9F" as Address;
  const data = "0x1234abcd" as Hex;
  const base = { to, data, chainId: 668800, gas: 170_000n, gasPrice: 2_000_000n, nonce: 3, value: 0n, type: "legacy" as const };
  const want = { to, data, chainId: 668800, from: owner.address };
  const good = await owner.signTransaction(base);
  assert.equal(await checkSignedMint(good, want), good);
  // Some wallets answer with an object holding the raw transaction.
  assert.equal(await checkSignedMint({ raw: good }, want), good);
  await assert.rejects(checkSignedMint(await owner.signTransaction({ ...base, to: other.address }), want), /other than the mint/);
  await assert.rejects(checkSignedMint(await owner.signTransaction({ ...base, data: "0xdeadbeef" }), want), /other than the mint/);
  await assert.rejects(checkSignedMint(await owner.signTransaction({ ...base, chainId: 56 }), want), /other than the mint/);
  await assert.rejects(checkSignedMint(await owner.signTransaction({ ...base, value: 1n }), want), /other than the mint/);
  await assert.rejects(checkSignedMint(await other.signTransaction(base), want), /another account/);
  await assert.rejects(checkSignedMint(null, want), /won't sign transactions/);
});
