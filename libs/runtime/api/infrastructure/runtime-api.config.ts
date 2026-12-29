import { PreviewDomainSchema } from '@libs/runtime/contracts/preview';
import { loadS3EvidenceConfig } from '@libs/runtime/contracts/evidence-s3';
import { envIntOr } from '@libs/runtime/contracts/env-int';
import { DEFAULT_EXERCISED_LINES_THRESHOLD_PERCENT } from '@libs/runtime/contracts/limits';
import { isMachineSizePreset } from '@libs/runtime/contracts/machine-size';
import { assertProductionSecret } from '@libs/runtime/contracts/production-secrets';
import { DEFAULT_MACHINE_MINUTES_PER_ORG_DAY } from '@libs/runtime/environment/machine-minutes';

import { parseDenylist } from '../domain/egress';
import { askedRunsPerDayOf } from '../domain/trigger-rules';
import { CELL_HOST_LIST_PRICES, type CellHostPrice } from '../domain/run-cost';
import type { RuntimeApiConfig } from '../domain/ports';
import { DEFAULT_PUSH_SETUP_DAILY_LIMIT, type PushSetupConfig } from '../domain/push-setup';
import { DEFAULT_E2E_REPAIRS_PER_DAY, type E2eRepairConfig, MAX_E2E_REPAIRS_PER_DAY } from '../domain/e2e-repair';
import { type WebhookReconcilerConfig } from '../domain/webhook-reconciler';
import { logMalformedLimitOnce, orgDayDefaultOf, tokenLimitOf } from './org-day-default';

const MINUTE = 60_000;

/** The reconciler's settings, conservative by default; the interval is the cron's (API_RUNTIME_CRON_WEBHOOK_RECONCILER). */
export function loadWebhookReconcilerConfig(env: NodeJS.ProcessEnv = process.env): WebhookReconcilerConfig {
    const positiveInt = (value: string | undefined, fallback: number, max: number) => Math.min(envIntOr(value, fallback, 1), max);
    return {
        enabled: env.API_RUNTIME_WEBHOOK_RECONCILER_ENABLED === 'true',
        windowMs: positiveInt(env.API_RUNTIME_WEBHOOK_RECONCILER_WINDOW_MINUTES, 24 * 60, 7 * 24 * 60) * MINUTE,
        graceMs: positiveInt(env.API_RUNTIME_WEBHOOK_RECONCILER_GRACE_MINUTES, 10, 24 * 60) * MINUTE,
        perOrgPerTick: positiveInt(env.API_RUNTIME_WEBHOOK_RECONCILER_PER_ORG_PER_TICK, 2, 50),
        perTick: positiveInt(env.API_RUNTIME_WEBHOOK_RECONCILER_PER_TICK, 10, 200),
        repositoriesPerTick: positiveInt(env.API_RUNTIME_WEBHOOK_RECONCILER_REPOSITORIES_PER_TICK, 100, 2_000),
    };
}

/** Setups a push to an environment's default branch may start per environment per UTC day (API_RUNTIME_PUSH_SETUP_DAILY_LIMIT); 0 turns the push trigger off. */
export function loadPushSetupConfig(env: NodeJS.ProcessEnv = process.env): PushSetupConfig {
    return { dailyLimit: Math.min(envIntOr(env.API_RUNTIME_PUSH_SETUP_DAILY_LIMIT, DEFAULT_PUSH_SETUP_DAILY_LIMIT, 0), DEFAULT_PUSH_SETUP_DAILY_LIMIT) };
}

/**
 * Kody's repair of e2e tests that fail on main: API_RUNTIME_E2E_REPAIR_ENVIRONMENTS, `<organizationId>/<environmentId>` separated
 * by commas. Unset, no environment is repaired. An entry that is not that pair is left out and told to `onBadEntry`, never thrown:
 * the worker that loads this also runs the code reviews.
 */
