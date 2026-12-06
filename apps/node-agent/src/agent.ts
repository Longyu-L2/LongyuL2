/**
 * What the agent does (docs/NODES.md, "Agent"): at start and every hour it says hello, which lists
 * this server in the owner's LONGYU app until the owner approves it there. Every slot (five minutes)
 * it checks that its own node is in sync, asks the API for a challenge (a random address), answers it
 * with eth_getProof from its own op-geth at its newest block, checks that proof itself against that
 * block's state root, and sends it. Every step is logged in plain words and shown on the status page.
 *
 * Nothing here ends the process: a node that is still starting, an API that does not answer or a
 * refused request is logged and tried again later.
 */
import { ProofError, verifyAccountProof } from "@longyu/node-proof";
import type { Address } from "viem";
import { ApiError, withRetry, type Api, type Challenge, type HelloAnswer } from "./api.ts";
import { count, span, type Level, type Logger } from "./log.ts";
import { RpcError, type Block, type LocalNode, type SyncStatus } from "./rpc.ts";

/** A server whose newest block is further behind the clock than this is still syncing: no challenge is asked. */
export const IN_SYNC_SECONDS = 20 * 60;
/** Further behind than this, the snapshot is the faster way (chain/node/resync.sh, which update.sh runs by itself: resync.ts). */
export const RESYNC_AFTER_SECONDS = 6 * 3600;
export const HELLO_EVERY_MS = 60 * 60 * 1000;
/** While syncing, hello every slot so the server earns uptime while catching up. */
export const HELLO_WHILE_SYNCING_MS = 4 * 60 * 1000;
/** A clock this far off the API's is worth a warning (the API allows 60 seconds; the agent makes up the rest). */
const CLOCK_WARN_SECONDS = 30;

export type Approval = "unknown" | "pending" | "active" | "revoked";
export type SlotOutcome = "accepted" | "rejected" | "syncing" | "node_down" | "wrong_chain" | "refused" | "api_down" | "self_check_failed";

export type Status = {
  serverAddress: Address;
  ownerWallet: Address;
  version: string;
  startedAt: number;
  /** What the LONGYU app says of this server: waiting for approval, running the owner's Node, or removed. */
  approval: Approval;
  node: string | null;
  /** How many Nodes this server runs, as the API counts them (community operators host others' Nodes), or null. */
  hosted: number | null;
  sync: {
    state: "starting" | "unreachable" | "syncing" | "synced";
    block: number | null;
    behindSeconds: number | null;
    l1Head: number | null;
    safeL2: number | null;
    unsafeL2: number | null;
    checkedAt: number | null;
  };
  lastProof: { at: number; accepted: boolean; block: number; reason: string | null } | null;
  uptimeToday: number | null;
  nextSlotAt: number | null;
  /** The latest log line. */
  message: string;
  /** What needs the operator's attention, or null. */
  problem: string | null;
};

export type AgentOptions = {
  address: Address;
  owner: Address;
  version: string;
  chainId: number;
  slotSeconds: number;
  apiUrl: string;
  urls: { geth: string; opNode: string };
  api: Api;
  node: LocalNode;
  log: Logger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
};

const percent = (u: number) => `${Math.floor(u * 100)}%`;
const nodes = (n: number) => `${n.toLocaleString("en-US")} Node${n === 1 ? "" : "s"}`;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** The Node an approved server runs, as the API names it: "LONGYU Node #12" when its number is given. */
function nodeName(licence: unknown): string | null {
  const id =
    typeof licence === "number" || typeof licence === "string" ? licence
    : typeof licence === "object" && licence !== null ? ((licence as { tokenId?: unknown; id?: unknown }).tokenId ?? (licence as { id?: unknown }).id)
    : undefined;
  if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) return `LONGYU Node #${id}`;
  if (typeof id === "string" && /^[0-9]{1,10}$/.test(id)) return `LONGYU Node #${id}`;
  return null;
}

