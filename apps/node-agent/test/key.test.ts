/**
 * The node key file. The permission checks need a POSIX file system: on Windows they are skipped
 * (run this file on Linux, as the agent runs in Docker, to cover them).
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateKeyToAddress } from "viem/accounts";
import type { Hex } from "viem";
import { KEY_FILE, KeyError, loadNodeKey } from "../src/key.ts";

const posix = process.platform !== "win32";
const root = mkdtempSync(join(tmpdir(), "longyu-node-agent-test-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = () => join(root, `data-${++n}`);
const mode = (path: string) => statSync(path).mode & 0o777;

test("first start: a new key in DATA_DIR, readable by the agent only; the same key every start after", () => {
  const dir = fresh();
  const first = loadNodeKey(dir);
  assert.equal(first.source, "new");
  assert.equal(first.path, join(dir, KEY_FILE));
  assert.match(first.key, /^0x[0-9a-f]{64}$/);
  assert.equal(readFileSync(first.path!, "utf8"), `${first.key}\n`);
  if (posix) {
    assert.equal(mode(first.path!), 0o600);
    assert.equal(mode(dir) & 0o077, 0, "the folder it made is the agent's only");
  }
  const again = loadNodeKey(dir);
  assert.deepEqual(again, { key: first.key, source: "file", path: first.path, notes: [] });
  // Each new server gets its own key.
  assert.notEqual(loadNodeKey(fresh()).key, first.key);
});

test("NODE_KEY wins, and nothing is written", () => {
  const dir = fresh();
  const given = `0x${"ab".repeat(32)}` as Hex;
  const k = loadNodeKey(dir, given);
  assert.deepEqual(k, { key: given, source: "env", path: null, notes: [] });
  assert.equal(existsSync(join(dir, KEY_FILE)), false);
  assert.equal(privateKeyToAddress(k.key).length, 42);
  assert.throws(() => loadNodeKey(dir, "0x12" as Hex), KeyError);
});

test("a key file kept from before is used as it is, with or without its line break", () => {
  const dir = fresh();
  loadNodeKey(dir);
  const kept = `0x${"cd".repeat(32)}`;
  writeFileSync(join(dir, KEY_FILE), `  ${kept}\r\n`, { mode: 0o600 });
  assert.equal(loadNodeKey(dir).key, kept);
});

test("a damaged key file stops the agent with what to do, and is never replaced", () => {
  const dir = fresh();
  loadNodeKey(dir);
  const path = join(dir, KEY_FILE);
  for (const bad of ["", "0x1234\n", `${"ab".repeat(32)}\n`, `0x${"zz".repeat(32)}`]) {
    writeFileSync(path, bad);
    assert.throws(() => loadNodeKey(dir), (e: unknown) => e instanceof KeyError && /is damaged\. Put back the copy you kept, or delete the file/.test(e.message) && !e.message.includes(bad.trim() || "\u0000"));
    assert.equal(readFileSync(path, "utf8"), bad);
  }
});

test("a key file others could read is closed to them, with a note for the log", { skip: !posix && "POSIX permissions only" }, () => {
  const dir = fresh();
  const made = loadNodeKey(dir);
  chmodSync(made.path!, 0o644);
  const k = loadNodeKey(dir);
  assert.equal(k.key, made.key);
  assert.equal(mode(made.path!), 0o600);
  assert.equal(k.notes.length, 1);
  assert.match(k.notes[0]!, /could be read by other users; it is now readable by the node software only/);
  assert.deepEqual(loadNodeKey(dir).notes, []);
});

test("a key file is made with mode 0600 even under a loose umask", { skip: !posix && "POSIX permissions only" }, () => {
  const before = process.umask(0o000);
  try {
    const k = loadNodeKey(fresh());
    assert.equal(mode(k.path!), 0o600);
  } finally {
    process.umask(before);
  }
});

test("a DATA_DIR that cannot be written is a clear error", { skip: !posix && "POSIX permissions only" }, () => {
  if (process.getuid?.() === 0) return; // root writes anywhere
  const dir = fresh();
  loadNodeKey(dir);
  rmSync(join(dir, KEY_FILE));
  chmodSync(dir, 0o500);
  try {
    assert.throws(() => loadNodeKey(dir), /Cannot write the node key to .*Check that the data volume is writable/);
  } finally {
    chmodSync(dir, 0o700);
  }
});
