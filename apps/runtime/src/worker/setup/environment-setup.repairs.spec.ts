import type { RuntimeEnvironmentSetupRequested } from '@libs/runtime/api/domain/runtime-commands';
import type { AcquireRequest, Blocked, EnvironmentRuntime } from '@libs/runtime/environment';
import { recipeDigest, sealSecret, type EnvironmentSetupRecord } from '@libs/runtime/run';
import { RECIPE_AUTHOR_VERSION } from '@libs/runtime/run/recipe-author-version';

import { devSealKey } from '../../testing/dev-seal-key';
import { clockFrom, testSetupService } from '../../testing/setup-service';
import type { RecipeAuthorClient, RecipeAuthorOutcome, RecipeAuthorRequestInput } from '../agent/http-recipe-author';
import { capacityBlocked } from '../env/hub-environment-runtime';
import { repairFailureOf, type SetupOptions, type SetupStepRunner } from './environment-setup.service';
import { InMemoryEnvironmentSetupStore, InMemoryLessonStore } from './testing';

// A recipe Kody wrote whose boot fails on the recipe's account goes back to
// Kody inside the same setup (RUNTIME_SETUP_AUTHOR_REPAIRS), and the recipe
// Kody rewrites boots on a new claim, instead of waiting for the next setup.

const SHA = 'c'.repeat(40);
const KEY = 'env-1:2026-11-11T12:00:00.000Z';
const LLM_TOKEN = sealSecret('kst1.setup-token', devSealKey(), KEY);
const inference = { reason: 'no_http_port' as const, message: 'No service in compose.yaml declares an HTTP port Kodus can call.' };
const cmd = (over: Partial<RuntimeEnvironmentSetupRequested> = {}): RuntimeEnvironmentSetupRequested => ({
    environmentId: 'env-1',
    organizationId: 'org-1',
    teamId: 'team-1',
    repositoryId: 'repo-1',
    repositoryName: 'shop',
    requestedBy: { userId: 'u-1' },
    requestedAt: '2026-11-11T12:00:00.000Z',
    key: KEY,
    ref: { sha: SHA, branch: 'main' },
    recipe: { path: '.kodus/workspace.yaml', sha: SHA, content: null, inference },
    llmToken: LLM_TOKEN,
    ...over,
});

const recipe = (tag: string) => `version: 1\nservices:\n  compose:\n    files: [.kodus/compose.yaml]\n    public: app\n  expose:\n    - { service: app, port: 3000, kind: http }\n# ${tag}\n`;
const FILES = [{ path: '.kodus/compose.yaml', content: 'services:\n  app:\n    build: { context: ., dockerfile: .kodus/Dockerfile }\n' }];
const FIRST = recipe('first');
const SECOND = recipe('second');
const THIRD = recipe('third');
const submitted = (text: string, notes = 'Builds the app from .kodus/Dockerfile.'): RecipeAuthorOutcome => ({
    status: 'submitted',
    recipe: text,
    files: FILES,
    notes,
    usage: { inputTokens: 900, outputTokens: 80 },
});

const BUILD_LINES = ['#12 [app 4/6] RUN go build ./...', 'main.go:3:2: undefined: Handler'];
const BUILD_FAILED: Blocked = {
    status: 'blocked',
    blockers: [
        {
            kind: 'toolchain',
            signature: 'compose_up',
            message: 'compose_up: dockergvisor: build app: process "/bin/sh -c go build ./..." did not complete successfully: exit code: 1',
            bundle: {
                services: [{ name: 'app', state: 'exited (1)', logTail: BUILD_LINES }],
                ports: [],
                disk: [],
                deniedEgress: [],
                redactions: 0,
                truncated: false,
                collectedAt: '2026-11-11T12:01:00Z',
            },
        },
    ],
    cellId: 'cell-1',
};
// 'not_ready' is the setup's own ready-check kind (boot-once), not a cell kind: the repair compares cause lines whatever the kind.
const blockedOn = (kind: Blocked['blockers'][number]['kind'] | 'not_ready', signature: string, message = 'the boot failed'): Blocked => ({ status: 'blocked', blockers: [{ kind: kind as Blocked['blockers'][number]['kind'], signature, message }], cellId: 'cell-1' });

type Boot = 'ok' | 'not_ready' | Blocked | (() => never);

/** An env whose boot of each recipe text ends as `boots` says (by the comment the recipe ends with); records every call. */
function fakeEnv(boots: Record<string, Boot>) {
    const calls: string[] = [];
    const acquired: AcquireRequest[] = [];
    let n = 0;
    const statusOf = new Map<string, number>();
    const env: EnvironmentRuntime = {
        acquire: async (req) => {
            acquired.push(req);
            calls.push(`acquire ${req.idempotencyKey}`);
            const tag = /# (\w+)\n$/.exec(req.recipe?.content ?? '')?.[1] ?? 'none';
            const boot = boots[tag] ?? 'ok';
            if (typeof boot === 'function') boot();
            if (typeof boot === 'object') return boot;
            const claimId = `claim-${++n}`;
            statusOf.set(claimId, boot === 'not_ready' ? 503 : 200);
            return {
                claimId,
                cellId: 'cell-1',
                cellOwner: 'kodus',
                leaseExpiresAt: '',
                hardExpiresAt: '',
                observer: { id: 'obs', state: 'ready' },
                manifest: { expose: [{ service: 'app', port: 3000, kind: 'http' }] },
            } as any;
        },
        probe: async (claimId) => ({ http: { status: statusOf.get(claimId) ?? 200 }, vmHealth: 'ok' }) as any,
        exec: async () => ({}) as any,
        reset: async () => undefined,
        release: async (id) => {
            calls.push(`release ${id}`);
        },
    };
    return { env, calls, acquired };
}

/** Kody's answers in order (the last one repeats); records what each call was sent and the setup's stored state at that moment. */
function author(store: InMemoryEnvironmentSetupStore, ...answers: RecipeAuthorOutcome[]) {
    const calls: RecipeAuthorRequestInput[] = [];
    const seen: Array<Pick<EnvironmentSetupRecord, 'state' | 'blockers'> | undefined> = [];
    const client: RecipeAuthorClient = {
        author: async (req) => {
            calls.push(req);
            const stored = await store.get('env-1');
            seen.push(stored ? { state: stored.state, blockers: stored.blockers } : undefined);
            return answers[Math.min(calls.length - 1, answers.length - 1)];
        },
    };
    return { client, calls, seen };
}

const service = (store: InMemoryEnvironmentSetupStore, env: EnvironmentRuntime, opts: SetupOptions = {}) =>
    testSetupService({ envForSetup: () => env }, store, { authorRepairs: 2, ...opts });

const stepLabels = (rec: EnvironmentSetupRecord) => rec.steps.map((s) => `${s.name}${s.repair ? ` (repair ${s.repair})` : ''} ${s.state}`);

