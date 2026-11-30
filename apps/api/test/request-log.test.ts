import { test } from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import Fastify, { LogController } from "fastify";
import { logRequest } from "../src/app.ts";
import { LINES_PER_MINUTE, noteRefusal, registerRequestLog } from "../src/lib/request-log.ts";

async function serve() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({ write: (chunk, _enc, done) => (lines.push(JSON.parse(String(chunk))), done()) });
  const app = Fastify({ logger: { stream, serializers: { req: logRequest } }, logController: new LogController({ disableRequestLogging: true }) });
  let t = 0;
  const log = registerRequestLog(app, () => t);
  for (const status of [200, 204, 400, 401, 403, 409, 429, 500]) app.get(`/s${status}`, async (_req, reply) => reply.code(status).send());
  app.get("/pulse", async (req, reply) => (noteRefusal(req, "pulse_failed"), reply.code(403).send()));
  await app.ready();
  return { app, lines, log, advance: (ms: number) => void (t += ms) };
}

const own = (lines: Record<string, unknown>[]) => lines.filter((l) => l.msg === "request refused" || l.msg === "slow request");

test("request log: only refusals worth reading get a line; everything is counted once a minute", async () => {
  const s = await serve();
  try {
    for (const status of [200, 200, 204, 401, 409, 429, 400, 403, 500]) await s.app.inject({ method: "GET", url: `/s${status}` });
    await s.app.inject({ method: "GET", url: "/nowhere" });
    assert.ok(!s.lines.some((l) => l.msg === "incoming request" || l.msg === "request completed" || String(l.msg).startsWith("Route ")));
    const refused = own(s.lines);
    assert.deepEqual(refused.map((l) => (l.res as { statusCode: number }).statusCode), [400, 403, 500]);
    assert.equal(refused.find((l) => (l.res as { statusCode: number }).statusCode === 500)!.level, 50, "a server error is logged as an error");
    assert.equal((refused[0]!.req as { url: string }).url, "/s400");
    s.log.flush();
    const summary = s.lines.find((l) => l.msg === "requests in the last minute")!;
    assert.equal(summary.requests, 10);
    assert.deepEqual(summary.byStatus, { 200: 2, 204: 1, 400: 1, 401: 1, 403: 1, 404: 1, 409: 1, 429: 1, 500: 1 });
    s.log.flush();
    assert.equal(s.lines.filter((l) => l.msg === "requests in the last minute").length, 1, "a quiet minute writes nothing");
    // A refusal's line names its reason.
    await s.app.inject({ method: "GET", url: "/pulse" });
    assert.equal(own(s.lines).at(-1)!.error, "pulse_failed");
  } finally {
    await s.app.close();
  }
});

test("request log: a flood of refusals is capped per minute and the rest are counted", async () => {
  const s = await serve();
  try {
    for (let i = 0; i < LINES_PER_MINUTE + 15; i++) await s.app.inject({ method: "GET", url: "/s403" });
    assert.equal(own(s.lines).length, LINES_PER_MINUTE);
    // The next minute opens with the summary of the last one, and lines again.
    s.advance(60_000);
    await s.app.inject({ method: "GET", url: "/s403" });
    const summary = s.lines.find((l) => l.msg === "requests in the last minute")!;
    assert.equal(summary.requests, LINES_PER_MINUTE + 15);
    assert.equal(summary.notLogged, 15);
    assert.equal(own(s.lines).length, LINES_PER_MINUTE + 1);
  } finally {
    await s.app.close();
  }
});
