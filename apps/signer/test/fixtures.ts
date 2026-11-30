/** Calls and requests the tests share. */
import { faucetAbi, longyuNodeMirrorAbi, miningDistributorAbi } from "@longyu/abis";
import { encodeFunctionData, type Address, type Hex } from "viem";
import { L2_MESSENGER, portalAbi, type Limits, type TransactionRequest } from "../src/policy.ts";

export const DISTRIBUTOR: Address = "0x1111111111111111111111111111111111111111";
export const FAUCET: Address = "0x2222222222222222222222222222222222222222";
export const OTHER: Address = "0x3333333333333333333333333333333333333333";
export const WORD = `0x${"ab".repeat(32)}` as Hex;

export const limits: Limits = {
  chainId: 668801,
  distributor: DISTRIBUTOR,
  faucet: FAUCET,
  maxGas: 5_000_000n,
  maxFeePerGas: 1_000_000_000n,
  maxDataBytes: 131_072,
  faucetMaxAmount: 1_000_000_000_000_000n,
  voucherMaxTtl: 900n,
  nodePassMaxTtl: 1200n,
  nodePassMaxQuantity: 10,
};

export const proposeRoot = encodeFunctionData({ abi: miningDistributorAbi, functionName: "proposeRoot", args: [3n, WORD, 1000n, WORD, "https://data.example/roots/day-3.json"] });
export const claimMany = encodeFunctionData({ abi: miningDistributorAbi, functionName: "claimMany", args: [[OTHER], [5n], [[WORD]]] });
export const drip = encodeFunctionData({ abi: faucetAbi, functionName: "drip", args: [OTHER, 1n, 2n, 3n, "0x1234"] });
export const pause = encodeFunctionData({ abi: miningDistributorAbi, functionName: "pause" });
export const veto = encodeFunctionData({ abi: miningDistributorAbi, functionName: "vetoPendingRoot" });
export const unpause = encodeFunctionData({ abi: miningDistributorAbi, functionName: "unpause" });

export const tx = (over: Partial<TransactionRequest> = {}): TransactionRequest => ({
  type: "eip1559",
  chainId: 668801,
  to: DISTRIBUTOR,
  data: proposeRoot,
  value: 0n,
  nonce: 7,
  gas: 300_000n,
  maxFeePerGas: 2_000_000n,
  maxPriorityFeePerGas: 1_000_000n,
  ...over,
});

export const PORTAL: Address = "0x4444444444444444444444444444444444444444";
/** A standard-bridge withdrawal of 0.01 BNB, as the portal sees it. */
export const withdrawal = (sender: Address = L2_MESSENGER) =>
  ({ nonce: 1n << 240n, sender, target: OTHER, value: 10n ** 16n, gasLimit: 287_000n, data: "0xd764ad0b" as Hex }) as const;
const outputRootProof = { version: WORD, stateRoot: WORD, messagePasserStorageRoot: WORD, latestBlockhash: WORD } as const;
export const prove = (sender?: Address) =>
  encodeFunctionData({ abi: portalAbi, functionName: "proveWithdrawalTransaction", args: [withdrawal(sender), 12n, outputRootProof, ["0x1234", "0xabcd"]] });
export const finalize = (sender?: Address) => encodeFunctionData({ abi: portalAbi, functionName: "finalizeWithdrawalTransaction", args: [withdrawal(sender)] });
export const finisherLimits: Limits = { ...limits, chainId: 56, distributor: undefined, faucet: undefined, portal: PORTAL, maxGas: 1_000_000n };

export const NODE_SALE: Address = "0x7777777777777777777777777777777777777777";
export const NODE_MIRROR: Address = "0x8888888888888888888888888888888888888888";
export const mirror = (to: Address = OTHER, tokenId = 12n, season = 1) => encodeFunctionData({ abi: longyuNodeMirrorAbi, functionName: "mirror", args: [to, tokenId, season] });
export const nodeLimits: Limits = { ...limits, nodeSale: NODE_SALE, nodeMirror: NODE_MIRROR };
