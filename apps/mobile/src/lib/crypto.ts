/**
 * Everything the app does with viem, as the one chunk the web build loads on first use: the wallet's
 * keys, signatures and transactions, and the hashing of the chain check and the mining puzzle. Only
 * load-crypto.ts imports this file (it says why); core.ts imports what it needs directly, since a
 * phone's bundle holds it all.
 */
export { concat, decodeFunctionResult, encodeFunctionData, keccak256, numberToHex, parseAbi, sha256, stringToBytes } from "viem";
export { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
export { createSiweMessage } from "viem/siwe";
export { checkKey, exportableKey, storedKey } from "./wallet-key";
export { checkRecipient, walletTransfers } from "./wallet-tx";
export { nodeTransfers } from "./node-tx";

// What viem's contract calls read from their CCIP reader: on the web their import() loads this chunk (metro.config.js).
export { offchainLookup, offchainLookupSignature } from "viem";
