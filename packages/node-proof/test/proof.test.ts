/** Real account proofs from LONGYU mainnet (test/fixtures/mainnet.json, all at one block), whole and tampered with. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { keccak256, type Address, type Hex } from "viem";
import { EMPTY_CODE_HASH, EMPTY_TRIE_ROOT, ProofError, decodeRlp, verifyAccountProof } from "../src/index.ts";

type Account = { label: string; address: Address; balance: Hex; nonce: Hex; codeHash: Hex; storageHash: Hex; accountProof: Hex[] };
const fixture = JSON.parse(readFileSync(new URL("./fixtures/mainnet.json", import.meta.url), "utf8")) as {
  chainId: number;
  block: { number: number; hash: Hex; stateRoot: Hex };
  accounts: Account[];
};
const root = fixture.block.stateRoot;
const ZERO = `0x${"00".repeat(32)}`;
/** The node gives zero hashes for an account it does not hold, and the account's own values otherwise. */
const absent = (a: Account) => a.codeHash === ZERO && a.storageHash === ZERO && BigInt(a.balance) === 0n && BigInt(a.nonce) === 0n;
const present = fixture.accounts.filter((a) => !absent(a));
const missing = fixture.accounts.filter(absent);

/** The same hex with one byte changed. */
function flip(hex: Hex, byte: number): Hex {
  const at = 2 + byte * 2;
  const changed = (parseInt(hex.slice(at, at + 2), 16) ^ 0x01).toString(16).padStart(2, "0");
  return `${hex.slice(0, at)}${changed}${hex.slice(at + 2)}` as Hex;
}

const replaced = <T>(list: readonly T[], i: number, v: T): T[] => list.map((x, j) => (j === i ? v : x));
const without = <T>(list: readonly T[], i: number): T[] => list.filter((_, j) => j !== i);
const twice = <T>(list: readonly T[], i: number): T[] => [...list.slice(0, i + 1), ...list.slice(i)];

const throwsProof = (fn: () => unknown, message?: string) => assert.throws(fn, (e: unknown) => e instanceof ProofError, message);

test("fixtures: one block, an account with a balance, two contracts and several absent addresses", () => {
  assert.equal(fixture.chainId, 668800);
  assert.match(root, /^0x[0-9a-f]{64}$/);
  assert.ok(present.length >= 3, "present accounts");
  assert.ok(missing.length >= 3, "absent accounts");
  assert.ok(present.some((a) => a.codeHash === EMPTY_CODE_HASH && BigInt(a.balance) > 0n), "an account with a balance and no code");
  assert.ok(present.filter((a) => a.codeHash !== EMPTY_CODE_HASH).length >= 2, "two contracts");
  // Absence shown both ways: by an empty branch slot and by a leaf that holds another key.
  const lastNodeItems = (a: Account) => {
    const last = decodeRlp(Buffer.from(a.accountProof[a.accountProof.length - 1]!.slice(2), "hex"));
    return Array.isArray(last) && last.length === 17 ? "branch" : "leaf";
  };
  assert.ok(missing.some((a) => lastNodeItems(a) === "branch"), "an absence at an empty branch slot");
  assert.ok(missing.some((a) => lastNodeItems(a) === "leaf"), "an absence at a leaf with another key");
});

test("present accounts verify, with the values the node reported", () => {
  for (const a of present) {
    const got = verifyAccountProof(root, a.address, a.accountProof);
    assert.deepEqual(got, {
      exists: true,
      nonce: BigInt(a.nonce),
      balance: BigInt(a.balance),
      storageRoot: a.storageHash,
      codeHash: a.codeHash,
    }, a.label);
    // The address may come in any case; the key is the hash of its bytes.
    assert.deepEqual(verifyAccountProof(root, a.address.toLowerCase() as Address, a.accountProof), got, a.label);
    assert.deepEqual(verifyAccountProof(root.toUpperCase().replace("0X", "0x") as Hex, a.address.toUpperCase().replace("0X", "0x") as Address, a.accountProof), got, a.label);
  }
  const passer = verifyAccountProof(root, "0x4200000000000000000000000000000000000016", present.find((a) => a.address === "0x4200000000000000000000000000000000000016")!.accountProof);
  assert.notEqual(passer.storageRoot, EMPTY_TRIE_ROOT);
});

test("absent addresses verify as absent", () => {
  for (const a of missing) {
    assert.deepEqual(verifyAccountProof(root, a.address, a.accountProof), {
      exists: false, nonce: 0n, balance: 0n, storageRoot: EMPTY_TRIE_ROOT, codeHash: EMPTY_CODE_HASH,
    }, a.label);
  }
});

test("a flipped byte anywhere in any node is refused", () => {
  for (const a of fixture.accounts) {
    a.accountProof.forEach((node, i) => {
      const size = (node.length - 2) / 2;
      for (const byte of [0, 1, Math.floor(size / 2), size - 1]) {
        const proof = replaced(a.accountProof, i, flip(node, byte));
        throwsProof(() => verifyAccountProof(root, a.address, proof), `${a.label}, node ${i}, byte ${byte}`);
      }
    });
  }
});

