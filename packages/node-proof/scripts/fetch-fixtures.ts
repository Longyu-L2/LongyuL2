/**
 * Writes test/fixtures/mainnet.json: real account proofs from LONGYU mainnet, all at one block, with
 * that block's state root. Read-only: one block header and one eth_getProof per address.
 *
 *   npm run fixtures -w @longyu/node-proof [-- <LONGYU RPC URL>]
 *
 * The public RPC serves eth_getProof only for the message passer, so for the other accounts give the
 * address of a node of your own (its op-geth, port 8545).
 */
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getAddress, type Hex } from "viem";

const rpcUrl = process.argv[2] ?? "https://rpc.longyu.network";
const out = fileURLToPath(new URL("../test/fixtures/mainnet.json", import.meta.url));

const accounts: { label: string; address: string }[] = [
  { label: "an account with a balance and no code (the mainnet deployer)", address: "0x6beafe04B6b1A937d9e7723118BE5eF6A3049121" },
  { label: "the L2ToL1MessagePasser predeploy", address: "0x4200000000000000000000000000000000000016" },
  { label: "the LONG token", address: "0xc6D2B2483EC93C15109FCe43d21Ac05919031655" },
  ...Array.from({ length: 4 }, (_, i) => ({ label: `a random address nobody holds (${i + 1})`, address: getAddress(`0x${randomBytes(20).toString("hex")}`) })),
];

type Proof = { address: string; accountProof: Hex[]; balance: Hex; nonce: Hex; codeHash: Hex; storageHash: Hex };

async function batch(calls: { method: string; params: unknown[] }[]): Promise<unknown[]> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(calls.map((c, id) => ({ jsonrpc: "2.0", id, ...c }))),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`${rpcUrl} answered HTTP ${res.status}`);
  const answers = (await res.json()) as { id: number; result?: unknown; error?: { message: string } }[];
  return calls.map((c, i) => {
    const a = answers.find((x) => x.id === i);
    if (!a || a.error || a.result === undefined) throw new Error(`${c.method}: ${a?.error?.message ?? "no answer"}`);
    return a.result;
  });
}

const [chainId, block] = (await batch([
  { method: "eth_chainId", params: [] },
  { method: "eth_getBlockByNumber", params: ["latest", false] },
])) as [Hex, { number: Hex; hash: Hex; stateRoot: Hex }];
if (BigInt(chainId) !== 668_800n) throw new Error(`${rpcUrl} serves chain ${BigInt(chainId)}, not LONGYU mainnet (668800)`);

// The same block number for every proof, asked at once: a node keeps proofs only for recent blocks.
const proofs = (await batch(accounts.map((a) => ({ method: "eth_getProof", params: [a.address, [], block.number] })))) as Proof[];

const fixture = {
  source: "LONGYU mainnet, eth_getBlockByNumber and eth_getProof",
  chainId: 668_800,
  block: { number: Number(BigInt(block.number)), hash: block.hash, stateRoot: block.stateRoot },
  accounts: accounts.map((a, i) => {
    const p = proofs[i]!;
    return { label: a.label, address: a.address, balance: p.balance, nonce: p.nonce, codeHash: p.codeHash, storageHash: p.storageHash, accountProof: p.accountProof };
  }),
};
writeFileSync(out, `${JSON.stringify(fixture, null, 2)}\n`);
console.log(`wrote ${out}: block ${fixture.block.number}, ${fixture.accounts.length} accounts`);
