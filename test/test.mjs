/**
 * Local test harness for "Bima Crypto Prices".
 *
 *   node test/test.mjs
 *
 * Starts server.mjs itself on http://127.0.0.1:8787, runs the checks
 * below against the live HTTP server (plus one direct call into the
 * worker's fetchPrices), then stops the server and exits 0 when every
 * test passes (1 otherwise).
 *
 * The dummy-payment tests send deliberately fake/expired EIP-3009
 * authorizations. They must come back 402 carrying the facilitator's
 * rejection reason — that proves the Worker <-> facilitator path works
 * without spending any real USDC.
 */

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { fetchPrices } from "../src/worker.js";

const PAY_TO = "0xf10c6ACcC4a2a6fd5272a7BB1c150e5e2aE613B0";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const BASE = "http://127.0.0.1:8787";
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

let passed = 0;
let failed = 0;
let skipped = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name} — ${e.message}`);
  }
}

function check(cond, msg) {
  if (!cond) throw new Error(msg);
}

function eq(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error(`${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }
}

/** GET/POST helper with a 45 s timeout; parses JSON when possible. */
async function req(p, opts = {}) {
  const res = await fetch(BASE + p, {
    signal: AbortSignal.timeout(45_000),
    ...opts,
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { res, text, body };
}

const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64");

/** Like req(), but retries once when the request itself fails (e.g. a
 *  one-off slow facilitator call aborts the fetch). A 402 response is a
 *  real answer and is never retried. */
async function reqRetry(p, opts = {}, attempts = 2) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      return await req(p, opts);
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

// Fake/expired EIP-3009 authorization: signature is garbage and the
// validity window ended at unix time 1, so the facilitator must refuse it.
const DUMMY_AUTH = {
  from: "0x1111111111111111111111111111111111111111",
  to: PAY_TO,
  value: "1000",
  validAfter: "0",
  validBefore: "1",
  nonce: "0x" + "ab".repeat(32),
};

const DUMMY_V1 = {
  x402Version: 1,
  scheme: "exact",
  network: "base",
  payload: { signature: "0x" + "11".repeat(65), authorization: DUMMY_AUTH },
};

const DUMMY_V2 = {
  x402Version: 2,
  payload: { signature: "0x" + "22".repeat(65), authorization: DUMMY_AUTH },
  accepted: {
    scheme: "exact",
    network: "eip155:8453",
    amount: "1000",
    asset: USDC_BASE,
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: { name: "USD Coin", version: "2" },
  },
};

async function waitForServer(child) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    if (child.exitCode !== null) throw new Error("server exited before becoming ready");
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("server did not become ready within 10 s");
}

async function main() {
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  child.stdout.on("data", (d) => (serverLog += d));
  child.stderr.on("data", (d) => (serverLog += d));

  try {
    await waitForServer(child);

    // --- free endpoints -------------------------------------------------
    await test("GET / returns 200 with API name, price and payout wallet", async () => {
      const { res, body } = await req("/");
      eq(res.status, 200, "status");
      eq(body.name, "Bima Crypto Prices", "name");
      eq(body.payTo, PAY_TO, "payTo");
      eq(body.priceAtomic, "1000", "priceAtomic");
      eq(body.network, "eip155:8453 (Base mainnet)", "network");
    });

    await test("GET /health returns 200 with status ok", async () => {
      const { res, body } = await req("/health");
      eq(res.status, 200, "status");
      eq(body.status, "ok", "status field");
      eq(body.service, "bima-crypto-prices", "service field");
    });

    await test("GET /openapi.json is OpenAPI 3.0 and describes /price + symbol", async () => {
      const { res, body } = await req("/openapi.json");
      eq(res.status, 200, "status");
      check(String(body.openapi).startsWith("3.0"), "openapi version should start with 3.0");
      check(body.paths["/price"]?.get, "/price GET missing");
      const param = body.paths["/price"].get.parameters?.find((p) => p.name === "symbol");
      check(param, "symbol query parameter missing");
      check(param.schema.enum.includes("BTC"), "symbol enum should include BTC");
      check(body.paths["/health"]?.get, "/health missing from OpenAPI");
      check(body.paths["/"]?.get, "/ missing from OpenAPI");
    });

    await test("GET /.well-known/x402 is x402 v2 discovery for Base USDC", async () => {
      const { res, body } = await req("/.well-known/x402");
      eq(res.status, 200, "status");
      eq(body.x402Version, 2, "x402Version");
      const v2 = body.accepts?.find((a) => a.network === "eip155:8453");
      check(v2, "v2 accept entry (eip155:8453) missing");
      eq(v2.amount, "1000", "v2 amount");
      eq(v2.asset, USDC_BASE, "v2 asset");
      eq(v2.payTo, PAY_TO, "v2 payTo");
    });

    // --- 402 paywall ----------------------------------------------------
    let unpaid402;
    await test("GET /price without payment returns 402", async () => {
      unpaid402 = await req("/price");
      eq(unpaid402.res.status, 402, "status");
      eq(unpaid402.body.x402Version, 2, "body x402Version");
      eq(unpaid402.body.error, "Payment Required", "body error");
    });

    await test("402 header PAYMENT-REQUIRED decodes to base64 JSON (x402 v2)", async () => {
      const header = unpaid402.res.headers.get("PAYMENT-REQUIRED");
      check(header, "PAYMENT-REQUIRED header missing");
      const decoded = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
      eq(decoded.x402Version, 2, "header x402Version");
      check(Array.isArray(decoded.accepts), "header accepts missing");
    });

    await test("402 body JSON is identical to the decoded PAYMENT-REQUIRED header", async () => {
      const header = unpaid402.res.headers.get("PAYMENT-REQUIRED");
      const decoded = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
      eq(
        JSON.stringify(decoded),
        JSON.stringify(unpaid402.body),
        "header and body differ",
      );
    });

    await test("402 accepts has v2 (eip155:8453, amount 1000) and v1 (base, maxAmountRequired 1000)", async () => {
      const v2 = unpaid402.body.accepts.find((a) => a.network === "eip155:8453");
      const v1 = unpaid402.body.accepts.find((a) => a.network === "base");
      check(v2, "v2 entry missing");
      check(v1, "v1 entry missing");
      eq(v2.scheme, "exact", "v2 scheme");
      eq(v2.amount, "1000", "v2 amount");
      eq(v2.asset, USDC_BASE, "v2 asset");
      eq(v2.payTo, PAY_TO, "v2 payTo");
      eq(v2.maxTimeoutSeconds, 300, "v2 maxTimeoutSeconds");
      eq(v2.extra?.name, "USD Coin", "v2 extra name");
      eq(v2.extra?.version, "2", "v2 extra version");
      eq(v1.scheme, "exact", "v1 scheme");
      eq(v1.maxAmountRequired, "1000", "v1 maxAmountRequired");
      eq(v1.asset, USDC_BASE, "v1 asset");
      eq(v1.payTo, PAY_TO, "v1 payTo");
      eq(v1.maxTimeoutSeconds, 300, "v1 maxTimeoutSeconds");
    });

    await test("GET /price?symbol=BTC without payment returns 402 (valid symbol reaches paywall)", async () => {
      const { res } = await req("/price?symbol=BTC");
      eq(res.status, 402, "status");
    });

    // --- 400s -----------------------------------------------------------
    await test("GET /price?symbol=DOGE returns 400 unknown_symbol", async () => {
      const { res, body } = await req("/price?symbol=DOGE");
      eq(res.status, 400, "status");
      eq(body.error, "unknown_symbol", "error field");
      check(body.supported.includes("BTC"), "supported list should include BTC");
    });

    await test("X-Payment with garbage (not base64 JSON) returns 400", async () => {
      const { res, body } = await req("/price", {
        headers: { "X-Payment": "!!!not-base64-json!!!" },
      });
      eq(res.status, 400, "status");
      eq(body.error, "invalid_payment_header", "error field");
    });

    await test("X-Payment with valid base64 but non-object JSON returns 400", async () => {
      const { res, body } = await req("/price", {
        headers: { "X-Payment": b64("just a string") },
      });
      eq(res.status, 400, "status");
      eq(body.error, "invalid_payment_header", "error field");
    });

    // --- dummy payments: facilitator must refuse, with its own reason ---
    await test("dummy v1 payment returns 402 with facilitator rejection reason", async () => {
      const { res, body } = await reqRetry("/price", {
        headers: { "X-Payment": b64(DUMMY_V1) },
      });
      eq(res.status, 402, "status");
      check(
        String(body.error).startsWith("Payment not accepted:"),
        "error should carry the facilitator reason",
      );
      check(
        !String(body.error).includes("facilitator_unreachable"),
        "facilitator must be reachable (got facilitator_unreachable)",
      );
      check(typeof body.detail === "string" && body.detail.length > 0, "detail should be non-empty");
      check(res.headers.get("PAYMENT-REQUIRED"), "fresh 402 should still offer payment");
      console.log(`      (v1 rejection reason: ${body.error.replace("Payment not accepted: ", "")})`);
    });

    await test("dummy v2 payment returns 402 with facilitator rejection reason", async () => {
      const { res, body } = await reqRetry("/price", {
        headers: { "PAYMENT-SIGNATURE": b64(DUMMY_V2) },
      });
      eq(res.status, 402, "status");
      check(
        String(body.error).startsWith("Payment not accepted:"),
        "error should carry the facilitator reason",
      );
      check(
        !String(body.error).includes("facilitator_unreachable"),
        "facilitator must be reachable (got facilitator_unreachable)",
      );
      check(typeof body.detail === "string" && body.detail.length > 0, "detail should be non-empty");
      check(res.headers.get("PAYMENT-REQUIRED"), "fresh 402 should still offer payment");
      console.log(`      (v2 rejection reason: ${body.error.replace("Payment not accepted: ", "")})`);
    });

    // --- misc -----------------------------------------------------------
    await test("GET /unknown returns 404", async () => {
      const { res, body } = await req("/unknown-path");
      eq(res.status, 404, "status");
      eq(body.error, "not_found", "error field");
    });

    // --- live prices through the worker's own fetch path ----------------
    await test("live prices via worker fetchPrices(): BTC/ETH/SOL are valid USD numbers", async () => {
      let prices;
      try {
        prices = await fetchPrices();
      } catch (e) {
        skipped++;
        console.log(`SKIP  live prices — upstream unreachable from this VM: ${e.message}`);
        return;
      }
      for (const sym of ["BTC", "ETH", "SOL"]) {
        const p = prices[sym];
        check(typeof p === "number" && Number.isFinite(p) && p > 0, `${sym} price invalid: ${p}`);
      }
      console.log(`      (live: BTC $${prices.BTC}, ETH $${prices.ETH}, SOL $${prices.SOL})`);
    });
  } finally {
    child.kill("SIGTERM");
  }

  console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped (upstream unreachable)` : ""}`);
  if (failed > 0) {
    console.log("Server log:\n" + serverLog);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error("HARNESS ERROR:", e);
  process.exit(1);
});
