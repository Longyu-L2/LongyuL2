import { test } from "node:test";
import assert from "node:assert/strict";
import { qrPath } from "./qr.ts";

const ADDRESS = "0x1beA1c0BE9ca54FC4942AC49D3bC634DaAED474C";

/** The dark modules a path draws, as "row,col" (quiet zone included). */
function modules(d: string): Set<string> {
  const dark = new Set<string>();
  for (const [, x, y, run] of d.matchAll(/M(\d+) (\d+)h(\d+)v1h-\3z/g)) {
    for (let i = 0; i < Number(run); i++) dark.add(`${y},${Number(x) + i}`);
  }
  return dark;
}

test("an address is a version 3 code inside a quiet zone of four modules", () => {
  const { size, d } = qrPath(ADDRESS);
  assert.equal(size, 29 + 8);
  assert.match(d, /^(M\d+ \d+h\d+v1h-\d+z)+$/);
  const dark = modules(d);
  for (const m of dark) {
    const [r, c] = m.split(",").map(Number) as [number, number];
    assert.ok(r >= 4 && r < size - 4 && c >= 4 && c < size - 4, m);
  }
  // The three finder patterns: a dark ring of 7, a light ring, a dark 3 × 3 core.
  for (const [top, left] of [[4, 4], [4, size - 11], [size - 11, 4]] as const) {
    for (let i = 0; i < 7; i++) {
      for (const [r, c] of [[top, left + i], [top + 6, left + i], [top + i, left], [top + i, left + 6]]) assert.ok(dark.has(`${r},${c}`), `${r},${c}`);
    }
    for (let r = 2; r < 5; r++) for (let c = 2; c < 5; c++) assert.ok(dark.has(`${top + r},${left + c}`));
    assert.ok(!dark.has(`${top + 1},${left + 1}`));
  }
});

test("the code depends on the text, and only on it", () => {
  assert.equal(qrPath(ADDRESS).d, qrPath(ADDRESS).d);
  assert.notEqual(qrPath(ADDRESS).d, qrPath(ADDRESS.replace("C", "D")).d);
});
