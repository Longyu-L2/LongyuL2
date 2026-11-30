import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";

const TOKEN = "123456789:test-token-abcdefghijklmnopqrstuvwxyz";

test("config: defaults", () => {
  const c = loadConfig({ TELEGRAM_BOT_TOKEN: TOKEN });
  assert.deepEqual(c.CHAT_IDS, [-1006036504858], "LONGYU chat");
  assert.equal(c.L2_RPC_URL, "https://rpc.longyu.network");
  assert.equal(c.VERIFY_TIMEOUT_SECONDS, 300);
  assert.equal(c.FLOOD_MESSAGES, 6);
  assert.equal(c.FLOOD_SECONDS, 10);
  assert.equal(c.FLOOD_MUTE_SECONDS, 600);
  assert.equal(c.REPLY_COOLDOWN_SECONDS, 180);
  assert.equal(c.PORT, 8080);
  assert.deepEqual(c.OFFICIAL_CHANNELS, ["LongyuNetwork_BNB"]);
  assert.deepEqual(c.ALLOWED_LINK_HOSTS, [
    { host: "longyu.network", subdomains: false },
    { host: "longyu.network", subdomains: true },
    { host: "x.com", subdomains: false, path: "/LongyuNetwork" },
    { host: "twitter.com", subdomains: false, path: "/LongyuNetwork" },
    { host: "t.me", subdomains: false, path: "/LongyuNetwork_chat" },
    { host: "t.me", subdomains: false, path: "/LongyuNetwork_BNB" },
    { host: "bscscan.com", subdomains: false },
  ]);
});

test("config: chat ids, link rules and limits", () => {
  const c = loadConfig({
    TELEGRAM_BOT_TOKEN: TOKEN,
    CHAT_IDS: "-1001234567890, -1009876543210",
    ALLOWED_LINK_HOSTS: "longyu.network, *.example.org, github.com/Longyu-L2",
  });
  assert.deepEqual(c.CHAT_IDS, [-1001234567890, -1009876543210]);
  assert.deepEqual(c.ALLOWED_LINK_HOSTS, [
    { host: "longyu.network", subdomains: false },
    { host: "example.org", subdomains: true },
    { host: "github.com", subdomains: false, path: "/Longyu-L2" },
  ]);
  assert.deepEqual(loadConfig({ TELEGRAM_BOT_TOKEN: TOKEN, CHAT_IDS: "any" }).CHAT_IDS, [], "any: every group");
  assert.throws(() => loadConfig({ TELEGRAM_BOT_TOKEN: TOKEN, CHAT_IDS: "LongyuNetwork_chat" }), /chat ids are numbers/);
  assert.throws(() => loadConfig({ TELEGRAM_BOT_TOKEN: TOKEN, CHAT_IDS: "any, -1001" }), /chat ids are numbers/);
  assert.throws(() => loadConfig({ TELEGRAM_BOT_TOKEN: TOKEN, L2_RPC_URL: "ftp://rpc.longyu.network" }), /http\(s\) URL/);
  assert.equal(loadConfig({ TELEGRAM_BOT_TOKEN: TOKEN, L2_RPC_URL: "http://rpc.railway.internal:8545" }).L2_RPC_URL, "http://rpc.railway.internal:8545");
  assert.throws(() => loadConfig({ TELEGRAM_BOT_TOKEN: TOKEN, ALLOWED_LINK_HOSTS: "https://longyu.network" }), /host, \*\.host or host\/path/);
  assert.throws(() => loadConfig({ TELEGRAM_BOT_TOKEN: TOKEN, ALLOWED_LINK_HOSTS: "*" }), /host, \*\.host or host\/path/);
  assert.throws(() => loadConfig({ TELEGRAM_BOT_TOKEN: TOKEN, FLOOD_MUTE_SECONDS: "10" }));
  assert.throws(() => loadConfig({ TELEGRAM_BOT_TOKEN: TOKEN, VERIFY_TIMEOUT_SECONDS: "5" }));
});

test("config: the token is required, checked, and never repeated in an error", () => {
  assert.throws(() => loadConfig({}));
  assert.throws(() => loadConfig({ TELEGRAM_BOT_TOKEN: " " }));
  assert.throws(
    () => loadConfig({ TELEGRAM_BOT_TOKEN: "12:not-a-real-secret-value" }),
    (e: unknown) => {
      assert.match(String((e as Error).message), /a bot token from @BotFather/);
      assert.ok(!String((e as Error).message).includes("not-a-real-secret-value"), "the value is not in the error");
      return true;
    },
  );
});

test("config: blank values are not set", () => {
  const c = loadConfig({ TELEGRAM_BOT_TOKEN: TOKEN, CHAT_IDS: "", ALLOWED_LINK_HOSTS: " ", FLOOD_MESSAGES: "" });
  assert.deepEqual(c.CHAT_IDS, [-1006036504858]);
  assert.equal(c.ALLOWED_LINK_HOSTS.length, 7);
  assert.equal(c.FLOOD_MESSAGES, 6);
});