export class Agent {
  readonly status: Status;
  private readonly o: AgentOptions;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly slotMs: number;
  /** When in each slot this server acts: spread over the first half, so thousands of nodes do not all ask at once. */
  private readonly offsetMs: number;
  private chainChecked = false;
  private helloSoon = false;
  private clockWarnedAt = -Infinity;

  constructor(o: AgentOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = o.random ?? Math.random;
    this.slotMs = o.slotSeconds * 1000;
    this.offsetMs = Math.round(5000 + this.random() * (this.slotMs / 2 - 5000));
    this.status = {
      serverAddress: o.address,
      ownerWallet: o.owner,
      version: o.version,
      startedAt: Math.floor(this.now() / 1000),
      approval: "unknown",
      node: null,
      hosted: null,
      sync: { state: "starting", block: null, behindSeconds: null, l1Head: null, safeL2: null, unsafeL2: null, checkedAt: null },
      lastProof: null,
      uptimeToday: null,
      nextSlotAt: null,
      message: "Starting.",
      problem: null,
    };
  }

  private say(level: Level, text: string, problem: string | null = level === "info" ? null : text): void {
    this.o.log[level](text);
    this.status.message = text;
    this.status.problem = problem;
  }

  /** The API's clock against this server's: a warning at most once an hour when they are far apart. */
  clock(offsetSeconds: number): void {
    if (Math.abs(offsetSeconds) < CLOCK_WARN_SECONDS || this.now() - this.clockWarnedAt < HELLO_EVERY_MS) return;
    this.clockWarnedAt = this.now();
    this.o.log.warn(
      `This server's clock is ${Math.abs(offsetSeconds)} seconds ${offsetSeconds > 0 ? "behind" : "ahead of"} the LONGYU API's. ` +
        "The node software allows for it, but turn on time sync to be safe (on Ubuntu: sudo timedatectl set-ntp true).",
    );
  }

  private retry<T>(what: string, fn: () => Promise<T>, deadline: number): Promise<T> {
    return withRetry(fn, {
      now: this.now,
      sleep: this.sleep,
      random: this.random,
      deadline,
      onRetry: (e, waitMs) => this.o.log.warn(`The LONGYU API did not answer the ${what} (${e.message}). Trying again in ${span(waitMs / 1000)}.`),
    });
  }

  /** A refusal from the API, in words, with what to do. */
  private refusal(e: ApiError, step: "hello" | "challenge"): { level: Level; text: string } {
    const owner = this.o.owner;
    const waiting = `Waiting for approval: approve this server (${this.o.address}) in the LONGYU app to run your Node. Open the Node screen with wallet ${short(owner)}.`;
    switch (e.code) {
      case "nodes_off":
        return { level: "info", text: "LONGYU Nodes are not switched on yet. The node software keeps checking; nothing to do for now." };
      case "licence_needed":
        return {
          level: "warn",
          text: `Wallet ${owner} holds no LONGYU Node yet. Get one on the Node screen of the LONGYU app, or turn on hosting there to run other people's Nodes; then approve this server.`,
        };
      case "owner_unknown":
        return {
          level: "error",
          text: `No LONGYU account uses wallet ${owner}. Set OWNER_WALLET in chain/node/.env to the wallet you sign in to the LONGYU app with, then run: docker compose up -d`,
        };
      case "too_many_nodes":
        return { level: "error", text: `Wallet ${owner} has too many servers already. Remove the ones you no longer use on the Node screen of the LONGYU app; this server says hello again within the hour.` };
      case "not_your_node":
        return { level: "warn", text: `This server is approved for another wallet than ${owner}. Check OWNER_WALLET in chain/node/.env, or approve this server again with the right wallet.` };
      case "node_not_found":
        this.helloSoon = true;
        return { level: "warn", text: "The LONGYU API does not know this server yet. It says hello again now." };
      case "node_not_active":
        // Approved or removed in the app since the last hello: ask again what the app says.
        this.helloSoon = true;
        if (this.status.approval === "revoked") return { level: "warn", text: "This server no longer runs a Node: it was removed in the LONGYU app. Approve it again there to bring it back." };
        if (this.status.approval === "active") this.status.approval = "unknown";
        return { level: "info", text: waiting };
      case "slot_used":
        return { level: "info", text: "This slot's challenge is already used (the server was restarted, or its proof was answered). The next slot tries again." };
      case "node_signature_invalid":
      case "invalid_request":
        return { level: "error", text: `The LONGYU API did not accept this server's ${step} (${e.code}). Update the node software (see "Update" in chain/node/README.md).` };
      case "node_ts_invalid":
        return { level: "error", text: "The LONGYU API says this server's clock is wrong. Turn on time sync (on Ubuntu: sudo timedatectl set-ntp true)." };
    }
    if (step === "challenge" && this.status.approval !== "active" && e.status >= 400 && e.status < 500) return { level: "info", text: waiting };
    return { level: "warn", text: `The LONGYU API refused the ${step}: ${e.message}. The node software tries again later.` };
  }

