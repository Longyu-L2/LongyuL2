/**
 * Stand-ins for the LONGYU API and for this server's op-geth and op-node, over real HTTP on
 * 127.0.0.1. The fake op-geth serves real mainnet account proofs (packages/node-proof's fixtures);
 * the fake API checks every signature, timestamp and proof the way docs/NODES.md says the API does.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { recoverAgentSigner, verifyAccountProof } from "@longyu/node-proof";
import type { Address, Hex } from "viem";

export type FixtureAccount = { label: string; address: Address; balance: Hex; nonce: Hex; codeHash: Hex; storageHash: Hex; accountProof: Hex[] };
export const fixture = JSON.parse(readFileSync(new URL("../../../packages/node-proof/test/fixtures/mainnet.json", import.meta.url), "utf8")) as {
  chainId: number;
  block: { number: number; hash: Hex; stateRoot: Hex };
  accounts: FixtureAccount[];
};
/** The addresses no account holds: what a challenge asks about. */
export const absentAddresses = fixture.accounts.filter((a) => BigInt(a.balance) === 0n && BigInt(a.nonce) === 0n && /^0x0{64}$/.test(a.codeHash)).map((a) => a.address);

/** A clock that only moves when told to, shared by the agent and the fakes. */
export function virtualClock(start = Date.UTC(2026, 10, 29, 12, 0, 0)) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    sleeps: [] as number[],
  };
}
export type Clock = ReturnType<typeof virtualClock>;

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolve(null);
      }
    });
  });
}

export type RpcOptions = {
  chainId?: number;
  /** How far the newest block is behind the clock, in seconds. */
  behindSeconds?: number;
  /** Change one byte of the proof's last node (op-geth with a damaged database). */
  tamper?: boolean;
  /** Methods that answer with an error. */
  failing?: Set<string>;
};

export async function fakeNode(clock: Clock, opts: RpcOptions = {}) {
  const calls: { method: string; params: unknown[] }[] = [];
  const block = fixture.block;
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const { id, method, params } = (await readJson(req)) as { id: number; method: string; params: unknown[] };
    calls.push({ method, params });
    const result = (value: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result: value }));
    const error = (message: string) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } }));
    if (opts.failing?.has(method)) return error("missing trie node");
    switch (method) {
      case "eth_chainId":
        return result(`0x${(opts.chainId ?? 668800).toString(16)}`);
      case "optimism_syncStatus":
        return result({ head_l1: { number: 135_000_000 }, current_l1: { number: 134_999_990 }, safe_l2: { number: block.number }, unsafe_l2: { number: block.number + 3 } });
      case "eth_blockNumber":
        return result(`0x${block.number.toString(16)}`);
      case "eth_getBlockByNumber": {
        if (params[0] !== `0x${block.number.toString(16)}`) return result(null);
        const timestamp = Math.floor(clock.now() / 1000) - (opts.behindSeconds ?? 3);
        return result({ number: params[0], hash: block.hash, stateRoot: block.stateRoot, timestamp: `0x${timestamp.toString(16)}` });
      }
      case "eth_getProof": {
        const a = fixture.accounts.find((x) => x.address.toLowerCase() === String(params[0]).toLowerCase());
        if (!a || params[2] !== `0x${block.number.toString(16)}`) return error("no proof here for that");
        const proof = [...a.accountProof];
        if (opts.tamper) {
          const last = proof[proof.length - 1]!;
          proof[proof.length - 1] = `${last.slice(0, -2)}${last.endsWith("00") ? "01" : "00"}` as Hex;
        }
        return result({ address: a.address, accountProof: proof, balance: a.balance, nonce: a.nonce, codeHash: a.codeHash, storageHash: a.storageHash, storageProof: [] });
      }
      default:
        return error(`the method ${method} does not exist`);
    }
  };
  const server = createServer((req, res) => void handle(req, res));
  const url = await listen(server);
  return { url, calls, close: () => close(server) };
}

