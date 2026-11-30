/**
 * Merkle Patricia proofs, checked the way Ethereum defines the state trie: the key is
 * keccak256(address), read as 64 nibbles from the root; every node is the RLP of a branch (16
 * children and a value), an extension or a leaf (a hex-prefix path, then a child or a value); a node
 * of 32 bytes or more is referred to by its keccak256, a shorter one sits inline in its parent.
 *
 * A proof is the list of hashed nodes on the key's path, root first, as eth_getProof gives it. It
 * either reaches the key's leaf (the account exists), or shows where the path ends without it: an
 * empty branch slot, or a leaf or extension whose path leaves the key's. Anything else throws: a node
 * that does not match the hash its parent gives, a path that needs a node the proof does not hold, or
 * nodes left over after the path ends.
 */
import { bytesToHex, hexToBytes, keccak256, type Address, type Hex } from "viem";
import { decodeRlp, RlpError, type RlpItem } from "./rlp.ts";

/** The root of a trie with nothing in it: keccak256 of the RLP of an empty string. */
export const EMPTY_TRIE_ROOT: Hex = "0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421";
/** keccak256 of no bytes: the code hash of an account without code. */
export const EMPTY_CODE_HASH: Hex = "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470";

export class ProofError extends Error {
  override name = "ProofError";
}

export type AccountState = {
  /** False when the proof shows that the trie holds no account at this address. */
  exists: boolean;
  nonce: bigint;
  balance: bigint;
  /** The account's storage trie root; EMPTY_TRIE_ROOT for an absent account. */
  storageRoot: Hex;
  /** EMPTY_CODE_HASH for an absent account. */
  codeHash: Hex;
};

/** A 32-byte key has 64 nibbles; each node on its path takes at least one, and a leaf may end it. */
const MAX_NODES = 65;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const NODE = /^0x(?:[0-9a-fA-F]{2})+$/;

const isBytes = (item: RlpItem | undefined): item is Uint8Array => item instanceof Uint8Array;

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function nibblesOf(bytes: Uint8Array): number[] {
  const out: number[] = [];
  for (const byte of bytes) out.push(byte >> 4, byte & 0x0f);
  return out;
}

/** The hex-prefix path of a leaf or an extension: the first nibble says which, and whether the length is odd. */
function hexPrefix(encoded: Uint8Array): { path: number[]; leaf: boolean } {
  if (encoded.length === 0) throw new ProofError("a leaf or extension without a path");
  const flag = encoded[0]! >> 4;
  if (flag > 3) throw new ProofError(`a path with the unknown flag ${flag}`);
  const nibbles = nibblesOf(encoded);
  const odd = (flag & 1) === 1;
  if (!odd && nibbles[1] !== 0) throw new ProofError("an even path whose padding nibble is not zero");
  return { path: nibbles.slice(odd ? 1 : 2), leaf: flag >= 2 };
}

/** A child slot: a 32-byte hash, a short node inline, or (in a branch only) nothing. */
type Ref = { hash: Uint8Array } | { inline: RlpItem[] } | null;

function refOf(item: RlpItem | undefined, where: string): Ref {
  if (item === undefined) throw new ProofError(`${where}: missing`);
  if (!isBytes(item)) return { inline: item };
  if (item.length === 0) return null;
  if (item.length === 32) return { hash: item };
  throw new ProofError(`${where}: a child reference of ${item.length} bytes (a hash has 32)`);
}

/**
 * The value stored under `key` in the trie with root `root`, or null when the proof shows there is
 * none. Throws ProofError on any proof that does not settle the question.
 */
