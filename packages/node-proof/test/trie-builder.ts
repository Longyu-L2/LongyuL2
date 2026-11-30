/**
 * A small in-memory Merkle Patricia trie, written from the definition and kept apart from the
 * checker in src: it makes tries with what the mainnet state trie never has (short nodes inline in
 * their parent, extensions, a value in a branch, keys of any length) and their proofs, as
 * eth_getProof lists them (every hashed node on the key's path, root first).
 */
import { bytesToHex, concat, keccak256, toRlp, type Hex } from "viem";

type Node =
  | { kind: "leaf"; path: number[]; value: Hex }
  | { kind: "extension"; path: number[]; child: Node }
  | { kind: "branch"; children: (Node | null)[]; value: Hex | null };

/** What toRlp takes: hex bytes or lists of them. */
type Rlp = Hex | Rlp[];

export const nibbles = (key: Hex): number[] => [...key.slice(2)].map((c) => parseInt(c, 16));

function hexPrefix(path: number[], leaf: boolean): Hex {
  const odd = path.length % 2 === 1;
  const flag = (leaf ? 2 : 0) + (odd ? 1 : 0);
  const all = odd ? [flag, ...path] : [flag, 0, ...path];
  let out = "0x";
  for (let i = 0; i < all.length; i += 2) out += ((all[i]! << 4) | all[i + 1]!).toString(16).padStart(2, "0");
  return out as Hex;
}

function build(entries: { path: number[]; value: Hex }[]): Node | null {
  if (entries.length === 0) return null;
  if (entries.length === 1) return { kind: "leaf", path: entries[0]!.path, value: entries[0]!.value };
  let common = 0;
  const first = entries[0]!.path;
  while (common < first.length && entries.every((e) => e.path.length > common && e.path[common] === first[common])) common++;
  if (common > 0) {
    const child = build(entries.map((e) => ({ path: e.path.slice(common), value: e.value })))!;
    return { kind: "extension", path: first.slice(0, common), child };
  }
  const groups: { path: number[]; value: Hex }[][] = Array.from({ length: 16 }, () => []);
  let value: Hex | null = null;
  for (const e of entries) {
    if (e.path.length === 0) value = e.value;
    else groups[e.path[0]!]!.push({ path: e.path.slice(1), value: e.value });
  }
  return { kind: "branch", children: groups.map(build), value };
}

function shape(node: Node): Rlp {
  if (node.kind === "leaf") return [hexPrefix(node.path, true), node.value];
  if (node.kind === "extension") return [hexPrefix(node.path, false), ref(node.child)];
  return [...node.children.map((c) => (c === null ? "0x" : ref(c))), node.value ?? "0x"];
}

const encode = (node: Node): Hex => toRlp(shape(node));
const hashed = (node: Node): boolean => (encode(node).length - 2) / 2 >= 32;
/** A node of 32 bytes or more by its hash; a shorter one inline. */
const ref = (node: Node): Rlp => (hashed(node) ? keccak256(encode(node)) : shape(node));

export class TestTrie {
  readonly root: Hex;
  private readonly top: Node | null;

  constructor(entries: Map<Hex, Hex>) {
    this.top = build([...entries].map(([k, v]) => ({ path: nibbles(k), value: v })));
    this.root = this.top === null ? "0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421" : keccak256(encode(this.top));
  }

  /** The hashed nodes on the key's path, root first (the root even when it is short). */
  prove(key: Hex): Hex[] {
    if (this.top === null) return [];
    const want = nibbles(key);
    const proof: Hex[] = [encode(this.top)];
    let node: Node = this.top;
    let at = 0;
    for (;;) {
      if (node.kind === "leaf") return proof;
      let next: Node | null;
      if (node.kind === "extension") {
        const p = node.path;
        if (p.some((n, i) => want[at + i] !== n)) return proof;
        at += p.length;
        next = node.child;
      } else {
        if (at === want.length) return proof;
        next = node.children[want[at]!] ?? null;
        at++;
      }
      if (next === null) return proof;
      if (hashed(next)) proof.push(encode(next));
      node = next;
    }
  }

  /** Whether any node of this trie sits inline in its parent. */
  hasInline(): boolean {
    const walk = (n: Node | null, top: boolean): boolean => {
      if (n === null) return false;
      if (!top && !hashed(n)) return true;
      if (n.kind === "leaf") return false;
      if (n.kind === "extension") return walk(n.child, false);
      return n.children.some((c) => walk(c, false));
    };
    return walk(this.top, true);
  }

  kinds(): Set<string> {
    const seen = new Set<string>();
    const walk = (n: Node | null) => {
      if (n === null) return;
      seen.add(n.kind === "branch" && n.value !== null ? "branch with value" : n.kind);
      if (n.kind === "extension") walk(n.child);
      if (n.kind === "branch") n.children.forEach(walk);
    };
    walk(this.top);
    return seen;
  }
}

/** The RLP of an account, as the state trie stores it. */
export function accountRlp(nonce: bigint, balance: bigint, storageRoot: Hex, codeHash: Hex): Hex {
  const int = (v: bigint): Hex => (v === 0n ? "0x" : (`0x${v.toString(16).padStart(Math.ceil(v.toString(16).length / 2) * 2, "0")}` as Hex));
  return toRlp([int(nonce), int(balance), storageRoot, codeHash]);
}

export const bytes = (...parts: number[]): Hex => bytesToHex(new Uint8Array(parts));
export const join = (...parts: Hex[]): Hex => concat(parts);
