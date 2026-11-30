import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_LINKS } from "../src/config.ts";
import { deniedLinks, linkAllowed, linksInText, parseRules } from "../src/links.ts";
import type { Message } from "../src/telegram.ts";

const rules = parseRules(DEFAULT_LINKS.split(","));
const allowed = (link: string) => linkAllowed(link, rules);
const msg = (over: Partial<Message>): Message => ({ message_id: 1, date: 0, chat: { id: -1, type: "supergroup" }, ...over });
const url = (text: string, part = text) => ({ text, entities: [{ type: "url", offset: text.indexOf(part), length: part.length }] });

test("links: the site and every subdomain of it", () => {
  for (const link of [
    "longyu.network",
    "https://longyu.network/developers",
    "http://www.longyu.network",
    "explorer.longyu.network/tx/0xabc",
    "https://mine.longyu.network/download/android",
    "https://app.longyu.network/genesis?ref=1#top",
    "LONGYU.NETWORK",
    "https://rpc.longyu.network.",
  ]) {
    assert.ok(allowed(link), link);
  }
  for (const link of [
    "longyu.network.evil.com",
    "evil-longyu.network",
    "longyu.networks",
    "https://longyu.network@evil.com",
    "https://user:pw@longyu.network",
    "ftp://longyu.network",
    // A Cyrillic letter in place of the o: punycode, not the real site.
    "https://lоngyu.network",
    "longyu.net",
  ]) {
    assert.ok(!allowed(link), link);
  }
});

test("links: X and Twitter only for /LongyuNetwork, Telegram only for the chat and the channel", () => {
  for (const link of [
    "https://x.com/LongyuNetwork",
    "x.com/longyunetwork/status/1234",
    "https://www.x.com/LongyuNetwork?s=20",
    "twitter.com/LongyuNetwork",
    "https://t.me/LongyuNetwork_chat",
    "t.me/LongyuNetwork_BNB/42",
    "telegram.me/LongyuNetwork_chat",
    "tg://resolve?domain=LongyuNetwork_BNB",
    "bscscan.com/tx/0x1234",
    "https://www.bscscan.com/address/0x426F",
  ]) {
    assert.ok(allowed(link), link);
  }
  for (const link of [
    "https://x.com",
    "x.com/elonmusk",
    "x.com/LongyuNetworkAirdrop",
    "x.com/i/LongyuNetwork",
    "mobile.twitter.com/LongyuNetwork",
    "t.me/free_bnb_airdrop",
    "t.me/+AbCdEfGh",
    "t.me/LongyuNetwork_chat_real",
    "t.me/s/LongyuNetwork_BNB",
    "tg://resolve?domain=free_bnb",
    "tg://join?invite=abc",
    "testnet.bscscan.com/tx/0x1",
    "bscscan.com.evil.io",
  ]) {
    assert.ok(!allowed(link), link);
  }
});

test("links: url entities, text_link addresses, plain domains and buttons are all found", () => {
  assert.deepEqual(deniedLinks(msg(url("see evil.com/claim now", "evil.com/claim")), rules), ["evil.com/claim", "evil.com/claim"]);
  // The text shows the site; the link goes elsewhere.
  const disguised = msg({ text: "longyu.network", entities: [{ type: "text_link", offset: 0, length: 14, url: "https://evil.example/x" }] });
  assert.deepEqual(deniedLinks(disguised, rules), ["https://evil.example/x"]);
  assert.deepEqual(deniedLinks(msg({ text: "official", entities: [{ type: "text_link", offset: 0, length: 8, url: "https://longyu.network" }] }), rules), []);
  // No entity at all: still found.
  assert.deepEqual(deniedLinks(msg({ text: "free BNB at bnb-gift.xyz today" }), rules), ["bnb-gift.xyz"]);
  assert.deepEqual(deniedLinks(msg({ text: "访问evil.com领取" }), rules), ["evil.com"]);
  assert.deepEqual(deniedLinks(msg({ caption: "join t.me/free_bnb", caption_entities: [{ type: "url", offset: 5, length: 13 }] }), rules), ["t.me/free_bnb", "t.me/free_bnb"]);
  assert.deepEqual(deniedLinks(msg({ text: "tap", reply_markup: { inline_keyboard: [[{ text: "claim", url: "https://evil.com" }]] } }), rules), ["https://evil.com"]);
  assert.deepEqual(deniedLinks(msg({ text: "tg://resolve?domain=free_bnb" }), rules), ["tg://resolve?domain=free_bnb"]);
});

test("links: ordinary text, numbers, emails, mentions and code are not links", () => {
  for (const text of [
    "我在longyu.network挖矿",
    "hold at least 0.001 BNB, it takes 1.5 hours",
    "e.g. the U.S. and i.e. this",
    "I use Node.js and read README.md, then run deploy.sh",
    "my id is msg.from.id",
    "mail me at someone@example.com",
    "ask @LongyuNetwork_chat or @someone_else",
    "x.com/LongyuNetwork is the account",
    "check explorer.longyu.network",
  ]) {
    assert.deepEqual(deniedLinks(msg({ text }), rules), [], text);
  }
  // A member mentioned by a link to their profile.
  assert.deepEqual(deniedLinks(msg({ text: "Alice", entities: [{ type: "text_link", offset: 0, length: 5, url: "tg://user?id=123" }] }), rules), []);
  assert.deepEqual(linksInText("visit https://evil.example/path", []), ["https://evil.example/path"]);
});