export function loadE2eRepairConfig(onBadEntry: (problem: string) => void, env: NodeJS.ProcessEnv = process.env): E2eRepairConfig {
    const environments = (env.API_RUNTIME_E2E_REPAIR_ENVIRONMENTS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .flatMap((entry, i) => {
            const [organizationId, environmentId, ...rest] = entry.split('/').map((s) => s.trim());
            if (organizationId && environmentId && !rest.length) return [{ organizationId, environmentId }];
            // Its place, never its text: a value pasted in the wrong variable would reach the log.
            onBadEntry(`API_RUNTIME_E2E_REPAIR_ENVIRONMENTS: entry ${i + 1} is not <organizationId>/<environmentId>, so nothing is repaired for it`);
            return [];
        });
    return { environments, perEnvironmentPerDay: Math.min(envIntOr(env.API_RUNTIME_E2E_REPAIRS_PER_DAY, DEFAULT_E2E_REPAIRS_PER_DAY, 1), MAX_E2E_REPAIRS_PER_DAY) };
}

/** Kodus's own address (API_FRONTEND_URL), for links in what the API posts on a PR; undefined when unset. */
export function loadDashboardUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
    return env.API_FRONTEND_URL?.trim() || undefined;
}

const atLeastZero = (value: string | undefined, fallback: number) => envIntOr(value, fallback, 0);

/** A whole percent from 0 to 100; anything else takes the default (the worker refuses it at boot). */
const percentOr = (value: string | undefined, fallback: number) => {
    const n = envIntOr(value, fallback, 0);
    return n <= 100 ? n : fallback;
};

/** A US$ price: a finite number at least 0; anything else is 0 ("not set"). */
const usdPrice = (value: string | undefined) => {
    const n = Number(value);
    return value !== undefined && value.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : 0;
};

const int = (value: string | undefined, fallback: number) => envIntOr(value, fallback, 1);

/**
 * Runtime settings of the API, from the environment. The product backend reads API_RUNTIME_* names (the API_ prefix
 * says which service reads a variable); where apps/runtime reads the same setting it is RUNTIME_<same rest> there,
 * and both must hold the same value.
 */
