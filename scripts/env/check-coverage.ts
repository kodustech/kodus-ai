/**
 * CI gate — catches env vars consumed in code that are NOT declared in
 * .env.schema. Complements check-drift.ts (which catches the inverse:
 * generated outputs out of sync with the schema).
 *
 * How it works:
 *   1. greps the codebase for `process.env.X` and `env.X` usages
 *   2. filters to "Kodus-shaped" prefixes (drops Node stdlib + tooling)
 *   3. applies an allowlist for known false-positives (CLI app, tests,
 *      DI tokens that grep can't tell from real env vars)
 *   4. compares against vars declared in .env.schema
 *   5. exits non-zero with a clear message if anything's missing
 *
 * Run locally: pnpm run env:check:coverage
 * In CI: env-drift-check.yml runs this after the drift check.
 */

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { flatten, parseSchema } from './parse-schema';

const REPO_ROOT = join(__dirname, '..', '..');

// Vars whose names start with one of these prefixes are considered
// "Kodus-shaped" and therefore candidates to be in the schema. Anything
// else from the grep (NODE_ENV, PATH, JEST_WORKER_ID, etc) is ignored.
const KODUS_PREFIX_RE =
    /^(API_|WEB_|KODUS_|GLOBAL_|GITHUB_|GITLAB_|BITBUCKET_|AZURE_|FORGEJO_|RABBIT|WORKFLOW_|AST_|ANALYTICS_|MCP_|METRICS_|REVIEW_|WEBHOOK_|MONGODB_|DATABASE_|SANDBOX_|LANGFUSE_|PYROSCOPE_|RESEND_|N8N_|CODE_MANAGEMENT_|NEXTAUTH_|RUN_|RUNTIME_)/;

// Names that match these patterns are deliberately NOT in the schema.
// Grouped by reason so the gate's failure message can point reviewers at
// the right next step.
const ALLOWLIST: Array<{ pattern: RegExp; reason: string }> = [
    {
        // Runs a Deep Scan with one investigator per area, for the eval that
        // compares it with one agent per class. Goes away once that is decided.
        pattern: /^API_SECURITY_SCAN_INVESTIGATOR$/,
        reason: 'security-scan measurement switch (not a service setting)',
    },
    {
        // Lets a Deep Scan look for rule abuse, for the eval that measures
        // it. Goes away once that is decided.
        pattern: /^API_SECURITY_SCAN_RULE_ABUSE$/,
        reason: 'security-scan measurement switch (not a service setting)',
    },
    {
        // apps/cli is a standalone CLI tool with its own config story —
        // not part of the api/worker/web/webhooks/mcp-manager runtime.
        // KODUS_LICENSE_KEY is the one exception (real EE feature flag).
        pattern: /^KODUS_(?!LICENSE_KEY$)/,
        reason: 'apps/cli (standalone CLI tool, not the main runtime)',
    },
    {
        // A misspelling of KODUS_LICENSE_KEY that our own provisioning once
        // used. The self-hosted doctor reads it only to tell the admin the
        // license sits under the wrong name; it must never be a real var.
        pattern: /^API_KODUS_LICENSE_KEY$/,
        reason: 'wrong name the self-hosted doctor detects (not runtime config)',
    },
    {
        // *_TEST_* vars are read by scripts/dev/test-emails.ts and similar
        // local test helpers, not by the runtime.
        pattern: /_TEST_/,
        reason: 'test/dev fixtures (local-only helpers)',
    },
    {
        // Local integration test fixture keys in claim-secret-tokens.integration.spec.ts.
        pattern: /^API_(?:ROLE|SECRET)_ID_FILE$/,
        reason: 'test/dev fixtures (local-only helpers)',
    },
    {
        // Opt-in flag that gates the live-API contract specs (the Fireworks
        // trial-model availability + structured-output tests). Read only by
        // those *.contract.spec.ts files, never by the api/worker/web runtime,
        // so it must not live in .env.schema. Set to run the live pass:
        // RUN_LIVE_CONTRACT_TESTS=1.
        pattern: /^RUN_LIVE_CONTRACT_TESTS$/,
        reason: 'test-only opt-in flag for live contract specs (not runtime config)',
    },
    {
        // Generic names captured by the grep that are almost certainly
        // DI tokens or test identifiers, not env vars.
        pattern: /^(API_KEY|API_KEY_SECRET|API_KEY_SECRET_PEPPER|API_SECRET_KEY|RUN_NAME|RUN_ID)$/,
        reason: 'generic name — likely DI token or test fixture (false positive)',
    },
    {
        // Inherited from the original kodus-mcp-manager imports — those
        // module names also use SCREAMING_CASE strings the grep mistakes
        // for env vars.
        pattern: /^(BEARER_TOKEN|GOOGLE_SERVICE_ACCOUNT|NO_AUTH|BASIC_WITH_JWT)$/,
        reason: 'enum/string-literal in mcp-manager (false positive)',
    },
    {
        // GitHub Actions runtime variables referenced by inline `node`
        // scripts in .github/workflows/*.yml (the scan includes *.yml).
        // Injected by the Actions runner — CI plumbing, never Kodus
        // runtime config, so they don't belong in .env.schema.
        pattern: /^(GITHUB_OUTPUT|GITHUB_ENV|GITHUB_STATE|GITHUB_STEP_SUMMARY|GITHUB_PATH|GITHUB_WORKSPACE|RUNNER_TEMP)$/,
        reason: 'GitHub Actions workflow plumbing (inline node in *.yml), not a Kodus env var',
    },
    {
        // Kody Runtime integration specs (*.integration.spec.ts in apps/runtime
        // and libs/runtime): opt-in fixtures pointing at a local Postgres,
        // Mongo, OpenBao, S3 or RabbitMQ. Never read by a running service.
        pattern: /^RUNTIME_(IT|RETRY_IT)_/,
        reason: 'Kody Runtime integration-spec fixtures (test-only)',
    },
    {
        // Opt-in switches of the Runtime's live specs against a real provider
        // (agent37-provider.live.spec.ts).
        pattern: /^RUNTIME_[A-Z0-9_]+_LIVE_(TEST|BASE)$/,
        reason: 'Kody Runtime live-spec opt-in (test-only)',
    },
    {
        // The Runtime's dev and e2e harnesses, not its services: the fake cell
        // (apps/runtime/src/fake-cell, RUNTIME_CELL_* and RUNTIME_FAKE_*), the e2e
        // trigger and readers (apps/runtime/src/e2e), and a fixture name in
        // config-boundary.spec.ts. The hub's RUNTIME_CELL_TOKENS is declared.
        pattern: /^RUNTIME_(CELL_(CA|CERT|ID|KEY|OWNER|TOKEN)|FAKE_[A-Z0-9_]+|HUB_WS_URL|METRICS_URLS|EVIDENCE_RETENTION_DAYS|DATABASE_READ_URL|CRON_X)$/,
        reason: 'Kody Runtime fake-cell / e2e harness (not a service setting)',
    },
    {
        // scripts/runtime/backfill-runtime-mongo.ts, a one-off operator script.
        pattern: /^RUNTIME_BACKFILL_/,
        reason: 'one-off Kody Runtime backfill script input',
    },
    {
        // Values the release workflow passes between its own steps (ECR
        // repositories, the infra tfvars path, the image
        // tag), read by inline node in .github/workflows/*.yml. CI plumbing,
        // not app config.
        pattern: /^RUNTIME_((FLEET|HUB|WORKER)_ECR_REPOSITORY|INFRA_TFVARS_PATH|TAG)$/,
        reason: 'Kody Runtime release workflow plumbing (*.yml), not a service setting',
    },
];

