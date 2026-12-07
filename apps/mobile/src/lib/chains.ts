/**
 * The build's two networks as the app reaches them: the addresses the chain check reads
 * (chain-work.ts) and the chains the wallet sends on (wallet-tx.ts). Plain values with no
 * cryptography, so the screens and the web app's first load use them without loading it
 * (load-crypto.ts). No native imports, so the unit tests run it.
 */
import type { Hex } from "viem";

interface ChainCheckDefaults {
  l2RpcUrl: string;
  l1RpcUrl: string;
  /** Other public BSC nodes the wallet asks when the first does not answer. */
  l1RpcFallbacks?: string[];
  outputOracle: string;
}

/**
 * The addresses of the build's network: chain-check.production.json for the mainnet app, the testnet's
 * for the others. The comparison is written out here, not imported (see variant.ts), so a release bundle
 * holds one of the two files.
 */
const defaults: ChainCheckDefaults =
  process.env.EXPO_PUBLIC_APP_VARIANT === "production" ? require("../../chain-check.production.json") : require("../../chain-check.testnet.json");

export const chainCheck = {
  l2RpcUrl: process.env.EXPO_PUBLIC_L2_RPC_URL || defaults.l2RpcUrl,
  l1RpcUrl: process.env.EXPO_PUBLIC_L1_RPC_URL || defaults.l1RpcUrl,
  l1RpcFallbacks: defaults.l1RpcFallbacks ?? [],
  outputOracle: (process.env.EXPO_PUBLIC_L1_OUTPUT_ORACLE || defaults.outputOracle) as Hex,
};

export type ChainKey = "bsc" | "longyu";

export interface WalletChain {
  key: ChainKey;
  chainId: number;
  rpcUrl: string;
  /** Other nodes of the same chain, asked when the first does not answer. */
  fallbackRpcUrls?: string[];
  explorer: string;
  /** LONGYU: transactions also pay an L1 data fee. */
  l1Fee: boolean;
}

export interface WalletChains {
  bsc: WalletChain;
  longyu: WalletChain;
  /** L1StandardBridge on BSC, which moves BNB to LONGYU; null where the app does not bridge. */
  bridge: Hex | null;
  /** The web bridge page, for other wallets and for following a withdrawal from LONGYU. */
  bridgePage: string;
  /**
   * What LONGYU charges, on LONGYU, to finish a withdrawal to BSC for the person (prove and finalize
   * it there, paying that gas): the fee goes to `to` just before the withdrawal, which names the fee's
   * transaction in its extraData. Null where LONGYU does not finish withdrawals.
   */
  withdrawFee: { to: Hex; amount: bigint } | null;
}

/**
 * The mainnet app's chains, or the testnet's for the others. The comparison is written out here
 * (see variant.ts). The testnet app has no bridge built in: BNB moves through the bridge page.
 */
export const walletChains: WalletChains =
  process.env.EXPO_PUBLIC_APP_VARIANT === "production"
    ? {
        bsc: { key: "bsc", chainId: 56, rpcUrl: chainCheck.l1RpcUrl, fallbackRpcUrls: chainCheck.l1RpcFallbacks, explorer: "https://bscscan.com", l1Fee: false },
        longyu: { key: "longyu", chainId: 668800, rpcUrl: chainCheck.l2RpcUrl, explorer: "https://explorer.longyu.network", l1Fee: true },
        bridge: "0xA44A484bfDBfB97951A172fC798389Dd37599a5a",
        bridgePage: "https://bridge.longyu.network",
        // The founders' Safe on LONGYU; 0.0001 BNB, about three times what proving and finalizing cost on BSC.
        withdrawFee: { to: "0x8C0a6E6827BA2bd65D35366ee734cD69f02bF463", amount: 10n ** 14n },
      }
    : {
        bsc: { key: "bsc", chainId: 97, rpcUrl: chainCheck.l1RpcUrl, explorer: "https://testnet.bscscan.com", l1Fee: false },
        longyu: { key: "longyu", chainId: 668801, rpcUrl: chainCheck.l2RpcUrl, explorer: "https://scan-testnet.longyu.network", l1Fee: true },
        bridge: null,
        bridgePage: "https://testnet.longyu.network/bridge.html",
        withdrawFee: null,
      };

/** The LONGYU Node sale on BNB Smart Chain, and the USDT (BSC-USD, 18 decimals) it is paid in. */
export interface NodeSaleChain {
  sale: Hex;
  usdt: Hex;
}

const address = (v: string | undefined): Hex | null => (v && /^0x[0-9a-fA-F]{40}$/.test(v.trim()) ? (v.trim() as Hex) : null);

/**
 * The Node sale this build pays, and only this one, whatever the API names (node-tx.ts checks every
 * pass against it). EXPO_PUBLIC_NODE_SALE is set when the app is built; the mainnet app pays BSC-USD,
 * the testnet app the test token in EXPO_PUBLIC_NODE_USDT. Null while either is not set: the Node
 * screen then shows the sale and says to update the app to buy.
 */
export const nodeSale: NodeSaleChain | null = (() => {
  const sale = address(process.env.EXPO_PUBLIC_NODE_SALE);
  const usdt = process.env.EXPO_PUBLIC_APP_VARIANT === "production" ? ("0x55d398326f99059fF775485246999027B3197955" as Hex) : address(process.env.EXPO_PUBLIC_NODE_USDT);
  return sale && usdt ? { sale, usdt } : null;
})();
