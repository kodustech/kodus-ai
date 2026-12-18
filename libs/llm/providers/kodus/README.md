# Kodus BYOK routes

Both upstream model directories list the same DeepSeek Flash 1214 ID. The former 1017 preview ID is not redirected.

Existing Fireworks selections retain their IDs and keys. New selections are opt-in within the existing cloud alpha. Set `API_KODUS_PROVIDER_MODELS` to a comma-separated subset of the IDs in [routes.ts](./routes.ts) on both API and workers. An empty value keeps the existing catalog. Supply only dedicated platform keys from the vault.

Deploy all API sweepers with the selection list empty before enabling new models. Verify the unique charge index and wait for all old sweepers to stop. Before rollback, disable new selections, drain in-flight reviews and telemetry, and reconcile pending charges with the new sweeper. Older sweepers can permanently mark logical IDs as unpriced. Investigate any such entry against its original receipt before correcting the ledger.

| Selection | Primary | Alternate |
| --- | --- | --- |
| deepseek-v4.1-flash-1214 | Silk | Refuseless |
| glm-5.3-flash | Wafer serverless | — |
| qwen4-35b-a3b | Refuseless | — |
| kimi-k3.1-pro | Silk | Refuseless |

The four derivatives (DeepSeek uses `deepseek-v4.1-flash-abliterated`, the others append `-abliterated`) are separate Refuseless selections. Keep them disabled until the derivative's license, weights, data handling and evals are approved. Kimi has its own license. Confirm vendor terms for customer workloads before enabling each route. The Wafer hostname also serves subscriptions. Use a serverless API key.

## Operations

- The picker quotes the primary. Before dispatch, compare input, cache and output rates with the upstream model list. A successful lookup is reused for up to 60 seconds per process. On drift or missing prices, inspect the gateway warning and update the reviewed rates before resuming. A change within the cache window may still need reconciliation with the invoice.
- Allow at most one alternative within 120% of **each** primary rate. Fail over before dispatch or after an explicit platform refusal (401, 402, 403, 404 or 429). Return a final 429 with its retry window. A sole or pinned supplier gets one reconnect after proven non-delivery if there is no usable model fallback. It releases the permit before waiting and rechecks admission, circuit and price. Ambiguous transport failures, 408 and 5xx stop same-model retries. The organization’s configured fallback slot remains eligible before output. Five consecutive transient failures pause a route for 60 seconds in that process. The first successful route is pinned for the aggregate usage span. A failed stream never restarts inside the gateway.
- The usage span stores the serving quote in `kodusReceipt`. The journal debits once per span. Historical Fireworks spans without a receipt retain legacy pricing. Investigate unpriced spans before replaying. Output tokens per second include response latency for non-streamed calls.
- For a 10% fee, billing needs `CREDITS_MARKUP_PCT=10` and a matching `STRIPE_CREDITS_PRICE_ID` with USD 1.10 per USD 1 credit and a reviewed BRL option. Check manual and automatic top-ups before rollout. The preview config sets the percentage only. Never add a second markup to usage.
- Disable an individual upstream by removing its dedicated key. Retain the logical selection while customers still use it. Confirm that an eligible alternate exists first.

The Costs page and monthly spend aggregate the serving rates and rounded debits from the usage spans. The Mongo migration builds the credential-aware BYOK v6 and system v5 covering indexes before retiring the older versions. Plan for index build time and temporary disk use on large deployments.

## Verification

Run `pnpm run test --testPathPatterns='providers/kodus/|kodus-credits-metering.service.spec'`. The optional [live smoke](../../../../scripts/preview/kodus-gateway-smoke.cjs) spends API credits on four small requests with a synthetic diff and injects a 429 before the final primary request. No PR or customer wallet is involved.

Add `--matrix` for a buggy and clean synthetic example on every route, including forced secondary dispatch. Restrict reruns with `--models=qwen4-35b-a3b,qwen4-35b-a3b-abliterated`. Each invocation reserves at most USD 0.09 at the reviewed rates. These probes cannot establish review accuracy on real repositories.

After five failures the circuit pauses for a minute. Recovery probes expire after 180 seconds of silence. When no alternate can serve and a JSON probe expires, the next independent JSON probe gets 360 seconds of silence. A normal call retains its generation deadline. The gateway never replays an unconfirmed completion. The read-only duplicate judge may request one new verdict in a smaller batch after failure. This can incur another provider charge and reduces duplicate comments.

Costs uses the receipt first, then the organization's charge journal. For identifiable historical Fireworks usage without either, the report estimates the tariff from the event date. Missing rates are flagged even if the debit is zero. The sweep also considers recently published delayed exports up to 24 hours before its publication cutoff. Older exports need manual reconciliation.

The credits sweep checks enabled directories without inference. Logs and Sentry report drift, missing redundancy and sustained slow replies, deduplicated for 15 minutes per process. Three consecutive qualifying samples less than five minutes apart below 50 effective tokens/s (128+ output tokens) or above 5 seconds to first streamed content favor a healthy alternate for one minute. These are initial thresholds. Check traffic before tuning. Only streams with usage provide both metrics.

## Billing checks

Run `node scripts/preview/check-credit-price.cjs BRL_CENTS` with billing environment variables and the approved integer BRL price. It reads the configured Stripe Price and checks the percentage, USD and BRL. Verify the reported mode before rollout.

After the daily sweep settles, supply a read-only `RECONCILE_MONGODB_URI` including the database and run `node -r ts-node/register/transpile-only scripts/analytics/reconcile-kodus-credits.ts YYYY-MM-DD statement.json`. Group by span start in UTC. For calls crossing midnight, compare adjacent days if the supplier reports completion times. Use one entry per supplier, e.g. `[{"upstream":"silk","usd":1.23},{"upstream":"wafer","usd":0}]`. Include all gateway accounts and exclude subscriptions, unrelated traffic and tax. The report compares supplier totals with journaled and marked-debited microdollars. Exit 1 flags discrepancies including rounding, missing suppliers or unsettled spans. Exit 2 means invalid input or a query failure. Investigate against the billing ledger before any correction. This command never changes balances.

To check itemized supplier usage, add a `breakdown` object to each statement row. Supply `input` (uncached), `cacheRead`, `cacheWrite` and `output`, each with `tokens` and `usd` including zeros. The report lists mismatching categories, including when the stored receipt lacks rates. Without a breakdown only totals are verified.
