import { test } from "node:test";
import assert from "node:assert/strict";
import { COMMAND_TOPICS } from "../src/answers.ts";
import { makeChallenge } from "../src/bot.ts";
import { ADMIN, ALICE, BOB, CHAT, DEFAULTS, FakeError, harness, LINKED_CHANNEL, ME, seeded, solve, SPAMBOT, TOKEN, type Call } from "./fake.ts";

const NOW_S = 1_800_000_000;
const deleted = (h: ReturnType<typeof harness>) => h.tg.of("deleteMessage").map((p) => p.message_id);
const sent = (h: ReturnType<typeof harness>) => h.tg.of("sendMessage");
const restricted = (h: ReturnType<typeof harness>, user: number) => h.tg.of("restrictChatMember").filter((p) => p.user_id === user);

// ---------------------------------------------------------------- links and forwards

test("links: a link that is not official is deleted, with a notice that deletes itself", async () => {
  const h = harness();
  const m = await h.say({ text: "free BNB at evil.com", entities: [{ type: "url", offset: 12, length: 8 }] });
  assert.deepEqual(deleted(h), [m.message_id]);
  const notice = sent(h)[0]!;
  assert.match(notice.text, /<a href="tg:\/\/user\?id=20">Alice<\/a>, links aren't allowed here\. Official links: \/links/);
  assert.equal(notice.parse_mode, "HTML");
  await h.clock.advance(20_000);
  assert.equal(deleted(h).length, 2, "the notice is gone after 20 s");
  assert.deepEqual(h.logs.find((l) => l.event === "link_removed"), { event: "link_removed", chat: CHAT, user: ALICE.id, sender: undefined, hosts: ["evil.com"] });
});

test("links: hidden addresses, subdomains, the X and Telegram path rules", async () => {
  const h = harness();
  const hidden = await h.say({ text: "longyu.network", entities: [{ type: "text_link", offset: 0, length: 14, url: "https://evil.example" }] });
  const ok = [
    await h.say({ text: "tx: https://explorer.longyu.network/tx/0x1", entities: [{ type: "url", offset: 4, length: 38 }] }),
    await h.say({ text: "follow x.com/LongyuNetwork" }),
    await h.say({ text: "join t.me/LongyuNetwork_BNB" }),
    await h.say({ text: "official", entities: [{ type: "text_link", offset: 0, length: 8, url: "https://mine.longyu.network/download/android" }] }),
  ];
  const otherX = await h.say({ text: "follow x.com/someone_else" });
  const otherTg = await h.say({ text: "join t.me/free_airdrop_group" });
  assert.deepEqual(deleted(h), [hidden.message_id, otherX.message_id, otherTg.message_id]);
  for (const m of ok) assert.ok(!deleted(h).includes(m.message_id));
});

test("links: admins, anonymous admins and the linked channel are exempt", async () => {
  const h = harness();
  await h.say({ from: ADMIN, text: "read evil.com" });
  // An anonymous admin posts as the group itself.
  await h.say({ from: { id: 1087968824, is_bot: true, first_name: "Group" }, sender_chat: { id: CHAT, type: "supergroup" }, text: "evil.com" });
  // The channel's posts arrive as automatic forwards from Telegram's own account.
  await h.say({ from: { id: 777000, is_bot: false, first_name: "Telegram" }, sender_chat: { id: LINKED_CHANNEL, type: "channel" }, is_automatic_forward: true, text: "evil.com" });
  assert.deepEqual(deleted(h), []);
  // Someone posting as a channel of their own is not exempt.
  const own = await h.say({ from: { id: 136817688, is_bot: true, first_name: "Channel" }, sender_chat: { id: -100555, type: "channel" }, text: "evil.com" });
  assert.deepEqual(deleted(h), [own.message_id]);
  assert.equal(h.tg.of("getChatAdministrators").length, 1, "the admin list is read once and kept");
});

test("links: the admin list is read again after 10 minutes", async () => {
  const h = harness();
  await h.say({ text: "hello" });
  h.tg.state.admins = [ADMIN.id, ALICE.id];
  await h.clock.advance(5 * 60_000);
  const before = await h.say({ text: "evil.com" });
  assert.ok(deleted(h).includes(before.message_id), "still the old list");
  await h.clock.advance(6 * 60_000);
  const after = await h.say({ text: "evil.com" });
  assert.ok(!deleted(h).includes(after.message_id), "Alice is an admin now");
  assert.equal(h.tg.of("getChatAdministrators").length, 2);
});

test("forwards: from another channel deleted; from the LONGYU channel and the linked channel kept", async () => {
  const h = harness();
  const other = await h.say({ text: "airdrop!", forward_origin: { type: "channel", chat: { id: -100777, type: "channel", username: "free_coins" }, message_id: 1, date: 0 } });
  const group = await h.say({ text: "hi", forward_origin: { type: "chat", sender_chat: { id: -100778, type: "supergroup" }, date: 0 } });
  const official = await h.say({ text: "news", forward_origin: { type: "channel", chat: { id: -100779, type: "channel", username: "LongyuNetwork_BNB" }, message_id: 1, date: 0 } });
  const linked = await h.say({ text: "news", forward_origin: { type: "channel", chat: { id: LINKED_CHANNEL, type: "channel" }, message_id: 2, date: 0 } });
  const person = await h.say({ text: "he said", forward_origin: { type: "user", sender_user: BOB, date: 0 } });
  assert.deepEqual(deleted(h), [other.message_id, group.message_id]);
  for (const m of [official, linked, person]) assert.ok(!deleted(h).includes(m.message_id));
  assert.match(sent(h)[0]!.text, /forwards from other chats aren't allowed here/);
});

test("links: the third strike in 24 hours mutes for an hour", async () => {
  const h = harness();
  for (let i = 0; i < 2; i++) {
    await h.say({ text: "evil.com" });
    await h.clock.advance(60_000);
  }
  assert.equal(restricted(h, ALICE.id).length, 0);
  await h.say({ text: "evil.com" });
  const [mute] = restricted(h, ALICE.id);
  assert.equal(mute!.permissions.can_send_messages, false);
  assert.equal(mute!.until_date, Math.floor(h.clock.now() / 1000) + 3600);
  assert.match(sent(h).at(-1)!.text, /is muted for 1 hour for posting links/);
  // Strikes older than a day do not count.
  const g = harness();
  await g.say({ from: BOB, text: "evil.com" });
  await g.say({ from: BOB, text: "evil.com" });
  await g.clock.advance(25 * 3600_000);
  await g.say({ from: BOB, text: "evil.com" });
  assert.equal(restricted(g, BOB.id).length, 0);
  assert.match(sent(g).at(-1)!.text, /links aren't allowed here/, "English, though Bob's Telegram is in Chinese");
});

test("links: edited messages are checked too", async () => {
  const h = harness();
  const m = await h.say({ text: "hello" });
  await h.update({ edited_message: { ...m, text: "hello evil.com" } });
  assert.deepEqual(deleted(h), [m.message_id]);
});

// ---------------------------------------------------------------- the human check

test("check: a new member is held, taps the right button and is let in with the group's defaults", async () => {
  const h = harness();
  const join = await h.join(ALICE);
  assert.deepEqual(deleted(h), [join.message_id], "the join message is deleted");
  const [hold] = restricted(h, ALICE.id);
  assert.equal(hold!.permissions.can_send_messages, false);
  assert.equal(hold!.until_date, undefined, "held until the check is passed");
  const check = h.checkFor(ALICE)!;
  assert.match(check.text, /Alice<\/a>, welcome to LONGYU chat! To start chatting, tap the .+ below within 5 minutes\./);
  assert.doesNotMatch(check.text, /\p{Script=Han}/u, "English only");
  const buttons = check.reply_markup.inline_keyboard[0]!;
  assert.equal(buttons.length, 4);
  for (const b of buttons) assert.match(b.callback_data!, /^v:20:[A-Za-z0-9_-]{8}:[0-3]$/);
  assert.equal(new Set(buttons.map((b) => b.text)).size, 4);

  // Someone else tapping it is told so, and nothing changes.
  await h.tap(BOB, ALICE, solve(check));
  assert.deepEqual(h.tg.of("answerCallbackQuery").at(-1), { callback_query_id: h.tg.of("answerCallbackQuery").at(-1)!.callback_query_id, text: "This check is not for you." });
  assert.equal(restricted(h, ALICE.id).length, 1);

  await h.tap(ALICE, ALICE, solve(check));
  const [, open] = restricted(h, ALICE.id);
  assert.deepEqual(open!.permissions, DEFAULTS, "the group's own default permissions");
  assert.equal(open!.use_independent_chat_permissions, true);
  assert.ok(deleted(h).includes(check.messageId), "the check is deleted");
  assert.equal(h.tg.of("answerCallbackQuery").at(-1)!.text, "Thanks, you're in!");
  const welcome = sent(h).at(-1)!;
  assert.match(welcome.text, /^Welcome to LONGYU, <a href="tg:\/\/user\?id=20">Alice<\/a> 👋/);
  assert.match(welcome.text, /https:\/\/mine\.longyu\.network/);
  assert.match(welcome.text, /https:\/\/t\.me\/LongyuNetwork_BNB/);
  await h.clock.advance(60_000);
  assert.equal(deleted(h).length, 2, "the welcome stays a while");
  await h.clock.advance(9 * 60_000);
  assert.equal(deleted(h).length, 3, "and then deletes itself");
  // No timer is left to remove her later.
  await h.clock.advance(10 * 60_000);
  assert.equal(h.tg.of("banChatMember").length, 0);
  assert.equal(h.bot.pendingChecks(), 0);
});

test("check: no tap in time removes the member, who may join again", async () => {
  const h = harness({ VERIFY_TIMEOUT_SECONDS: "120" });
  await h.join(ALICE);
  const check = h.checkFor(ALICE)!;
  assert.match(check.text, /within 2 minutes/);
  await h.clock.advance(119_000);
  assert.equal(h.tg.of("banChatMember").length, 0);
  await h.clock.advance(1000);
  assert.deepEqual(h.tg.of("banChatMember"), [{ chat_id: CHAT, user_id: ALICE.id, revoke_messages: false }]);
  assert.deepEqual(h.tg.of("unbanChatMember"), [{ chat_id: CHAT, user_id: ALICE.id, only_if_banned: true }]);
  assert.ok(deleted(h).includes(check.messageId));
  // The removal's own service message is deleted too, and a new join gets a new check.
  const left = await h.say({ from: ME, left_chat_member: ALICE });
  assert.ok(deleted(h).includes(left.message_id));
  h.tg.clear();
  await h.join(ALICE);
  assert.ok(h.checkFor(ALICE));
});

test("check: a wrong tap gets one more try, a second removes the member", async () => {
  const h = harness();
  await h.join(ALICE);
  const first = h.checkFor(ALICE)!;
  await h.tap(ALICE, ALICE, (solve(first) + 1) % 4);
  assert.equal(h.tg.of("answerCallbackQuery").at(-1)!.text, "Not quite. Try the new one.");
  const second = h.checkFor(ALICE)!;
  assert.equal(second.messageId, first.messageId, "the new check replaces the old one on the same message");
  assert.match(second.text, /not quite\. One more try/);
  assert.notEqual(second.reply_markup.inline_keyboard[0]![0]!.callback_data, first.reply_markup.inline_keyboard[0]![0]!.callback_data);
  // A button of the old check no longer counts.
  const stale = first.reply_markup.inline_keyboard[0]![solve(first)]!.callback_data!;
  await h.update({ callback_query: { id: "old", from: ALICE, data: stale, message: h.message({ message_id: first.messageId, from: ME }) } });
  assert.equal(h.tg.of("answerCallbackQuery").at(-1)!.text, "This check has expired.");

  await h.tap(ALICE, ALICE, (solve(second) + 1) % 4);
  assert.equal(h.tg.of("answerCallbackQuery").at(-1)!.text, "That wasn't right. You can join again and retry.");
  assert.equal(h.tg.of("banChatMember").length, 1);
  assert.equal(h.tg.of("unbanChatMember").length, 1);
  assert.ok(deleted(h).includes(first.messageId));
  assert.equal(h.bot.pendingChecks(), 0);
});

test("check: one join seen twice (service message and member update) gets one check", async () => {
  const h = harness();
  await h.join(ALICE);
  await h.memberUpdate(ALICE, "left", "member");
  assert.equal(sent(h).length, 1);
  assert.equal(restricted(h, ALICE.id).length, 1);
  // A join with no service message at all (hidden in a large group) is still checked.
  await h.memberUpdate(BOB, "left", "member");
  assert.ok(h.checkFor(BOB));
  // Holding the member is a member update too, and not a join.
  await h.memberUpdate(BOB, "member", "restricted");
  assert.equal(sent(h).length, 2);
});

test("check: a member leaving takes the check away", async () => {
  const h = harness();
  await h.join(ALICE);
  const check = h.checkFor(ALICE)!;
  await h.say({ from: ALICE, left_chat_member: ALICE });
  assert.ok(deleted(h).includes(check.messageId));
  await h.clock.advance(10 * 60_000);
  assert.equal(h.tg.of("banChatMember").length, 0);
});

test("check: members added by an admin are not checked; bots added by anyone else are removed", async () => {
  const h = harness();
  await h.join(BOB, ADMIN);
  assert.equal(restricted(h, BOB.id).length, 0);
  await h.join(SPAMBOT, ALICE);
  assert.deepEqual(h.tg.of("banChatMember"), [{ chat_id: CHAT, user_id: SPAMBOT.id, revoke_messages: false }]);
  assert.equal(h.tg.of("unbanChatMember").length, 1);
  const tool = { ...SPAMBOT, id: 41, username: "admins_tool_bot" };
  await h.join(tool, ADMIN);
  assert.equal(h.tg.of("banChatMember").length, 1, "a bot an admin added stays");
  // The bot itself joining is nothing to check.
  await h.join(ME, ADMIN);
  assert.equal(sent(h).length, 0);
});

test("check: an admin or the creator joining is never held (Telegram would refuse anyway)", async () => {
  const h = harness();
  // In the cached admin list.
  await h.say({ from: ADMIN, text: "hello" });
  await h.join(ADMIN);
  // Not in the list yet, but Telegram says administrator.
  const promoted = { ...BOB, id: 31 };
  h.tg.state.members.set(promoted.id, { status: "administrator", user: promoted });
  await h.join(promoted);
  // The member update says creator: no call needed to know.
  const owner = { ...BOB, id: 32 };
  await h.memberUpdate(owner, "left", "creator");
  // Their status cannot be read: the admin list is read again before deciding.
  const unread = { ...BOB, id: 33 };
  h.tg.on("getChatMember", (p) => (p.user_id === unread.id ? new FakeError(400, "Bad Request: member not found") : { status: "member", user: { id: p.user_id } }));
  h.tg.state.admins = [ADMIN.id, unread.id];
  await h.join(unread);
  assert.equal(h.tg.of("restrictChatMember").length, 0);
  assert.equal(sent(h).length, 0);
  assert.deepEqual(h.logs.filter((l) => l.event === "admin_joined").map((l) => l.user), [ADMIN.id, promoted.id, owner.id, unread.id]);
  assert.ok(!h.logs.some((l) => l.event === "call_failed" && l.what === "restrictChatMember"));
  // An ordinary member is still checked.
  await h.join(ALICE);
  assert.equal(restricted(h, ALICE.id).length, 1);
});

test("check: a check from before a restart still works when tapped", async () => {
  const h = harness();
  h.tg.state.members.set(ALICE.id, { status: "restricted", user: ALICE, is_member: true, can_send_messages: false, until_date: 0 });
  const data = "v:20:oldnonce:2";
  await h.update({ callback_query: { id: "q", from: ALICE, data, message: h.message({ message_id: 77, from: ME }) } });
  assert.equal(h.tg.of("answerCallbackQuery").at(-1)!.text, "That check had expired. Here's a new one.");
  const renewed = h.checkFor(ALICE)!;
  assert.equal(renewed.messageId, 77);
  await h.tap(ALICE, ALICE, solve(renewed));
  assert.deepEqual(restricted(h, ALICE.id).at(-1)!.permissions, DEFAULTS);
  // A member who is not held (or is muted with an end date) is not given a new check.
  h.tg.state.members.set(BOB.id, { status: "restricted", user: BOB, is_member: true, can_send_messages: false, until_date: NOW_S + 600 });
  await h.update({ callback_query: { id: "q2", from: BOB, data: "v:30:oldnonce:1", message: h.message({ message_id: 78, from: ME }) } });
  assert.ok(deleted(h).includes(78));
  assert.equal(restricted(h, BOB.id).length, 0);
});

test("check: a held member cannot post, and a failed check post still ends in removal", async () => {
  const h = harness();
  h.tg.on("sendMessage", () => new FakeError(429, "Too Many Requests: retry after 40", 40));
  await h.join(ALICE);
  assert.equal(restricted(h, ALICE.id).length, 1, "held even though the check could not be posted");
  const m = await h.say({ text: "hi" });
  assert.ok(deleted(h).includes(m.message_id));
  await h.clock.advance(300_000);
  assert.equal(h.tg.of("banChatMember").length, 1);
});

test("check: a muted member who leaves and joins again is still muted afterwards", async () => {
  const h = harness();
  const until = NOW_S + 3600;
  h.tg.state.members.set(ALICE.id, { status: "restricted", user: ALICE, is_member: true, until_date: until, can_send_messages: false, can_send_photos: false });
  await h.join(ALICE);
  await h.tap(ALICE, ALICE, solve(h.checkFor(ALICE)!));
  const back = restricted(h, ALICE.id).at(-1)!;
  assert.equal(back.permissions.can_send_messages, false);
  assert.equal(back.until_date, until, "the same mute, to the same end");

  // Failing the check leaves them muted rather than removing them, which would clear the mute.
  h.tg.state.members.set(BOB.id, { status: "restricted", user: BOB, is_member: true, until_date: 0, can_send_messages: true, can_send_photos: false });
  await h.join(BOB);
  await h.clock.advance(300_000);
  assert.equal(h.tg.of("banChatMember").length, 0);
  const kept = restricted(h, BOB.id).at(-1)!;
  assert.deepEqual([kept.permissions.can_send_messages, kept.permissions.can_send_photos, kept.until_date], [true, false, undefined]);

  // A restriction that is about to end is not put back (Telegram would read under 30 seconds as forever).
  const g = harness();
  g.tg.state.members.set(ALICE.id, { status: "restricted", user: ALICE, is_member: true, until_date: NOW_S + 20, can_send_messages: false });
  await g.join(ALICE);
  await g.tap(ALICE, ALICE, solve(g.checkFor(ALICE)!));
  assert.deepEqual(restricted(g, ALICE.id).at(-1)!.permissions, DEFAULTS);
});

test("check: the challenges are four distinct buttons with exactly one answer", () => {
  const random = seeded(7);
  for (let i = 0; i < 200; i++) {
    const c = makeChallenge(random);
    assert.equal(c.options.length, 4);
    assert.equal(new Set(c.options).size, 4);
    assert.ok(c.answer >= 0 && c.answer < 4);
    const sum = /answer to ([0-9]+) \+ ([0-9]+)/.exec(c.target);
    if (sum) assert.equal(c.options[c.answer], String(Number(sum[1]) + Number(sum[2])));
    else assert.ok(c.target.endsWith(c.options[c.answer]!));
  }
});

// ---------------------------------------------------------------- floods

test("flood: the seventh message in 10 seconds mutes for 10 minutes; later ones are deleted", async () => {
  const h = harness();
  const ids: number[] = [];
  for (let i = 0; i < 6; i++) {
    ids.push((await h.say({ text: `msg ${i}` })).message_id);
    await h.clock.advance(1000);
  }
  assert.equal(restricted(h, ALICE.id).length, 0);
  const seventh = await h.say({ text: "msg 6" });
  assert.deepEqual(deleted(h), [seventh.message_id]);
  const [mute] = restricted(h, ALICE.id);
  assert.equal(mute!.until_date, Math.floor(h.clock.now() / 1000) + 600);
  assert.match(sent(h).at(-1)!.text, /You're muted for 10 minutes\./);
  const late = await h.say({ text: "msg 7" });
  assert.ok(deleted(h).includes(late.message_id), "a message that slips through is deleted");
  // An admin lifts the mute: her messages stay from then on.
  await h.update({
    chat_member: {
      chat: { id: CHAT, type: "supergroup" },
      from: ADMIN,
      date: NOW_S,
      old_chat_member: { status: "restricted", user: ALICE, is_member: true },
      new_chat_member: { status: "member", user: ALICE },
    },
  });
  await h.clock.advance(11_000);
  const unmuted = await h.say({ text: "sorry" });
  assert.ok(!deleted(h).includes(unmuted.message_id));
  // Admins are never muted for it.
  for (let i = 0; i < 12; i++) await h.say({ from: ADMIN, text: `admin ${i}` });
  assert.equal(restricted(h, ADMIN.id).length, 0);
});

test("flood: messages spread out are fine", async () => {
  const h = harness();
  for (let i = 0; i < 20; i++) {
    await h.say({ text: `msg ${i}` });
    await h.clock.advance(2000);
  }
  assert.equal(restricted(h, ALICE.id).length, 0);
  assert.deepEqual(deleted(h), []);
});

// ---------------------------------------------------------------- answers and commands

test("answers: a question gets a reply in its language, once per topic and language in 3 minutes", async () => {
  const h = harness();
  const q = await h.say({ text: "how do I bridge BNB?" });
  const reply = sent(h)[0]!;
  assert.deepEqual(reply.reply_parameters, { message_id: q.message_id, allow_sending_without_reply: true });
  assert.match(reply.text, /^Bridge: https:\/\/bridge\.longyu\.network\nBSC → LONGYU: deposits arrive about a minute later/);
  await h.say({ from: BOB, text: "bridge not working?" });
  assert.equal(sent(h).length, 1, "the same answer is not repeated");
  await h.say({ from: BOB, text: "怎么跨链？" });
  assert.match(sent(h)[1]!.text, /^跨链桥：https:\/\/bridge\.longyu\.network\nBSC → LONGYU：充值大约一分钟后到账/, "a Chinese question gets the Chinese answer");
  await h.say({ from: BOB, text: "跨链没到账" });
  assert.equal(sent(h).length, 2, "nor the Chinese one");
  await h.say({ text: "how long does a withdrawal take?" });
  assert.match(sent(h)[2]!.text, /1 to 1\.5 hours/);
  await h.clock.advance(181_000);
  await h.say({ text: "how do I bridge?" });
  await h.say({ from: BOB, text: "怎么跨链？" });
  assert.equal(sent(h).length, 5);
  // Not a question, an admin, or the channel: no answer.
  await h.clock.advance(181_000);
  await h.say({ text: "bridged fine today" });
  await h.say({ from: ADMIN, text: "how do I mint?" });
  await h.say({ from: { id: 777000, is_bot: false, first_name: "Telegram" }, sender_chat: { id: LINKED_CHANNEL, type: "channel" }, is_automatic_forward: true, text: "How to mint the Genesis NFT?" });
  assert.equal(sent(h).length, 5);
  assert.deepEqual(
    h.logs.filter((l) => l.event === "answered").map((l) => [l.topic, l.lang]),
    [["bridge", "en"], ["bridge", "zh"], ["withdraw", "en"], ["bridge", "en"], ["bridge", "zh"]],
  );
});

test("answers: FUD in Chinese or English gets the facts, calmly, in the same language", async () => {
  const h = harness();
  await h.say({ from: BOB, text: "这就是个割韭菜的骗局，迟早跑路" });
  const zh = sent(h)[0]!.text;
  assert.match(zh, /^有疑问很正常，下面这些都可以自己查证/);
  assert.match(zh, /0\.001 BNB 只需要放在钱包里，不会被转走/);
  assert.ok(zh.includes("https://explorer.longyu.network/address/0xeAfd490DA1a0e7970f9869D3ae3df4CA63CA1e9F"));
  await h.say({ text: "this is just a cash grab, they will rug" });
  const en = sent(h)[1]!.text;
  assert.match(en, /^Fair to ask\. Here's what you can check yourself/);
  assert.match(en, /The 0\.001 BNB only has to be held: it never leaves your wallet/);
  assert.match(en, /the contract can't receive BNB/);
  assert.doesNotMatch(en, /\p{Script=Han}/u);
  // A second wave of the same within the window is not answered again.
  await h.say({ from: BOB, text: "空气币，资金盘" });
  await h.say({ text: "ponzi" });
  assert.equal(sent(h).length, 2);
  assert.deepEqual(h.logs.filter((l) => l.event === "answered").map((l) => [l.topic, l.lang]), [["fud", "zh"], ["fud", "en"]]);
});

test("answers: each topic asked in Chinese is answered in Chinese, and in English when asked in English", async () => {
  const cases: [string, string, RegExp, RegExp][] = [
    ["怎么跨链？", "how do I bridge?", /^跨链桥：/, /^Bridge: /],
    ["为什么提现这么慢", "why does my withdrawal take so long?", /^提现要等一个证明窗口/, /^A withdrawal waits out a proof window/],
    ["怎么提现到BSC", "how to withdraw back to BSC", /^从 LONGYU 提回 BSC/, /^Withdraw from LONGYU to BSC/],
    ["RPC 是什么？", "what is the chain id?", /^LONGYU 主网：\n网络名称：LONGYU\n链 ID：668800/, /^LONGYU mainnet:/],
    ["测试网水龙头在哪", "where is the testnet faucet?", /^LONGYU 测试网/, /^LONGYU Testnet/],
    ["手续费多少？", "how much is the gas fee?", /^LONGYU 上的 gas 用 BNB 支付/, /^Gas on LONGYU/],
    ["LONGYU是什么项目", "what is LONGYU?", /^LONGYU 是一条结算在 BNB 智能链/, /^LONGYU is a Layer 2/],
    ["怎么查交易哈希", "how do I check my transaction hash?", /^区块浏览器：/, /^Explorer: /],
    ["怎么领取奖励", "how can I claim my rewards?", /^挖矿用 LONGYU MINE/, /^Mine at /],
    ["LONG总量多少", "what is the total supply?", /^目前已经挖出的 LONG：1,234,567\.89 LONG。/, /^LONG mined so far: 1,234,567\.89 LONG\./],
    ["最新区块是多少", "latest block?", /^LONGYU 实时数据：\n最新区块：9,876,543\n已铸造的创世 NFT：4,321/, /^LONGYU right now:\nLatest block: 9,876,543/],
    ["什么时候上所", "when TGE?", /^TGE 计划在 2026 年 12 月下旬到 2027 年 3 月之间/, /^TGE is planned between late December 2026 and March 2027/],
    ["有空投吗", "any airdrop?", /^没有空投。/, /^There is no airdrop\./],
    ["LONG的代币经济模型是怎样的？", "what are the tokenomics?", /^LONG 的总量是 750,000,000，永久固定。/, /^LONG's total supply is 750,000,000, fixed for good\./],
    ["邀请码在哪里", "where is my invite link?", /^邀请链接在 LONGYU MINE 应用里/, /^Your invite link/],
    ["创世NFT怎么铸造？", "how do I mint the genesis NFT?", /^创世 NFT 免费铸造，每个钱包限一个/, /^The Genesis NFT is free, one per wallet/],
    ["LONG的合约地址是什么", "what is the LONG contract address?", /^LONGYU 上的官方合约：/, /^Official contracts on LONGYU:/],
    ["怎么兑换？", "how do I add liquidity?", /^LONGYU Swap：/, /^LONGYU Swap: /],
    ["怎么部署合约", "how do I deploy a contract?", /^开发者指南：/, /^Developer guide: /],
    ["BNB转错网络了怎么办", "I sent BNB to the wrong network", /^我们一起查一下/, /^Let's find it/],
    ["应用打不开", "the app is not working", /^抱歉遇到问题了/, /^Sorry about that/],
    ["怎么更换钱包", "how do I change my wallet?", /^在群里发一张你看到的画面截图/, /^Post here with a screenshot/],
    ["这个项目靠谱吗", "is this legit?", /^有疑问很正常/, /^Fair to ask/],
    ["安全吗？有审计吗", "is LONGYU audited?", /^合约都是公开的/, /^The contracts are public/],
    ["有人要我的助记词", "someone asked for my seed phrase", /^保护好你的钱包/, /^Keep your wallet safe/],
    ["怎么导出私钥？", "how do I export my private key?", /^导出私钥：在你创建钱包的那台手机或那个浏览器上打开 LONGYU MINE → 钱包 → 导出私钥。/, /^Export private key: open LONGYU MINE on the phone or browser where you created your wallet → Wallet → Export private key\./],
    ["找不到导出", "can't see export", /^导出私钥：/, /^Export private key: /],
    ["私钥千万不要告诉别人", "never share your private key", /^保护好你的钱包/, /^Keep your wallet safe/],
    ["哪里买加速卡", "can I buy a speed-up card?", /^挖矿是免费的：没有付费加速/, /^Mining is free: there are no paid boosts/],
    ["官网是哪个", "what is the official website?", /^LONGYU 官方链接：/, /^Official LONGYU links:/],
  ];
  for (const [zhQuestion, enQuestion, zh, en] of cases) {
    const h = harness();
    await h.say({ from: BOB, text: zhQuestion });
    await h.say({ text: enQuestion });
    assert.match(sent(h)[0]!.text, zh, zhQuestion);
    assert.match(sent(h)[1]!.text, en, enQuestion);
    assert.doesNotMatch(sent(h)[1]!.text, /\p{Script=Han}/u, enQuestion);
  }
  // In a private chat too.
  const h = harness();
  await h.dm(BOB, "LONG总量多少");
  assert.match(sent(h)[0]!.text, /^目前已经挖出的 LONG/);
  await h.clock.advance(2000);
  await h.dm(BOB, "你好");
  assert.match(sent(h)[1]!.text, /^这个问题我不太确定/);
});

test("answers: replies stay in the forum topic they were asked in", async () => {
  const h = harness();
  await h.say({ text: "is this a scam?", message_thread_id: 12, is_topic_message: true });
  assert.equal(sent(h)[0]!.message_thread_id, 12);
  assert.match(sent(h)[0]!.text, /verified on https:\/\/explorer\.longyu\.network/);
});

test("commands: in the group, addressed to this bot or to none; /start only in private", async () => {
  const h = harness();
  // Two seconds apart: commands count toward the flood limit like any other message.
  const say = async (m: Parameters<typeof h.say>[0]) => {
    await h.clock.advance(2000);
    return h.say(m);
  };
  await say({ text: "/links" });
  assert.match(sent(h)[0]!.text, /Official LONGYU links:/);
  assert.match(sent(h)[0]!.text, /https:\/\/t\.me\/LongyuNetwork_BNB/);
  await say({ text: "/mint@LongyuChatBot" });
  assert.match(sent(h)[1]!.text, /The Genesis NFT is free, one per wallet/);
  await say({ text: "/mint@SomeOtherBot" });
  await say({ text: "/start" });
  await say({ text: "/unknown" });
  assert.equal(sent(h).length, 2);
  await say({ text: "/links" });
  assert.equal(sent(h).length, 2, "the same command is answered once in 30 seconds");
  await say({ from: BOB, text: "/withdraw" });
  assert.match(sent(h)[2]!.text, /1 to 1\.5 hours/, "English, though Bob's Telegram is in Chinese");
  await say({ text: "/claim" });
  assert.match(sent(h)[3]!.text, /Start a session each day/);
  await say({ text: "/faq" });
  assert.match(sent(h)[4]!.text, /There are no paid boosts or speed-up cards/);
  await say({ text: "/help" });
  assert.match(sent(h)[5]!.text, /\/bridge move BNB in and out/);
  await say({ text: "/bridge" });
  assert.match(sent(h)[6]!.text, /bridge\.longyu\.network/);
});

test("commands: a private chat answers directly", async () => {
  const h = harness();
  await h.dm(ALICE, "/start");
  assert.match(sent(h)[0]!.text, /^Hi! I answer questions about LONGYU/);
  assert.equal(sent(h)[0]!.reply_parameters, undefined);
  assert.equal(sent(h)[0]!.chat_id, ALICE.id);
  await h.clock.advance(2000);
  await h.dm(ALICE, "withdraw");
  assert.match(sent(h)[1]!.text, /0\.0001 BNB fee/);
  await h.clock.advance(2000);
  await h.dm(ALICE, "创世NFT");
  assert.match(sent(h)[2]!.text, /^创世 NFT 免费铸造，每个钱包限一个/, "a Chinese question, a Chinese answer");
  await h.clock.advance(2000);
  await h.dm(ALICE, "hello there");
  assert.match(sent(h)[3]!.text, /Try \/help/);
  await h.clock.advance(2000);
  await h.dm(BOB, "/start");
  assert.match(sent(h)[4]!.text, /^Hi! I answer questions about LONGYU/, "English for a Chinese Telegram too");
  // Links are not moderated in a private chat.
  await h.clock.advance(2000);
  await h.dm(ALICE, "evil.com?");
  assert.deepEqual(deleted(h), []);
});

test("commands: each has its own 30 seconds, so different commands one after another are all answered", async () => {
  const h = harness();
  for (const command of ["/links", "/bridge", "/mine", "/supply"]) await h.say({ text: command });
  const texts = sent(h).map((s) => s.text);
  assert.equal(texts.length, 4);
  assert.match(texts[0]!, /Official LONGYU links:/);
  assert.match(texts[1]!, /after 15 BSC blocks/);
  assert.match(texts[2]!, /Start a session each day/);
  assert.match(texts[3]!, /^LONG mined so far: 1,234,567\.89 LONG\./);
  await h.say({ text: "/bridge" });
  assert.equal(sent(h).length, 4, "the same command again within 30 s is not");
  await h.clock.advance(30_000);
  await h.say({ text: "/bridge" });
  assert.equal(sent(h).length, 5);
});

test("commands: every topic command answers, in English for everyone", async () => {
  const cases: [string, RegExp][] = [
    ["/about", /block every 250 ms/],
    ["/network", /Network name: LONGYU\nChain ID: 668800/],
    ["/testnet", /Chain ID: 668801/],
    ["/gas", /0\.001 gwei/],
    ["/withdraw", /1 to 1\.5 hours/],
    ["/genesis", /Contract: 0xeAfd490DA1a0e7970f9869D3ae3df4CA63CA1e9F/],
    ["/contracts", /WBNB: 0x4200000000000000000000000000000000000006/],
    ["/swap", /Tokens other people launch aren't checked by LONGYU/],
    ["/explorer", /Search any address, transaction hash, block or token/],
    ["/wallet", /this bot never asks you for anything/],
    ["/key", /^Export private key: open LONGYU MINE on the phone or browser where you created your wallet → Wallet → Export private key\.\n• Created it on your phone and now on the web\? Export it from the phone\./],
    ["/export", /^Export private key: /],
    ["/privatekey", /Linked your own wallet \(like MetaMask\)\? Your key is in that wallet app, not in LONGYU\./],
  ];
  for (const [command, expected] of cases) {
    const h = harness();
    await h.say({ text: command });
    // Bob's Telegram is in Chinese: the same English answer.
    await h.dm(BOB, command);
    assert.match(sent(h)[0]!.text, expected, command);
    assert.equal(sent(h)[1]!.text, sent(h)[0]!.text, `${command} for Bob`);
  }
  // The verify command shows as code, and its <placeholders> are escaped.
  const h = harness();
  await h.say({ text: "/dev" });
  assert.match(sent(h)[0]!.text, /<code>forge verify-contract &lt;address&gt; &lt;path:Name&gt; --verifier blockscout --verifier-url https:\/\/explorer\.longyu\.network\/api --chain-id 668800<\/code>/);
});

test("live: /supply and /stats read the chain, keep the numbers for a while, and say so when it cannot be read", async () => {
  const h = harness();
  await h.dm(ALICE, "/supply");
  assert.match(sent(h)[0]!.text, /^LONG mined so far: 1,234,567\.89 LONG\.\n\nLONG's total supply is fixed at 750,000,000/);
  assert.deepEqual(h.rpc.calls, [{ method: "eth_call", params: [{ to: "0x227d09Ed52A9aaB1c58CeA205E31DFc7d7cb7D13", data: "0x18160ddd" }, "latest"] }]);

  await h.clock.advance(2000);
  await h.dm(ALICE, "/stats");
  const stats = sent(h)[1]!.text;
  assert.match(stats, /Latest block: 9,876,543\nGenesis NFTs minted: 4,321\nLONG mined so far: 1,234,567\.89 LONG/);
  assert.equal(h.rpc.calls.length, 3, "LONG's supply came from the cache");

  // Within the minute: no new reads. After it: read again, with the new number.
  h.rpc.state.longWei = 2_000_000n * 10n ** 18n;
  await h.clock.advance(2000);
  await h.dm(BOB, "/supply");
  assert.match(sent(h)[2]!.text, /^LONG mined so far: 1,234,567\.89 LONG\./);
  assert.equal(h.rpc.calls.length, 3);
  await h.clock.advance(60_000);
  await h.dm(ALICE, "/supply");
  assert.match(sent(h)[3]!.text, /^LONG mined so far: 2,000,000 LONG\./);

  // The RPC is down: an honest answer, a log line, and a fresh try next time.
  h.rpc.state.down = true;
  await h.clock.advance(61_000);
  await h.dm(ALICE, "/supply");
  assert.match(sent(h)[4]!.text, /^LONG's supply can't be read right now\./);
  await h.clock.advance(2000);
  await h.dm(ALICE, "/stats");
  assert.match(sent(h)[5]!.text, /^The live numbers can't be read right now\./);
  assert.ok(h.logs.some((l) => l.event === "rpc_failed" && l.what === "supply"));
  h.rpc.state.down = false;
  await h.clock.advance(2000);
  await h.dm(ALICE, "/supply");
  assert.match(sent(h)[6]!.text, /^LONG mined so far: 2,000,000 LONG\./);
});

test("live: a question about the supply in the group gets the live answer", async () => {
  const h = harness();
  await h.say({ text: "what is the total supply of LONG?" });
  assert.match(sent(h)[0]!.text, /^LONG mined so far: 1,234,567\.89 LONG\./);
  // The fixed total and where the plan is; no date.
  assert.match(sent(h)[0]!.text, /750,000,000[\s\S]*\/tokenomics/);
  assert.doesNotMatch(sent(h)[0]!.text, /max|allocation|20\d\d/i);
});

test("languages: commands, notices, the human check and the welcome are never in Chinese; answers to Chinese questions always are", async () => {
  const h = harness();
  const zh = { ...BOB, id: 50, first_name: "Wei", language_code: "zh-hans" };
  const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : []);
  /** What the bot said (messages, edits, pop-ups) while an action ran. */
  const during = async (action: () => Promise<unknown>) => {
    const n = h.tg.calls.length;
    await action();
    return h.tg.calls.slice(n).filter((c) => ["sendMessage", "editMessageText", "answerCallbackQuery"].includes(c.method));
  };
  const english: Call[] = [];
  const englishOnly = async (action: () => Promise<unknown>) => void english.push(...(await during(action)));

  // The human check, with a wrong tap, someone else's tap and the welcome; then one that times out.
  await englishOnly(async () => {
    await h.join(zh);
    await h.tap(zh, zh, (solve(h.checkFor(zh)!) + 1) % 4);
    await h.tap({ ...ALICE, language_code: "zh" }, zh, 0);
    await h.tap(zh, zh, solve(h.checkFor(zh)!));
    await h.join({ ...zh, id: 51 });
    await h.clock.advance(300_000);
  });
  // Notices for messages written in Chinese: a link, a forward, the third strike, a flood.
  await englishOnly(async () => {
    await h.say({ from: zh, text: "访问evil.com领取" });
    await h.say({ from: zh, text: "看看", forward_origin: { type: "channel", chat: { id: -100777, type: "channel", username: "free_coins" }, message_id: 1, date: 0 } });
    await h.say({ from: zh, text: "加群 evil.com" });
    await h.clock.advance(3_700_000);
    for (let i = 0; i < 7; i++) await h.say({ from: { ...zh, id: 52 }, text: `消息 ${i}` });
  });
  // Every command, in the group and in private, from someone whose Telegram is in Chinese, with the RPC up and down.
  await englishOnly(async () => {
    for (const command of ["start", "help", "faq", ...Object.keys(COMMAND_TOPICS)]) {
      await h.clock.advance(2500);
      await h.say({ from: { ...zh, id: 54 }, text: `/${command}` });
      await h.dm(zh, `/${command}`);
    }
    h.rpc.state.down = true;
    await h.clock.advance(120_000);
    await h.dm(zh, "/supply");
    await h.clock.advance(2000);
    await h.dm(zh, "/stats");
    h.rpc.state.down = false;
  });
  assert.ok(english.length > 70, `${english.length} messages`);
  for (const call of english) for (const text of strings(call.params)) assert.doesNotMatch(text, /\p{Script=Han}/u, `${call.method}: ${text.slice(0, 80)}`);

  // Questions in Chinese on every topic, in the group and in private: every answer is in Chinese.
  const questions = [
    "怎么跨链？", "为什么提现这么慢", "怎么提现到BSC", "RPC 是什么？", "测试网水龙头在哪", "手续费多少？", "LONGYU是什么项目", "怎么查交易哈希",
    "怎么领取奖励", "LONG总量多少", "最新区块是多少", "什么时候上所", "有空投吗", "邀请码在哪里", "创世NFT怎么铸造？", "LONG的合约地址是什么",
    "怎么兑换？", "怎么部署合约", "BNB转错网络了怎么办", "应用打不开", "怎么更换钱包", "这个项目靠谱吗", "割韭菜的空气币", "安全吗？有审计吗",
    "有人要我的助记词", "哪里买加速卡", "官网是哪个", "代币分配是怎样的？", "你好",
  ];
  for (const text of questions) {
    await h.clock.advance(200_000);
    const answers = await during(async () => {
      await h.say({ from: { ...zh, id: 53 }, text });
      await h.dm(zh, text);
    });
    assert.equal(answers.length, text === "你好" ? 1 : 2, text);
    for (const call of answers) assert.match(call.params.text, /\p{Script=Han}/u, text);
  }
  await h.bot.stop();
});

// ---------------------------------------------------------------- scope and safety

test("scope: with CHAT_IDS set, other groups are left alone", async () => {
  const h = harness({ CHAT_IDS: "-1001111111111" });
  await h.say({ text: "evil.com" });
  await h.join(BOB);
  await h.say({ text: "how do I bridge?" });
  assert.equal(h.tg.calls.length, 0);
  assert.deepEqual(h.logs, [{ event: "chat_not_listed", chat: CHAT }]);
});

test("safety: logs carry no token and no message text; a failing update is logged and passed over", async () => {
  const h = harness();
  h.tg.on("deleteMessage", () => new FakeError(400, "Bad Request: message can't be deleted"));
  await h.say({ text: "my secret words evil.com" });
  await h.say({ text: "how do I bridge? my secret question" });
  await h.bot.handleUpdate({ update_id: 99, message: { message_id: 1 } as never });
  const text = JSON.stringify(h.logs);
  assert.ok(!text.includes(TOKEN) && !text.includes(TOKEN.split(":")[1]!));
  assert.ok(!text.includes("secret"));
  assert.ok(h.logs.some((l) => l.event === "call_failed" && l.what === "deleteMessage" && l.code === 400));
  assert.ok(h.logs.some((l) => l.event === "update_failed" && l.update === 99));
  assert.ok(h.tg.urls.every((u) => u.startsWith(`https://api.telegram.org/bot${TOKEN}/`)));
});

test("stop: short-lived messages are deleted at once rather than left behind", async () => {
  const h = harness();
  await h.say({ text: "evil.com" });
  await h.join(BOB);
  assert.equal(deleted(h).length, 2);
  await h.bot.stop();
  assert.equal(deleted(h).length, 3, "the notice");
  assert.equal(h.clock.waiting(), 0);
});

test("answers: an admin gets an answer only when the bot is mentioned or answered, so admins can test it or hand a question over", async () => {
  const h = harness();
  await h.say({ from: ADMIN, text: "how do I bridge BNB?" });
  assert.equal(sent(h).length, 0, "an admin's own question is not answered");
  await h.say({ from: ADMIN, text: `@${ME.username} how do I bridge BNB?` });
  assert.match(sent(h)[0]!.text, /^Bridge: https:\/\/bridge\.longyu\.network/);
  await h.say({ from: ADMIN, text: "这是骗局吗？", reply_to_message: { message_id: 1, from: ME } });
  assert.match(sent(h)[1]!.text, /[\u4e00-\u9fff]/, "a reply to the bot in Chinese gets the Chinese answer");
  // Replying to someone else is not asking the bot.
  await h.say({ from: ADMIN, text: "how long does a withdrawal take?", reply_to_message: { message_id: 2, from: BOB } });
  assert.equal(sent(h).length, 2);
});

test("welcome: the GIF with the message as its caption, and each newcomer's welcome replaces the one before", async () => {
  const h = harness({ WELCOME_ANIMATION: "CgACAgQAAxkBAAIBQ2dGenesisWelcomeAnimationFileId_1234" });
  for (const who of [ALICE, BOB]) {
    await h.join(who);
    await h.tap(who, who, solve(h.checkFor(who)!));
  }
  const gifs = h.tg.of("sendAnimation");
  assert.equal(gifs.length, 2);
  assert.equal(gifs[0]!.animation, "CgACAgQAAxkBAAIBQ2dGenesisWelcomeAnimationFileId_1234");
  assert.equal(gifs[0]!.parse_mode, "HTML");
  assert.match(gifs[0]!.caption, /^Welcome to LONGYU, <a href="tg:\/\/user\?id=20">Alice<\/a> 👋/);
  assert.doesNotMatch(gifs[1]!.caption, /[\u4e00-\u9fff]/);
  // Alice's welcome is removed when Bob's is posted.
  const aliceWelcome = (h.tg.calls.find((c) => c.method === "sendAnimation")!.result as { message_id: number }).message_id;
  assert.ok(deleted(h).includes(aliceWelcome));
});

test("welcome: without the GIF, or when Telegram refuses it, the message is sent on its own", async () => {
  const h = harness({ WELCOME_ANIMATION: "https://example.org/broken.mp4" });
  h.tg.on("sendAnimation", () => new FakeError(400, "Bad Request: wrong file"));
  await h.join(ALICE);
  await h.tap(ALICE, ALICE, solve(h.checkFor(ALICE)!));
  assert.match(sent(h).at(-1)!.text, /^Welcome to LONGYU/);
  assert.ok(h.logs.some((l) => l.event === "welcome_animation_failed"));
});

test("own posts: a GIF or sticker at most every 2 hours, only after people talked, never mid-conversation", async () => {
  const GIF = "CgACAgQAAxkBAAIBQ2dFunMoonAnimationFileId_1234";
  const STICKER = "CAACAgQAAxkBAAIBQ2dFunGmStickerFileId_12345";
  const h = harness({ FUN_POSTS: `gif:moon:${GIF},sticker:${STICKER}` });
  const posts = () => h.tg.calls.filter((c) => c.method === "sendAnimation" || c.method === "sendSticker");
  // Nobody talks: nothing, however long.
  await h.clock.advance(5 * 60 * 60_000);
  assert.equal(posts().length, 0);
  // People talk, then go quiet: one post, once two hours have passed since the start.
  await h.say({ text: "gm all" });
  await h.clock.advance(10 * 60_000);
  assert.equal(posts().length, 1);
  const first = posts()[0]!;
  if (first.method === "sendAnimation") {
    assert.equal(first.params.animation, GIF);
    assert.match(first.params.caption, /moon/);
  } else assert.equal(first.params.sticker, STICKER);
  // No talk since: no second post. Talk inside the two hours: still none until they pass.
  await h.clock.advance(3 * 60 * 60_000);
  assert.equal(posts().length, 1);
  await h.say({ text: "anyone here?" });
  await h.clock.advance(60_000);
  assert.equal(posts().length, 1, "not in the middle of a conversation");
  await h.clock.advance(10 * 60_000);
  assert.equal(posts().length, 2);
  // The next one is a different item while there is another to choose.
  assert.notEqual(posts()[1]!.method, first.method);
  await h.bot.stop();
  assert.equal(h.clock.waiting(), 0, "stop cancels the timer");
});
