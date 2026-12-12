# Kodus BYOK routes

Existing Fireworks selections retain their IDs and keys. New selections are opt-in within the existing cloud alpha. Set `API_KODUS_PROVIDER_MODELS` to a comma-separated subset of the IDs in [routes.ts](./routes.ts) on both API and workers. An empty value keeps the existing catalog. Supply only dedicated platform keys from the vault.

| Selection | Primary | Alternate |
| --- | --- | --- |
| deepseek-v4.1-flash-1017 | Silk | Refuseless |
| glm-5.3-flash | Wafer serverless | — |
| qwen4-35b-a3b | Refuseless | — |
| kimi-k3.1-pro | Silk | Refuseless |

The four IDs with an additional `-abliterated` suffix are separate Refuseless selections. Keep them disabled until the derivative's license, weights, data handling and evals are approved. Kimi has its own license. Confirm vendor terms for customer workloads before enabling each route. The Wafer hostname also serves subscriptions. Use a serverless API key.

## Operations

- The picker quotes the primary. Before dispatch, compare input, cache and output rates with the upstream model list. A successful lookup is reused for up to 60 seconds per process. On drift or missing prices, inspect the gateway warning and update the reviewed rates before resuming. A change within the cache window may still need reconciliation with the invoice.
- Allow at most one alternative within 120% of **each** primary rate. Five consecutive transient failures pause a route for 60 seconds in that process. The first successful route is pinned for the aggregate usage span. A failed stream never restarts inside the gateway.
- The usage span stores the serving quote in `kodusReceipt`. The journal debits once per span. Historical Fireworks spans without a receipt retain legacy pricing. Investigate unpriced spans before replaying. Output tokens per second include response latency for non-streamed calls.
- For a 10% fee, billing needs `CREDITS_MARKUP_PCT=10` and a matching `STRIPE_CREDITS_PRICE_ID` with USD 1.10 per USD 1 credit and a reviewed BRL option. Check manual and automatic top-ups before rollout. The preview config sets the percentage only. Never add a second markup to usage.
- Disable an individual upstream by removing its dedicated key. Retain the logical selection while customers still use it. Confirm that an eligible alternate exists first.

## Verification

Run `pnpm run test --testPathPatterns='providers/kodus/|kodus-credits-metering.service.spec'`. The optional [live smoke](../../../../scripts/preview/kodus-gateway-smoke.cjs) spends API credits on four small requests with a synthetic diff and injects a 503 before the final primary request. No PR or customer wallet is involved.
