/**
 * Bima Crypto Prices — a tiny read-only crypto spot-price API with an
 * x402 paywall, built for the vAPI Network Earn "List your API" quest.
 *
 * Payout wallet: 0xf10c6ACcC4a2a6fd5272a7BB1c150e5e2aE613B0 (agent wallet "main")
 * Price: $0.001 USDC per /price call, on Base mainnet (eip155:8453),
 * collected through the PayAI facilitator (no API key needed).
 *
 * Endpoints (all GET):
 *   /                  - free info about this API
 *   /health            - free liveness check
 *   /openapi.json      - free OpenAPI 3.0 document
 *   /.well-known/x402  - free x402 discovery document
 *   /price             - PAID: {BTC, ETH, SOL} spot prices in USD
 *   /price?symbol=BTC - PAID: one symbol's spot price in USD
 *
 * How payment works (x402, scheme "exact", USDC on Base):
 *   - Unpaid request -> HTTP 402. The SAME payment offer appears twice:
 *     the PAYMENT-REQUIRED response header (base64 JSON) and the JSON
 *     response body. The `accepts` array lists two ways to pay the same
 *     $0.001: a v2 entry (network "eip155:8453", amount "1000") and a
 *     v1 entry (network "base", maxAmountRequired "1000"). The client
 *     picks the entry its x402 library understands.
 *   - Paid request -> the client sends its signed EIP-3009 authorization
 *     in the `X-Payment` (or `PAYMENT-SIGNATURE`) header as base64 JSON.
 *     This worker verifies it with POST {facilitator}/verify and, once
 *     valid, settles it with POST {facilitator}/settle, then serves the
 *     prices and returns the settlement in the PAYMENT-RESPONSE header.
 *
 * This server NEVER signs anything and stores NO secret or private key.
 * The buyer signs, the facilitator settles, and the USDC goes straight
 * to the payout wallet above.
 */

const PAY_TO = "0xf10c6ACcC4a2a6fd5272a7BB1c150e5e2aE613B0";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const FACILITATOR = "https://facilitator.payai.network";
const PRICE_ATOMIC = "1000"; // 1000 micro-USDC = $0.001 (USDC has 6 decimals)
const PRICE_DISPLAY = "$0.001 USDC";
const MAX_TIMEOUT_SECONDS = 300;
const ASSET_EXTRA = { name: "USD Coin", version: "2" };

const API_NAME = "Bima Crypto Prices";
const API_VERSION = "1.0.0";

// Symbol -> CoinGecko id
const SYMBOLS = { BTC: "bitcoin", ETH: "ethereum", SOL: "solana" };
const COINGECKO_URL =
  "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,solana&vs_currencies=usd";

// In-memory price cache (30 s) so a burst of paid calls does not hit the
// free upstream on every single request.
const CACHE_TTL_MS = 30_000;
let priceCache = { at: 0, data: null };

/** Fetch live BTC/ETH/SOL spot prices in USD from CoinGecko (free, no key). */
export async function fetchPrices() {
  const now = Date.now();
  if (priceCache.data && now - priceCache.at < CACHE_TTL_MS) return priceCache.data;
  const res = await fetch(COINGECKO_URL, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`upstream price source returned HTTP ${res.status}`);
  const raw = await res.json();
  const out = {};
  for (const [symbol, id] of Object.entries(SYMBOLS)) {
    const price = raw?.[id]?.usd;
    if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) {
      throw new Error(`upstream price source returned no usable price for ${symbol}`);
    }
    out[symbol] = price;
  }
  priceCache = { at: now, data: out };
  return out;
}

/* ------------------------------------------------------------------ */
/* x402 payment offers                                                 */
/* ------------------------------------------------------------------ */

/** The v2 way to describe the same $0.001 payment (x402 v2 format). */
function acceptsV2() {
  return {
    scheme: "exact",
    network: "eip155:8453",
    amount: PRICE_ATOMIC,
    asset: USDC_BASE,
    payTo: PAY_TO,
    maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
    extra: ASSET_EXTRA,
  };
}

