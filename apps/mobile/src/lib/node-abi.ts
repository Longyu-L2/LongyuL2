/**
 * The few calls the app makes to the LONGYU Node sale and to USDT on BNB Smart Chain, and the sale's
 * refusals it explains, with the signatures fixed in docs/NODES.md ("Interfaces"): a pass buys a stated
 * quantity, and quote() prices that quantity. The app is not in the workspaces that share packages/abis,
 * so it keeps its own copy of these items; node-tx.test.ts checks them against the generated nodeSaleAbi
 * once that has quantities. Only node-tx.ts uses them.
 */
import { parseAbi } from "viem";

export const nodeSaleAbi = parseAbi([
  "struct Pass { address wallet; uint8 kind; uint16 discountBps; uint16 quantity; uint256 nonce; uint256 deadline; }",
  "function quote(uint256 seasonId, uint16 discountBps, uint16 quantity) view returns (uint256 usdtAmount, uint256 bnbWei)",
  "function claimFree(Pass pass, bytes sig) returns (uint256 tokenId)",
  "function buyWithUsdt(uint256 seasonId, Pass pass, bytes sig) returns (uint256 firstTokenId)",
  "function buyWithBnb(uint256 seasonId, Pass pass, bytes sig, uint256 maxWei) payable returns (uint256 firstTokenId)",
  "error WalletLimit(uint256 holding, uint16 maxPerWallet)",
  "error FreeAlreadyClaimed()",
  "error FreeClaimsDone()",
  "error NotEnoughLeft(uint256 id, uint256 left)",
  "error UnknownSeason(uint256 id)",
  "error SeasonNotOpen(uint256 id)",
  "error SeasonSoldOut(uint256 id)",
  "error SeasonOver(uint256 id)",
  "error PassExpired()",
  "error PassUsed()",
  "error BadQuantity(uint16 quantity)",
  "error DiscountForOneOnly()",
  "error NotYourPass()",
  "error WrongPassKind()",
  "error BadPass()",
  "error DiscountTooHigh(uint16 discountBps)",
  "error BadFeed()",
  "error BadPrice(int256 answer)",
  "error StalePrice(uint256 updatedAt)",
  "error PriceAboveMax(uint256 price, uint256 maxWei)",
  "error NotEnoughBnb(uint256 price, uint256 sent)",
  "error EnforcedPause()",
]);

export const usdtAbi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
