/**
 * viem, with the hashing and curves under it, is the heaviest part of the app, and the app needs it
 * only for the wallet's keys and transactions, the chain check and the mining puzzle. The web build
 * loads it the first time one of those asks, as one chunk of its own (crypto.ts), so the app starts
 * without it. A phone's bundle holds it anyway.
 *
 * Everything reaches crypto.ts through `loadCrypto`, never with an import of its own: the bundler
 * moves a module that two chunks share into the chunk every page loads first, so a second way in
 * would bring viem back to the start. Types are free: `import type` from viem or the wallet files.
 */
type Crypto = typeof import("./crypto");

let loading: Promise<Crypto> | null = null;

export function loadCrypto(): Promise<Crypto> {
  // A chunk that did not arrive (the network dropped) is asked for again the next time.
  loading ??= import("./crypto").catch((e: unknown) => {
    loading = null;
    throw e;
  });
  return loading;
}
