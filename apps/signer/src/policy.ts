/**
 * What the signer agrees to sign. The API asks; these rules decide.
 * - Publisher: only MiningDistributor.proposeRoot on this chain.
 * - Relayer: only MiningDistributor.claimMany and Faucet.drip on this chain.
 * - Watch: only MiningDistributor.vetoPendingRoot and MiningDistributor.pause on this chain. The key
 *   holds the guardian role and nothing else: it can stop a root and stop claims, never move funds.
 * - Finisher: only OptimismPortal.proveWithdrawalTransaction and finalizeWithdrawalTransaction on the
 *   L1 the portal is on, for withdrawals sent by LONGYU's L2CrossDomainMessenger (the standard bridge).
 *   It pays gas and nothing else: what a withdrawal carries goes to the withdrawal's own recipient.
 * - Faucet signer: only the faucet's Voucher, within the amount, lifetime and daily limits.
 * - Genesis signer: only the Genesis collection's Pass for one wallet, within the lifetime and daily limits.
 * - Node pass signer: only the Node sale's Pass, for the sale and the chain this service is configured
 *   with, within the kind, discount, quantity, lifetime and daily limits.
 * - Mirror minter: only LongyuNodeMirror.mirror on this chain, within a daily number of transactions.
 * No key sends value, deploys a contract, signs a message or signs for a chain other than its own.
 */
import { faucetAbi, longyuNodeMirrorAbi, miningDistributorAbi } from "@longyu/abis";
import { decodeFunctionData, encodeFunctionData, parseAbi, size, type Abi, type Address, type Hex } from "viem";
import { z } from "zod";

export type TxRole = "publisher" | "relayer" | "watch" | "finisher" | "mirror";

/** The sale's maxDiscountBps: no Node pass carries a larger discount. */
export const NODE_MAX_DISCOUNT_BPS = 3_000;

/** The two OptimismPortal calls that finish a withdrawal (the L2OutputOracle-based portal). */
export const portalAbi = parseAbi([
  "struct WithdrawalTransaction { uint256 nonce; address sender; address target; uint256 value; uint256 gasLimit; bytes data; }",
  "struct OutputRootProof { bytes32 version; bytes32 stateRoot; bytes32 messagePasserStorageRoot; bytes32 latestBlockhash; }",
  "function proveWithdrawalTransaction(WithdrawalTransaction _tx, uint256 _l2OutputIndex, OutputRootProof _outputRootProof, bytes[] _withdrawalProof)",
  "function finalizeWithdrawalTransaction(WithdrawalTransaction _tx)",
]);
/** LONGYU's L2CrossDomainMessenger predeploy: the sender of every standard-bridge withdrawal. */
export const L2_MESSENGER: Address = "0x4200000000000000000000000000000000000007";

export class PolicyError extends Error {
  constructor(
    readonly code: string,
    readonly status = 403,
  ) {
    super(code);
  }
}

const quantity = z
  .string()
  .regex(/^(0|[1-9]\d{0,77})$/)
  .transform((v) => BigInt(v));
const hexData = z.string().regex(/^0x([0-9a-fA-F]{2})*$/);
const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

/** Unknown fields are refused, so an access list, blobs or an authorization list can never be signed. */
export const TransactionSchema = z.strictObject({
  type: z.enum(["legacy", "eip1559"]),
  chainId: z.number().int().positive(),
  to: addr,
  data: hexData,
  value: quantity,
  nonce: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  gas: quantity,
  gasPrice: quantity.optional(),
  maxFeePerGas: quantity.optional(),
  maxPriorityFeePerGas: quantity.optional(),
});
export type TransactionRequest = z.infer<typeof TransactionSchema>;

export const VoucherSchema = z.strictObject({
  recipient: addr,
  amount: quantity,
  nonce: quantity,
  deadline: quantity,
});
export type VoucherRequest = z.infer<typeof VoucherSchema>;