export function loadRuntimeApiConfig(env: NodeJS.ProcessEnv = process.env, logError: (message: string) => void = logMalformedLimitOnce): RuntimeApiConfig {
    // The production image (NODE_ENV=production, as apps/runtime reads it) never signs with the dev composes' secrets.
    const production = env.NODE_ENV === 'production' || env.API_RUNTIME_PRODUCTION_IMAGE === '1';
    assertProductionSecret('API_RUNTIME_RUN_TOKEN_SECRET', env.API_RUNTIME_RUN_TOKEN_SECRET, production);
    assertProductionSecret('API_RUNTIME_EVIDENCE_SIGNING_SECRET', env.API_RUNTIME_EVIDENCE_SIGNING_SECRET, production);
    const evidenceStore = env.API_RUNTIME_EVIDENCE_STORE === 's3' ? 's3' : 'file';
    const askedRunsPerPrDay = askedRunsPerDayOf(env.API_RUNTIME_ASKED_RUNS_PER_PR_DAY, logError);
    const orgDayDefault = orgDayDefaultOf(env.API_RUNTIME_LLM_MAX_TOKENS_PER_ORG_DAY, logError);
    const perRun = tokenLimitOf('API_RUNTIME_LLM_MAX_TOKENS_PER_RUN (or API_RUNTIME_MAX_TOKENS_PER_RUN)', env.API_RUNTIME_LLM_MAX_TOKENS_PER_RUN?.trim() || env.API_RUNTIME_MAX_TOKENS_PER_RUN, 400_000, logError);
    const perSetup = tokenLimitOf('API_RUNTIME_LLM_MAX_TOKENS_PER_SETUP', env.API_RUNTIME_LLM_MAX_TOKENS_PER_SETUP, 1_600_000, logError);
    const perPullRequest = tokenLimitOf('API_RUNTIME_LLM_MAX_TOKENS_PER_PR', env.API_RUNTIME_LLM_MAX_TOKENS_PER_PR, 1_200_000, logError);
    return {
        a2aBaseUrl: env.API_RUNTIME_A2A_BASE_URL || undefined,
        runTokenSecret: env.API_RUNTIME_RUN_TOKEN_SECRET || undefined,
        evidenceSigningSecret: env.API_RUNTIME_EVIDENCE_SIGNING_SECRET || undefined,
        evidenceBaseUrl: env.API_RUNTIME_EVIDENCE_BASE_URL || undefined,
        evidenceServerUrl: env.API_RUNTIME_EVIDENCE_SERVER_URL || undefined,
        evidenceTtlSeconds: Math.min(int(env.API_RUNTIME_EVIDENCE_URL_TTL_SECONDS, 300), 300),
        evidenceStore,
        // Only GetObject is needed here (the API signs reads, never writes); a bad value stops the boot.
        ...(evidenceStore === 's3' ? { evidenceS3: loadS3EvidenceConfig(env, 'API_RUNTIME_') } : {}),
        llmBudget: {
            // None unless an operator sets one: a Run is bounded by its steps and its time (domain/budget.ts).
            ...(perRun !== undefined ? { perRun } : {}),
            ...(perPullRequest !== undefined ? { perPullRequest } : {}),
            // The day of an org that set no budget of its own (Settings), only when an operator sets it;
            // unset, blank or 0, none; malformed, 5,000,000 and one error (org-day-default.ts).
            ...(orgDayDefault ? { perOrgPerDay: orgDayDefault } : {}),
            // The recipe author reads up to RECIPE_AUTHOR_LIMITS.maxTokens (400k) per run; a setup may run it
            // three times (the first recipe and RUNTIME_SETUP_AUTHOR_REPAIRS rewrites after a failed build).
            ...(perSetup !== undefined ? { perSetup } : {}),
            // Every fork Run of an org together, per day; unset, a quarter of the org's day, or no limit with none (fork-policy.ts forkDayLimit).
            ...(env.API_RUNTIME_LLM_MAX_TOKENS_PER_FORK_DAY ? { perForkPerDay: int(env.API_RUNTIME_LLM_MAX_TOKENS_PER_FORK_DAY, 1) } : {}),
        },
        // Off unless the deployment's plan sets a default; an admin may go up to the ceiling.
        pool: (() => {
            const maxSize = atLeastZero(env.API_RUNTIME_POOL_MAX_SIZE, 4);
            return { defaultSize: Math.min(atLeastZero(env.API_RUNTIME_POOL_DEFAULT_SIZE, 0), maxSize), maxSize };
        })(),
        // Every preset unless the deployment's plan lowers it, as the pool's ceiling (4) is open by default.
        machineSize: { maxPreset: isMachineSizePreset(env.API_RUNTIME_MACHINE_SIZE_MAX) ? env.API_RUNTIME_MACHINE_SIZE_MAX : 'xlarge' },
        suiteCi: env.API_RUNTIME_SUITE_CI === 'true',
        revisionCommands: env.API_RUNTIME_REVISION_COMMANDS === 'true',
        ...(askedRunsPerPrDay !== undefined ? { askedRunsPerPrDay } : {}),
        oncallUserIds: (env.API_RUNTIME_ONCALL_USER_IDS ?? '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        egressDenylist: parseDenylist(env.API_RUNTIME_EGRESS_DENYLIST),
        streamLongPollMs: int(env.API_RUNTIME_STREAM_LONG_POLL_MS, 20_000),
        streamPollIntervalMs: int(env.API_RUNTIME_STREAM_POLL_INTERVAL_MS, 500),
        secretSealKey: env.API_RUNTIME_SECRET_SEAL_KEY || undefined,
        previewGrantPrivateKey: env.API_RUNTIME_PREVIEW_GRANT_PRIVATE_KEY || undefined,
        // The setting the worker reads as RUNTIME_PREVIEW_DOMAIN (decision 1): unset, the product offers no preview anywhere.
        ...(PreviewDomainSchema.safeParse(env.API_RUNTIME_PREVIEW_DOMAIN?.trim().toLowerCase()).success ? { previewDomain: env.API_RUNTIME_PREVIEW_DOMAIN!.trim().toLowerCase() } : {}),
        // Dev only: the port a local preview edge listens on (3430); a deployment serves 443 and leaves it unset.
        ...(env.API_RUNTIME_PREVIEW_PUBLIC_PORT && /^[0-9]{2,5}$/.test(env.API_RUNTIME_PREVIEW_PUBLIC_PORT) ? { previewPublicPort: Number(env.API_RUNTIME_PREVIEW_PUBLIC_PORT) } : {}),
        streamStore: env.API_RUNTIME_STREAM_STORE === 'file' ? 'file' : 'postgres',
        // With the Postgres store, a set directory is read only for a Run that has no row in Postgres (written before the switch).
        streamDir: env.API_RUNTIME_STREAM_DIR || undefined,
        // Only the read-only URL (ADR-025): without it the cell reader answers 503 and the egress reader reads nothing.
        runtimeDatabaseReadUrl: env.API_RUNTIME_DATABASE_READ_URL || undefined,
        cellPrices: parseCellPrices(env.API_RUNTIME_CELL_PRICES),
        // The usage report's unit prices for machine time; 0 (the default) prices nothing. Never a built-in price.
        machineUnitPrices: {
            usdPerGbMinute: usdPrice(env.API_RUNTIME_MACHINE_USD_PER_GB_MINUTE),
            usdPerVcpuMinute: usdPrice(env.API_RUNTIME_MACHINE_USD_PER_VCPU_MINUTE),
        },
        // The hub reads RUNTIME_MACHINE_MINUTES_PER_ORG_DAY with this default (apps/runtime/src/shared/config.ts): only shown here, enforced there.
        machineMinutesPerOrgDay: atLeastZero(env.API_RUNTIME_MACHINE_MINUTES_PER_ORG_DAY, DEFAULT_MACHINE_MINUTES_PER_ORG_DAY),
        // The worker reads RUNTIME_EXERCISED_LINES_THRESHOLD_PERCENT with this default (apps/runtime/src/shared/config.ts): only shown here as the org's default, applied there.
        exercisedLinesThresholdPercent: percentOr(env.API_RUNTIME_EXERCISED_LINES_THRESHOLD_PERCENT, DEFAULT_EXERCISED_LINES_THRESHOLD_PERCENT),
    };
}

/**
 * API_RUNTIME_CELL_PRICES: JSON, cellId → { instanceType, usdPerHour?, region? },
 * for the Kodus-managed shared cells. Without usdPerHour the instance type's
 * list price (CELL_HOST_LIST_PRICES) is used; an entry with neither, or a
 * value that is not that JSON, prices nothing (the Run says "not priced"),
 * never stops the boot: it only feeds an estimate.
 */
export function parseCellPrices(raw: string | undefined): Record<string, CellHostPrice> {
    if (!raw?.trim()) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return {};
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, CellHostPrice> = {};
    for (const [cellId, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (!v || typeof v !== 'object') continue;
        const e = v as { instanceType?: unknown; usdPerHour?: unknown; region?: unknown };
        if (typeof e.instanceType !== 'string' || !e.instanceType) continue;
        const usdPerHour = typeof e.usdPerHour === 'number' && e.usdPerHour > 0 ? e.usdPerHour : CELL_HOST_LIST_PRICES[e.instanceType];
        if (!usdPerHour) continue;
        out[cellId] = { instanceType: e.instanceType, usdPerHour, region: typeof e.region === 'string' && e.region ? e.region : 'us-east-2' };
    }
    return out;
}