export function verifyTrieProof(root: Hex, key: Hex | Uint8Array, proof: readonly Hex[]): Uint8Array | null {
  if (typeof root !== "string" || !HASH.test(root)) throw new ProofError("the root must be a 32-byte hex hash");
  if (!Array.isArray(proof)) throw new ProofError("the proof must be a list of hex nodes");
  if (proof.length > MAX_NODES) throw new ProofError(`the proof has ${proof.length} nodes; a path never needs more than ${MAX_NODES}`);
  const nodes = proof.map((n, i) => {
    if (typeof n !== "string" || !NODE.test(n)) throw new ProofError(`node ${i} is not hex bytes`);
    return hexToBytes(n as Hex);
  });
  const want = nibblesOf(typeof key === "string" ? hexToBytes(key) : key);

  // An empty trie holds nothing; its proof has no nodes, or the one empty node.
  if (root.toLowerCase() === EMPTY_TRIE_ROOT) {
    if (nodes.length === 0 || (nodes.length === 1 && nodes[0]!.length === 1 && nodes[0]![0] === 0x80)) return null;
    throw new ProofError("the root is the empty trie's, but the proof holds nodes");
  }

  let next: Ref = { hash: hexToBytes(root) };
  let used = 0;
  let at = 0;
  let found: Uint8Array | null = null;
  while (next !== null) {
    let node: RlpItem[];
    let where: string;
    if ("hash" in next) {
      const raw = nodes[used];
      if (raw === undefined) throw new ProofError(`the proof ends early: node ${used} (${bytesToHex(next.hash)}) is missing`);
      if (!equal(keccak256(raw, "bytes"), next.hash)) {
        throw new ProofError(used === 0 ? "node 0 does not match the root" : `node ${used} does not match the hash in node ${used - 1}`);
      }
      where = `node ${used}`;
      used++;
      let decoded: RlpItem;
      try {
        decoded = decodeRlp(raw);
      } catch (e) {
        throw new ProofError(`${where} is not valid RLP: ${e instanceof RlpError ? e.message : String(e)}`);
      }
      if (isBytes(decoded)) throw new ProofError(`${where} is not a trie node`);
      node = decoded;
    } else {
      node = next.inline;
      where = `an inline node in node ${used - 1}`;
    }

    if (node.length === 17) {
      const value = node[16];
      if (!isBytes(value)) throw new ProofError(`${where}: a branch value must be bytes`);
      if (at === want.length) {
        found = value.length > 0 ? value : null;
        break;
      }
      const slot = want[at]!;
      at++;
      // An empty slot on the key's path: nothing is stored under this key.
      next = refOf(node[slot], `${where}, slot ${slot.toString(16)}`);
      continue;
    }
    if (node.length === 2) {
      const [encoded, second] = node;
      if (!isBytes(encoded)) throw new ProofError(`${where}: a path must be bytes`);
      const { path, leaf } = hexPrefix(encoded);
      const rest = want.slice(at);
      if (leaf) {
        if (!isBytes(second)) throw new ProofError(`${where}: a leaf value must be bytes`);
        if (second.length === 0) throw new ProofError(`${where}: a leaf with an empty value`);
        // A leaf on the key's path that holds another key: this key is not in the trie.
        if (path.length === rest.length && path.every((n, i) => n === rest[i])) found = second;
        break;
      }
      if (path.length === 0) throw new ProofError(`${where}: an extension with an empty path`);
      // An extension that leaves the key's path: nothing under it can be this key.
      if (path.length > rest.length || path.some((n, i) => n !== rest[i])) break;
      at += path.length;
      const child = refOf(second, `${where}, extension child`);
      if (child === null) throw new ProofError(`${where}: an extension must point to a node`);
      next = child;
      continue;
    }
    throw new ProofError(`${where} has ${node.length} items; a trie node has 2 or 17`);
  }

  if (used !== nodes.length) throw new ProofError(`${nodes.length - used} node(s) after the end of the key's path`);
  return found;
}

/** A canonical RLP integer: no leading zero byte, at most `max` bytes. */
function uint(item: RlpItem | undefined, max: number, name: string): bigint {
  if (!isBytes(item)) throw new ProofError(`the account's ${name} must be bytes`);
  if (item.length > max) throw new ProofError(`the account's ${name} is longer than ${max} bytes`);
  if (item.length > 0 && item[0] === 0) throw new ProofError(`the account's ${name} has a leading zero`);
  return item.length === 0 ? 0n : BigInt(bytesToHex(item));
}

function hash32(item: RlpItem | undefined, name: string): Hex {
  if (!isBytes(item) || item.length !== 32) throw new ProofError(`the account's ${name} must be 32 bytes`);
  return bytesToHex(item);
}

/**
 * Checks an account proof (eth_getProof's accountProof) against a block's state root. Returns what
 * the state holds at the address, or exists: false when the proof shows it holds nothing there.
 * Throws ProofError when the proof does not settle it either way.
 */
export function verifyAccountProof(stateRoot: Hex, address: Address, accountProof: readonly Hex[]): AccountState {
  if (typeof address !== "string" || !ADDRESS.test(address)) throw new ProofError("the address must be 20 bytes of hex");
  let value: Uint8Array | null;
  try {
    value = verifyTrieProof(stateRoot, keccak256(hexToBytes(address)), accountProof);
  } catch (e) {
    throw e instanceof ProofError ? new ProofError(`account proof for ${address}: ${e.message}`) : e;
  }
  if (value === null) return { exists: false, nonce: 0n, balance: 0n, storageRoot: EMPTY_TRIE_ROOT, codeHash: EMPTY_CODE_HASH };
  let account: RlpItem;
  try {
    account = decodeRlp(value);
  } catch (e) {
    throw new ProofError(`account proof for ${address}: the account is not valid RLP: ${e instanceof RlpError ? e.message : String(e)}`);
  }
  if (isBytes(account) || account.length !== 4) throw new ProofError(`account proof for ${address}: an account has 4 fields`);
  return {
    exists: true,
    nonce: uint(account[0], 8, "nonce"),
    balance: uint(account[1], 32, "balance"),
    storageRoot: hash32(account[2], "storage root"),
    codeHash: hash32(account[3], "code hash"),
  };
}