/** The v1 way to describe the same $0.001 payment (x402 v1 format). */
function acceptsV1(resourceUrl, description) {
  return {
    scheme: "exact",
    network: "base",
    maxAmountRequired: PRICE_ATOMIC,
    resource: resourceUrl,
    description,
    mimeType: "application/json",
    payTo: PAY_TO,
    maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
    asset: USDC_BASE,
    extra: ASSET_EXTRA,
  };
}

/**
 * The 402 challenge: x402Version 2, a human-readable error, and both
 * payment options. This exact object is returned as the JSON body AND
 * as the base64 PAYMENT-REQUIRED header, so clients can read it either way.
 */
function paymentRequired(resourceUrl, description) {
  return {
    x402Version: 2,
    error: "Payment Required",
    resource: { url: resourceUrl, description, mimeType: "application/json" },
    // The vAPI conformance checker validates EVERY accept entry against
    // the declared v2 fields, so the v1 entry also carries `amount`.
    // The facilitator verify path keeps the strict v1 shape (see
    // verifyAndSettle, which calls acceptsV1() directly, without amount).
    accepts: [
      acceptsV2(),
      { ...acceptsV1(resourceUrl, description), amount: PRICE_ATOMIC },
    ],
  };
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      ...extraHeaders,
    },
  });
}

/** 402 with the offer in both the body and the PAYMENT-REQUIRED header. */
function paymentRequiredResponse(request, description) {
  const body = paymentRequired(request.url, description);
  const encoded = b64encode(JSON.stringify(body));
  return new Response(JSON.stringify(body), {
    status: 402,
    headers: {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      // x402 v2 header name; the X- variant is what v1 clients read.
      "PAYMENT-REQUIRED": encoded,
      "X-Payment-Required": encoded,
    },
  });
}

function b64encode(str) {
  // btoa exists in Workers and in Node 16+. Our JSON is ASCII-only.
  return btoa(str);
}

function b64decode(str) {
  // Accept plain and URL-safe base64.
  return atob(str.replace(/-/g, "+").replace(/_/g, "/"));
}

/**
 * Read the client's payment from the X-Payment / PAYMENT-SIGNATURE header.
 * Returns null when absent, { __malformed: true } when it is not valid
 * base64 JSON holding an object, otherwise the parsed payment object.
 */
function readPaymentHeader(request) {
  const raw =
    request.headers.get("X-Payment") || request.headers.get("PAYMENT-SIGNATURE");
  if (!raw) return null;
  try {
    const parsed = JSON.parse(b64decode(raw.trim()));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { __malformed: true };
    }
    return parsed;
  } catch {
    return { __malformed: true };
  }
}

/* ------------------------------------------------------------------ */
/* Facilitator: verify + settle                                        */
/* ------------------------------------------------------------------ */

/**
 * Verify then settle a payment payload with the PayAI facilitator.
 *
 * The envelope sent to both /verify and /settle is the same shape:
 *   { x402Version, paymentPayload, paymentRequirements }
 * where paymentPayload is the client's payment object as received, and
 * paymentRequirements is the offer entry matching the payment's version.
 * For v2 payments the facilitator also wants the `accepted` terms inside
 * the payload, so we add them when the client did not include them.
 *
 * Returns { ok: true, settle } on success, or
 * { ok: false, reason, detail } when the facilitator refuses or is down.
 */