describe('repairs of a recipe Kody wrote, inside one setup', () => {
    it('sends a failed build back to Kody with its build lines, boots the rewrite on its own claim, and ends active with it', async () => {
        const store = new InMemoryEnvironmentSetupStore();
        const { env, calls } = fakeEnv({ first: BUILD_FAILED });
        const a = author(store, submitted(FIRST), submitted(SECOND));
        const rec = await service(store, env, { author: a.client }).run(cmd());

        expect(rec.state).toBe('active');
        expect(rec.blockers).toEqual([]);
        expect(rec.recipe).toMatchObject({ origin: 'authored', content: SECOND, files: FILES, digest: recipeDigest(SECOND, FILES), cleanBoots: 1 });
        expect(rec.failureBundle).toBeUndefined();
        // The failed recipe, its files, its notes and how its build failed, as the next setup would have sent them.
        expect(a.calls[1]).toEqual({
            organizationId: 'org-1',
            llmToken: LLM_TOKEN,
            setupKey: KEY,
            sha: SHA,
            attempt: 'repair-1',
            last: {
                recipe: FIRST,
                files: FILES,
                notes: 'Builds the app from .kodus/Dockerfile.',
                failure: { signature: 'compose_up', title: expect.any(String), evidence: expect.arrayContaining([expect.stringContaining('undefined: Handler')]) },
            },
        });
        // The product's author answers only a running setup: the record says so while Kody writes.
        expect(a.seen[1]).toEqual({ state: 'setting_up', blockers: [] });
        expect(calls).toEqual([`acquire setup:${KEY}`, `acquire setup:${KEY}:repair-1`, 'release claim-1']);
        expect(rec.repairs).toEqual([
            {
                n: 1,
                max: 2,
                blocker: { kind: 'toolchain', signature: 'compose_up', title: expect.any(String) },
                failedDigest: recipeDigest(FIRST, FILES),
                recipeDigest: recipeDigest(SECOND, FILES),
                outcome: 'booted',
                learned: { evidence: 'main.go:3:2: undefined: Handler', changed: ['.kodus/workspace.yaml'] },
                at: expect.any(String),
            },
        ]);
        expect(stepLabels(rec)).toEqual([
            'requested done',
            'resolve_ref done',
            'recipe done',
            'boot failed',
            'recipe (repair 1) done',
            'boot (repair 1) done',
            'ready (repair 1) done',
            'bake (repair 1) skipped',
            'pool (repair 1) skipped',
            'release (repair 1) done',
        ]);
        expect(rec.steps.find((s) => s.repair === 1 && s.name === 'recipe')?.detail).toMatch(/^written by Kody \(repair 1 of 2, after the boot failed on compose_up\) with 1 file under \.kodus\/ sha256:/);
        // Both boots count in Environment Health.
        expect(rec.boots?.map((b) => b.outcome)).toEqual(['failed', 'ready']);
    });

    // A repo whose docker-compose.yml points at a Dockerfile that is not there gets a recipe inferred from it; the cell
    // refuses it in seconds. The recipe was Kodus's guess, not the customer's, so Kody writes one from scratch.
    it('an inferred recipe the cell refuses before booting is replaced by one Kody writes from scratch', async () => {
        const store = new InMemoryEnvironmentSetupStore();
        const { env, calls } = fakeEnv({ first: blockedOn('toolchain', 'compose_refused', 'compose_refused: dockerfile .kodus/Dockerfile not found'), second: 'ok' });
        const a = author(store, submitted(SECOND));
        const rec = await service(store, env, { author: a.client }).run(cmd({ recipe: { path: '.kodus/workspace.yaml', sha: SHA, content: FIRST, origin: 'inferred' } }));

        expect(rec.state).toBe('active');
        expect(rec.recipe).toMatchObject({ origin: 'authored', content: SECOND });
        expect(a.calls).toHaveLength(1);
        expect(a.calls[0]).toMatchObject({ attempt: 'repair-1', sha: SHA });
        expect(a.calls[0].last).toMatchObject({ recipe: FIRST, failure: { signature: 'compose_refused' } });
        expect(calls.filter((c) => c.startsWith('acquire'))).toEqual([`acquire setup:${KEY}`, `acquire setup:${KEY}:repair-1`]);
        expect(rec.repairs).toHaveLength(1);
    });

    // The developer's own coding agent sent the recipe through the Kodus CLI (env_recipe_submit): it boots with its
    // .kodus/ files, and a failure goes back to that agent through env_blockers, never to Kody.
    it("a recipe a developer's agent sent boots with its files and, when it fails, is not rewritten by Kody", async () => {
        const store = new InMemoryEnvironmentSetupStore();
        const { env, acquired } = fakeEnv({ first: BUILD_FAILED });
        const a = author(store, submitted(SECOND));
        const rec = await service(store, env, { author: a.client }).run(
            cmd({ recipe: { path: '.kodus/workspace.yaml', sha: SHA, configurationSha: 'b'.repeat(40), content: FIRST, origin: 'submitted', files: FILES } }),
        );

        expect(rec.state).toBe('blocked');
        expect(rec.recipe).toMatchObject({ origin: 'submitted', sha: SHA, configurationSha: 'b'.repeat(40), content: FIRST, files: FILES, digest: recipeDigest(FIRST, FILES) });
        expect(acquired[0].recipe).toMatchObject({ content: FIRST, files: FILES });
        expect(a.calls).toHaveLength(0);
        expect(rec.repairs ?? []).toEqual([]);
        expect(rec.steps.find((s) => s.name === 'recipe')?.detail).toMatch(/^sent by the developer's coding agent \(not committed yet\) with 1 file under \.kodus\/ sha256:/);
    });

    it("a recipe a developer's agent sent that boots ends active and counts its clean boots", async () => {
        const store = new InMemoryEnvironmentSetupStore();
        const { env } = fakeEnv({});
        const rec = await service(store, env).run(cmd({ recipe: { path: '.kodus/workspace.yaml', sha: SHA, content: FIRST, origin: 'submitted', files: FILES } }));

        expect(rec.state).toBe('active');
        expect(rec.recipe).toMatchObject({ origin: 'submitted', cleanBoots: 1 });
    });

    // kr-mono on dev: every setup booted the inferred recipe again, failed as before, and paid Kody for the same repair.
    it("the next setup boots Kody's repair of the inferred recipe, not the inferred recipe again", async () => {
        const store = new InMemoryEnvironmentSetupStore();
        const { env, calls } = fakeEnv({ first: BUILD_FAILED, second: 'ok' });
        // Written under the current instructions, so no revision asks for it again.
        const a = author(store, { ...submitted(SECOND), authorVersion: RECIPE_AUTHOR_VERSION } as RecipeAuthorOutcome);
        const inferred = { path: '.kodus/workspace.yaml' as const, sha: SHA, content: FIRST, origin: 'inferred' as const };
        await service(store, env, { author: a.client }).run(cmd({ recipe: inferred }));
        calls.length = 0;

        const KEY2 = 'env-1:2026-11-11T13:00:00.000Z';
        const rec = await service(store, env, { author: a.client }).run(cmd({ key: KEY2, requestedAt: '2026-11-11T13:00:00.000Z', llmToken: sealSecret('kst1.setup-token', devSealKey(), KEY2), recipe: inferred }));

        expect(rec.state).toBe('active');
        expect(rec.recipe).toMatchObject({ origin: 'authored', content: SECOND });
        expect(calls.filter((c) => c.startsWith('acquire'))).toEqual([`acquire setup:${KEY2}`]);
        // Kept at the same commit: no model call.
        expect(a.calls).toHaveLength(1);
    });

    // The lineage rides on the record: the README commit after two repairs sent the inferred recipe again and Kody started over.
    describe('the inferred recipe stays replaced across setups', () => {
        const current = { version: RECIPE_AUTHOR_VERSION } as const;
        const SHA2 = 'd'.repeat(40);
        const at = (n: number) => ({ key: `env-1:2026-11-11T1${n}:00:00.000Z`, requestedAt: `2026-11-11T1${n}:00:00.000Z`, llmToken: sealSecret('kst1.setup-token', devSealKey(), `env-1:2026-11-11T1${n}:00:00.000Z`) });
        const inferredAt = (sha: string, content = FIRST) => ({ path: '.kodus/workspace.yaml' as const, sha, content, origin: 'inferred' as const });
        const FOURTH = recipe('fourth');
        const withVersion = (o: RecipeAuthorOutcome, extra: object = {}) => ({ ...o, authorVersion: current.version, ...extra }) as RecipeAuthorOutcome;

        it('boots the recipe Kody repaired twice, at a new commit, not the inferred recipe', async () => {
            const store = new InMemoryEnvironmentSetupStore();
            let a1Boots = 0;
            const base = fakeEnv({ first: BUILD_FAILED, third: 'ok' });
            const env: EnvironmentRuntime = {
                ...base.env,
                acquire: async (req) => {
                    const tag = /# (\w+)\n$/.exec(req.recipe?.content ?? '')?.[1];
                    // A1 boots in setup 1 and fails from setup 2 on.
                    if (tag === 'second' && ++a1Boots > 1) return BUILD_FAILED;
                    return base.env.acquire(req);
                },
            };
            const a = author(store, withVersion(submitted(SECOND)), withVersion(submitted(THIRD)), withVersion(submitted(THIRD), { reused: true }));
            const svc = () => service(store, env, { author: a.client });
            const s1 = await svc().run(cmd({ recipe: inferredAt(SHA) }));
            expect(s1.state).toBe('active');
            expect(s1.recipe).toMatchObject({ origin: 'authored', content: SECOND, replacesInferred: recipeDigest(FIRST) });

            const s2 = await svc().run(cmd({ ...at(3), recipe: inferredAt(SHA) }));
            expect(s2.state).toBe('active');
            expect(s2.recipe).toMatchObject({ origin: 'authored', content: THIRD, replacesInferred: recipeDigest(FIRST) });
            expect(s2.repairs?.[0].failedDigest).toBe(recipeDigest(SECOND, FILES));

            base.calls.length = 0;
            const s3 = await svc().run(cmd({ ...at(4), ref: { sha: SHA2, branch: 'main' }, recipe: inferredAt(SHA2) }));
            expect(s3.state).toBe('active');
            expect(s3.recipe).toMatchObject({ origin: 'authored', content: THIRD, replacesInferred: recipeDigest(FIRST) });
            expect(s3.repairs).toBeUndefined();
            expect(base.calls.filter((c) => c.startsWith('acquire'))).toEqual([`acquire setup:${at(4).key}`]);
        });

        it('the lineage survives a setup that keeps the recipe with no repair', async () => {
            const store = new InMemoryEnvironmentSetupStore();
            const { env } = fakeEnv({ first: BUILD_FAILED, second: 'ok' });
            const a = author(store, withVersion(submitted(SECOND)));
            const svc = () => service(store, env, { author: a.client });
            await svc().run(cmd({ recipe: inferredAt(SHA) }));
            // Kept (same commit), then kept again: no repair in either, and the inferred recipe never boots.
            const kept = await svc().run(cmd({ ...at(3), recipe: inferredAt(SHA) }));
            expect(kept.repairs).toBeUndefined();
            const again = await svc().run(cmd({ ...at(4), recipe: inferredAt(SHA) }));
            expect(again.recipe).toMatchObject({ origin: 'authored', content: SECOND, replacesInferred: recipeDigest(FIRST) });
            expect(again.repairs).toBeUndefined();
        });

        it('a different inferred recipe still boots after two repairs', async () => {
            const store = new InMemoryEnvironmentSetupStore();
            const { env } = fakeEnv({ first: BUILD_FAILED, second: 'ok', fourth: 'ok' });
            const a = author(store, withVersion(submitted(SECOND)));
            const svc = () => service(store, env, { author: a.client });
            await svc().run(cmd({ recipe: inferredAt(SHA) }));
            await svc().run(cmd({ ...at(3), recipe: inferredAt(SHA) }));
            const rec = await svc().run(cmd({ ...at(4), recipe: inferredAt(SHA, FOURTH) }));
            expect(rec.recipe).toMatchObject({ origin: 'inferred', content: FOURTH });
        });
    });

    it('a different inferred recipe (the compose changed) boots, even after Kody repaired the last one', async () => {
        const store = new InMemoryEnvironmentSetupStore();
        const { env } = fakeEnv({ first: BUILD_FAILED, second: 'ok', third: 'ok' });
        const a = author(store, submitted(SECOND));
        await service(store, env, { author: a.client }).run(cmd({ recipe: { path: '.kodus/workspace.yaml', sha: SHA, content: FIRST, origin: 'inferred' } }));

        const KEY2 = 'env-1:2026-11-11T13:00:00.000Z';
        const rec = await service(store, env, { author: a.client }).run(
            cmd({ key: KEY2, requestedAt: '2026-11-11T13:00:00.000Z', llmToken: sealSecret('kst1.setup-token', devSealKey(), KEY2), recipe: { path: '.kodus/workspace.yaml' as const, sha: SHA, content: THIRD, origin: 'inferred' as const } }),
        );

        expect(rec.recipe).toMatchObject({ origin: 'inferred', content: THIRD });
    });

    // The cell loads the compose project before building it; a build context whose Dockerfile is missing is its
    // recipe_load refusal (kind recipe_outdated), the one the customer's docker-compose.yml build: functions/Dockerfile met.
    it('an inferred recipe the cell refuses at recipe_load for a missing compose Dockerfile goes to Kody carrying the refusal', async () => {
        const store = new InMemoryEnvironmentSetupStore();
        const refusal = 'compose build context: dockerfile functions/Dockerfile not found';
        const { env } = fakeEnv({ first: blockedOn('recipe_outdated', 'recipe_load', refusal), second: 'ok' });
        const a = author(store, submitted(SECOND));
        const rec = await service(store, env, { author: a.client }).run(cmd({ recipe: { path: '.kodus/workspace.yaml', sha: SHA, content: FIRST, origin: 'inferred' } }));

        expect(a.calls).toHaveLength(1);
        expect(a.calls[0]).toMatchObject({ attempt: 'repair-1' });
        expect(rec.repairs?.[0]).toMatchObject({ blocker: { signature: 'recipe_load' } });
        expect(a.calls[0].last).toMatchObject({ recipe: FIRST, failure: { signature: 'recipe_load', evidence: [refusal] } });
        expect(rec.state).toBe('active');
        expect(rec.recipe).toMatchObject({ origin: 'authored', content: SECOND });
    });

    it('a recipe_load refusal after the repair budget is spent still ends blocked', async () => {
        const store = new InMemoryEnvironmentSetupStore();
        const { env } = fakeEnv({ first: blockedOn('recipe_outdated', 'recipe_load', 'dockerfile functions/Dockerfile not found'), second: blockedOn('recipe_outdated', 'recipe_load', 'other') });
        const a = author(store, submitted(SECOND));
        const rec = await service(store, env, { author: a.client, authorRepairs: 1 }).run(cmd({ recipe: { path: '.kodus/workspace.yaml', sha: SHA, content: FIRST, origin: 'inferred' } }));
        expect(a.calls).toHaveLength(1);
        expect(rec.state).toBe('blocked');
    });

    it('an inferred recipe is repaired no more than the cap', async () => {
        const store = new InMemoryEnvironmentSetupStore();
        const { env } = fakeEnv({ first: 'not_ready', second: 'not_ready', third: 'not_ready' });
        const a = author(store, submitted(SECOND), submitted(THIRD));
        const rec = await service(store, env, { author: a.client, authorRepairs: 1 }).run(cmd({ recipe: { path: '.kodus/workspace.yaml', sha: SHA, content: FIRST, origin: 'inferred' } }));
        expect(a.calls).toHaveLength(1);
        expect(rec.state).toBe('blocked');
    });

    it('releases the claim of a boot whose app did not answer before the rewrite boots', async () => {
        const store = new InMemoryEnvironmentSetupStore();
        const { env, calls } = fakeEnv({ first: 'not_ready' });
        const a = author(store, submitted(FIRST), submitted(SECOND));
        const rec = await service(store, env, { author: a.client }).run(cmd());
        expect(rec.state).toBe('active');
        expect(calls).toEqual([`acquire setup:${KEY}`, 'release claim-1', `acquire setup:${KEY}:repair-1`, 'release claim-2']);
        expect(rec.repairs?.[0]).toMatchObject({ blocker: { kind: 'not_ready' }, outcome: 'booted' });
    });

    it('stops at the cap: the last boot is the setup verdict, every failed claim released, the failed recipe kept for the next setup', async () => {
        const store = new InMemoryEnvironmentSetupStore();
        // Each boot fails another way: every rewrite made progress, so the cap is what stops it.
        const { env, calls } = fakeEnv({ first: blockedOn('not_ready', 'setup:not_ready:app:3000/', 'GET / answered 502'), second: blockedOn('not_ready', 'setup:not_ready:app:3000/', 'GET / answered 404'), third: 'not_ready' });
        const a = author(store, submitted(FIRST), submitted(SECOND), submitted(THIRD));
        const rec = await service(store, env, { author: a.client }).run(cmd());
        expect(a.calls).toHaveLength(3);
        expect(rec.state).toBe('blocked');
        expect(rec.blockers).toEqual([expect.objectContaining({ kind: 'not_ready' })]);
        expect(rec.recipe?.content).toBe(THIRD);
        expect(rec.repairs?.map((r) => [r.n, r.max, r.outcome])).toEqual([
            [1, 2, 'blocked'],
            [2, 2, 'blocked'],
        ]);
        // Three boots; the two that failed before a claim was ready had none to release.
        expect(calls.filter((c) => c.startsWith('acquire'))).toHaveLength(3);
        expect(calls.filter((c) => c.startsWith('release'))).toHaveLength(1);
        expect((await store.get('env-1'))?.state).toBe('blocked');
    });

    it('a repair cap of 0 turns it off', async () => {
        const store = new InMemoryEnvironmentSetupStore();
        const { env, calls } = fakeEnv({ first: BUILD_FAILED });
        const a = author(store, submitted(FIRST), submitted(SECOND));
        const rec = await service(store, env, { author: a.client, authorRepairs: 0 }).run(cmd());
        expect(rec.state).toBe('blocked');
        expect(a.calls).toHaveLength(1);
        expect(calls).toHaveLength(1);
        expect(rec.repairs).toBeUndefined();
    });

    it.each([
        ['the same recipe and files', submitted(FIRST, 'other notes'), 'identical', 'failed'],
        ['no recipe', { status: 'no_recipe', reason: 'the build needs a private module', usage: { inputTokens: 1, outputTokens: 1 } } as RecipeAuthorOutcome, 'no_recipe', 'failed'],
        ['no answer', { status: 'unavailable', code: 'llm_unavailable', message: 'the product answered 503' } as RecipeAuthorOutcome, 'unavailable', 'skipped'],
        ['a spent budget', { status: 'unavailable', code: 'llm_budget_exceeded', message: "the setup's LLM budget is spent" } as RecipeAuthorOutcome, 'budget', 'skipped'],
        ['a recipe the checks refuse', { status: 'submitted', recipe: 'version: 1\nservices: [nope]\n', usage: { inputTokens: 1, outputTokens: 1 } } as RecipeAuthorOutcome, 'refused', 'failed'],
    ])('%s from Kody stops the repairs: the failed boot stays the verdict and nothing else boots', async (_name, answer, outcome, stepState) => {
        const store = new InMemoryEnvironmentSetupStore();
        const { env, calls } = fakeEnv({ first: BUILD_FAILED });
        const a = author(store, submitted(FIRST), answer);
        const rec = await service(store, env, { author: a.client }).run(cmd());
        expect(a.calls).toHaveLength(2);
        expect(calls).toEqual([`acquire setup:${KEY}`]);
        expect(rec.state).toBe('blocked');
        expect(rec.blockers).toEqual([expect.objectContaining({ kind: 'toolchain', signature: 'compose_up' })]);
        expect(rec.recipe).toMatchObject({ content: FIRST, digest: recipeDigest(FIRST, FILES) });
        expect(rec.failureBundle).toEqual(BUILD_FAILED.blockers[0].bundle);
        expect(rec.repairs).toEqual([expect.objectContaining({ n: 1, outcome })]);
        expect(rec.steps.at(-1)).toMatchObject({ name: 'recipe', repair: 1, state: stepState });
        expect(rec.finishedAt).toBeDefined();
    });

    // kr-remix and kr-nocodb on release v1l: three recipes, three boots, the same failure each time.
    it('a rewrite that fails exactly as the recipe it replaced stops: Kody is not asked a third time', async () => {
        const store = new InMemoryEnvironmentSetupStore();
        const { env, calls } = fakeEnv({ first: 'not_ready', second: 'not_ready', third: 'not_ready' });
        const a = author(store, submitted(FIRST), submitted(SECOND), submitted(THIRD));
        const rec = await service(store, env, { author: a.client }).run(cmd());
        expect(a.calls).toHaveLength(2);
        expect(calls.filter((c) => c.startsWith('acquire'))).toHaveLength(2);
        expect(calls.filter((c) => c.startsWith('release'))).toEqual(['release claim-1', 'release claim-2']);
        expect(rec.state).toBe('blocked');
        expect(rec.recipe?.content).toBe(SECOND);
        expect(rec.repairs?.map((r) => [r.n, r.outcome])).toEqual([
            [1, 'blocked'],
            [2, 'same_failure'],
        ]);
        expect(rec.steps.at(-1)).toMatchObject({ name: 'recipe', repair: 2, state: 'failed', detail: expect.stringContaining('the same way') });
    });

    // kr-nocodb on release v1l: every rewrite's build met the same download; a build that fails on another line is progress.
    it('two builds compare by the line that names their cause, never by the catalog title every failed build shares', async () => {
        const build = (cause: string) => blockedOn('toolchain', 'compose_up', `compose_up: dockergvisor: build app: step [9/9] RUN pnpm build failed:\n  ${cause}\nerror: failed to solve: process "/bin/sh -c pnpm build" did not complete successfully: exit code: 1`);
        const nodeDownload = 'WARN  GET https://nodejs.org/download/release/v24.14.0/SHASUMS256.txt error (ECONNRESET). Will retry';
        const same = fakeEnv({ first: build(nodeDownload), second: build(nodeDownload), third: 'ok' });
        const sameStore = new InMemoryEnvironmentSetupStore();
        const stopped = await service(sameStore, same.env, { author: author(sameStore, submitted(FIRST), submitted(SECOND), submitted(THIRD)).client }).run(cmd());
        expect(stopped.repairs?.map((r) => r.outcome)).toEqual(['blocked', 'same_failure']);
        expect(stopped.repairs?.[0].blocker.cause).toContain('nodejs.org');

        const other = fakeEnv({ first: build(nodeDownload), second: build('Error: Cannot find module typescript'), third: 'ok' });
        const otherStore = new InMemoryEnvironmentSetupStore();
        const went = await service(otherStore, other.env, { author: author(otherStore, submitted(FIRST), submitted(SECOND), submitted(THIRD)).client }).run(cmd());
        expect(went.repairs?.map((r) => r.outcome)).toEqual(['blocked', 'booted']);
        expect(went.state).toBe('active');
    });

    // A pino/Fastify app logs its exit as one JSON line: its time, pid and hostname change on every boot.
    it('two boots whose cause is a structured log line compare without its time, pid and hostname', async () => {
        const exited = (time: number, pid: number, host: string) =>
            blockedOn('not_ready', 'setup:exited:web', `web exited with code 1 before it answered GET /\nLast log lines:\n{"level":50,"time":${time},"pid":${pid},"hostname":"${host}","msg":"Error: Cannot find module '/app/dist/main.js'"}`);
        const { env } = fakeEnv({ first: exited(1765450000123, 17, '3f9a2c1b7d4e'), second: exited(1765450099456, 23, '8b1e0d5c2a9f'), third: 'ok' });
        const store = new InMemoryEnvironmentSetupStore();
        const rec = await service(store, env, { author: author(store, submitted(FIRST), submitted(SECOND), submitted(THIRD)).client }).run(cmd());
        expect(rec.repairs?.[0].blocker.cause).toContain('Cannot find module');
        expect(rec.repairs?.map((r) => r.outcome)).toEqual(['blocked', 'same_failure']);
    });

    // winston's JSON and Python's asctime carry the time in other shapes: the same failure still stops.
    it.each([
        ['winston JSON', (t: string) => `{"level":"error","message":"Error: connect ECONNREFUSED 127.0.0.1:5432","timestamp":"2026-12-11T${t}Z"}`, '13:00:00.123', '13:04:12.871'],
        ['Python asctime', (t: string) => `2026-12-11 ${t} ERROR app: RuntimeError: DATABASE_URL is not set`, '13:00:00,123', '13:04:12,871'],
        ["Go's log", (t: string) => `2026/12/11 ${t} Error: dial tcp 127.0.0.1:5432: connect: connection refused`, '13:00:00', '13:04:12'],
        ["Go's log with microseconds", (t: string) => `2026/12/11 ${t} Error: dial tcp 127.0.0.1:5432: connect: connection refused`, '13:00:00.123456', '13:04:12.871002'],
        ['syslog', (t: string) => `Dec 11 ${t} web app[1]: Error: DATABASE_URL is not set`, '13:00:00', '13:04:12'],
        ['logrus text', (t: string) => `time="2026-12-11T${t}Z" level=error msg="Error: DATABASE_URL is not set"`, '13:00:00', '13:04:00'],
        ['a bracketed ISO prefix', (t: string) => `[2026-12-11T${t}Z] Error: DATABASE_URL is not set`, '13:00:00.123', '13:04:12.871'],
    ])('two boots failing the same way under %s stop on the same failure', async (_label, line, t1, t2) => {
        const exited = (t: string) => blockedOn('not_ready', 'setup:exited:web', `web exited with code 1 before it answered GET /\nLast log lines:\n${line(t)}`);
        const { env } = fakeEnv({ first: exited(t1), second: exited(t2), third: 'ok' });
        const store = new InMemoryEnvironmentSetupStore();
        const rec = await service(store, env, { author: author(store, submitted(FIRST), submitted(SECOND), submitted(THIRD)).client }).run(cmd());
        expect(rec.repairs?.map((r) => r.outcome)).toEqual(['blocked', 'same_failure']);
    });

    // A repair that fixed the first failure leaves a cause that differs only in a short number: it is progress.
    it.each([
        ['an exit code', 'error Command failed with exit code 137.', 'error Command failed with exit code 1.'],
        ['a version', "ERROR: Package 'app' requires a different Python: 3.8.18 not in '>=3.10'", "ERROR: Package 'app' requires a different Python: 3.9.19 not in '>=3.10'"],
    ])('two builds whose causes differ only in %s are not the same failure', async (_label, first, second) => {
        const build = (cause: string) => blockedOn('toolchain', 'compose_up', `compose_up: dockergvisor: build app: step [9/9] RUN yarn build failed:\n  ${cause}\nerror: failed to solve: process "/bin/sh -c yarn build" did not complete successfully: exit code: 1`);
        const { env } = fakeEnv({ first: build(first), second: build(second), third: 'ok' });
        const store = new InMemoryEnvironmentSetupStore();
        const rec = await service(store, env, { author: author(store, submitted(FIRST), submitted(SECOND), submitted(THIRD)).client }).run(cmd());
        expect(rec.repairs?.map((r) => r.outcome)).toEqual(['blocked', 'booted']);
    });

    it('a rewrite back to a recipe that already failed in this setup stops too', async () => {
        const store = new InMemoryEnvironmentSetupStore();
        // The second boot fails another way, so it is the answer, not the failure, that stops it.
        const { env } = fakeEnv({ first: 'not_ready', second: blockedOn('not_ready', 'setup:not_ready:app:3000/health', 'GET /health on app:3000 answered 404') });
        const a = author(store, submitted(FIRST), submitted(SECOND), submitted(FIRST));
        const rec = await service(store, env, { author: a.client }).run(cmd());
        expect(rec.repairs?.map((r) => r.outcome)).toEqual(['blocked', 'identical']);
        expect(rec.recipe?.content).toBe(SECOND);
    });

    describe('is never made', () => {
        const noRepair = async (boot: Boot, over: Partial<RuntimeEnvironmentSetupRequested> = {}, opts: SetupOptions = {}) => {
            const store = new InMemoryEnvironmentSetupStore();
            const { env, calls } = fakeEnv({ first: boot, none: boot });
            const a = author(store, submitted(FIRST), submitted(SECOND));
            const rec = await service(store, env, { author: a.client, ...opts }).run(cmd(over));
            expect(rec.state).toBe('blocked');
            expect(rec.repairs).toBeUndefined();
            expect(rec.steps.some((s) => s.repair)).toBe(false);
            expect(calls.filter((c) => c.startsWith('acquire'))).toHaveLength(1);
            return { rec, a };
        };

        it('for a recipe the customer committed', async () => {
            const repo = await noRepair('not_ready', { recipe: { path: '.kodus/workspace.yaml', sha: SHA, content: FIRST } });
            expect(repo.a.calls).toHaveLength(0);
        });

        it.each([
            ['the platform', blockedOn('platform', 'builder_failed')],
            ['no room on any cell', capacityBlocked({ refused: 'no_capacity' })],
            ['no room for the org', capacityBlocked({ refused: 'org_capacity', cap: 8, open: 8 })],
            ['a machine size no cell grants', blockedOn('resources', 'size_unavailable')],
            ['the boot outliving the setup', blockedOn('resources', 'boot_timeout', 'the boot did not finish in 44 min, the most a setup waits')],
            ['the machine memory', blockedOn('resources', 'out_of_memory', 'the build was killed: memory passed 4g')],
            ['the memory one build got', blockedOn('resources', 'build_out_of_memory', 'build api passed 3072m, the memory each build got (Small)')],
            ['a credential sent out', blockedOn('security_violation', 'canary_egress')],
            ['no cell connected', blockedOn('platform', 'cell_unavailable')],
        ])('after a failure on %s', async (_name, boot) => {
            const { a } = await noRepair(boot);
            expect(a.calls).toHaveLength(1);
        });

        it('after an outbound host an admin approves', async () => {
            const denied: Blocked = {
                status: 'blocked',
                blockers: [{ ...BUILD_FAILED.blockers[0], bundle: { ...BUILD_FAILED.blockers[0].bundle!, deniedEgress: [{ host: 'api.stripe.com', port: 443, at: '2026-11-11T12:00:30Z' }] } }],
            };
            const { a } = await noRepair(denied);
            expect(a.calls).toHaveLength(1);
        });

        it('under a diagnostic hold, or with a dev override', async () => {
            await noRepair('not_ready', { diagnosticHold: true });
            const dev = await noRepair('not_ready', {}, { devSha: SHA });
            expect(dev.a.calls).toHaveLength(0);
        });

        it('when the cell lost the claim mid-boot (a platform throw)', async () => {
            const { a } = await noRepair(() => {
                throw Object.assign(new Error('no cell is connected'), { code: 'cell_unavailable' });
            });
            expect(a.calls).toHaveLength(1);
        });
    });

    it('a cancelled setup stops between attempts, before Kody is asked again, without closing the setup', async () => {
        const store = new InMemoryEnvironmentSetupStore();
        const { env, calls } = fakeEnv({ first: BUILD_FAILED });
        const a = author(store, submitted(FIRST), submitted(SECOND));
        const controller = new AbortController();
        const cancelled = Object.assign(new Error('workflow cancelled'), { name: 'DBOSWorkflowCancelledError' });
        const step: SetupStepRunner = async (name, fn) => {
            // The cancel lands while the first boot fails.
            if (name === 'boot:progress') controller.abort(cancelled);
            return fn();
        };
        await expect(service(store, env, { author: a.client }).run(cmd(), step, () => controller.signal)).rejects.toBe(cancelled);
        expect(a.calls).toHaveLength(1);
        expect(calls).toEqual([`acquire setup:${KEY}`]);
        expect((await store.get('env-1'))?.state).toBe('setting_up');
    });

    it('gives every attempt its own claim and step names, the same on every run, and a replay asks Kody and boots nothing twice', async () => {
        const record = async (runner?: (names: string[]) => SetupStepRunner) => {
            const store = new InMemoryEnvironmentSetupStore();
            const f = fakeEnv({ first: 'not_ready', second: BUILD_FAILED });
            const a = author(store, submitted(FIRST), submitted(SECOND), submitted(THIRD));
            const names: string[] = [];
            const step: SetupStepRunner = runner ? runner(names) : (name, fn) => (names.push(name), fn());
            const rec = await service(store, f.env, { author: a.client, now: () => new Date('2026-11-11T12:00:00Z') }).run(cmd(), step);
            return { names, rec, a, f };
        };
        const once = await record();
        const again = await record();
        expect(once.rec.state).toBe('active');
        expect(once.names).toEqual(again.names);
        expect(new Set(once.names).size).toBe(once.names.length);
        expect(once.f.acquired.map((r) => r.idempotencyKey)).toEqual([`setup:${KEY}`, `setup:${KEY}:repair-1`, `setup:${KEY}:repair-2`]);
        // Each call to Kody names its attempt, the same on every run: the product answers a repeat with what it stored, not a second run.
        expect(once.a.calls.map((c) => c.attempt)).toEqual(['author-0', 'repair-1', 'repair-2']);

        // A DBOS-like runner: results recorded by position, replayed on recovery.
        const log: unknown[] = [];
        const dbos = (crashAfter?: string) => (names: string[]): SetupStepRunner => {
            let i = 0;
            return async (name, fn) => {
                const at = i++;
                names.push(name);
                if (at < log.length) return log[at] as any;
                const out = await fn();
                log.push(out);
                if (name === crashAfter) throw Object.assign(new Error('worker killed'), { name: 'WorkerKilledCancel' });
                return out;
            };
        };
        const store = new InMemoryEnvironmentSetupStore();
        const f = fakeEnv({ first: 'not_ready', second: BUILD_FAILED });
        const a = author(store, submitted(FIRST), submitted(SECOND), submitted(THIRD));
        const svc = service(store, f.env, { author: a.client });
        const names: string[] = [];
        await expect(svc.run(cmd(), dbos('boot:repair:1')(names))).rejects.toThrow('worker killed');
        const rec = await svc.run(cmd(), dbos()([]));
        expect(rec).toMatchObject({ state: 'active', recipe: { content: THIRD } });
        expect(a.calls).toHaveLength(3);
        expect(f.acquired).toHaveLength(3);
    });

    it('a setup that needs no repair records exactly what it did before, whatever the cap', async () => {
        const run = async (boot: Boot, authorRepairs: number, over: Partial<RuntimeEnvironmentSetupRequested> = {}) => {
            const store = new InMemoryEnvironmentSetupStore();
            const { env, calls } = fakeEnv({ first: boot, none: boot });
            const a = author(store, submitted(FIRST), submitted(SECOND));
            const names: string[] = [];
            const step: SetupStepRunner = (name, fn) => (names.push(name), fn());
            const rec = await service(store, env, { author: a.client, authorRepairs, now: () => new Date('2026-11-11T12:00:00Z') }).run(cmd(over), step);
            return JSON.stringify({ rec, saved: store.saved, names, calls, asked: a.calls });
        };
        for (const [boot, over] of [
            ['ok', {}],
            [blockedOn('platform', 'builder_failed'), {}],
            [blockedOn('resources', 'boot_timeout'), {}],
            ['not_ready', { recipe: { path: '.kodus/workspace.yaml', sha: SHA, content: FIRST } }],
        ] as const) {
            expect(await run(boot, 2, over)).toBe(await run(boot, 0, over));
        }
    });
});

describe('repairFailureOf', () => {
    const blocked = (b: { kind: string; signature: string; message: string }, over: Partial<EnvironmentSetupRecord> = {}): EnvironmentSetupRecord => ({
        environmentId: 'env-1',
        organizationId: 'org-1',
        repositoryId: 'repo-1',
        key: KEY,
        state: 'blocked',
        steps: [],
        blockers: [{ ...b, at: '2026-11-11T12:05:00Z' }],
        requestedAt: '2026-11-11T12:00:00Z',
        updatedAt: '2026-11-11T12:05:00Z',
        refSource: 'default_branch',
        recipe: { path: '.kodus/workspace.yaml', sha: SHA, state: 'found', origin: 'authored', content: FIRST, digest: recipeDigest(FIRST) },
        ...over,
    });

    // G1: a registry refused to the image build is Kody's to repair: its next Dockerfile declares the mirror's build
    // args (declareMirrorBuildArgs), unlike a host only an owner can allow (external_service:egress).
    it('repairs a build that reached a registry itself, never a machine that needs an approval', () => {
        const bundle = (host: string) => ({
            services: [{ name: 'kodus-boot', state: 'exited' as const, logTail: ['#9 [api 4/8] RUN npm ci', '#9 ERROR: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1'] }],
            ports: [], disk: [], deniedEgress: [{ host, port: 443, at: '2026-11-11T12:05:00Z' }], redactions: 0, truncated: false, collectedAt: '2026-11-11T12:05:00Z',
        });
        const b = { kind: 'toolchain', signature: 'compose_up', message: 'compose up: exit 1' };
        expect(repairFailureOf(blocked(b, { failureBundle: bundle('registry.npmjs.org') }))).toMatchObject({ failure: { signature: 'external_service:build_egress:registry.npmjs.org' } });
        expect(repairFailureOf(blocked(b, { failureBundle: { ...bundle('api.vendor.example'), services: [] } }))).toBeUndefined();
    });

    // kr-mono on dev: a Prisma checksum the cell's mirror did not serve sent the inferred recipe to Kody, who rewrote it four
    // times for nine minutes; no recipe gets past a rule the mirror lacks.
    it("never repairs a download the cell's artifact mirror did not serve", () => {
        const b = { kind: 'toolchain', signature: 'compose_up', message: 'compose up: exit 1' };
        const bundle = {
            services: [{ name: 'boot output', state: 'failed' as const, logTail: ['#22 4.411 Error: Failed to fetch sha256 checksum at http://mirror.cell.internal:8080/artifacts/prisma/all_commits/605197351a3c8bdd595af2d2a9bc3025bca48ea2/linux-arm64-openssl-3.0.x/schema-engine.sha256 - 404 Not Found'] }],
            ports: [], disk: [], deniedEgress: [], redactions: 0, truncated: false, collectedAt: '2026-11-24T23:53:13Z',
        };
        expect(repairFailureOf(blocked(b, { failureBundle: bundle }))).toBeUndefined();
    });

    it('is the failure the next setup would send back, for an authored recipe that failed on its own account', () => {
        expect(repairFailureOf(blocked({ kind: 'resources', signature: 'image_too_large', message: 'the image is 31 GB' }))).toMatchObject({ kind: 'resources', failure: { signature: 'image_too_large' } });
        expect(repairFailureOf(blocked({ kind: 'toolchain', signature: 'compose_refused', message: 'privileged: true is refused' }))).toMatchObject({ failure: { signature: 'compose_refused' } });
    });

    const TIMEOUT = { kind: 'resources', signature: 'boot_timeout', message: 'the boot did not come up within 30 minutes' };
    const timedOut = (phases: Array<{ name: string; ms: number; running?: true }> | undefined, over: Partial<EnvironmentSetupRecord> = {}) =>
        blocked(TIMEOUT, { steps: [{ name: 'boot', state: 'failed', startedAt: '2026-11-11T12:00:00Z', ...(phases ? { phases } : {}) }], ...over });

    it("a boot that ran out of time in the recipe's own build goes back to Kody with the slowest steps, so the Dockerfile can be restructured", () => {
        // twenty: node_modules copied between stages, then a workspace install.
        expect(repairFailureOf(timedOut([
            { name: 'COPY /app/node_modules /app/node_modules', ms: 439_500 },
            { name: 'yarn workspaces', ms: 169_000 },
            { name: 'pull node:22', ms: 21_000 },
        ]))).toEqual({
            kind: 'resources',
            failure: {
                signature: 'boot_timeout',
                title: "The build did not finish within the setup's limit",
                evidence: ['COPY /app/node_modules /app/node_modules: 439.5 s', 'yarn workspaces: 169.0 s', 'pull node:22: 21.0 s'],
            },
        });
        // cal.com: exporting the layers of what the install put in the image.
        expect(repairFailureOf(timedOut([
            { name: 'export layers', ms: 1_260_400, running: true },
            { name: 'yarn install', ms: 1_005_300 },
            { name: 'docker load', ms: 61_000 },
        ]))?.failure.evidence).toEqual(['export layers: 1260.4 s (still running at the limit)', 'yarn install: 1005.3 s', 'docker load: 61.0 s']);
    });

    it('a boot that ran out of time pulling base images, exporting alone, or with no phases recorded is no recipe failure to repair', () => {
        expect(repairFailureOf(timedOut([{ name: 'pull nvidia/cuda:12', ms: 1_500_000 }, { name: 'yarn install', ms: 90_000 }]))).toBeUndefined();
        expect(repairFailureOf(timedOut([{ name: 'export layers', ms: 1_200_000 }, { name: 'pull node:22', ms: 300_000 }, { name: 'docker load', ms: 90_000 }]))).toBeUndefined();
        expect(repairFailureOf(timedOut(undefined))).toBeUndefined();
    });

    it("a timeout is repaired at most once per setup: each try costs the setup's whole limit", () => {
        const phases = [{ name: 'yarn install', ms: 1_700_000 }];
        const repairs = [{ n: 1, max: 2, blocker: { kind: 'resources', signature: 'boot_timeout', title: 'x' }, failedDigest: 'sha256:a', outcome: 'blocked' as const, at: '2026-11-11T12:30:00Z' }];
        expect(repairFailureOf(timedOut(phases))).toBeDefined();
        expect(repairFailureOf(timedOut(phases, { repairs }))).toBeUndefined();
    });

    it('is none for an active setup, a dev override or another origin', () => {
        const b = { kind: 'toolchain', signature: 'compose_up', message: 'boom' };
        expect(repairFailureOf(blocked(b, { state: 'active' }))).toBeUndefined();
        expect(repairFailureOf(blocked(b, { refSource: 'dev_override' }))).toBeUndefined();
        // The customer's own committed recipe (no origin on the record) is theirs to fix.
        expect(repairFailureOf(blocked(b, { recipe: { path: '.kodus/workspace.yaml', sha: SHA, state: 'found', content: FIRST, digest: 'sha256:x' } }))).toBeUndefined();
        // An inferred one is Kodus's own guess: Kody writes another.
        expect(repairFailureOf(blocked(b, { recipe: { path: '.kodus/workspace.yaml', sha: SHA, state: 'found', origin: 'inferred', content: FIRST, digest: 'sha256:x' } }))).toBeDefined();
    });
});

// The cell revokes a repository token right after its first download, so the
// boot of Kody's rewrite downloads with fresh tokens the product mints for
// this setup (twenty: the repair boot failed in 2 s on `download status 401`).
describe("the boot of Kody's rewrite downloads with fresh tokens", () => {
    const FIRST_TOKEN = sealSecret('ghs_first', devSealKey(), KEY);
    const FRESH_TOKEN = sealSecret('ghs_fresh', devSealKey(), KEY);
    const MEMBER_TOKEN = sealSecret('ghs_member_first', devSealKey(), KEY);
    const FRESH_MEMBER = sealSecret('ghs_member_fresh', devSealKey(), KEY);
    const workspace = [
        { repositoryId: 'repo-1', fullName: 'acme/shop', alias: 'shop', role: 'primary' as const, sha: SHA, branch: 'main', sealedRepoToken: FIRST_TOKEN },
        { repositoryId: 'repo-2', fullName: 'acme/billing', alias: 'billing', role: 'member' as const, sha: 'd'.repeat(40), branch: 'main', sealedRepoToken: MEMBER_TOKEN },
    ];
    const run = async (tokens: SetupOptions['repoTokens'], over: Partial<RuntimeEnvironmentSetupRequested> = {}) => {
        const store = new InMemoryEnvironmentSetupStore();
        const { env, calls } = fakeEnv({ first: BUILD_FAILED });
        const a = author(store, submitted(FIRST), submitted(SECOND));
        const boots: Array<{ token: string; workspace?: unknown }> = [];
        const rec = await testSetupService(
            { envForSetup: (input) => (boots.push({ token: input.sealedRepoToken, workspace: input.workspace }), env) },
            store,
            // The request was just made: its first boot downloads with the command's tokens.
            { authorRepairs: 2, author: a.client, now: clockFrom(cmd().requestedAt), ...(tokens ? { repoTokens: tokens } : {}) },
        ).run(cmd({ repoToken: FIRST_TOKEN, ...over }));
        return { rec, calls, a, boots };
    };

    it('asks the product for this setup and boots the rewrite with the tokens it answers', async () => {
        const asked: unknown[] = [];
        const { rec, boots } = await run({ refresh: async (req) => (asked.push(req), { status: 'issued', repoToken: FRESH_TOKEN, workspace: [{ repositoryId: 'repo-2', sealedRepoToken: FRESH_MEMBER }] }) }, { workspace });

        expect(rec.state).toBe('active');
        expect(asked).toEqual([{ organizationId: 'org-1', llmToken: LLM_TOKEN, setupKey: KEY, attempt: 'repair-1' }]);
        expect(boots.map((b) => b.token)).toEqual([FIRST_TOKEN, FRESH_TOKEN]);
        expect(boots[1].workspace).toMatchObject({ primary: { base: { sealedToken: FRESH_TOKEN } }, members: [{ alias: 'billing', base: { sealedToken: FRESH_MEMBER } }] });
    });

    it('stops with a plain reason when no fresh token is to be had, and Kody is not asked to rewrite', async () => {
        for (const tokens of [undefined, { refresh: async () => ({ status: 'unavailable' as const, message: 'the product answered 404' }) }]) {
            const { rec, calls, a } = await run(tokens);

            expect(a.calls).toHaveLength(1);
            expect(calls.filter((c) => c.startsWith('acquire'))).toHaveLength(1);
            expect(rec.state).toBe('blocked');
            expect(rec.blockers).toEqual([expect.objectContaining({ kind: 'toolchain', signature: 'compose_up' })]);
            expect(rec.repairs).toEqual([expect.objectContaining({ n: 1, outcome: 'no_token' })]);
            expect(rec.steps.at(-1)?.detail).toMatch(/^Kody's rewrite was not asked: a new boot could not download the repository again/);
        }
    });
});

// What a repair that boots proves stays for the next repository of the organization: Kody's own notes of the
// fix and the files it changed, never the repository's content (the author reads them as data, scoped by org).
describe('a repair that boots becomes a lesson of the organization', () => {
    const IGNORED = ['#12 [app 4/6] COPY cypress ./cypress', "find: 'cypress/e2e': No such file or directory", 'cannot reach the registry with key AKIAIOSFODNN7EXAMPLE'];
    const FAILED: Blocked = { ...BUILD_FAILED, blockers: [{ ...BUILD_FAILED.blockers[0], bundle: { ...BUILD_FAILED.blockers[0].bundle!, services: [{ name: 'app', state: 'exited (1)', logTail: IGNORED }] } }] };
    const REWRITTEN_FILES = [{ path: '.kodus/compose.yaml', content: 'services:\n  app:\n    build: { context: ., dockerfile: .kodus/Dockerfile }\n    volumes: [./cypress:/app/cypress:ro]\n' }];

    const run = async (boots: Record<string, Boot>, answers: RecipeAuthorOutcome[], lessons = new InMemoryLessonStore()) => {
        const store = new InMemoryEnvironmentSetupStore();
        const { env } = fakeEnv(boots);
        const a = author(store, ...answers);
        const rec = await service(store, env, { author: a.client, lessons: { store: lessons, approvedHosts: async () => [] } }).run(cmd());
        return { rec, lessons: [...lessons.byId.values()] };
    };

    it('records what failed and what Kody changed, scoped to the organization', async () => {
        const { rec, lessons } = await run(
            { first: FAILED },
            [submitted(FIRST), { status: 'submitted', recipe: SECOND, files: REWRITTEN_FILES, notes: 'The .dockerignore excluded cypress/, so ./cypress is mounted read-only into the e2e service.', usage: { inputTokens: 900, outputTokens: 80 } }],
        );

        expect(rec.state).toBe('active');
        expect(lessons).toHaveLength(1);
        const [l] = lessons;
        expect(l).toMatchObject({
            organizationId: 'org-1',
            scope: 'repo',
            repositoryId: 'repo-1',
            signature: 'compose_up',
            state: 'active',
            repair: {
                notes: 'The .dockerignore excluded cypress/, so ./cypress is mounted read-only into the e2e service.',
                changed: ['.kodus/compose.yaml', '.kodus/workspace.yaml'],
            },
        });
        expect(l.repair?.evidence).toEqual(expect.any(String));
        // A secret in the failure's lines never reaches the lesson; neither does the repository's content.
        expect(JSON.stringify(l)).not.toContain('AKIAIOSFODNN7EXAMPLE');
        expect(JSON.stringify(l)).not.toContain('FROM ');
    });

    it('records nothing when the rewrite does not boot or the setup stays blocked', async () => {
        const second = await run({ first: FAILED, second: blockedOn('toolchain', 'compose_up', 'compose_up: another way'), third: blockedOn('toolchain', 'compose_up', 'compose_up: yet another') }, [submitted(FIRST), submitted(SECOND), submitted(THIRD)]);
        expect(second.rec.state).toBe('blocked');
        expect(second.lessons).toEqual([]);
        const nothing = await run({ first: 'ok' }, [submitted(FIRST)]);
        expect(nothing.lessons).toEqual([]);
    });
});
