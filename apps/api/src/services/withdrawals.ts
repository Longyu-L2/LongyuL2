/**
 * The chain side of finishing withdrawals from LONGYU on BSC (jobs/withdrawals.ts): the standard
 * bridge's BNB withdrawals as LONGYU logs them, where each stands on BSC, and proving and finalizing
 * it with the signer's finisher key, which pays the gas. Whoever finishes a withdrawal, its BNB goes
 * to the withdrawal's own recipient. The portal is the L2OutputOracle-based one, as the bridge page
 * (apps/web/src/bridge.ts) uses it: a proof is built against the newest output that covers the
 * withdrawal first, since LONGYU's node may no longer serve proofs at an old block.
 */
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeAbiParameters,
  fallback,
  http,
  keccak256,
  parseAbi,
  TransactionReceiptNotFoundError,
  type Address,
  type Hex,
  type LocalAccount,
} from "viem";
import { bsc, bscTestnet } from "viem/chains";
import { chainConfig, getWithdrawals, publicActionsL1, publicActionsL2, walletActionsL1, type GetL2OutputReturnType } from "viem/op-stack";

export const L2_STANDARD_BRIDGE: Address = "0x4200000000000000000000000000000000000010";
/** The bridge's name for the native coin (BNB on LONGYU). */
export const LEGACY_ERC20_ETH: Address = "0xDeadDeAddeAddEAddeadDEaDDEAdDeaDDeAD0000";
const ZERO: Address = "0x0000000000000000000000000000000000000000";
/** What a BSC node says when it refuses a transaction it has read. */
const REFUSED = /nonce too low|already known|underpriced|insufficient funds|execution reverted/i;
/** How long the last nonce sent counts over the endpoint's own count. */
const NONCE_MEMORY_MS = 90_000;

const bridgeEvents = parseAbi([
  "event WithdrawalInitiated(address indexed l1Token, address indexed l2Token, address indexed from, address to, uint256 amount, bytes extraData)",
]);
const outputOracleAbi = parseAbi([
  "function latestOutputIndex() view returns (uint256)",
  "function getL2Output(uint256 _l2OutputIndex) view returns ((bytes32 outputRoot, uint128 timestamp, uint128 l2BlockNumber))",
]);

/** A BNB withdrawal as LONGYU's L2StandardBridge logged it. */
export interface Initiated {
  txHash: Hex;
  block: bigint;
  from: Address;
  to: Address;
  amount: bigint;
  extraData: Hex;
}

export type FinishStatus = "waiting-to-prove" | "ready-to-prove" | "waiting-to-finalize" | "ready-to-finalize" | "finalized";

export interface WithdrawalChain {
  /** The finisher's address on BSC. */
  finisher: Address;
  /** BSC's chain ID, for explorer links. */
  l1ChainId: number;
  /** LONGYU's latest block that cannot be reorganised away. */
  safeL2Block(): Promise<bigint>;
  /** BNB withdrawals started in blocks from..to on LONGYU. */
  initiated(from: bigint, to: bigint): Promise<Initiated[]>;
  /** A LONGYU transaction's sender, recipient, value and outcome; null when unknown. */
  l2Transfer(hash: Hex): Promise<{ from: Address; to: Address | null; value: bigint; block: bigint; ok: boolean } | null>;
  status(txHash: Hex): Promise<FinishStatus>;
  /** Sends the proof on BSC and returns its transaction hash. */
  prove(txHash: Hex): Promise<Hex>;
  /** Sends the finalization on BSC and returns its transaction hash. */
  finalize(txHash: Hex): Promise<Hex>;
  /** A BSC transaction: null while it has no receipt, otherwise whether it succeeded. */
  l1Receipt(hash: Hex): Promise<boolean | null>;
  /** The finisher's BNB on BSC, for its gas. */
  gasBalance(): Promise<bigint>;
}

const outputRootOf = (p: { version: Hex; stateRoot: Hex; messagePasserStorageRoot: Hex; latestBlockhash: Hex }) =>
  keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }], [p.version, p.stateRoot, p.messagePasserStorageRoot, p.latestBlockhash]));

