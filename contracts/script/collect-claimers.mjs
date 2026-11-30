// Every address that has claimed from a mining distributor, as JSON { "accounts": [...] }: the list the replacement's
// carry-over needs (ReplaceDistributorMainnet.s.sol, MODE=finish). Read from the chain's Claimed events,
// 50,000 blocks a request (the public RPC's limit).
//
//   node script/collect-claimers.mjs <distributor> <out-file> [rpc]
import { writeFileSync } from "node:fs";

const [distributor, out, rpc = "https://rpc.longyu.network"] = process.argv.slice(2);
if (!/^0x[0-9a-fA-F]{40}$/.test(distributor ?? "") || !out) {
  console.error("usage: node script/collect-claimers.mjs <distributor> <out-file> [rpc]");
  process.exit(1);
}
// keccak256("Claimed(address,uint256,uint256,uint64)"), as `cast keccak` gives it.
const CLAIMED = "0x3469dd5cb9d967e391fbd9b9a2aa9b98bd93572408f5f112a926ea72b1090256";
const STEP = 50_000;

let id = 0;
async function call(method, params) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
      const body = await res.json();
      if (body.error) throw new Error(`${method}: ${body.error.message}`);
      return body.result;
    } catch (e) {
      if (attempt >= 5) throw e;
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}
const hex = (n) => `0x${n.toString(16)}`;

const latest = Number(await call("eth_blockNumber", []));
// From the chain's first block: logs need no old state, which a full node does not keep.
const lo = 0;
const claimers = new Set();
let events = 0;
for (let from = lo; from <= latest; from += STEP) {
  const to = Math.min(from + STEP - 1, latest);
  const logs = await call("eth_getLogs", [{ address: distributor, topics: [CLAIMED], fromBlock: hex(from), toBlock: hex(to) }]);
  for (const log of logs) claimers.add(`0x${log.topics[1].slice(26)}`.toLowerCase());
  events += logs.length;
}
writeFileSync(out, JSON.stringify({ accounts: [...claimers].sort() }, null, 1) + "\n");
console.log(`${claimers.size} claimers from ${events} claims, blocks ${lo} to ${latest}, written to ${out}`);
