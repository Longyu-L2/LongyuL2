import { test } from "node:test";
import assert from "node:assert/strict";
import { updateState } from "./app-update.ts";

test("the update notice: available when newer, required below the minimum, quiet otherwise", () => {
  const release = { version: "1.1.3", code: 14, minCode: 0, url: "https://mine.longyu.network/download/android" };
  assert.equal(updateState(13, release), "available");
  assert.equal(updateState(14, release), "current");
  assert.equal(updateState(15, release), "current");
  assert.equal(updateState(10, { ...release, minCode: 12 }), "required");
  assert.equal(updateState(13, { ...release, code: 0 }), "current");
  assert.equal(updateState(0, release), "current", "an app that cannot read its build number is left alone");
  assert.equal(updateState(13, null), "current");
});
