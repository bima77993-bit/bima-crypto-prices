/**
 * Local test server for "Bima Crypto Prices".
 *
 * Runs the SAME Cloudflare Worker handler (src/worker.js) behind a plain
 * Node.js HTTP server on http://127.0.0.1:8787, so the paywall and the
 * endpoints can be tested without deploying anything.
 *
 *   node server.mjs
 *
 * No secrets, no private keys — the worker never signs anything.
 */

import http from "node:http";
import worker from "./src/worker.js";

const PORT = 8787;
const HOST = "127.0.0.1";

// Hop-by-hop headers that must not be forwarded into the Request object.
const SKIP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "upgrade",
]);

const server = http.createServer(async (req, res) => {
  try {
    const url = `http://${req.headers.host ?? `${HOST}:${PORT}`}${req.url}`;
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (SKIP_HEADERS.has(name.toLowerCase()) || value === undefined) continue;
      if (Array.isArray(value)) {
        for (const v of value) headers.append(name, v);
      } else {
        headers.set(name, value);
      }
    }
    const request = new Request(url, { method: req.method, headers });
    const response = await worker.fetch(request);
    const body = Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(body);
  } catch (e) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "server_error", detail: String(e) }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`bima-crypto-prices local server on http://${HOST}:${PORT}`);
});
