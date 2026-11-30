/**
 * The LONGYU API's agent endpoints (docs/NODES.md, "Agent protocol"). Every request body carries
 * `node`, `ts` and `sig`: an EIP-191 signature by the node key of agentMessageHash(kind, body), the
 * bytes @longyu/node-proof defines for the API and the agent alike.
 */
import { agentMessageHash } from "@longyu/node-proof";
import { z } from "zod";
import type { Address, Hex, LocalAccount } from "viem";

/** `hosted`, when given: how many Nodes this server runs (docs/NODES.md, "Community operators"). */
export type HelloAnswer = { status: "pending" | "active" | "revoked"; licence?: unknown; hosted?: number };
export type Challenge = { slot: number; nonce: string; address: Address; expiresAt: number };
export type ProofAnswer = { ok: boolean; reason?: string; uptimeToday?: number; hosted?: number };
export type ProofBody = {
  nonce: string;
  blockNumber: number;
  blockHash: Hex;
  accountProof: Hex[];
  sync: { l1Head: number; safeL2: number; unsafeL2: number };
};

export type SyncReport = { l1Head: number; safeL2: number; unsafeL2: number };

export type Api = {
  hello(sync?: SyncReport): Promise<HelloAnswer>;
  challenge(): Promise<Challenge>;
  proof(body: ProofBody): Promise<ProofAnswer>;
  /** The API's clock minus this server's, in seconds, as last measured (0 until then). */
  clockOffsetSeconds(): number;
};

export class ApiError extends Error {
  override name = "ApiError";
  constructor(
    /** The HTTP status, or 0 when no answer came. */
    readonly status: number,
    /** The API's `error` code, when it gave one. */
    readonly code: string | null,
    message: string,
    /** Worth trying again soon: no answer, a timeout, a server error or a rate limit. */
    readonly transient: boolean,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
  }
}

// Fields the agent does not know yet are ignored, so the API can add to its answers.
const hosted = z.number().int().min(0).max(100_000).optional();
const HelloSchema = z.object({ status: z.enum(["pending", "active", "revoked"]), licence: z.unknown().optional(), hosted });
const ChallengeSchema = z.object({
  slot: z.number().int(),
  nonce: z.string().min(1).max(256),
  address: z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((v) => v as Address),
  expiresAt: z.number().int().positive(),
});
const ProofAnswerSchema = z.object({
  ok: z.boolean(),
  reason: z.string().max(200).optional(),
  uptimeToday: z.number().min(0).max(1).optional(),
  hosted,
});

/** Refusals sent with a rate-limit status that waiting does not change. */
const PERMANENT = new Set(["too_many_nodes"]);

/** Below this the clock difference is the Date header's rounding and the trip itself, not a wrong clock. */
const CLOCK_SLACK_MS = 10_000;

export type ApiOptions = {
  baseUrl: string;
  account: LocalAccount;
  owner: Address;
  version: string;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** Told the clock difference after every answer, so the agent can warn about a wrong clock. */
  onClock?: (offsetSeconds: number) => void;
};

export function apiClient(opts: ApiOptions): Api {
  const fetchFn = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  // `ts` must be within 60 s of the API's clock: a server whose own clock is off still gets it right.
  let offsetMs = 0;

  async function send<T>(kind: "hello" | "challenge" | "proof", fields: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> {
    const body = { node: opts.account.address, ...fields, ts: Math.floor((now() + offsetMs) / 1000) };
    const sig = await opts.account.signMessage({ message: { raw: agentMessageHash(kind, body) } });
    const url = `${opts.baseUrl}/v1/node-agent/${kind}`;
    let res: Response;
    try {
      res = await fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": `longyu-node-agent/${opts.version}` },
        body: JSON.stringify({ ...body, sig }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      throw new ApiError(0, null, timedOut ? `no answer within ${timeoutMs / 1000} seconds` : "no connection", true);
    }

    const before = offsetMs;
    const date = Date.parse(res.headers.get("date") ?? "");
    if (Number.isFinite(date)) {
      const measured = date - now();
      offsetMs = Math.abs(measured) > CLOCK_SLACK_MS ? measured : 0;
      opts.onClock?.(Math.round(measured / 1000));
    }
    // A refusal that came with news of a clock this far off is likely about `ts`: worth one more try.
    const clockMoved = Math.abs(offsetMs - before) > CLOCK_SLACK_MS;

    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      // An error page from a proxy in front of the API, or an empty answer.
    }
    if (!res.ok) {
      const code = typeof json === "object" && json !== null && typeof (json as { error?: unknown }).error === "string" ? ((json as { error: string }).error.slice(0, 64)) : null;
      const transient = !PERMANENT.has(code ?? "") && (res.status >= 500 || res.status === 429 || res.status === 408 || (clockMoved && res.status < 500));
      const after = Number(res.headers.get("retry-after"));
      const retryAfterMs = Number.isFinite(after) && after > 0 ? Math.min(after, 600) * 1000 : null;
      throw new ApiError(res.status, code, `HTTP ${res.status}${code ? ` (${code})` : ""}`, transient, retryAfterMs);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new ApiError(res.status, null, "an answer this version of the node software does not understand", false);
    return parsed.data;
  }

  return {
    hello: (sync?) => send("hello", { owner: opts.owner, version: opts.version, ...(sync ? { sync } : {}) }, HelloSchema),
    challenge: () => send("challenge", {}, ChallengeSchema),
    proof: (p) => send("proof", { ...p }, ProofAnswerSchema),
    clockOffsetSeconds: () => Math.round(offsetMs / 1000),
  };
}

export type RetryOptions = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  /** No retry starts after this time (ms). */
  deadline: number;
  firstWaitMs?: number;
  maxWaitMs?: number;
  /** Told before each wait, for the log. */
  onRetry?: (error: ApiError, waitMs: number, attempt: number) => void;
};

/**
 * Runs `fn` again after a transient failure (no answer, a server error, a rate limit), waiting
 * 2, 4, 8 ... seconds (up to a minute, with some randomness so many nodes do not retry together),
 * or as long as the API asks. Refusals and anything else are thrown at once.
 */
export async function withRetry<T>(fn: () => Promise<T>, o: RetryOptions): Promise<T> {
  const first = o.firstWaitMs ?? 2000;
  const max = o.maxWaitMs ?? 60_000;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof ApiError) || !e.transient) throw e;
      const backoff = Math.min(max, first * 2 ** (attempt - 1)) * (0.75 + o.random() * 0.5);
      const wait = Math.round(Math.max(e.retryAfterMs ?? 0, backoff));
      if (o.now() + wait > o.deadline) throw e;
      o.onRetry?.(e, wait, attempt);
      await o.sleep(wait);
    }
  }
}
