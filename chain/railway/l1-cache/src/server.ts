/**
 * LONGYU L1 cache: a read-ahead JSON-RPC proxy between a LONGYU node's op-node and public BSC endpoints.
 *
 * op-node walks BSC one block at a time and waits for each answer (the header by number, then the whole
 * block by hash). Against a public endpoint that is about 300 ms a block, hardly faster than BSC makes
 * them, so a node that is hours behind stays hours behind. This proxy fetches the blocks ahead of the
 * one op-node is reading, several at once and over several endpoints, and answers from memory.
 *
 * Only blocks at least CONFIRM_DEPTH below BSC's head are kept: those no longer change. Everything else
 * (the head polls, receipts, blob sidecars) is passed on, spread over the endpoints, with a request
 * limit for each and a pause for any that refuses.
 *
 * It has no dependencies and listens on the private network only: never give it a public address.
 */
import http from "node:http";

const env = process.env;
const int = (v: string | undefined, d: number, min: number, max: number): number => {
  if (v === undefined || v === "") return d;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`setting ${v} must be a whole number from ${min} to ${max}`);
  return n;
};

/**
 * BNB Chain's public endpoints count one allowance for an address, whichever of them it asks: 10,000
 * requests in five minutes (33 a second), and five minutes of refusals once it is passed.
 */
const BNB_PUBLIC = [
  "https://bsc-dataseed1.bnbchain.org",
  "https://bsc-dataseed2.bnbchain.org",
  "https://bsc-dataseed3.bnbchain.org",
  "https://bsc-dataseed4.bnbchain.org",
  "https://bsc-dataseed1.defibit.io",
  "https://bsc-dataseed1.ninicoin.io",
];
const OTHER_PUBLIC = [{ url: "https://bsc-rpc.publicnode.com", rate: 8 }];

export type Options = {
  /** BSC endpoints, each with the requests a second it may be sent. */
  upstreams: { url: string; rate: number }[];
  /** BSC blocks fetched ahead of the one op-node reads. */
  ahead: number;
  /** Read-ahead fetches running at once. */
  parallel: number;
  /** Blocks this far below the head are final enough to keep. */
  depth: number;
  cacheBytes: number;
  timeoutMs: number;
  fetchFn?: typeof fetch;
  log?: (line: string) => void;
};

