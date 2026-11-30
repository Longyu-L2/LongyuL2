/**
 * The node key: a secp256k1 key made on first start and kept in DATA_DIR, readable by the agent
 * alone (mode 0600). Its address is the node address the owner approves in the LONGYU app. The key
 * never leaves this server and is never logged.
 */
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Hex } from "viem";
import { generatePrivateKey } from "viem/accounts";

export const KEY_FILE = "node-key";
const KEY = /^0x[0-9a-fA-F]{64}$/;

export type NodeKey = {
  key: Hex;
  /** env: NODE_KEY; file: the key kept in DATA_DIR; new: made just now. */
  source: "env" | "file" | "new";
  path: string | null;
  /** Plain-English notes for the log, such as a key file whose permissions were tightened. */
  notes: string[];
};

export class KeyError extends Error {
  override name = "KeyError";
}

const posix = process.platform !== "win32";

export function loadNodeKey(dataDir: string, envKey?: Hex): NodeKey {
  if (envKey) {
    if (!KEY.test(envKey)) throw new KeyError("NODE_KEY must be a 32-byte hex key (0x and 64 hex digits).");
    return { key: envKey, source: "env", path: null, notes: [] };
  }
  const path = join(dataDir, KEY_FILE);
  let text: string | null = null;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new KeyError(`Cannot read the node key at ${path} (${(e as NodeJS.ErrnoException).code ?? "error"}). Check that the data volume is mounted and readable.`);
    }
  }

  if (text !== null) {
    const key = text.trim();
    if (!KEY.test(key)) {
      throw new KeyError(
        `The node key file ${path} is damaged. Put back the copy you kept, or delete the file to make a new node key ` +
          "(the new key is a new server address, which you then approve again in the LONGYU app).",
      );
    }
    const notes: string[] = [];
    if (posix && (statSync(path).mode & 0o077) !== 0) {
      chmodSync(path, 0o600);
      notes.push(`The node key file ${path} could be read by other users; it is now readable by the node software only.`);
    }
    return { key: key as Hex, source: "file", path, notes };
  }

  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const key = generatePrivateKey();
  let fd: number;
  try {
    // "wx": never overwrite a key that appeared meanwhile; mode 0600 from the first byte.
    fd = openSync(path, "wx", 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return loadNodeKey(dataDir);
    throw new KeyError(`Cannot write the node key to ${path} (${(e as NodeJS.ErrnoException).code ?? "error"}). Check that the data volume is writable.`);
  }
  try {
    writeSync(fd, `${key}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (posix) chmodSync(path, 0o600);
  return { key, source: "new", path, notes: [] };
}
