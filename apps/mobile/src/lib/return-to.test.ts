import { test } from "node:test";
import assert from "node:assert/strict";
import { afterSetUp, forgetReturn, keepReturn, returnTo } from "./return-to.ts";

test("after sign-in a visitor goes back to the Node page they came from, and nowhere else a link could name", () => {
  forgetReturn();
  assert.equal(returnTo(), null);
  assert.equal(afterSetUp(), "/mine");
  keepReturn("/node");
  assert.equal(returnTo(), "/node");
  assert.equal(afterSetUp(), "/node");
  forgetReturn();
  assert.equal(afterSetUp(), "/mine");
  for (const elsewhere of ["/export-key", "https://example.com", "//example.com", "/node/../export-key", ""]) {
    keepReturn(elsewhere);
    assert.equal(returnTo(), null, elsewhere);
  }
});

test("in a browser the page to go back to is kept in the tab, which survives the trip to X, and only an allowed one is read", () => {
  const kept = new Map<string, string>();
  const g = globalThis as { window?: unknown };
  g.window = { sessionStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) } };
  try {
    keepReturn("/node");
    assert.equal(kept.get("longyu.returnTo"), "/node");
    forgetReturn();
    // The page came back as a fresh load: memory is empty, the tab still has it.
    kept.set("longyu.returnTo", "/node");
    assert.equal(afterSetUp(), "/node");
    kept.set("longyu.returnTo", "/export-key");
    assert.equal(afterSetUp(), "/mine");
    forgetReturn();
    assert.equal(kept.has("longyu.returnTo"), false);
  } finally {
    delete g.window;
  }
});
