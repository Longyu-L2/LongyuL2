/** The bytes a node agent signs: the agent and the API must agree on every one of them. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { concat, keccak256, recoverAddress, stringToBytes, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { agentMessage, agentMessageHash, canonicalJson, recoverAgentSigner } from "../src/index.ts";

const key = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;

test("canonicalJson: keys sorted at every level, no whitespace", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: "x" } }), '{"a":{"c":"x","d":[3,{"y":2,"z":1}]},"b":1}');
  assert.equal(canonicalJson([]), "[]");
  assert.equal(canonicalJson({}), "{}");
  assert.equal(canonicalJson([{ b: null, a: true }, false, -1.5, 0, "s"]), '[{"a":true,"b":null},false,-1.5,0,"s"]');
  // Keys in JavaScript's string order: upper case before lower case, digits before both.
  assert.equal(canonicalJson({ b: 1, B: 2, a: 3, "10": 4, "9": 5 }), '{"10":4,"9":5,"B":2,"a":3,"b":1}');
  // Strings as JSON writes them: quotes, backslashes and control characters escaped, other text as is.
  assert.equal(canonicalJson({ s: 'a"b\\c\nd\u0001é' }), '{"s":"a\\"b\\\\c\\nd\\u0001é"}');
});

test("canonicalJson: bigints as decimal strings; what JSON leaves out stays out", () => {
  assert.equal(canonicalJson({ wei: 10n ** 30n, n: -5n }), '{"n":"-5","wei":"1000000000000000000000000000000"}');
  assert.equal(canonicalJson({ a: undefined, b: 1 }), '{"b":1}');
  assert.equal(canonicalJson([undefined, 1]), "[null,1]");
  assert.equal(canonicalJson(-0), "0");
});

test("canonicalJson: the same for any key order and spacing it was sent with", () => {
  const sent = '{ "sync": {"unsafeL2": 3, "safeL2": 2, "l1Head": 1}, "ts": 1795400000,\n "node": "0xAb", "accountProof": ["0x01", "0x02"] }';
  const other = '{"accountProof":["0x01","0x02"],"node":"0xAb","sync":{"l1Head":1,"safeL2":2,"unsafeL2":3},"ts":1795400000}';
  assert.equal(canonicalJson(JSON.parse(sent)), canonicalJson(JSON.parse(other)));
  assert.equal(canonicalJson(JSON.parse(sent)), other);
  const body = { node: "0x01", list: [1, { b: [2, 3], a: "x" }], deep: { z: { y: { x: 1 } } } };
  assert.equal(canonicalJson(JSON.parse(JSON.stringify(body))), canonicalJson(body));
});

test("canonicalJson: refuses what JSON cannot hold the same on both sides", () => {
  for (const bad of [NaN, Infinity, -Infinity, () => 1, Symbol("s"), new Date(0), new Map(), new Uint8Array(1), { a: NaN }, [1, { b: () => 1 }]]) {
    assert.throws(() => canonicalJson(bad), TypeError, String(bad));
  }
  let deep: unknown = 1;
  for (let i = 0; i < 40; i++) deep = { a: deep };
  assert.throws(() => canonicalJson(deep), /nested too deeply/);
  assert.equal(canonicalJson(Object.assign(Object.create(null), { b: 2, a: 1 })), '{"a":1,"b":2}');
});

test("agentMessage: the kind, a newline and the body without its sig", () => {
  const body = { node: "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf", ts: 1795400000, sig: "0xdead" };
  assert.equal(agentMessage("challenge", body), 'LONGYU node challenge\n{"node":"0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf","ts":1795400000}');
  assert.equal(agentMessageHash("challenge", body), agentMessageHash("challenge", { ...body, sig: "0xbeef" }));
  assert.equal(agentMessageHash("challenge", body), agentMessageHash("challenge", { ts: body.ts, node: body.node }));
  assert.notEqual(agentMessageHash("challenge", body), agentMessageHash("hello", body));
  // A kind could otherwise smuggle in a line of its own.
  for (const kind of ["", "Hello", "hello\n", "hello world", "proof\n{}", "a_b"]) assert.throws(() => agentMessage(kind, body), TypeError, JSON.stringify(kind));
  assert.throws(() => agentMessage("hello", [] as never), TypeError);
});

test("agentMessageHash: a fixed vector, written out byte for byte", () => {
  const body = {
    ts: 1795400000,
    sig: "0x00",
    sync: { unsafeL2: 2901730, safeL2: 2901727, l1Head: 134999999 },
    nonce: "n-1",
    node: "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf",
    blockNumber: 2901727,
    blockHash: `0x${"ab".repeat(32)}`,
    accountProof: ["0xf851", "0xe2"],
  };
  const text =
    "LONGYU node proof\n" +
    '{"accountProof":["0xf851","0xe2"],"blockHash":"0xabababababababababababababababababababababababababababababababab",' +
    '"blockNumber":2901727,"node":"0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf","nonce":"n-1",' +
    '"sync":{"l1Head":134999999,"safeL2":2901727,"unsafeL2":2901730},"ts":1795400000}';
  assert.equal(agentMessage("proof", body), text);
  assert.equal(agentMessageHash("proof", body), keccak256(stringToBytes(text)));
  assert.equal(agentMessageHash("proof", body), "0x550a01a047a1e4f4ae8e3bd6b70a9f7533ec845ab70b015fb16d8e2216f19cdb");
});

test("signatures: EIP-191 over the 32-byte hash, recovered to the node address", async () => {
  const account = privateKeyToAccount(key(1));
  assert.equal(account.address, "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf");
  const body: Record<string, unknown> = { node: account.address, owner: "0x0000000000000000000000000000000000000001", version: "0.1.0", ts: 1795400000 };
  const hash = agentMessageHash("hello", body);
  const sig = await account.signMessage({ message: { raw: hash } });
  // personal_sign of 32 raw bytes: keccak256("\x19Ethereum Signed Message:\n32" ++ hash).
  const signed = keccak256(concat([toHex(stringToBytes("\x19Ethereum Signed Message:\n32")), hash]));
  assert.equal(await recoverAddress({ hash: signed, signature: sig }), account.address);
  assert.equal(await recoverAgentSigner("hello", { ...body, sig }), account.address);
  // Any change to the body, or another kind, recovers someone else.
  assert.notEqual(await recoverAgentSigner("hello", { ...body, ts: 1795400001, sig }), account.address);
  assert.notEqual(await recoverAgentSigner("proof", { ...body, sig }), account.address);
  await assert.rejects(recoverAgentSigner("hello", body), /sig must be/);
  await assert.rejects(recoverAgentSigner("hello", { ...body, sig: "0x1234" }), /sig must be/);
});