test("a dropped, cut, repeated or extra node is refused", () => {
  for (const a of fixture.accounts) {
    for (let i = 0; i < a.accountProof.length; i++) {
      throwsProof(() => verifyAccountProof(root, a.address, without(a.accountProof, i)), `${a.label}: without node ${i}`);
      const node = a.accountProof[i]!;
      throwsProof(() => verifyAccountProof(root, a.address, replaced(a.accountProof, i, node.slice(0, -2) as Hex)), `${a.label}: node ${i} cut short`);
      throwsProof(() => verifyAccountProof(root, a.address, twice(a.accountProof, i)), `${a.label}: node ${i} twice`);
    }
    // Truncated: only the first nodes of the path.
    for (let n = 0; n < a.accountProof.length; n++) {
      throwsProof(() => verifyAccountProof(root, a.address, a.accountProof.slice(0, n)), `${a.label}: first ${n} nodes`);
    }
    // Nodes after the end of the path, even real ones from the same trie.
    for (const other of fixture.accounts) {
      const extra = other.accountProof[other.accountProof.length - 1]!;
      throwsProof(() => verifyAccountProof(root, a.address, [...a.accountProof, extra]), `${a.label}: extra node from ${other.label}`);
    }
    throwsProof(() => verifyAccountProof(root, a.address, [...a.accountProof].reverse()), `${a.label}: reversed`);
  }
});

test("a proof for another address never passes for this one", () => {
  for (const a of fixture.accounts) {
    for (const b of fixture.accounts) {
      if (a === b) continue;
      let got;
      try {
        got = verifyAccountProof(root, b.address, a.accountProof);
      } catch (e) {
        assert.ok(e instanceof ProofError, `${a.label} for ${b.label}`);
        continue;
      }
      // A proof for one address can show another one absent only when that is the truth.
      assert.ok(absent(b) && !got.exists, `${a.label} for ${b.label}`);
    }
    // Random addresses: the path leaves the proof's nodes, or ends with nodes left over; at most it
    // shows the random address absent, which is the truth.
    let refused = 0;
    for (let n = 0; n < 20; n++) {
      const other = `0x${keccak256(`0x${n.toString(16).padStart(2, "0")}`).slice(2, 42)}` as Address;
      try {
        assert.equal(verifyAccountProof(root, other, a.accountProof).exists, false, `${a.label} for ${other}`);
      } catch (e) {
        assert.ok(e instanceof ProofError, `${a.label} for ${other}`);
        refused++;
      }
    }
    assert.ok(refused >= 18, `${a.label}: ${refused} of 20 refused`);
  }
  // An account that exists cannot be shown absent with an absent address's proof.
  const deployer = present[0]!;
  for (const m of missing) throwsProof(() => verifyAccountProof(root, deployer.address, m.accountProof), m.label);
});

test("the wrong state root is refused", () => {
  const wrong: Hex[] = [fixture.block.hash, keccak256(root), flip(root, 31), flip(root, 0), EMPTY_TRIE_ROOT, ZERO as Hex];
  for (const a of fixture.accounts) {
    for (const r of wrong) throwsProof(() => verifyAccountProof(r, a.address, a.accountProof), `${a.label} at ${r}`);
  }
});

test("malformed input is refused with a clear error", () => {
  const a = present[0]!;
  const cases: [string, () => unknown, RegExp][] = [
    ["root too short", () => verifyAccountProof("0x1234", a.address, a.accountProof), /root must be a 32-byte hex hash/],
    ["root without 0x", () => verifyAccountProof(root.slice(2) as Hex, a.address, a.accountProof), /root must be/],
    ["address too short", () => verifyAccountProof(root, "0x1234", a.accountProof), /address must be 20 bytes/],
    ["address not hex", () => verifyAccountProof(root, `0x${"zz".repeat(20)}`, a.accountProof), /address must be 20 bytes/],
    ["node with odd length", () => verifyAccountProof(root, a.address, [`${a.accountProof[0]}0` as Hex]), /node 0 is not hex bytes/],
    ["node not hex", () => verifyAccountProof(root, a.address, ["0xzz"]), /node 0 is not hex bytes/],
    ["empty node", () => verifyAccountProof(root, a.address, ["0x"]), /node 0 is not hex bytes/],
    ["proof not a list", () => verifyAccountProof(root, a.address, "0x00" as unknown as Hex[]), /list of hex nodes/],
    ["no nodes", () => verifyAccountProof(root, a.address, []), /ends early: node 0/],
    ["far too many nodes", () => verifyAccountProof(root, a.address, Array(66).fill(a.accountProof[0]!)), /never needs more than 65/],
  ];
  for (const [name, fn, message] of cases) assert.throws(fn, (e: unknown) => e instanceof ProofError && message.test(e.message), name);
  // Errors say which account and which node.
  assert.throws(() => verifyAccountProof(root, a.address, a.accountProof.slice(0, 2)), /account proof for 0x[0-9a-fA-F]{40}: the proof ends early: node 2/);
  assert.throws(() => verifyAccountProof(flip(root, 3), a.address, a.accountProof), /node 0 does not match the root/);
  assert.throws(() => verifyAccountProof(root, a.address, replaced(a.accountProof, 1, flip(a.accountProof[1]!, 9))), /node 1 does not match the hash in node 0/);
  assert.throws(() => verifyAccountProof(root, a.address, [...a.accountProof, a.accountProof[0]!]), /1 node\(s\) after the end/);
});