export const PassSchema = z.strictObject({
  wallet: addr,
  deadline: quantity,
});
export type PassRequest = z.infer<typeof PassSchema>;

/** A Node sale pass, field for field as NodeSale checks it. Kind 0 buys, kind 1 claims a free Node. */
export const NodePassSchema = z.strictObject({
  wallet: addr,
  kind: z.union([z.literal(0), z.literal(1)]),
  discountBps: z.number().int().min(0).max(65_535),
  quantity: z.number().int().min(0).max(65_535),
  nonce: quantity,
  deadline: quantity,
});
export type NodePassRequest = z.infer<typeof NodePassSchema>;

export interface Limits {
  chainId: number;
  distributor?: Address;
  faucet?: Address;
  /** The Genesis collection: the only contract passes are signed for. */
  genesis?: Address;
  /** The finisher's only target. */
  portal?: Address;
  /** The Node sale: the only contract Node passes are signed for. */
  nodeSale?: Address;
  /** The Node mirror: the mirror minter's only target. */
  nodeMirror?: Address;
  nodePassMaxTtl: bigint;
  nodePassMaxQuantity: number;
  maxGas: bigint;
  maxFeePerGas: bigint;
  maxDataBytes: number;
  faucetMaxAmount: bigint;
  voucherMaxTtl: bigint;
}

const same = (a: string, b: string | undefined) => !!b && a.toLowerCase() === b.toLowerCase();

/** The call must decode as the one allowed function and carry nothing else. */
function isCall(abi: Abi, functionName: string, data: Hex): boolean {
  try {
    const call = decodeFunctionData({ abi, data });
    return call.functionName === functionName && encodeFunctionData({ abi, functionName, args: call.args as never }) === data.toLowerCase();
  } catch {
    return false;
  }
}

/** Returns the allowed call's name and the most the transaction can cost in L2 fees, or throws. */
export function checkTransaction(role: TxRole, tx: TransactionRequest, limits: Limits): { call: string; maxFee: bigint } {
  if (!(role === "finisher" ? limits.portal : role === "mirror" ? limits.nodeMirror : limits.distributor)) throw new PolicyError("not_configured", 503);
  if (tx.chainId !== limits.chainId) throw new PolicyError("wrong_chain");
  if (tx.value !== 0n) throw new PolicyError("value_not_allowed");
  const data = tx.data as Hex;
  if (size(data) > limits.maxDataBytes) throw new PolicyError("data_too_large");

  let call: string;
  if (role === "finisher") {
    if (!same(tx.to, limits.portal)) throw new PolicyError("target_not_allowed");
    const match = ["proveWithdrawalTransaction", "finalizeWithdrawalTransaction"].find((name) => isCall(portalAbi as Abi, name, data));
    if (!match) throw new PolicyError("call_not_allowed");
    const withdrawal = decodeFunctionData({ abi: portalAbi, data }).args[0] as { sender: Address };
    if (!same(withdrawal.sender, L2_MESSENGER)) throw new PolicyError("withdrawal_not_allowed");
    call = match;
  } else if (role === "mirror") {
    if (!same(tx.to, limits.nodeMirror)) throw new PolicyError("target_not_allowed");
    call = "mirror";
    if (!isCall(longyuNodeMirrorAbi as Abi, call, data)) throw new PolicyError("call_not_allowed");
    const [to, tokenId] = decodeFunctionData({ abi: longyuNodeMirrorAbi, data }).args as unknown as [Address, bigint, number];
    if (/^0x0{40}$/.test(to) || tokenId === 0n) throw new PolicyError("mirror_not_allowed");
  } else if (same(tx.to, limits.distributor)) {
    const allowed = role === "publisher" ? ["proposeRoot"] : role === "relayer" ? ["claimMany"] : ["vetoPendingRoot", "pause"];
    const match = allowed.find((name) => isCall(miningDistributorAbi as Abi, name, data));
    if (!match) throw new PolicyError("call_not_allowed");
    call = match;
  } else if (role === "relayer" && same(tx.to, limits.faucet)) {
    call = "drip";
    if (!isCall(faucetAbi as Abi, call, data)) throw new PolicyError("call_not_allowed");
  } else {
    throw new PolicyError("target_not_allowed");
  }

  if (tx.gas === 0n || tx.gas > limits.maxGas) throw new PolicyError("gas_out_of_range");
  let feePerGas: bigint;
  if (tx.type === "legacy") {
    if (tx.gasPrice === undefined || tx.maxFeePerGas !== undefined || tx.maxPriorityFeePerGas !== undefined) throw new PolicyError("fee_fields_invalid", 400);
    feePerGas = tx.gasPrice;
  } else {
    if (tx.gasPrice !== undefined || tx.maxFeePerGas === undefined || tx.maxPriorityFeePerGas === undefined) throw new PolicyError("fee_fields_invalid", 400);
    if (tx.maxPriorityFeePerGas > tx.maxFeePerGas) throw new PolicyError("fee_fields_invalid", 400);
    feePerGas = tx.maxFeePerGas;
  }
  if (feePerGas > limits.maxFeePerGas) throw new PolicyError("fee_too_high");
  return { call, maxFee: tx.gas * feePerGas };
}