export function optionsFromEnv(): Options {
  // Blank, or the one endpoint older settings files name, means the public endpoints above, with
  // PUBLIC_RATE_LIMIT (24) requests a second shared between BNB Chain's. UPSTREAM_RATE_LIMIT is for
  // endpoints of the server owner's own, each.
  const given = (env.L1_UPSTREAMS ?? "").split(/[\s,]+/).filter(Boolean);
  for (const u of given) if (!/^https?:\/\//.test(u)) throw new Error("L1_UPSTREAMS must be BSC RPC URLs separated by commas");
  const own = given.length > 0 && !(given.length === 1 && given[0]!.replace(/\/+$/, "") === "https://bsc-dataseed.bnbchain.org");
  const ownRate = int(env.UPSTREAM_RATE_LIMIT, 20, 1, 10000);
  const publicRate = int(env.PUBLIC_RATE_LIMIT, 24, 6, 33) / BNB_PUBLIC.length;
  return {
    upstreams: own ? given.map((url) => ({ url, rate: ownRate })) : [...BNB_PUBLIC.map((url) => ({ url, rate: publicRate })), ...OTHER_PUBLIC],
    ahead: int(env.READ_AHEAD_BLOCKS, 400, 0, 5000),
    parallel: int(env.READ_AHEAD_PARALLEL, 8, 1, 64),
    depth: int(env.CONFIRM_DEPTH, 15, 1, 1000),
    cacheBytes: int(env.CACHE_MB, 400, 16, 16000) * 1_000_000,
    timeoutMs: int(env.UPSTREAM_TIMEOUT_MS, 10_000, 500, 60_000),
  };
}

type Upstream = { url: string; rate: number; tokens: number; at: number; coolUntil: number; ok: number; failed: number };
type Block = { hash: string; full: string; header: string };
type Call = { id: unknown; method: string; params: unknown[] };
class RpcFailure extends Error {}

const HASH = /^0x[0-9a-fA-F]{64}$/;
const QUANTITY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function createProxy(o: Options) {
  const fetchFn = o.fetchFn ?? fetch;
  const log = o.log ?? ((l: string) => console.log(l));
  const ups: Upstream[] = o.upstreams.map(({ url, rate }) => ({ url, rate, tokens: Math.max(1, rate), at: Date.now(), coolUntil: 0, ok: 0, failed: 0 }));
  /** The endpoint the head is read from: one endpoint, so that the head never steps back. */
  let headFrom = 0;
  const tags = new Map<string, { at: number; text: Promise<string> }>();
  let turn = 0;

  /** Whole confirmed blocks by number, oldest first, and their numbers by hash. */
  const blocks = new Map<number, Block>();
  const byHash = new Map<string, number>();
  let blockBytes = 0;
  /** Smaller answers (headers op-node asks for far ahead), least recently used first. */
  const small = new Map<string, string>();
  let smallBytes = 0;
  const SMALL_MAX = Math.min(64_000_000, o.cacheBytes / 4);

  const fetching = new Map<number, Promise<Block | null>>();
  let head = 0;
  let scan = 0;
  let limit = 0;
  let reading = 0;
  const stats = { hits: 0, misses: 0, passed: 0, ahead: 0, aheadFailed: 0 };

  function take(u: Upstream, now: number): boolean {
    u.tokens = Math.min(Math.max(1, u.rate), u.tokens + ((now - u.at) * u.rate) / 1000);
    u.at = now;
    if (u.tokens < 1) return false;
    u.tokens -= 1;
    return true;
  }

  /** The next endpoint with a request to spare; one that is paused only when every one is. */
  async function pick(not: Set<Upstream>, until: number, first?: Upstream): Promise<Upstream> {
    for (;;) {
      const now = Date.now();
      if (first && !not.has(first) && first.coolUntil <= now && take(first, now)) return first;
      const ready = ups.some((u) => !not.has(u) && u.coolUntil <= now);
      for (let i = 0; i < ups.length; i++) {
        const u = ups[(turn + i) % ups.length]!;
        if (not.has(u) && not.size < ups.length) continue;
        if (ready && u.coolUntil > now) continue;
        if (!take(u, now)) continue;
        turn = (turn + i + 1) % ups.length;
        return u;
      }
      if (now > until) throw new RpcFailure("every BSC endpoint is busy");
      await sleep(15);
    }
  }

  /** One call to BSC, moved to another endpoint when one refuses, fails or has no answer yet. */
  async function upstream(method: string, params: unknown[], wantResult = false, sticky = false): Promise<{ result?: unknown; error?: unknown }> {
    const tried = new Set<Upstream>();
    const until = Date.now() + o.timeoutMs * 2;
    let last: { result?: unknown; error?: unknown } | null = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const u = await pick(tried, until, sticky ? ups[headFrom] : undefined);
      tried.add(u);
      try {
        const r = await fetchFn(u.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(o.timeoutMs),
        });
        if (!r.ok) {
          await r.arrayBuffer().catch(() => undefined);
          u.failed++;
          u.coolUntil = Date.now() + (r.status === 403 ? 300_000 : 30_000);
          continue;
        }
        const j = (await r.json()) as { result?: unknown; error?: { code?: number; message?: string } };
        if (j === null || typeof j !== "object") throw new Error("not a JSON-RPC answer");
        if (j.error) {
          if (j.error.code === -32005 || /rate|limit|too many|capacity|exceed/i.test(String(j.error.message ?? ""))) {
            u.failed++;
            u.coolUntil = Date.now() + 30_000;
            continue;
          }
          u.ok++;
          return { error: j.error };
        }
        u.ok++;
        if (sticky) headFrom = ups.indexOf(u);
        last = { result: j.result ?? null };
        // An endpoint a little behind answers null for a block the others have.
        if (wantResult && last.result === null && attempt < 2) continue;
        return last;
      } catch {
        u.failed++;
        u.coolUntil = Date.now() + 10_000;
      }
    }
    if (last) return last;
    throw new RpcFailure("no BSC endpoint answered");
  }

  function keepSmall(key: string, text: string) {
    const old = small.get(key);
    if (old !== undefined) { smallBytes -= old.length; small.delete(key); }
    small.set(key, text);
    smallBytes += text.length;
    for (const [k, v] of small) {
      if (smallBytes <= SMALL_MAX) break;
      small.delete(k);
      smallBytes -= v.length;
    }
  }

  function keepBlock(raw: unknown): Block | null {
    const b = raw as { number?: unknown; hash?: unknown; transactions?: unknown };
    if (!b || typeof b.number !== "string" || typeof b.hash !== "string" || !Array.isArray(b.transactions)) return null;
    if (!QUANTITY.test(b.number) || !HASH.test(b.hash)) return null;
    const n = Number(b.number);
    if (b.transactions.some((t) => !t || typeof t !== "object" || typeof (t as { hash?: unknown }).hash !== "string")) return null;
    const hash = b.hash.toLowerCase();
    const full = JSON.stringify(b);
    const header = JSON.stringify({ ...b, transactions: b.transactions.map((t) => (t as { hash: string }).hash) });
    const entry = { hash, full, header };
    if (n > confirmed()) return entry;
    const old = blocks.get(n);
    if (old) { blockBytes -= old.full.length + old.header.length; byHash.delete(old.hash); blocks.delete(n); }
    blocks.set(n, entry);
    byHash.set(hash, n);
    blockBytes += full.length + header.length;
    for (const [k, v] of blocks) {
      if (blockBytes <= o.cacheBytes) break;
      blocks.delete(k);
      byHash.delete(v.hash);
      blockBytes -= v.full.length + v.header.length;
    }
    return entry;
  }

  const confirmed = () => head - o.depth;

  function fetchBlock(n: number): Promise<Block | null> {
    let p = fetching.get(n);
    if (!p) {
      p = upstream("eth_getBlockByNumber", [`0x${n.toString(16)}`, true], true)
        .then((a) => (a.error || a.result === null ? null : keepBlock(a.result)))
        .catch(() => null)
        .finally(() => fetching.delete(n));
      fetching.set(n, p);
    }
    return p;
  }

  /** op-node has just read block n whole: fetch the ones after it. */
  function readAhead(n: number) {
    if (o.ahead === 0) return;
    if (n + 1 < scan - o.ahead || n + 1 > scan) scan = n + 1;
    limit = n + o.ahead;
    pump();
  }

  function pump() {
    if (limit === 0) return;
    const top = Math.min(limit, confirmed());
    while (reading < o.parallel && scan <= top) {
      const n = scan++;
      if (blocks.has(n) || fetching.has(n)) continue;
      reading++;
      void fetchBlock(n).then((b) => {
        reading--;
        if (b) stats.ahead++; else stats.aheadFailed++;
        pump();
      });
    }
  }

  async function answer(c: Call): Promise<string> {
    const reply = (result: string) => `{"jsonrpc":"2.0","id":${JSON.stringify(c.id ?? null)},"result":${result}}`;
    const p = c.params;
    const tagged = (c.method === "eth_getBlockByNumber" && typeof p[0] === "string" && !p[0].startsWith("0x")) || c.method === "eth_getFinalizedHeader" || c.method === "eth_getFinalizedBlock";
    if (tagged) {
      // The head, read from one endpoint and kept for 300 ms (BSC makes a block every 450 ms).
      const key = `${c.method}:${JSON.stringify(p)}`;
      const now = Date.now();
      let t = tags.get(key);
      if (!t || now - t.at > 300) {
        stats.passed++;
        const text = upstream(c.method, p, false, true).then((a) => {
          if (a.error) return `"error":${JSON.stringify(a.error)}`;
          const num = (a.result as { number?: unknown } | null)?.number;
          if (p[0] === "latest" && typeof num === "string" && QUANTITY.test(num) && Number(num) > head) head = Number(num);
          return `"result":${JSON.stringify(a.result)}`;
        });
        t = { at: now, text };
        tags.set(key, t);
        text.catch(() => tags.delete(key));
      } else stats.hits++;
      return `{"jsonrpc":"2.0","id":${JSON.stringify(c.id ?? null)},${await t.text}}`;
    }
    if ((c.method === "eth_getBlockByNumber" || c.method === "eth_getBlockByHash") && typeof p[0] === "string" && typeof p[1] === "boolean") {
      const full = p[1];
      let n: number | null = null;
      if (c.method === "eth_getBlockByHash" && HASH.test(p[0])) n = byHash.get(p[0].toLowerCase()) ?? null;
      else if (c.method === "eth_getBlockByNumber" && QUANTITY.test(p[0]) && Number(p[0]) <= confirmed()) n = Number(p[0]);

      if (n !== null) {
        const b = blocks.get(n) ?? (fetching.has(n) ? await fetching.get(n)! : null);
        if (b && (c.method === "eth_getBlockByNumber" || b.hash === p[0].toLowerCase())) {
          stats.hits++;
          if (full) readAhead(n);
          return reply(full ? b.full : b.header);
        }
      }
      const key = `${c.method}:${p[0].toLowerCase()}`;
      const cacheable = c.method === "eth_getBlockByHash" ? HASH.test(p[0]) : n !== null;
      if (cacheable && !full) {
        const s = small.get(key);
        if (s !== undefined) { stats.hits++; small.delete(key); small.set(key, s); return reply(s); }
      }
      stats.misses++;
      const a = await upstream(c.method, p, cacheable);
      if (a.error) return `{"jsonrpc":"2.0","id":${JSON.stringify(c.id ?? null)},"error":${JSON.stringify(a.error)}}`;
      const text = JSON.stringify(a.result);
      if (a.result !== null) {
        const num = (a.result as { number?: unknown }).number;
        if (typeof num === "string" && QUANTITY.test(num)) {
          if (full) {
            if (Number(num) <= confirmed()) keepBlock(a.result);
            readAhead(Number(num));
          } else if (cacheable && Number(num) <= confirmed()) keepSmall(key, text);
        }
      }
      return reply(text);
    }
    if (c.method === "eth_chainId") {
      const s = small.get("chainId");
      if (s !== undefined) return reply(s);
    }
    stats.passed++;
    const a = await upstream(c.method, p);
    if (a.error) return `{"jsonrpc":"2.0","id":${JSON.stringify(c.id ?? null)},"error":${JSON.stringify(a.error)}}`;
    const text = JSON.stringify(a.result);
    if (c.method === "eth_chainId" && typeof a.result === "string") keepSmall("chainId", text);
    if (c.method === "eth_blockNumber" && typeof a.result === "string" && QUANTITY.test(a.result) && Number(a.result) > head) head = Number(a.result);
    return reply(text);
  }

  function parse(x: unknown): Call | null {
    const c = x as { id?: unknown; method?: unknown; params?: unknown };
    if (!c || typeof c !== "object" || typeof c.method !== "string" || !/^[a-zA-Z0-9_]{1,64}$/.test(c.method)) return null;
    if (c.params !== undefined && !Array.isArray(c.params)) return null;
    return { id: c.id, method: c.method, params: (c.params as unknown[]) ?? [] };
  }

  /** The answer to one request body, a single call or a batch. Throws RpcFailure when BSC cannot be reached. */
  async function handle(body: string): Promise<string> {
    let j: unknown;
    try { j = JSON.parse(body); } catch { return `{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"parse error"}}`; }
    const bad = `{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"invalid request"}}`;
    if (Array.isArray(j)) {
      if (j.length === 0 || j.length > 200) return bad;
      const calls = j.map(parse);
      if (calls.some((c) => c === null)) return bad;
      return `[${(await Promise.all(calls.map((c) => answer(c!)))).join(",")}]`;
    }
    const c = parse(j);
    return c ? answer(c) : bad;
  }

  async function pollHead() {
    try {
      const a = await upstream("eth_blockNumber", [], false, true);
      if (typeof a.result === "string" && QUANTITY.test(a.result) && Number(a.result) > head) head = Number(a.result);
      pump();
    } catch { /* the next poll tries again */ }
  }

  function status() {
    const now = Date.now();
    return {
      head,
      reading: scan,
      blocks: blocks.size,
      cacheMB: Math.round((blockBytes + smallBytes) / 1e6),
      ...stats,
      upstreams: ups.map((u) => ({ url: new URL(u.url).host, ok: u.ok, failed: u.failed, paused: u.coolUntil > now })),
    };
  }

  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(req.url === "/health" ? 200 : 404, { "content-type": "application/json" });
      res.end(req.url === "/health" ? JSON.stringify(status()) : "{}");
      return;
    }
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (d: Buffer) => {
      size += d.length;
      if (size > 1_000_000) { res.writeHead(413).end(); req.destroy(); return; }
      chunks.push(d);
    });
    req.on("end", () => {
      handle(Buffer.concat(chunks).toString("utf8")).then(
        (out) => { res.writeHead(200, { "content-type": "application/json" }); res.end(out); },
        (e) => { res.writeHead(e instanceof RpcFailure ? 502 : 500, { "content-type": "application/json" }); res.end(`{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"BSC is not reachable"}}`); },
      );
    });
  });

  let timers: NodeJS.Timeout[] = [];
  return {
    handle,
    status,
    server,
    start(port: number) {
      void pollHead();
      timers = [setInterval(() => void pollHead(), 1000), setInterval(() => log(`l1-cache: ${JSON.stringify(status())}`), 60_000)];
      for (const t of timers) t.unref();
      // "::" also takes IPv4: Railway's private network is IPv6, Docker's is IPv4. A server with IPv6
      // switched off refuses "::", and gets IPv4 alone.
      const up = () => log(`l1-cache: listening on ${port}, ${ups.length} BSC endpoints, ${o.ahead} blocks ahead`);
      server.once("error", (e: NodeJS.ErrnoException) => {
        if (e.code !== "EAFNOSUPPORT" && e.code !== "EADDRNOTAVAIL") throw e;
        server.listen(port, "0.0.0.0", up);
      });
      server.listen(port, "::", up);
    },
    setHead(n: number) { head = n; },
    stop() { for (const t of timers) clearInterval(t); server.close(); },
  };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop()!)) {
  try {
    createProxy(optionsFromEnv()).start(int(env.PORT, 8545, 1, 65535));
  } catch (e) {
    console.error(`l1-cache: ${(e as Error).message}`);
    process.exit(1);
  }
}