function grepStrongUsages(): Set<string> {
    // Only "strong" patterns — process.env.X and env.X destructured —
    // not bare quoted SCREAMING_CASE strings (too noisy for a CI gate).
    const patterns = [
        String.raw`process\.env\.([A-Z][A-Z0-9_]+)`,
        String.raw`\benv\.([A-Z][A-Z0-9_]+)`,
    ];
    const args = [
        '-rohE',
        '--exclude-dir=node_modules',
        '--exclude-dir=dist',
        '--exclude-dir=build',
        '--exclude-dir=.next',
        '--exclude-dir=.cache',
        '--exclude-dir=.git',
        '--exclude-dir=.env-preview',
        // Nested git worktrees (e.g. .worktrees/worker-prodlike-sim) are
        // separate checkouts — often carrying their own dist/ bundles and EE
        // libs — not the main tree's source of truth. Scanning them surfaces
        // env vars that only exist on that other branch (false positives).
        // Exclude like node_modules/dist.
        '--exclude-dir=.worktrees',
        // Claude Code / Cursor / IDE local config — sometimes contains
        // example commands with `process.env.X` in escaped JSON. Not code.
        '--exclude-dir=.claude',
        '--exclude-dir=.cursor',
        '--exclude-dir=.vscode',
        // Local scratch space (gitignored): may hold clones of other repos or
        // old checkouts of this one, with env names this branch never reads.
        '--exclude-dir=.tmp',
        // Local planning notes and generated graphs (gitignored): they quote env
        // names from other branches and docs, not code this branch reads.
        '--exclude-dir=.planning',
        // Nested git worktrees (Claude Code / manual `git worktree`) hold
        // checkouts of OTHER branches — older code using since-renamed env
        // names (e.g. API_OPENROUTER_KEY → API_OPEN_ROUTER_API_KEY,
        // API_SERVICE_AST_URL, API_SENTRY_DNS). Scanning them flags phantom
        // vars that don't exist in THIS branch's tracked code.
        '--exclude-dir=.worktrees',
        '--exclude-dir=worktrees',
        // Tooling that's NOT part of the runtime — has its own config story
        // and shouldn't gate the schema. Promotion/cross-file/safeguard
        // evals reference legacy env names that were renamed in production
        // code (e.g. API_OPENROUTER_KEY → API_OPEN_ROUTER_API_KEY).
        '--exclude-dir=evals',
        // Standalone CLI app — already covered by the KODUS_* allowlist
        // pattern below, but excluding here too saves a few seconds.
        '--exclude-dir=apps/cli',
        // E2E test harness with its own CLI under tests/e2e/cli. Reads
        // local config (e.g. API_LLM_PROVIDER for BYOK seed) that's
        // never consumed by api/web/worker runtime — same shape as
        // apps/cli, just lives under tests/ instead of apps/.
        '--exclude-dir=tests',
        // Schema/scripts/CI tooling itself references env var names as
        // strings (e.g. SECRET_RE in build-slim-csv.ts, KODUS_PREFIX_RE
        // here). Don't double-count those.
        '--exclude-dir=scripts/env',
        // Measurement corpus, not runtime code. dataset.json embeds real
        // source from third-party projects (harvested from public security
        // advisories), so every `process.env.X` those projects happen to read
        // — GITLAB_GRAPHQL_URL, MCP_SERVER_NAME and friends — looks like ours.
        // Same category as evals above: tooling that never runs in api/worker/
        // web, and a corpus that grows every time a sample is added.
        // NOTE: --exclude-dir matches the directory BASENAME, not a path —
        // 'scripts/security-benchmark' would be a silent no-op.
        '--exclude-dir=security-benchmark',
        '--include=*.ts',
        '--include=*.tsx',
        '--include=*.js',
        '--include=*.json',
        '--include=*.yml',
        '--include=*.yaml',
        '--include=*.sh',
    ];
    const found = new Set<string>();
    for (const p of patterns) {
        const r = spawnSync('grep', [...args, p, '.'], {
            cwd: REPO_ROOT,
            encoding: 'utf-8',
            maxBuffer: 128 * 1024 * 1024,
        });
        for (const line of (r.stdout || '').split('\n')) {
            const m = line.match(/([A-Z][A-Z0-9_]+)/);
            if (m) found.add(m[1]);
        }
    }
    return found;
}

