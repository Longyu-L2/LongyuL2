/**
 * The local status page: GET /status answers what the agent knows, as JSON (the same as the log, in
 * one place). It listens on 127.0.0.1 by default; in Docker it listens inside the container and the
 * port is published on the server's 127.0.0.1 only. It shows nothing secret, and takes no input.
 */
import { createServer, type Server } from "node:http";

export function statusServer(read: () => object): Server {
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if ((req.method === "GET" || req.method === "HEAD") && (path === "/status" || path === "/")) {
      const body = `${JSON.stringify({ ...read(), now: Math.floor(Date.now() / 1000) }, null, 2)}\n`;
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(body) });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }
    res.writeHead(404, { "content-type": "application/json" }).end('{"error":"not_found","see":"/status"}\n');
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  return server;
}
