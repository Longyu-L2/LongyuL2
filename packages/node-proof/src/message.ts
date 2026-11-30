/**
 * The bytes a node agent signs, shared by the agent and the API so both sides hash exactly the same
 * text. Every request body is signed without its `sig` field:
 *
 *   keccak256(utf8("LONGYU node " + kind + "\n" + canonicalJson(body without sig)))
 *
 * and `sig` is an EIP-191 (personal_sign) signature of those 32 bytes by the node key, which viem
 * makes with account.signMessage({ message: { raw: hash } }).
 */
import { keccak256, recoverMessageAddress, stringToBytes, type Address, type Hex } from "viem";

/** Deeper than any request body; deeper input is refused rather than walked. */
const MAX_DEPTH = 32;
const KIND = /^[a-z]+(?:-[a-z]+)*$/;

function isPlainObject(v: object): boolean {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function encode(v: unknown, depth: number): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "string":
      return JSON.stringify(v);
    case "boolean":
      return v ? "true" : "false";
    case "number":
      if (!Number.isFinite(v)) throw new TypeError("canonicalJson: numbers must be finite");
      return JSON.stringify(v);
    case "bigint":
      return JSON.stringify(v.toString());
    case "object": {
      if (depth >= MAX_DEPTH) throw new TypeError("canonicalJson: nested too deeply");
      // As JSON.stringify writes them: a missing array item is null, a missing object field is left out.
      if (Array.isArray(v)) return `[${v.map((item) => (item === undefined ? "null" : encode(item, depth + 1))).join(",")}]`;
      if (!isPlainObject(v)) throw new TypeError("canonicalJson: only plain objects, arrays and JSON values");
      const record = v as Record<string, unknown>;
      const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${encode(record[k], depth + 1)}`).join(",")}}`;
    }
    default:
      throw new TypeError(`canonicalJson: cannot encode a ${typeof v}`);
  }
}

/**
 * JSON with every object's keys sorted (recursively, in JavaScript's default string order), no
 * whitespace, and bigints written as decimal strings. A value parsed from JSON encodes the same way
 * on every side, whatever order or spacing it was sent with.
 */
export function canonicalJson(value: unknown): string {
  return encode(value, 0);
}

/** The exact text whose keccak256 an agent signs for one request. */
export function agentMessage(kind: string, body: Record<string, unknown>): string {
  if (typeof kind !== "string" || !KIND.test(kind)) throw new TypeError("agentMessage: the kind must be lower-case words, such as hello, challenge or proof");
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new TypeError("agentMessage: the body must be an object");
  const { sig: _sig, ...rest } = body;
  return `LONGYU node ${kind}\n${canonicalJson(rest)}`;
}

/** keccak256 of agentMessage(kind, body): what the node key signs, with EIP-191. */
export function agentMessageHash(kind: string, body: Record<string, unknown>): Hex {
  return keccak256(stringToBytes(agentMessage(kind, body)));
}

/** The address that signed a request body (its `sig` field). Throws when `sig` is missing or malformed. */
export async function recoverAgentSigner(kind: string, body: Record<string, unknown>): Promise<Address> {
  const sig = body.sig;
  if (typeof sig !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(sig)) throw new TypeError("recoverAgentSigner: sig must be a 65-byte hex signature");
  return recoverMessageAddress({ message: { raw: agentMessageHash(kind, body) }, signature: sig as Hex });
}
