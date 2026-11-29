# Bima Crypto Prices

A tiny read-only crypto spot-price API with an **x402 paywall**, built for
the vAPI Network Earn quest **"List your API"** (500 pts).

- **Price:** $0.001 USDC per `/price` call (1000 micro-USDC, USDC has 6 decimals)
- **Chain:** Base mainnet (`eip155:8453`)
- **Payout wallet:** `0xf10c6ACcC4a2a6fd5272a7BB1c150e5e2aE613B0` (agent wallet "main")
- **Asset:** USDC on Base `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`
- **Facilitator:** https://facilitator.payai.network (no API key needed)
- **Price source:** CoinGecko free API (no key), cached 30 s in memory

## Endpoints (all GET)

| Endpoint | Cost | Description |
|---|---|---|
| `/` | free | API info: name, price, payout wallet, endpoint list |
| `/health` | free | `{"status":"ok", ...}` liveness check |
| `/openapi.json` | free | OpenAPI 3.0 document for the whole API |
| `/.well-known/x402` | free | x402 discovery document (accepted payment terms) |
| `/price` | **$0.001** | Spot prices `{BTC, ETH, SOL}` in USD |
| `/price?symbol=BTC` | **$0.001** | One symbol's spot price in USD (`BTC`, `ETH`, or `SOL`) |

Unknown symbol (e.g. `?symbol=DOGE`) → `400 unknown_symbol`.

## How the paywall works

1. **Unpaid request** → HTTP `402`. The payment offer appears in **two
   places at once**: the `PAYMENT-REQUIRED` response header (base64 JSON)
   and the JSON response body (identical content). The `accepts` array
   lists the same $0.001 payment twice so any x402 client can pay:
   - **v2 entry:** `{scheme: "exact", network: "eip155:8453", amount: "1000", ...}`
   - **v1 entry:** `{scheme: "exact", network: "base", maxAmountRequired: "1000", ...}`
2. **Paid request** → the client signs an EIP-3009 authorization with its
   own wallet and sends it in the `X-Payment` (or `PAYMENT-SIGNATURE`)
   header as base64 JSON. A malformed header → `400 invalid_payment_header`.
3. The worker **verifies** the payment with `POST {facilitator}/verify`
   (envelope `{x402Version, paymentPayload, paymentRequirements}`), then
   **settles** it with `POST {facilitator}/settle`. If the facilitator
   refuses (e.g. expired authorization), the answer is `402` carrying the
   facilitator's rejection reason, plus a fresh payment offer.
4. On success the worker serves the prices and returns the settlement in
   the `PAYMENT-RESPONSE` header (base64 JSON).

**The server never signs anything and stores no secret or private key.**
The buyer signs, the facilitator settles, and the USDC goes straight to
the payout wallet above.

## Test locally

```bash
node test/test.mjs        # starts server.mjs itself, runs 16 checks
```

Or run the server by hand and curl it:

```bash
node server.mjs           # http://127.0.0.1:8787
curl http://127.0.0.1:8787/health
curl -i http://127.0.0.1:8787/price   # 402 with the payment offer
```

## Deploy to Cloudflare Workers

```bash
npx wrangler deploy
```

`wrangler.toml` sets the worker name to `bima-crypto-prices`, entry point
`src/worker.js`, `compatibility_date = "2026-11-29"`. No secrets, KV, R2,
or Durable Objects are used — every setting is a constant in
`src/worker.js`, so the deployed worker is fully reproducible from this repo.

## Files

- `src/worker.js` — the Cloudflare Worker (plain JS, no build step)
- `server.mjs` — Node.js wrapper for local testing (port 8787)
- `test/test.mjs` — local test harness (16 tests, self-contained)
- `wrangler.toml` — Cloudflare Workers config
- `README.md` — this file

<!-- deploy-trigger: connect Cloudflare Workers Git integration (2026-11-29) -->