/** What a request to the fake API is answered with: the default answer, an error, or no answer at all. */
export type Reply = "ok" | "drop" | { status: number; body?: unknown; headers?: Record<string, string> };

export type ApiState = {
  helloStatus: "pending" | "active" | "revoked";
  licence?: unknown;
  /** The API's clock minus the agent's, in ms. */
  skewMs: number;
  uptimeToday: number;
  /** Answers given before the default ones, per endpoint, in order. */
  queue: { hello: Reply[]; challenge: Reply[]; proof: Reply[] };
};

export type ApiRequest = { kind: string; body: Record<string, unknown>; signer: string | null; tsOk: boolean; proofOk: boolean | null; at: number };

export async function fakeApi(clock: Clock, initial: Partial<ApiState> = {}) {
  const state: ApiState = { helloStatus: "active", skewMs: 0, uptimeToday: 0.97, ...initial, queue: { hello: [], challenge: [], proof: [], ...initial.queue } };
  const requests: ApiRequest[] = [];
  const challenges: { nonce: string; address: Address; expiresAt: number }[] = [];
  const apiNow = () => clock.now() + state.skewMs;

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const kind = (req.url ?? "").replace(/^\/v1\/node-agent\//, "");
    const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
    let signer: string | null = null;
    try {
      signer = await recoverAgentSigner(kind, body);
    } catch {
      signer = null;
    }
    const tsOk = typeof body.ts === "number" && Number.isInteger(body.ts) && Math.abs(body.ts - apiNow() / 1000) <= 60;
    const record: ApiRequest = { kind, body, signer, tsOk, proofOk: null, at: clock.now() };
    requests.push(record);

    const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", date: new Date(apiNow()).toUTCString(), ...headers }).end(JSON.stringify(payload));
    };
    const queued = state.queue[kind as keyof ApiState["queue"]]?.shift();
    if (queued === "drop") return res.socket?.destroy();
    if (queued && queued !== "ok") return send(queued.status, queued.body ?? {}, queued.headers);

    // The codes the API gives (apps/api/src/modules/nodes.ts).
    if (signer === null || signer.toLowerCase() !== String(body.node).toLowerCase()) return send(401, { error: "node_signature_invalid" });
    if (!tsOk) return send(401, { error: "node_ts_invalid" });
    if (kind === "hello") return send(200, { status: state.helloStatus, ...(state.licence === undefined ? {} : { licence: state.licence }) });
    if (kind === "challenge") {
      if (state.helloStatus !== "active") return send(403, { error: "node_not_active" });
      const c = { slot: Math.floor(apiNow() / 300_000), nonce: `n-${challenges.length + 1}`, address: absentAddresses[challenges.length % absentAddresses.length]!, expiresAt: Math.floor(apiNow() / 1000) + 60 };
      challenges.push(c);
      return send(200, c);
    }
    if (kind === "proof") {
      const open = challenges[challenges.length - 1];
      if (!open || body.nonce !== open.nonce) return send(200, { ok: false, reason: "wrong_nonce", uptimeToday: 0 });
      if (apiNow() / 1000 > open.expiresAt) return send(200, { ok: false, reason: "expired", uptimeToday: 0 });
      if (body.blockHash !== fixture.block.hash || body.blockNumber !== fixture.block.number) return send(200, { ok: false, reason: "not_canonical", uptimeToday: 0 });
      try {
        verifyAccountProof(fixture.block.stateRoot, open.address, body.accountProof as Hex[]);
        record.proofOk = true;
      } catch {
        record.proofOk = false;
        return send(200, { ok: false, reason: "bad_proof", uptimeToday: 0 });
      }
      return send(200, { ok: true, uptimeToday: state.uptimeToday });
    }
    return send(404, { error: "not_found" });
  };
  const server = createServer((req, res) => void handle(req, res));
  const url = await listen(server);
  return { url, state, requests, challenges, close: () => close(server) };
}

function close(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((r) => server.close(() => r()));
}
