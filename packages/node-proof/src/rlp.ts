/**
 * A strict RLP reader for trie nodes. It accepts only the one canonical encoding of each value:
 * no length written longer than needed, no single byte below 0x80 wrapped in a string, and no bytes
 * after the item. Trie nodes from a real node always pass; anything else is refused.
 */

export type RlpItem = Uint8Array | RlpItem[];

export class RlpError extends Error {
  override name = "RlpError";
}

/** Nodes nest a few levels at most (a branch holding a short node inline); deeper input is refused. */
const MAX_DEPTH = 16;

export function decodeRlp(bytes: Uint8Array): RlpItem {
  const [item, end] = readItem(bytes, 0, bytes.length, 0);
  if (end !== bytes.length) throw new RlpError(`${bytes.length - end} byte(s) after the end of the item`);
  return item;
}

/** A length of `size` bytes, big-endian, at `pos`: never with a leading zero, never one a short form could hold. */
function readLength(b: Uint8Array, pos: number, size: number, limit: number): number {
  if (pos + size > limit) throw new RlpError("the item ends early");
  if (b[pos] === 0) throw new RlpError("a length with a leading zero");
  let n = 0;
  for (let i = 0; i < size; i++) n = n * 256 + b[pos + i]!;
  if (n < 56) throw new RlpError("a long length for a short item");
  return n;
}

function readItem(b: Uint8Array, pos: number, limit: number, depth: number): [RlpItem, number] {
  if (pos >= limit) throw new RlpError("the item ends early");
  const p = b[pos]!;
  if (p < 0x80) return [b.subarray(pos, pos + 1), pos + 1];
  if (p <= 0xbf) {
    let start = pos + 1;
    let len = p - 0x80;
    if (p > 0xb7) {
      const size = p - 0xb7;
      // Anything longer than four bytes of length is far beyond any node.
      if (size > 4) throw new RlpError("a string too long for a trie node");
      len = readLength(b, start, size, limit);
      start += size;
    }
    const end = start + len;
    if (end > limit) throw new RlpError("the item ends early");
    if (len === 1 && b[start]! < 0x80) throw new RlpError("a single byte below 0x80 must stand alone");
    return [b.subarray(start, end), end];
  }
  if (depth >= MAX_DEPTH) throw new RlpError("lists nested too deeply");
  let start = pos + 1;
  let len = p - 0xc0;
  if (p > 0xf7) {
    const size = p - 0xf7;
    if (size > 4) throw new RlpError("a list too long for a trie node");
    len = readLength(b, start, size, limit);
    start += size;
  }
  const end = start + len;
  if (end > limit) throw new RlpError("the item ends early");
  const items: RlpItem[] = [];
  let at = start;
  while (at < end) {
    const [item, next] = readItem(b, at, end, depth + 1);
    items.push(item);
    at = next;
  }
  return [items, end];
}