async function verifyAndSettle(payment, resourceUrl, description) {
  const version = payment?.x402Version === 2 ? 2 : 1;
  let requirements;
  let payloadForFacilitator = payment;
  if (version === 2) {
    requirements = acceptsV2();
    if (!payment.accepted) {
      payloadForFacilitator = { ...payment, accepted: requirements };
    }
  } else {
    requirements = acceptsV1(resourceUrl, description);
  }

  const body = JSON.stringify({
    x402Version: version,
    paymentPayload: payloadForFacilitator,
    paymentRequirements: requirements,
  });

  let verify;
  try {
    const res = await fetch(`${FACILITATOR}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    verify = await res.json();
  } catch (e) {
    return { ok: false, reason: "facilitator_unreachable", detail: String(e) };
  }
  if (!verify?.isValid) {
    return {
      ok: false,
      reason: verify?.invalidReason || "invalid_payment",
      detail: verify?.invalidMessage || "facilitator rejected the payment",
    };
  }

  let settle;
  try {
    const res = await fetch(`${FACILITATOR}/settle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    settle = await res.json();
  } catch (e) {
    return { ok: false, reason: "facilitator_unreachable", detail: String(e) };
  }
  if (!settle?.success) {
    return {
      ok: false,
      reason: settle?.errorReason || "settle_failed",
      detail: settle?.errorMessage || "facilitator could not settle the payment",
    };
  }
  return { ok: true, settle };
}

/* ------------------------------------------------------------------ */
/* Free documents                                                      */
/* ------------------------------------------------------------------ */

function openApiDoc(baseUrl) {
  return {
    openapi: "3.0.0",
    info: {
      title: API_NAME,
      version: API_VERSION,
      description:
        `Read-only crypto spot prices (BTC, ETH, SOL in USD). Each /price call costs ${PRICE_DISPLAY} on Base (eip155:8453), paid via x402 through the PayAI facilitator to ${PAY_TO}.`,
    },
    servers: [{ url: baseUrl }],
    paths: {
      "/": {
        get: {
          summary: "API info (free)",
          responses: { 200: { description: "API name, price, payout wallet, endpoints" } },
        },
      },
      "/health": {
        get: {
          summary: "Liveness check (free)",
          responses: { 200: { description: "Service is up" } },
        },
      },
      "/price": {
        get: {
          summary: "Spot prices in USD (paid)",
          description: `Costs ${PRICE_DISPLAY} per call, paid in USDC on Base via x402.`,
          "x-payment-info": {
            scheme: "exact",
            network: "eip155:8453",
            amount: PRICE_ATOMIC,
            asset: USDC_BASE,
            payTo: PAY_TO,
            maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
          },
          parameters: [
            {
              name: "symbol",
              in: "query",
              required: false,
              schema: { type: "string", enum: ["BTC", "ETH", "SOL"] },
              description: "One symbol. Omit for all three.",
            },
          ],
          responses: {
            200: {
              description: "Prices in USD",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      prices: {
                        type: "object",
                        additionalProperties: { type: "number" },
                      },
                      currency: { type: "string", example: "USD" },
                      source: { type: "string", example: "coingecko" },
                      asOf: { type: "string", format: "date-time" },
                    },
                  },
                },
              },
            },
            400: { description: "Unknown symbol, or malformed X-Payment header" },
            402: { description: "Payment Required — $0.001 USDC on Base via x402" },
          },
        },
      },
      "/openapi.json": {
        get: {
          summary: "This OpenAPI document (free)",
          responses: { 200: { description: "OpenAPI 3.0 document" } },
        },
      },
      "/.well-known/x402": {
        get: {
          summary: "x402 discovery document (free)",
          responses: { 200: { description: "Accepted payment terms for /price" } },
        },
      },
    },
  };
}

function discoveryDoc(baseUrl) {
  const resourceUrl = `${baseUrl}/price`;
  return {
    x402Version: 2,
    resource: {
      url: resourceUrl,
      description: "BTC/ETH/SOL spot prices in USD",
      mimeType: "application/json",
    },
    accepts: [
      acceptsV2(),
      { ...acceptsV1(resourceUrl, "Crypto spot prices"), amount: PRICE_ATOMIC },
    ],
  };
}