  private unreachable(e: unknown, step: string): void {
    if (e instanceof ApiError && !e.transient) {
      const r = this.refusal(e, step === "hello" ? "hello" : "challenge");
      this.say(r.level, r.text, r.level === "info" && this.status.approval !== "pending" ? null : r.text);
      return;
    }
    const detail = e instanceof Error ? e.message : String(e);
    if (e instanceof ApiError && e.status > 0) {
      this.say("warn", `The LONGYU API could not take the ${step} just now (${detail}). The node software tries again later; nothing to do.`);
    } else {
      this.say("warn", `Cannot reach the LONGYU API at ${this.o.apiUrl} for the ${step} (${detail}). Check this server's internet connection if this keeps happening; the node software tries again later.`);
    }
  }

  private syncReport(): { l1Head: number; safeL2: number; unsafeL2: number } | undefined {
    const s = this.status.sync;
    return s.l1Head !== null && s.safeL2 !== null && s.unsafeL2 !== null ? { l1Head: s.l1Head, safeL2: s.safeL2, unsafeL2: s.unsafeL2 } : undefined;
  }

  /** hello: lists this server in the owner's app (until approved) and tells what the app says of it. */
  async hello(): Promise<boolean> {
    let answer: HelloAnswer;
    const sync = this.syncReport();
    try {
      answer = await this.retry("hello", () => this.o.api.hello(sync), this.now() + 60_000);
    } catch (e) {
      this.unreachable(e, "hello");
      return false;
    }
    this.helloSoon = false;
    const before = this.status.approval;
    this.status.approval = answer.status;
    this.status.node = answer.status === "active" ? nodeName(answer.licence) : null;
    const hostedBefore = this.status.hosted;
    this.status.hosted = answer.status === "active" ? (answer.hosted ?? null) : null;
    if (answer.status === "pending") {
      this.say("info", `Approve this server in the LONGYU app to run your Node: open the Node screen with wallet ${this.o.owner} and approve server ${this.o.address}.`, "Waiting for approval in the LONGYU app.");
    } else if (answer.status === "active") {
      if (before !== "active") this.say("info", `Approved: this server runs ${this.status.node ?? "your LONGYU Node"}.`);
      if (this.status.hosted !== null && this.status.hosted !== hostedBefore) this.say("info", `Running ${nodes(this.status.hosted)} on this server.`);
    } else {
      this.say("warn", "This server no longer runs a Node: it was removed in the LONGYU app. Approve it again there to bring it back.");
    }
    return true;
  }

  private async newest(): Promise<Block> {
    return this.o.node.block(await this.o.node.blockNumber());
  }

  private nodeProblem(e: unknown): void {
    if (e instanceof RpcError) {
      const url = e.program === "op-geth" ? this.o.urls.geth : this.o.urls.opNode;
      this.status.sync.state = "unreachable";
      if (e.unreachable) {
        this.say("warn", `Cannot reach ${e.program} at ${url}. If the node was just started, give it a minute; otherwise look at its log: docker compose logs --tail 50 ${e.program}`);
      } else {
        this.say("warn", `${e.message}. If this keeps happening, look at its log: docker compose logs --tail 50 ${e.program}`);
      }
      return;
    }
    this.say("error", `Unexpected problem while reading this server's node: ${e instanceof Error ? e.message : String(e)}. The node software tries again next slot.`);
  }