export function checkVoucher(v: VoucherRequest, limits: Limits, nowSeconds: bigint): void {
  if (!limits.faucet) throw new PolicyError("not_configured", 503);
  if (/^0x0{40}$/.test(v.recipient)) throw new PolicyError("recipient_not_allowed");
  if (v.amount === 0n || v.amount > limits.faucetMaxAmount) throw new PolicyError("amount_out_of_range");
  if (v.deadline <= nowSeconds || v.deadline > nowSeconds + limits.voucherMaxTtl) throw new PolicyError("deadline_out_of_range");
}

export function checkPass(p: PassRequest, limits: Limits, nowSeconds: bigint): void {
  if (!limits.genesis) throw new PolicyError("not_configured", 503);
  if (/^0x0{40}$/.test(p.wallet)) throw new PolicyError("wallet_not_allowed");
  if (p.deadline <= nowSeconds || p.deadline > nowSeconds + limits.voucherMaxTtl) throw new PolicyError("deadline_out_of_range");
}

export function checkNodePass(p: NodePassRequest, limits: Limits, nowSeconds: bigint): void {
  if (!limits.nodeSale) throw new PolicyError("not_configured", 503);
  if (/^0x0{40}$/.test(p.wallet)) throw new PolicyError("wallet_not_allowed");
  if (p.nonce >= 1n << 256n) throw new PolicyError("invalid_request", 400);
  // A free Node is one Node at no discount; a discount is for one Node, as the sale has it.
  if (p.quantity < 1 || p.quantity > limits.nodePassMaxQuantity || (p.kind === 1 && p.quantity !== 1)) throw new PolicyError("quantity_out_of_range");
  if (p.discountBps > NODE_MAX_DISCOUNT_BPS || (p.discountBps > 0 && (p.kind === 1 || p.quantity !== 1))) throw new PolicyError("discount_out_of_range");
  if (p.deadline <= nowSeconds || p.deadline > nowSeconds + limits.nodePassMaxTtl) throw new PolicyError("deadline_out_of_range");
}

/** A spending allowance that starts again each UTC day. Held in memory: a restart starts the day again. */
export class DailyBudget {
  private day = -1;
  private spent = 0n;
  constructor(private readonly limit: bigint) {}

  /** Takes `amount` from today's allowance, or throws without taking anything. */
  spend(amount: bigint, nowMs: number): void {
    const day = Math.floor(nowMs / 86_400_000);
    if (day !== this.day) {
      this.day = day;
      this.spent = 0n;
    }
    if (this.spent + amount > this.limit) throw new PolicyError("daily_limit_reached", 429);
    this.spent += amount;
  }
}
