import { test } from "node:test";
import assert from "node:assert/strict";
import { activityLine, appendPage, dayOf, type ActivityEvent } from "./activity.ts";
import { en } from "./i18n.ts";

const at = "1764000000";
const HASH = `0x${"ab".repeat(32)}`;

test("each kind of event reads as its own line", () => {
  const line = (e: ActivityEvent) => {
    const l = activityLine(e)!;
    return { icon: l.icon, title: l.title, vars: l.vars, day: l.day, address: l.address, amount: l.amount, tx: l.tx, failed: l.failed };
  };
  const none = { vars: {}, day: null, address: null, amount: null, tx: null, failed: false };
  assert.deepEqual(line({ type: "session", at, day: "12" }), { ...none, icon: "pearl", title: "eventSession", day: "12" });
  assert.deepEqual(line({ type: "reward", at, day: "12", amount: "24300000000000000000" }), {
    ...none, icon: "gem", title: "eventReward", day: "12", amount: { wei: "24300000000000000000", plus: true },
  });
  assert.deepEqual(line({ type: "claim", at, status: "confirmed", amount: "5", txHash: HASH }), {
    ...none, icon: "wallet", title: "claimStatusConfirmed", amount: { wei: "5", plus: false }, tx: HASH,
  });
  // No amount yet, a transaction that is not one, and a failed claim.
  assert.deepEqual(line({ type: "claim", at, status: "queued", amount: null, txHash: null }), { ...none, icon: "wallet", title: "claimStatusQueued" });
  assert.equal(activityLine({ type: "claim", at, status: "sent", amount: null, txHash: "javascript:alert(1)" })!.tx, null);
  assert.equal(activityLine({ type: "claim", at, status: "failed", amount: null, txHash: HASH })!.failed, true);
  assert.deepEqual(line({ type: "task", at, task: "repost-19", kind: "repost" }), { ...none, icon: "share", title: "eventRepost" });
  assert.deepEqual(line({ type: "task", at, task: "quiz-1", kind: "quiz" }), { ...none, icon: "check", title: "eventTask" });
  assert.deepEqual(line({ type: "invite", at, handle: "bob" }), { ...none, icon: "users", title: "eventInvite", vars: { name: "bob" } });
  assert.deepEqual(line({ type: "wallet", at, address: "0xabc", change: "changed" }), { ...none, icon: "link", title: "eventWalletChanged", address: "0xabc" });
  assert.equal(activityLine({ type: "wallet", at, address: "0xabc", change: "linked" })!.title, "eventWalletLinked");
  // A kind a newer API sends is left out, not shown wrong.
  assert.equal(activityLine({ type: "badge", at } as unknown as ActivityEvent), null);
  assert.equal(activityLine({ type: "claim", at, status: "lost", amount: null, txHash: null } as unknown as ActivityEvent), null);
  // Every title is a string the app has.
  for (const kind of ["follow", "repost", "like", "reply", "share"]) {
    assert.ok(activityLine({ type: "task", at, task: kind, kind })!.title in en, kind);
  }
});

test("times read as today and yesterday by the device's calendar", () => {
  const now = new Date(2026, 10, 25, 9, 30).getTime();
  const s = (d: Date) => d.getTime() / 1000;
  assert.equal(dayOf(s(new Date(2026, 10, 25, 0, 0, 1)), now), "today");
  assert.equal(dayOf(s(new Date(2026, 10, 24, 23, 59)), now), "yesterday");
  assert.equal(dayOf(s(new Date(2026, 10, 24, 0, 0)), now), "yesterday");
  assert.equal(dayOf(s(new Date(2026, 10, 23, 23, 59)), now), null);
  assert.equal(dayOf(s(new Date(2025, 10, 25, 9, 30)), now), null);
  // Over the turn of a month and a year.
  assert.equal(dayOf(s(new Date(2026, 11, 31, 22, 0)), new Date(2027, 0, 1, 8, 0).getTime()), "yesterday");
});

test("a further page is added after the events shown, without any twice", () => {
  const page1: ActivityEvent[] = [{ type: "session", at: "30", day: "2" }, { type: "invite", at: "20", handle: "bob" }];
  const page2: ActivityEvent[] = [{ type: "invite", at: "20", handle: "bob" }, { type: "reward", at: "10", day: "1", amount: "1" }];
  assert.deepEqual(appendPage(page1, page2).map((e) => e.at), ["30", "20", "10"]);
  assert.deepEqual(appendPage([], page2), page2);
});