  /** One slot: sync, challenge, proof. */
  async slot(): Promise<SlotOutcome> {
    const slotEnd = (Math.floor(this.now() / this.slotMs) + 1) * this.slotMs;
    let sync: SyncStatus;
    let head: Block;
    try {
      if (!this.chainChecked) {
        const id = await this.o.node.chainId();
        if (id !== this.o.chainId) {
          this.say("error", `op-geth runs chain ${id}, not LONGYU (${this.o.chainId}). Check that it was built with the LONGYU mainnet files, then rebuild: docker compose up -d --build`);
          return "wrong_chain";
        }
        this.chainChecked = true;
      }
      sync = await this.o.node.syncStatus();
      head = await this.newest();
    } catch (e) {
      this.nodeProblem(e);
      return "node_down";
    }
    const behind = Math.max(0, Math.floor(this.now() / 1000) - head.timestamp);
    this.status.sync = { state: behind > IN_SYNC_SECONDS ? "syncing" : "synced", block: head.number, behindSeconds: behind, ...sync, checkedAt: Math.floor(this.now() / 1000) };
    if (behind > IN_SYNC_SECONDS) {
      // Catching up from BSC is barely faster than BSC itself: hours behind are better met with a snapshot.
      const advice = behind > RESYNC_AFTER_SECONDS
        ? " That is far behind: at its next update (every 6 hours) this server starts again from the latest snapshot by itself, if that snapshot is ahead of it. To do it now:  sh chain/node/resync.sh  (Windows: resync.ps1), it takes minutes."
        : " A new server takes a while to catch up; proofs start once it has.";
      this.say("info", `Syncing: at LONGYU block ${count(head.number)}, ${span(behind)} behind.${advice}`, null);
      return "syncing";
    }
    this.say("info", `Synced to LONGYU block ${count(head.number)}.`);

    let challenge: Challenge;
    try {
      challenge = await this.retry("challenge request", () => this.o.api.challenge(), slotEnd - 30_000);
    } catch (e) {
      this.unreachable(e, "challenge");
      return e instanceof ApiError && !e.transient ? "refused" : "api_down";
    }
    if (this.status.approval !== "active") {
      // A challenge is only given to an approved server: the app has approved it since the last hello.
      this.status.approval = "active";
      this.helloSoon = true;
    }

    // The proof, from the newest block, checked here before it is sent. A second try covers a block
    // that changed between the two reads.
    let block: Block | null = null;
    let accountProof: `0x${string}`[] = [];
    for (let attempt = 1; attempt <= 2 && block === null; attempt++) {
      try {
        const b = await this.newest();
        const p = await this.o.node.proof(challenge.address, b.number);
        const account = verifyAccountProof(b.stateRoot, challenge.address, p.accountProof);
        if (account.exists && (account.balance !== BigInt(p.balance) || account.nonce !== BigInt(p.nonce))) {
          throw new ProofError("the proof and the account values op-geth gave with it disagree");
        }
        block = b;
        accountProof = p.accountProof;
      } catch (e) {
        if (attempt < 2) continue;
        if (e instanceof ProofError) {
          this.say("error", `This server's own proof did not check out (${e.message}). Its op-geth database may be damaged; if this keeps happening, see "Troubleshooting" in chain/node/README.md.`);
          return "self_check_failed";
        }
        this.nodeProblem(e);
        return "node_down";
      }
    }
    if (block === null) return "node_down";

    const body = { nonce: challenge.nonce, blockNumber: block.number, blockHash: block.hash, accountProof, sync };
    // The challenge is good until expiresAt on the API's clock.
    const deadline = challenge.expiresAt * 1000 - this.o.api.clockOffsetSeconds() * 1000 - 1000;
    let answer;
    try {
      answer = await this.retry("proof", () => this.o.api.proof(body), deadline);
    } catch (e) {
      if (e instanceof ApiError && !e.transient) this.say("warn", `The LONGYU API refused the proof: ${e.message}. The next slot tries again.`);
      else this.unreachable(e, "proof");
      return e instanceof ApiError && !e.transient ? "refused" : "api_down";
    }
    const at = Math.floor(this.now() / 1000);
    if (answer.uptimeToday !== undefined) this.status.uptimeToday = answer.uptimeToday;
    if (answer.hosted !== undefined) this.status.hosted = answer.hosted;
    this.status.lastProof = { at, accepted: answer.ok, block: block.number, reason: answer.ok ? null : (answer.reason ?? null) };
    if (answer.ok) {
      const running = answer.hosted === undefined ? "" : ` (running ${nodes(answer.hosted)})`;
      this.say("info", answer.uptimeToday === undefined ? `Proof accepted${running}.` : `Proof accepted — uptime today ${percent(answer.uptimeToday)}${running}`);
      return "accepted";
    }
    this.say("warn", `Proof not accepted: ${this.reason(answer.reason, block.number)}`);
    return "rejected";
  }