function isAllowed(name: string): { allowed: boolean; reason?: string } {
    for (const { pattern, reason } of ALLOWLIST) {
        if (pattern.test(name)) return { allowed: true, reason };
    }
    return { allowed: false };
}

function main() {
    const schemaItems = flatten(parseSchema(join(REPO_ROOT, '.env.schema')));
    const declared = new Set(schemaItems.map((it) => it.name));

    const used = grepStrongUsages();

    const undeclared: string[] = [];
    const allowedHits: Map<string, string[]> = new Map();
    for (const name of used) {
        if (!KODUS_PREFIX_RE.test(name)) continue; // not Kodus-shaped
        if (declared.has(name)) continue; // already in schema, OK
        const { allowed, reason } = isAllowed(name);
        if (allowed && reason) {
            const list = allowedHits.get(reason) ?? [];
            list.push(name);
            allowedHits.set(reason, list);
        } else {
            undeclared.push(name);
        }
    }

    console.log(`Schema declares: ${declared.size} vars`);
    console.log(`Code references: ${[...used].filter((n) => KODUS_PREFIX_RE.test(n)).length} Kodus-shaped vars`);
    console.log(`Allowlisted:     ${[...allowedHits.values()].reduce((a, l) => a + l.length, 0)}`);
    console.log();

    if (allowedHits.size > 0) {
        console.log('Allowlisted (deliberately not in schema):');
        for (const [reason, names] of allowedHits.entries()) {
            console.log(`  • ${reason} — ${names.length} var(s)`);
            for (const n of names.slice(0, 5))
                console.log(`      ${n}`);
            if (names.length > 5)
                console.log(`      … and ${names.length - 5} more`);
        }
        console.log();
    }

    if (undeclared.length === 0) {
        console.log('✓ All code-referenced env vars are declared in .env.schema.');
        return;
    }

    console.error(
        `✗ ${undeclared.length} env var(s) used in code but missing from .env.schema:`,
    );
    for (const n of undeclared.sort()) console.error(`    ${n}`);
    console.error();
    console.error('Add each one to .env.schema with the right audience and');
    console.error('a short description, then re-run pnpm run env:apply. If a var');
    console.error("really shouldn't be in the schema (CLI-only, test fixture,");
    console.error('false positive), add it to ALLOWLIST in scripts/env/check-coverage.ts.');
    process.exit(1);
}

main();
