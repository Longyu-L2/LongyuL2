/**
 * Tries made here (test/trie-builder.ts) with what the mainnet state trie does not have: short nodes
 * inline in their parent, extensions, a value in a branch, keys of other lengths.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { bytesToHex, hexToBytes, keccak256, toRlp, type Address, type Hex } from "viem";
import { EMPTY_CODE_HASH, EMPTY_TRIE_ROOT, ProofError, decodeRlp, verifyAccountProof, verifyTrieProof } from "../src/index.ts";
import { TestTrie, accountRlp } from "./trie-builder.ts";

/** A small deterministic random source, so a failing case can be found again. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const hexOf = (rand: () => number, bytes: number): Hex => bytesToHex(Uint8Array.from({ length: bytes }, () => Math.floor(rand() * 256)));
const hex = (v: Uint8Array | null) => (v === null ? null : bytesToHex(v));
const throwsProof = (fn: () => unknown, message?: string) => assert.throws(fn, (e: unknown) => e instanceof ProofError, message);

test("short keys and values: inline nodes, extensions and branch values, present and absent", () => {
  let inline = 0;
  const kinds = new Set<string>();
  for (let seed = 1; seed <= 60; seed++) {
    const rand = rng(seed);
    const entries = new Map<Hex, Hex>();
    const count = 1 + Math.floor(rand() * 12);
    // Keys of 1 to 3 bytes sharing prefixes, values of 1 to 3 bytes: nodes small enough to sit inline.
    for (let i = 0; i < count; i++) {
      const len = 1 + Math.floor(rand() * 3);
      const key = `0x${rand() < 0.5 ? "ab" : "ac"}${hexOf(rand, len).slice(4)}`.padEnd(2 + len * 2, "0") as Hex;
      entries.set(key, hexOf(rand, 1 + Math.floor(rand() * 3)));
    }
    const trie = new TestTrie(entries);
    if (trie.hasInline()) inline++;
    for (const k of trie.kinds()) kinds.add(k);
    for (const [k, v] of entries) assert.equal(hex(verifyTrieProof(trie.root, k, trie.prove(k))), v, `seed ${seed}, key ${k}`);
    for (let i = 0; i < 10; i++) {
      const len = 1 + Math.floor(rand() * 3);
      const k = `0x${rand() < 0.5 ? "ab" : "ad"}${hexOf(rand, len).slice(4)}`.padEnd(2 + len * 2, "0") as Hex;
      if (entries.has(k)) continue;
      assert.equal(verifyTrieProof(trie.root, k, trie.prove(k)), null, `seed ${seed}, absent ${k}`);
    }
  }
  assert.ok(inline > 30, `inline nodes in ${inline} tries`);
  for (const k of ["leaf", "extension", "branch", "branch with value"]) assert.ok(kinds.has(k), k);
});

test("a short root is still referred to by its hash and must be in the proof", () => {
  const trie = new TestTrie(new Map([["0x01", "0x02"]]));
  const proof = trie.prove("0x01");
  assert.ok(proof[0]!.length < 2 + 64);
  assert.equal(hex(verifyTrieProof(trie.root, "0x01", proof)), "0x02");
  assert.equal(verifyTrieProof(trie.root, "0x02", trie.prove("0x02")), null);
  throwsProof(() => verifyTrieProof(trie.root, "0x01", []));
});

test("the empty trie holds nothing", () => {
  assert.equal(verifyTrieProof(EMPTY_TRIE_ROOT, "0x01", []), null);
  assert.equal(verifyTrieProof(EMPTY_TRIE_ROOT, "0x01", ["0x80"]), null);
  throwsProof(() => verifyTrieProof(EMPTY_TRIE_ROOT, "0x01", ["0x80", "0x80"]));
  throwsProof(() => verifyTrieProof(EMPTY_TRIE_ROOT, "0x01", ["0xc0"]));
});

test("a state trie with extensions: accounts present and absent, tampering refused", () => {
  const rand = rng(7);
  const entries = new Map<Hex, Hex>();
  const accounts: { address: Address; nonce: bigint; balance: bigint; storageRoot: Hex; codeHash: Hex }[] = [];
  for (let i = 0; i < 40; i++) {
    const address = hexOf(rand, 20) as Address;
    const a = { address, nonce: BigInt(i), balance: i % 3 === 0 ? 0n : BigInt(hexOf(rand, 1 + (i % 12))), storageRoot: i % 2 ? EMPTY_TRIE_ROOT : keccak256(address), codeHash: i % 4 ? EMPTY_CODE_HASH : keccak256(hexOf(rand, 8)) };
    accounts.push(a);
    entries.set(keccak256(address), accountRlp(a.nonce, a.balance, a.storageRoot, a.codeHash));
  }
  // Two keys that share their first 4 nibbles force an extension below the root.
  const twins: Address[] = [];
  for (let n = 0; twins.length < 2 && n < 1_000_000; n++) {
    const address = `0x${n.toString(16).padStart(40, "0")}` as Address;
    if (keccak256(address).startsWith("0x0000")) twins.push(address);
  }
  assert.equal(twins.length, 2);
  for (const address of twins) {
    accounts.push({ address, nonce: 1n, balance: 5n, storageRoot: EMPTY_TRIE_ROOT, codeHash: EMPTY_CODE_HASH });
    entries.set(keccak256(address), accountRlp(1n, 5n, EMPTY_TRIE_ROOT, EMPTY_CODE_HASH));
  }
  const trie = new TestTrie(entries);
  assert.ok(trie.kinds().has("extension"));
  for (const a of accounts) {
    const proof = trie.prove(keccak256(a.address));
    assert.deepEqual(verifyAccountProof(trie.root, a.address, proof), {
      exists: true, nonce: a.nonce, balance: a.balance, storageRoot: a.storageRoot, codeHash: a.codeHash,
    });
    for (let i = 0; i < proof.length; i++) {
      throwsProof(() => verifyAccountProof(trie.root, a.address, proof.filter((_, j) => j !== i)));
    }
  }
  for (let i = 0; i < 40; i++) {
    const address = hexOf(rand, 20) as Address;
    assert.equal(verifyAccountProof(trie.root, address, trie.prove(keccak256(address))).exists, false);
  }
});

test("a node that is not a trie node is refused, even when its hash is right", () => {
  const key: Hex = `0x${"11".repeat(32)}`;
  // Each is a single-node proof whose root is the node's own hash, so only its shape is wrong.
  const bad: [string, Hex][] = [
    ["a plain string", toRlp(`0x${"ab".repeat(40)}`)],
    ["a list of 3", toRlp(["0x20", "0x01", "0x02"])],
    ["a list of 16", toRlp(Array(16).fill("0x"))],
    ["a path flag of 4", toRlp(["0x41", `0x${"cc".repeat(40)}`])],
    ["an even path with a padding nibble", toRlp(["0x21", `0x${"cc".repeat(40)}`])],
    ["a leaf with an empty value", toRlp([`0x20${"11".repeat(32)}`, "0x"])],
    ["a leaf whose value is a list", toRlp([`0x20${"11".repeat(32)}`, ["0x01"]])],
    ["an extension without a path", toRlp(["0x00", `0x${"cc".repeat(32)}`])],
    ["an extension to nothing", toRlp(["0x11", "0x"])],
    ["a child of 31 bytes", toRlp([...Array(16).fill(`0x${"cc".repeat(31)}`), "0x"])],
    ["a branch value that is a list", toRlp([...Array(16).fill("0x"), ["0x01"]])],
    ["a path that is a list", toRlp([["0x20"], "0x01"])],
  ];
  for (const [name, node] of bad) throwsProof(() => verifyTrieProof(keccak256(node), key, [node]), name);
});

test("only canonical RLP is read", () => {
  const ok = (h: Hex) => decodeRlp(hexToBytes(h));
  assert.deepEqual(ok("0x05"), Uint8Array.of(5));
  assert.deepEqual(ok("0x80"), new Uint8Array());
  assert.deepEqual(ok("0x8180"), Uint8Array.of(0x80));
  assert.deepEqual(ok("0xc0"), []);
  assert.deepEqual(ok(`0xb838${"00".repeat(56)}`), new Uint8Array(56));
  for (const bad of [
    "0x", // nothing
    "0x8105", // a byte below 0x80 wrapped in a string
    "0xb80100", // a long length for a short string
    "0xb90038" + "00".repeat(56), // a length with a leading zero
    "0x82ab", // ends early
    "0xc2820102", // a list whose item runs past its end
    "0xc10102", // bytes after the item
    "0x0505", // two items
    "0xf800", // a list with a long length of zero
    "0xbc" + "ff".repeat(5), // a length of five bytes
  ]) assert.throws(() => ok(bad as Hex), { name: "RlpError" }, bad);
  // Nesting deeper than any node is refused, not walked.
  let deep: unknown[] = [];
  for (let i = 0; i < 20; i++) deep = [deep];
  assert.throws(() => ok(toRlp(deep as never)), /nested too deeply/);
});
