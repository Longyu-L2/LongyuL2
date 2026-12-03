import { test } from "node:test";
import assert from "node:assert/strict";
import { gasOracle, gasTracker, quantile, TRANSFER_GAS } from "../src/gas.ts";
import type { FeeRow } from "../src/queries.ts";
import { feeBnb } from "../src/web/pages.ts";

const row = (gasPrice: number, l1: number, method: string | null = null): FeeRow => ({
  gas_price: String(gasPrice), gas_used: "21000", l1_fee: String(l1), method_id: method, contract_address: null,
});

test("gas: the tiers come from recent prices, never below the node's suggestion, with a transfer's L1 data fee", () => {
  const recent = [
    ...Array.from({ length: 8 }, () => row(1_000_000, 110_000_000)),
    row(2_000_000, 140_000_000, "0xa9059cbb"),
    row(5_000_000, 150_000_000, "0xdb7fd408"),
  ];
  const g = gasTracker({ at: 1, block: 100n, baseFee: 0n, suggested: 1_000_000n, recent });
  // Ten prices: the 10th and 50th percentiles are the common price, the 90th the second highest.
  assert.deepEqual(g.tiers.map((t) => t.gasPrice), [1_000_000n, 1_000_000n, 2_000_000n]);
  // The L1 data fee is the median of the plain transfers', not of the token transfer or the mint.
  assert.equal(g.anatomy.l1, 110_000_000n);
  assert.equal(g.tiers[1]!.transferFee, TRANSFER_GAS * 1_000_000n + 110_000_000n);
  assert.equal(g.transfersPerBnb, 10n ** 18n / g.tiers[1]!.transferFee);
  // A node that asks for more than people paid sets the floor.
  const floor = gasTracker({ at: 1, block: 100n, baseFee: 0n, suggested: 3_000_000n, recent });
  assert.equal(floor.tiers[1]!.gasPrice, 3_000_000n);
  assert.ok(floor.tiers[2]!.gasPrice >= floor.tiers[1]!.gasPrice);
  // No transactions yet: the node's suggestion, and no L1 data fee.
  const empty = gasTracker({ at: 1, block: null, baseFee: null, suggested: 1_000_000n, recent: [] });
  assert.deepEqual(empty.tiers.map((t) => t.gasPrice), [1_000_000n, 1_000_000n, 1_000_000n]);
  assert.equal(empty.anatomy.l1, 0n);
});

test("gas: quantiles and Etherscan's gas oracle shape", () => {
  assert.equal(quantile([], 0.5), null);
  assert.equal(quantile([1n, 2n, 3n, 4n, 5n], 0.5), 3n);
  assert.equal(quantile([1n, 2n, 3n, 4n, 5n], 0.9), 5n);
  const g = gasTracker({ at: 1, block: 4_000_000n, baseFee: 0n, suggested: 1_000_000n, recent: [row(1_000_000, 1), row(1_500_000_000, 1)] });
  assert.deepEqual(gasOracle(g, 0.000466), {
    LastBlock: "4000000", SafeGasPrice: "0.001", ProposeGasPrice: "1.5", FastGasPrice: "1.5", suggestBaseFee: "0", gasUsedRatio: "0.000466",
  });
});

test("gas: fees in BNB to three significant digits", () => {
  assert.equal(feeBnb(0n), "0");
  assert.equal(feeBnb(131_440_083n), "0.000000000131");
  assert.equal(feeBnb(130_000_000_000n), "0.00000013");
  assert.equal(feeBnb(10n ** 18n), "1");
});

test("gas: dollars, to the cent from a cent and to two significant digits below", async () => {
  const { usd } = await import("../src/web/pages.ts");
  assert.equal(usd(21_109_440_083n, 561.29), "$0.000012");
  assert.equal(usd(1_050_000_000_000n, 561.29), "$0.00059");
  assert.equal(usd(10n ** 18n, 561.29), "$561.29");
  assert.equal(usd(0n, 561.29), "$0");
});