  /** Why the API did not accept a proof, in words. */
  private reason(reason: string | undefined, block: number): string {
    switch (reason) {
      case "expired":
        return "it arrived after its challenge expired (each one is good for 60 seconds). The next slot tries again; if it keeps happening, the server or its connection is too slow.";
      case "too_old":
        return `block ${count(block)} is more than 10 minutes behind the chain. The server is still catching up.`;
      case "not_canonical":
      case "unknown_block":
        return `block ${count(block)} is not the LONGYU chain's. Check the node's log: docker compose logs --tail 50 op-node`;
      case "bad_proof":
        return "it did not check out against the chain's state. If this keeps happening, see \"Troubleshooting\" in chain/node/README.md.";
      case "wrong_nonce":
        return "it did not answer this slot's challenge. The next slot tries again.";
      case undefined:
        return "the LONGYU API gave no reason. The next slot tries again.";
      default:
        return `${reason.replace(/[^\w .,:-]/g, "").slice(0, 80)}. The next slot tries again.`;
    }
  }

  /** When this server's turn in a slot comes, for the first slot after `lastSlot` (now, when that is overdue). */
  private nextSlotAt(lastSlot: number): number {
    const t = this.now();
    const current = Math.floor(t / this.slotMs);
    if (current === lastSlot) return (current + 1) * this.slotMs + this.offsetMs;
    return Math.max(t, current * this.slotMs + this.offsetMs);
  }

  /** Runs until `stop` says so (in production: never). */
  async run(stop: () => boolean = () => false): Promise<void> {
    let nextHello = this.now();
    let lastSlot = -1;
    let helloFailures = 0;
    while (!stop()) {
      try {
        if (this.now() >= nextHello || this.helloSoon) {
          const ok = await this.hello();
          helloFailures = ok ? 0 : helloFailures + 1;
          // After a failure: again in 1, 2 minutes, capped well below the 15-minute online window.
          nextHello = this.now() + (ok ? HELLO_EVERY_MS : Math.min(2 * 60_000, 60_000 * 2 ** (helloFailures - 1)));
          this.helloSoon = false;
        }
        // The first slot runs at once, so a new start shows its state straight away; then one per slot.
        const t = this.now();
        if (lastSlot === -1 || t >= this.nextSlotAt(lastSlot)) {
          lastSlot = Math.floor(t / this.slotMs);
          const outcome = await this.slot();
          // Any outcome that did not touch the API: keep sending hellos so last_seen stays fresh.
          if (outcome !== "accepted" && outcome !== "rejected" && outcome !== "refused" && nextHello > this.now() + HELLO_WHILE_SYNCING_MS) {
            nextHello = this.now() + HELLO_WHILE_SYNCING_MS;
          }
        }
      } catch (e) {
        this.say("error", `Unexpected problem: ${e instanceof Error ? e.message : String(e)}. The node software keeps running and tries again.`);
      }
      const nextSlot = this.nextSlotAt(lastSlot);
      this.status.nextSlotAt = Math.floor(nextSlot / 1000);
      const next = Math.min(nextHello, nextSlot);
      if (stop()) break;
      await this.sleep(Math.max(1000, next - this.now()));
    }
  }
}
