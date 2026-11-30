/**
 * The chain side of LONGYU Nodes (docs/NODES.md): the sale and the Node contract on BNB Smart Chain,
 * the blocks a server's proof is checked against on LONGYU, the Node mirror on LONGYU, and the pass the
 * sale checks. The contracts' ABIs are the ones @longyu/abis exports from the contracts themselves.
 */
import {
  BaseError,
  ContractFunctionRevertedError,
  TransactionReceiptNotFoundError,
  createPublicClient,
  createWalletClient,
  defineChain,
  fallback,
  getAddress,
  http,
  parseAbi,
  type Address,
  type Hex,
  type LocalAccount,
} from "viem";
import { bsc } from "viem/chains";
import { longyuNodeAbi, longyuNodeMirrorAbi, nodeSaleAbi } from "@longyu/abis";
import { TxError } from "./chain.ts";

export { longyuNodeAbi, nodeSaleAbi };

/** The sale runs on BNB Smart Chain; a pass is signed for this chain only (NODE_SALE_CHAIN_ID points a local run elsewhere). */
export const NODE_SALE_CHAIN_ID = 56;
/** BSC-USD, the USDT the sale takes. */
export const BSC_USD: Address = "0x55d398326f99059fF775485246999027B3197955";
/** Blocks a sale event must be under before it is recorded. */
export const SALE_CONFIRMATIONS = 15n;

/** The Node mirror on LONGYU, by the name the rest of this file uses. */
export const nodeMirrorAbi = longyuNodeMirrorAbi;

const erc20BalanceAbi = parseAbi(["function balanceOf(address owner) view returns (uint256)"]);

export interface SaleSeason {
  id: number;
  start: bigint;
  end: bigint;
  cap: number;
  sold: number;
  priceUsd: bigint;
}

/** What the public page and the pass need from the sale, read in one go. */
export interface SaleSnapshot {
  paused: boolean;
  usdt: Address;
  vault: Address;
  ops: Address;
  passSigner: Address;
  seasons: SaleSeason[];
  freeCap: number;
  freeClaimed: number;
  /** The most Nodes one wallet may get from the sale. */
  maxPerWallet: number;
  /** Nodes minted, from the Node contract. */
  totalSupply: number;
  vaultBnb: bigint;
  vaultUsdt: bigint;
}

/** A sale event, or a transfer of a Node after minting (once transfers are unlocked). */
export type SaleLog =
  | { kind: "bought"; wallet: Address; tokenId: bigint; season: number; payToken: Address; paid: bigint; discountBps: number; block: bigint; logIndex: number; txHash: Hex }
  | { kind: "free"; wallet: Address; tokenId: bigint; block: bigint; logIndex: number; txHash: Hex }
  | { kind: "transfer"; from: Address; to: Address; tokenId: bigint; block: bigint; logIndex: number; txHash: Hex };

/** A Node's mirror on LONGYU. */
export interface MirrorState {
  exists: boolean;
  owner: Address | null;
  season: number | null;
}

export interface NodeChain {
  // ---- BNB Smart Chain
  sale(): Promise<SaleSnapshot>;
  /**
   * The price of `quantity` Nodes after a discount, in USDT units and in BNB wei (totals); bnbWei is 0
   * while the BNB price feed cannot be used.
   */
  quote(seasonId: number, discountBps: number, quantity: number): Promise<{ usdt: bigint; bnbWei: bigint }>;
  /**
   * What the sale has given a wallet: Nodes minted to it (its free one included), which the sale holds
   * to maxPerWallet, and whether it claimed its free one.
   */
  walletState(wallet: Address): Promise<{ bought: number; freeClaimed: boolean }>;
  /** The newest BSC block with SALE_CONFIRMATIONS blocks on top. */
  safeBlock(): Promise<bigint>;
  /** The sale's events and the Node contract's transfers in from..to, in chain order. */
  saleLogs(from: bigint, to: bigint): Promise<SaleLog[]>;
  // ---- LONGYU
  /** LONGYU's safe head, as the API's own node sees it. */
  l2SafeHead(): Promise<bigint>;
  /** A LONGYU block by number on the API's own node, or null when it has none. */
  l2Block(number: bigint): Promise<{ hash: Hex; stateRoot: Hex } | null>;
  /** The mirror key's address; absent without NODE_MIRROR_ADDRESS and NODE_MIRROR_KEY. */
  mirrorKey?: Address;
  mirrorState(tokenId: bigint): Promise<MirrorState>;
  /**
   * Sends mirror(to, tokenId, season) and waits for it. `onSent` gets the hash the moment it is out.
   * Throws TxError: "refused" (nothing sent), "unconfirmed" (sent, no receipt seen), "reverted".
   */
  mirror(to: Address, tokenId: bigint, season: number, onSent?: (txHash: Hex) => Promise<void>): Promise<Hex>;
  /** A mirror transaction: null while it has no receipt, otherwise whether it succeeded. */
  mirrorReceipt(txHash: Hex): Promise<boolean | null>;
  /** The mirror key's gas on LONGYU. */
  mirrorGasBalance(): Promise<bigint>;
}

