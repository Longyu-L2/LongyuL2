/** Pure helpers for the pay page, kept apart from the DOM so they can be tested. */
import { PROFILE } from "./profile.ts";

export interface OrderView {
  orderId: string;
  product: string;
  description: string;
  status: string;
  token: string;
  amount: string;
  amountDisplay: string;
  expiresAt: string;
  paidAt: string | null;
  pay: {
    chainId: string;
    router: `0x${string}`;
    call: string;
    args: unknown[];
    value: string;
    approve?: { token: `0x${string}`; spender: `0x${string}`; amount: string };
  } | null;
}

/**
 * Why a payment the API describes must not go ahead, or null when it may. The router is fixed into the
 * page at build (PAYMENT_ROUTER): the payment, and a token approval, go to that contract and no other,
 * whatever the API's answer says, so an altered answer cannot point a payment at someone else.
 */
export function paymentProblem(pay: NonNullable<OrderView["pay"]>, pinnedRouter: string): string | null {
  const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
  if (!ADDRESS.test(pinnedRouter)) return "Payments are not set up on this page.";
  const same = (a: unknown) => typeof a === "string" && ADDRESS.test(a) && a.toLowerCase() === pinnedRouter.toLowerCase();
  if (!same(pay.router)) return "This payment points to an unexpected contract. Nothing was sent.";
  if (pay.approve && !same(pay.approve.spender)) return "This payment asks to approve an unexpected contract. Nothing was sent.";
  return null;
}

/** The order ID from "?order=0x…", or null when missing or malformed. */
export function parseOrderId(search: string): string | null {
  const id = new URLSearchParams(search).get("order");
  return id && /^0x[0-9a-fA-F]{64}$/.test(id) ? id.toLowerCase() : null;
}

/** BscScan for the build's BNB Smart Chain; BscScan on BNB Smart Chain for any other payment chain. */
export function explorerTxUrl(chainId: number, hash: string): string {
  return `${chainId === PROFILE.l1.id ? PROFILE.l1.explorer : "https://bscscan.com"}/tx/${hash}`;
}
