import { test } from "node:test";
import assert from "node:assert/strict";
import { explorerTxUrl, parseOrderId, paymentProblem } from "./pay-core.ts";

test("pay page: order IDs are read strictly from the link", () => {
  const id = `0x${"ab".repeat(32)}`;
  assert.equal(parseOrderId(`?order=${id}`), id);
  assert.equal(parseOrderId(`?order=${id.toUpperCase().replace("0X", "0x")}`), id);
  for (const bad of ["", "?order=", "?order=0x12", `?order=${id}00`, `?id=${id}`, "?order=<script>"]) assert.equal(parseOrderId(bad), null, bad);
});

test("pay page: transactions link to the right BscScan", () => {
  assert.equal(explorerTxUrl(56, "0xab"), "https://bscscan.com/tx/0xab");
  assert.equal(explorerTxUrl(97, "0xab"), "https://testnet.bscscan.com/tx/0xab");
});

test("pay page: pays only the router fixed into the page, whatever the API's answer names", () => {
  const ROUTER = "0x1beA1c0BE9ca54FC4942AC49D3bC634DaAED474C";
  const OTHER = "0x000000000000000000000000000000000000dEaD";
  const pay = { chainId: "56", router: ROUTER as `0x${string}`, call: "payNative", args: [], value: "1000" };
  assert.equal(paymentProblem(pay, ROUTER), null);
  assert.equal(paymentProblem({ ...pay, router: ROUTER.toLowerCase() as `0x${string}` }, ROUTER), null, "case does not matter");
  assert.match(paymentProblem({ ...pay, router: OTHER }, ROUTER)!, /unexpected contract/);
  const token = { ...pay, call: "payToken", approve: { token: "0x55d398326f99059fF775485246999027B3197955" as `0x${string}`, spender: ROUTER as `0x${string}`, amount: "5" } };
  assert.equal(paymentProblem(token, ROUTER), null);
  assert.match(paymentProblem({ ...token, approve: { ...token.approve, spender: OTHER } }, ROUTER)!, /approve an unexpected contract/);
  assert.match(paymentProblem(pay, "")!, /not set up/, "a build without PAYMENT_ROUTER pays nothing");
});