/** The node-proof package's checks (@longyu/node-proof), behind one seam. */
export interface NodeProof {
  /** Checks an eth_getProof account proof against a state root; throws when it does not verify. */
  verifyAccountProof(stateRoot: Hex, address: Address, accountProof: readonly Hex[]): unknown;
  /** keccak256(utf8("LONGYU node " + kind + "\n" + canonicalJson(body without sig))). */
  agentMessageHash(kind: string, body: Record<string, unknown>): Hex;
}

export interface NodePass {
  wallet: Address;
  kind: 0 | 1;
  discountBps: number;
  /** Nodes this pass buys (1 for a free one, and for a discounted one). */
  quantity: number;
  /** Used once: the sale refuses a pass whose nonce this wallet used before. */
  nonce: bigint;
  deadline: bigint;
}

/** The EIP-712 data of a pass, exactly as NodeSale checks it on its chain. */
export function nodePassTypedData(sale: Address, pass: NodePass, chainId: number = NODE_SALE_CHAIN_ID) {
  return {
    domain: { name: "LONGYU Node Sale", version: "1", chainId, verifyingContract: getAddress(sale) },
    types: {
      Pass: [
        { name: "wallet", type: "address" },
        { name: "kind", type: "uint8" },
        { name: "discountBps", type: "uint16" },
        { name: "quantity", type: "uint16" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "Pass",
    message: { wallet: getAddress(pass.wallet), kind: pass.kind, discountBps: pass.discountBps, quantity: pass.quantity, nonce: pass.nonce, deadline: pass.deadline },
  } as const;
}

export const signNodePass = (signer: LocalAccount, sale: Address, pass: NodePass, chainId: number = NODE_SALE_CHAIN_ID): Promise<Hex> =>
  signer.signTypedData(nodePassTypedData(sale, pass, chainId));

const ZERO: Address = "0x0000000000000000000000000000000000000000";

export function createNodeChain(o: {
  l1RpcUrl: string;
  l1FallbackUrl?: string;
  /** The chain L1_RPC_URL must serve: BNB Smart Chain unless a local run says otherwise. */
  saleChainId?: number;
  l2RpcUrl: string;
  l2ChainId: bigint;
  sale: Address;
  licence: Address;
  mirror?: Address;
  mirrorAccount?: LocalAccount;
}): NodeChain {
  const transport = (url: string) => http(url, { timeout: 15_000, retryCount: 2 });
  const saleChainId = o.saleChainId ?? NODE_SALE_CHAIN_ID;
  // A local chain is read as BNB Smart Chain is, Multicall3 at its usual address included.
  const l1 = createPublicClient({
    chain: saleChainId === bsc.id ? bsc : defineChain({ ...bsc, id: saleChainId, name: `BNB Smart Chain (local ${saleChainId})` }),
    transport: o.l1FallbackUrl ? fallback([transport(o.l1RpcUrl), transport(o.l1FallbackUrl)]) : transport(o.l1RpcUrl),
  });
  const longyu = defineChain({
    id: Number(o.l2ChainId),
    name: "LONGYU",
    nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 },
    rpcUrls: { default: { http: [o.l2RpcUrl] } },
  });
  const l2 = createPublicClient({ chain: longyu, transport: transport(o.l2RpcUrl) });
  const sale = getAddress(o.sale);
  const licence = getAddress(o.licence);

  let checked = false;
  const ensureBsc = async () => {
    if (checked) return;
    const id = await l1.getChainId();
    if (id !== saleChainId) throw new Error(`L1_RPC_URL serves chain ${id}, not ${saleChainId === bsc.id ? `BNB Smart Chain (${bsc.id})` : `chain ${saleChainId} (NODE_SALE_CHAIN_ID)`}`);
    checked = true;
  };

  // Many servers answer the same slot at the same block, and the safe head moves once a second or so.
  let safeHead: { at: number; value: Promise<bigint> } | null = null;
  const blocks = new Map<bigint, { at: number; value: Promise<{ hash: Hex; stateRoot: Hex } | null> }>();

  // One mirror transaction at a time.
  let mirrorQueue: Promise<unknown> = Promise.resolve();
  const needMirror = () => {
    if (!o.mirror || !o.mirrorAccount) throw new Error("the Node mirror is not configured");
    return { address: getAddress(o.mirror), account: o.mirrorAccount };
  };

  return {
    mirrorKey: o.mirror && o.mirrorAccount ? o.mirrorAccount.address : undefined,

    async sale() {
      await ensureBsc();
      const fn = <F extends "seasonCount" | "freeCap" | "freeClaimed" | "paused" | "usdt" | "vault" | "ops" | "passSigner" | "maxPerWallet">(functionName: F) =>
        ({ address: sale, abi: nodeSaleAbi, functionName }) as const;
      const [seasonCount, freeCap, freeClaimed, paused, usdt, vault, ops, passSigner, maxPerWallet, totalSupply] = await l1.multicall({
        allowFailure: false,
        contracts: [
          fn("seasonCount"), fn("freeCap"), fn("freeClaimed"), fn("paused"), fn("usdt"), fn("vault"), fn("ops"), fn("passSigner"), fn("maxPerWallet"),
          { address: licence, abi: longyuNodeAbi, functionName: "totalSupply" },
        ],
      });
      const ids = Array.from({ length: Number(seasonCount) }, (_, i) => BigInt(i + 1));
      const [rows, vaultBnb, vaultUsdt] = await Promise.all([
        ids.length
          ? l1.multicall({ allowFailure: false, contracts: ids.map((id) => ({ address: sale, abi: nodeSaleAbi, functionName: "seasons", args: [id] }) as const) })
          : Promise.resolve([]),
        l1.getBalance({ address: vault }),
        l1.readContract({ address: usdt, abi: erc20BalanceAbi, functionName: "balanceOf", args: [vault] }),
      ]);
      return {
        paused,
        usdt: getAddress(usdt),
        vault: getAddress(vault),
        ops: getAddress(ops),
        passSigner: getAddress(passSigner),
        seasons: rows.map((r, i) => {
          const [start, end, cap, sold, priceUsd] = r as readonly [bigint, bigint, number, number, bigint];
          return { id: i + 1, start, end, cap, sold, priceUsd };
        }),
        freeCap: Number(freeCap),
        freeClaimed: Number(freeClaimed),
        maxPerWallet: Number(maxPerWallet),
        totalSupply: Number(totalSupply),
        vaultBnb,
        vaultUsdt,
      };
    },

    async quote(seasonId, discountBps, quantity) {
      await ensureBsc();
      // bnbWei is 0 when the price feed cannot be used: BNB cannot pay then, USDT still can.
      const [usdt, bnbWei] = await l1.readContract({ address: sale, abi: nodeSaleAbi, functionName: "quote", args: [BigInt(seasonId), discountBps, quantity] });
      return { usdt, bnbWei };
    },

    async walletState(wallet) {
      await ensureBsc();
      const [bought, freeClaimed] = await l1.multicall({
        allowFailure: false,
        contracts: [
          { address: sale, abi: nodeSaleAbi, functionName: "boughtBy", args: [wallet] },
          { address: sale, abi: nodeSaleAbi, functionName: "freeClaimedBy", args: [wallet] },
        ],
      });
      return { bought: Number(bought), freeClaimed };
    },

    async safeBlock() {
      await ensureBsc();
      return (await l1.getBlockNumber({ cacheTime: 0 })) - SALE_CONFIRMATIONS;
    },

    async saleLogs(fromBlock, toBlock) {
      await ensureBsc();
      const [saleLogs, transfers] = await Promise.all([
        l1.getContractEvents({ address: sale, abi: nodeSaleAbi, fromBlock, toBlock, strict: true }),
        l1.getContractEvents({ address: licence, abi: longyuNodeAbi, eventName: "Transfer", fromBlock, toBlock, strict: true }),
      ]);
      const out: SaleLog[] = [];
      for (const l of saleLogs) {
        if (l.removed || getAddress(l.address) !== sale || l.blockNumber === null || l.logIndex === null || !l.transactionHash) continue;
        const at = { block: l.blockNumber, logIndex: l.logIndex, txHash: l.transactionHash };
        if (l.eventName === "NodeBought") {
          out.push({
            kind: "bought", wallet: getAddress(l.args.wallet), tokenId: l.args.tokenId, season: Number(l.args.season),
            payToken: getAddress(l.args.payToken), paid: l.args.paid, discountBps: l.args.discountBps, ...at,
          });
        } else if (l.eventName === "FreeNodeClaimed") {
          out.push({ kind: "free", wallet: getAddress(l.args.wallet), tokenId: l.args.tokenId, ...at });
        }
      }
      for (const l of transfers) {
        if (l.removed || getAddress(l.address) !== licence || l.blockNumber === null || l.logIndex === null || !l.transactionHash) continue;
        // A mint is recorded from the sale's own event.
        if (getAddress(l.args.from) === ZERO) continue;
        out.push({ kind: "transfer", from: getAddress(l.args.from), to: getAddress(l.args.to), tokenId: l.args.tokenId, block: l.blockNumber, logIndex: l.logIndex, txHash: l.transactionHash });
      }
      return out.sort((a, b) => (a.block === b.block ? a.logIndex - b.logIndex : a.block < b.block ? -1 : 1));
    },

    l2SafeHead() {
      if (!safeHead || Date.now() - safeHead.at > 2_000) {
        const value = l2.getBlock({ blockTag: "safe" }).then((b) => b.number);
        safeHead = { at: Date.now(), value };
        value.catch(() => (safeHead = null));
      }
      return safeHead.value;
    },

    l2Block(number) {
      const hit = blocks.get(number);
      if (hit && Date.now() - hit.at < 10_000) return hit.value;
      if (blocks.size > 256) blocks.clear();
      const value = l2.getBlock({ blockNumber: number }).then(
        (b) => ({ hash: b.hash, stateRoot: b.stateRoot }),
        (e: unknown) => {
          if ((e as { name?: string }).name === "BlockNotFoundError") return null;
          throw e;
        },
      );
      blocks.set(number, { at: Date.now(), value });
      value.catch(() => blocks.delete(number));
      return value;
    },

    async mirrorState(tokenId) {
      const { address } = needMirror();
      const exists = await l2.readContract({ address, abi: nodeMirrorAbi, functionName: "exists", args: [tokenId] });
      if (!exists) return { exists: false, owner: null, season: null };
      const [owner, season] = await Promise.all([
        l2.readContract({ address, abi: nodeMirrorAbi, functionName: "ownerOf", args: [tokenId] }),
        l2.readContract({ address, abi: nodeMirrorAbi, functionName: "seasonOf", args: [tokenId] }),
      ]);
      return { exists: true, owner: getAddress(owner), season };
    },

    mirror(to, tokenId, season, onSent) {
      const run = async (): Promise<Hex> => {
        const { address, account } = needMirror();
        const wallet = createWalletClient({ account, chain: longyu, transport: transport(o.l2RpcUrl) });
        let hash: Hex;
        try {
          hash = await wallet.writeContract({ address, abi: nodeMirrorAbi, functionName: "mirror", args: [to, tokenId, season], account, chain: longyu });
        } catch (e) {
          // A revert found while estimating gas: the contract said no and nothing was sent.
          if (e instanceof BaseError && e.walk((c) => c instanceof ContractFunctionRevertedError) instanceof ContractFunctionRevertedError) {
            throw new TxError("refused", e.shortMessage);
          }
          throw e;
        }
        let receipt;
        try {
          await onSent?.(hash);
          receipt = await l2.waitForTransactionReceipt({ hash, timeout: 60_000 });
        } catch (e) {
          throw new TxError("unconfirmed", `transaction ${hash} was sent but not seen to confirm: ${(e as Error).name}`, hash);
        }
        if (receipt.status !== "success") throw new TxError("reverted", `transaction ${hash} reverted`, hash);
        return hash;
      };
      const next = mirrorQueue.then(run, run);
      mirrorQueue = next.catch(() => undefined);
      return next;
    },

    async mirrorReceipt(txHash) {
      try {
        return (await l2.getTransactionReceipt({ hash: txHash })).status === "success";
      } catch (e) {
        if (e instanceof TransactionReceiptNotFoundError) return null;
        throw e;
      }
    },

    async mirrorGasBalance() {
      const { account } = needMirror();
      return l2.getBalance({ address: account.address });
    },
  };
}