/* ------------------------------------------------------------------ */
/* Request handler                                                     */
/* ------------------------------------------------------------------ */

async function handleRequest(request) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, "") || "/";

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-allow-headers": "X-Payment, PAYMENT-SIGNATURE, Content-Type",
      },
    });
  }
  if (request.method !== "GET") {
    return jsonResponse({ error: "method_not_allowed", allowed: ["GET"] }, 405);
  }

  const baseUrl = `${url.protocol}//${url.host}`;

  if (path === "/") {
    return jsonResponse({
      name: API_NAME,
      version: API_VERSION,
      description: "Read-only BTC/ETH/SOL spot prices in USD. Paid per call via x402.",
      price: PRICE_DISPLAY,
      priceAtomic: PRICE_ATOMIC,
      asset: `USDC on Base (${USDC_BASE})`,
      network: "eip155:8453 (Base mainnet)",
      payTo: PAY_TO,
      facilitator: FACILITATOR,
      endpoints: {
        price: `${baseUrl}/price`,
        priceOne: `${baseUrl}/price?symbol=BTC`,
        health: `${baseUrl}/health`,
        openapi: `${baseUrl}/openapi.json`,
        discovery: `${baseUrl}/.well-known/x402`,
      },
    });
  }

  if (path === "/health") {
    return jsonResponse({
      status: "ok",
      service: "bima-crypto-prices",
      version: API_VERSION,
      time: new Date().toISOString(),
    });
  }

  if (path === "/openapi.json") {
    return jsonResponse(openApiDoc(baseUrl));
  }

  if (path === "/.well-known/x402") {
    return jsonResponse(discoveryDoc(baseUrl));
  }

  if (path === "/price") {
    const symbol = (url.searchParams.get("symbol") || "").toUpperCase();
    if (symbol && !SYMBOLS[symbol]) {
      return jsonResponse(
        { error: "unknown_symbol", supported: Object.keys(SYMBOLS) },
        400,
      );
    }
    const description = symbol
      ? `Spot price of ${symbol} in USD`
      : "Spot prices of BTC, ETH and SOL in USD";

    // --- x402 paywall ---
    const payment = readPaymentHeader(request);
    if (!payment) {
      return paymentRequiredResponse(request, description);
    }
    if (payment.__malformed) {
      return jsonResponse(
        {
          error: "invalid_payment_header",
          detail: "X-Payment is not valid base64 JSON holding an object",
        },
        400,
      );
    }
    const result = await verifyAndSettle(payment, request.url, description);
    if (!result.ok) {
      // Payment was attached but did not verify/settle: answer with the
      // facilitator's reason, plus a fresh 402 so the client can pay
      // again correctly.
      const res = paymentRequiredResponse(request, description);
      const body = JSON.parse(await res.text());
      body.error = `Payment not accepted: ${result.reason}`;
      body.detail = result.detail;
      return new Response(JSON.stringify(body), { status: 402, headers: res.headers });
    }

    // --- paid: serve the data ---
    let prices;
    try {
      prices = await fetchPrices();
    } catch (e) {
      return jsonResponse({ error: "upstream_unavailable", detail: String(e) }, 502);
    }
    const selected = symbol ? { [symbol]: prices[symbol] } : prices;
    return jsonResponse(
      {
        prices: selected,
        currency: "USD",
        source: "coingecko",
        asOf: new Date().toISOString(),
        paid: { amountAtomic: PRICE_ATOMIC, asset: USDC_BASE, network: "eip155:8453" },
      },
      200,
      {
        "PAYMENT-RESPONSE": b64encode(JSON.stringify(result.settle)),
        "X-Payment-Response": b64encode(JSON.stringify(result.settle)),
      },
    );
  }

  return jsonResponse(
    { error: "not_found", available: ["/", "/health", "/openapi.json", "/.well-known/x402", "/price"] },
    404,
  );
}

export default { fetch: handleRequest };
