/**
 * Which wallet key this device keeps, and for whom. A key is stored under its account's own name,
 * and only when it is that account's wallet (or the account has none yet). Nothing here sends a
 * key anywhere. No native imports, so the unit tests run it.
 *
 * The web app reaches this file through load-crypto.ts only; the parts that need no viem are in
 * wallet-base.ts, for the screens.
 */
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { Hex } from "viem";
import { isWalletOf, readKey, walletKeyName, type KeyStore, type WalletOwner } from "./wallet-base";

export { clearCopiedKey, isWalletOf, readKey, walletKeyName, type Clipboard, type KeyStore, type WalletOwner } from "./wallet-base";

export type CheckedKey = { key: Hex; account: PrivateKeyAccount } | { error: "invalid_key" | "different_wallet" };

/** A typed key and its wallet, when the account may keep it: it has no wallet yet, or the key is that wallet's. */
export function checkKey(owner: WalletOwner, text: string): CheckedKey {
  const key = readKey(text);
  if (!key) return { error: "invalid_key" };
  const account = privateKeyToAccount(key);
  if (owner.wallet !== null && !isWalletOf(owner, account.address)) return { error: "different_wallet" };
  return { key, account };
}

/**
 * The key this device keeps for the account. A key saved before keys were kept per account (under
 * `base` alone) is taken over once, and only when it is the account's linked wallet; otherwise it
 * stays where it is, for the account it does belong to.
 */
export async function storedKey(store: KeyStore, base: string, owner: WalletOwner): Promise<Hex | null> {
  const own = readKey(await store.get(walletKeyName(base, owner)));
  if (own) return own;
  const old = readKey(await store.get(base));
  if (!old || !isWalletOf(owner, privateKeyToAccount(old).address)) return null;
  try {
    await store.set(walletKeyName(base, owner), old);
    await store.remove(base);
  } catch {
    // Not moved this time: it is still this account's key, and the next read tries again.
  }
  return old;
}

/**
 * The stored key, when it may be shown as the account's: it has no wallet yet, or the key is that
 * wallet's. A device can still hold the key of a wallet the account has since replaced elsewhere.
 */
export async function exportableKey(store: KeyStore, base: string, owner: WalletOwner): Promise<Hex | null> {
  const key = await storedKey(store, base, owner);
  if (!key) return null;
  return owner.wallet === null || isWalletOf(owner, privateKeyToAccount(key).address) ? key : null;
}