export function createWithdrawalChain(o: {
  l1RpcUrl: string;
  /** A second L1 endpoint, used when the first fails. */
  l1FallbackUrl?: string;
  l1ChainId: number;
  l2RpcUrl: string;
  l2ChainId: number;
  portal: Address;
  outputOracle: Address;
  account: LocalAccount;
}): WithdrawalChain {
  const l1Chain = o.l1ChainId === bsc.id ? bsc : o.l1ChainId === bscTestnet.id ? bscTestnet : null;
  if (!l1Chain) throw new Error(`withdrawals are finished on BSC only, not chain ${o.l1ChainId}`);
  const longyu = defineChain({
    ...chainConfig,
    id: o.l2ChainId,
    name: "LONGYU",
    nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 },
    rpcUrls: { default: { http: [o.l2RpcUrl] } },
    // Literal keys for both BSC chains, as viem's types want; only l1Chain's is ever read.
    contracts: {
      ...chainConfig.contracts,
      portal: { 56: { address: o.portal }, 97: { address: o.portal } },
      l2OutputOracle: { 56: { address: o.outputOracle }, 97: { address: o.outputOracle } },
    },
    sourceId: l1Chain.id,
  });
  const transport = (url: string) => http(url, { timeout: 15_000, retryCount: 2 });
  // A node that answered and refused a transaction has given the answer: the second endpoint is for one
  // that does not answer, and asking it too would only replace the reason with its own.
  const l1Transport = () =>
    o.l1FallbackUrl ? fallback([transport(o.l1RpcUrl), transport(o.l1FallbackUrl)], { shouldThrow: (e) => REFUSED.test(e.message) }) : transport(o.l1RpcUrl);
  const l1 = createPublicClient({ chain: l1Chain, transport: l1Transport() }).extend(publicActionsL1());
  const l2 = createPublicClient({ chain: longyu, transport: transport(o.l2RpcUrl) }).extend(publicActionsL2());
  const wallet = createWalletClient({ account: o.account, chain: l1Chain, transport: l1Transport() }).extend(walletActionsL1());

  // A public endpoint's count of the finisher's transactions can be behind, by one it took a moment ago
  // or by more on a node that lags, and a step sent with that nonce is refused as too low. So every
  // endpoint is asked and the highest count is used, and the last nonce sent is remembered for a short
  // while. Not for longer: had that one been dropped, the count is right and a remembered nonce would
  // leave a gap.
  const counters = [o.l1RpcUrl, ...(o.l1FallbackUrl ? [o.l1FallbackUrl] : [])].map((url) => createPublicClient({ chain: l1Chain, transport: transport(url) }));
  let lastSent: { nonce: number; at: number } | null = null;
  const send = async (step: (nonce: number) => Promise<Hex>): Promise<Hex> => {
    const counts = await Promise.allSettled(counters.map((c) => c.getTransactionCount({ address: o.account.address, blockTag: "pending" })));
    const answered = counts.flatMap((c) => (c.status === "fulfilled" ? [c.value] : []));
    if (answered.length === 0) throw (counts[0] as PromiseRejectedResult).reason;
    const counted = Math.max(...answered);
    const nonce = lastSent && Date.now() - lastSent.at < NONCE_MEMORY_MS && lastSent.nonce >= counted ? lastSent.nonce + 1 : counted;
    const hash = await step(nonce);
    lastSent = { nonce, at: Date.now() };
    return hash;
  };

  const withdrawalOf = async (hash: Hex) => {
    const receipt = await l2.getTransactionReceipt({ hash });
    const [withdrawal] = getWithdrawals(receipt);
    if (receipt.status !== "success" || !withdrawal) throw new Error(`${hash} holds no withdrawal`);
    return { receipt, withdrawal };
  };

  return {
    finisher: o.account.address,
    l1ChainId: l1Chain.id,

    async safeL2Block() {
      return (await l2.getBlock({ blockTag: "safe" })).number;
    },

    async initiated(fromBlock, toBlock) {
      const logs = await l2.getLogs({
        address: L2_STANDARD_BRIDGE,
        event: bridgeEvents[0],
        args: { l1Token: ZERO, l2Token: LEGACY_ERC20_ETH },
        fromBlock,
        toBlock,
        strict: true,
      });
      return logs.map((l) => ({
        txHash: l.transactionHash,
        block: l.blockNumber,
        from: l.args.from,
        to: l.args.to,
        amount: l.args.amount,
        extraData: l.args.extraData,
      }));
    },

    async l2Transfer(hash) {
      try {
        const [tx, receipt] = await Promise.all([l2.getTransaction({ hash }), l2.getTransactionReceipt({ hash })]);
        return { from: tx.from, to: tx.to ?? null, value: tx.value, block: receipt.blockNumber, ok: receipt.status === "success" };
      } catch (e) {
        if (e instanceof TransactionReceiptNotFoundError || (e as { name?: string }).name === "TransactionNotFoundError") return null;
        throw e;
      }
    },

    async status(txHash) {
      const { receipt } = await withdrawalOf(txHash);
      return (await l1.getWithdrawalStatus({ receipt, targetChain: longyu })) as FinishStatus;
    },

    async prove(txHash) {
      const { receipt, withdrawal } = await withdrawalOf(txHash);
      const latestIndex = await l1.readContract({ address: o.outputOracle, abi: outputOracleAbi, functionName: "latestOutputIndex" });
      const latest = await l1.readContract({ address: o.outputOracle, abi: outputOracleAbi, functionName: "getL2Output", args: [latestIndex] });
      const outputs: GetL2OutputReturnType[] = [];
      if (latest.l2BlockNumber >= receipt.blockNumber) outputs.push({ outputIndex: latestIndex, ...latest });
      const first = await l1.getL2Output({ l2BlockNumber: receipt.blockNumber, targetChain: longyu });
      if (!outputs.some((x) => x.outputIndex === first.outputIndex)) outputs.push(first);
      let failure: unknown = new Error("no output covers this withdrawal yet");
      for (const output of outputs) {
        try {
          const args = await l2.buildProveWithdrawal({ account: o.account, output, withdrawal });
          if (outputRootOf(args.outputRootProof) !== output.outputRoot.toLowerCase()) {
            failure = new Error(`the proof for output ${output.outputIndex} does not match its root`);
            continue;
          }
          return await send((nonce) => wallet.proveWithdrawal({ ...args, account: o.account, chain: l1Chain, nonce }));
        } catch (e) {
          failure = e;
        }
      }
      throw failure;
    },

    async finalize(txHash) {
      const { withdrawal } = await withdrawalOf(txHash);
      return send((nonce) => wallet.finalizeWithdrawal({ targetChain: longyu, withdrawal, account: o.account, chain: l1Chain, nonce }));
    },

    async l1Receipt(hash) {
      try {
        return (await l1.getTransactionReceipt({ hash })).status === "success";
      } catch (e) {
        if (e instanceof TransactionReceiptNotFoundError) return null;
        throw e;
      }
    },

    async gasBalance() {
      return l1.getBalance({ address: o.account.address });
    },
  };
}
