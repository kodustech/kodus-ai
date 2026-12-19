import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { InMemoryRunTargetStore } from '@libs/runtime-publish/testing';

import { MergeUnavailableCheck } from '../infrastructure/merge-unavailable-check';
import { RuntimeSuiteRequester, suiteCiId } from '../application/suite-requester.service';
import type { ProductEnvironment, RuntimeGitPort } from '../domain/ports';
import { FakeOutbox, NOW, ORG, REPO, SHA, TEAM, clock, config, openSealed, runtimeReleaseGate } from './fixtures';

jest.mock('@libs/core/log/logger', () => ({ createLogger: () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }) }));

// docs/runtime/e2e-suites.md sections 2.2 and 11: CI mode. A pull request asks for the suite: a command with the PR's files and
// one sealed download token per claim, and the publish target the suite's check is written under. No Kody verdict, no probes.

const MAIN = 'd'.repeat(40);
const HEAD = SHA;
const BASE = 'b'.repeat(40);
const SUITE = 'suite:\n  runner: cypress\n  command: npx cypress run --spec "{specs}"\n  specs: "cypress/e2e/**/*.cy.ts"\n  shards: 2\n';
const recipe = `version: 1\nservices:\n  compose:\n    public: app\n${SUITE}`;
const env = (patch: Partial<ProductEnvironment> = {}): ProductEnvironment => ({ environmentId: 'env-1', organizationId: ORG, teamId: TEAM, repositoryId: REPO, repositoryName: 'acme/shop', state: 'active', createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), ...patch });

function world(o: { mergeCheck?: Pick<MergeUnavailableCheck, 'publish'>; revisionCommands?: boolean; exists?: (org: string, id: string) => Promise<boolean>; head?: Partial<Awaited<ReturnType<RuntimeGitPort['getPullRequestHead']>> & object> | null; recipe?: string | null; setupSha?: string | null; setupRecipe?: { content: string; origin: string; sha?: string }; released?: boolean; noGate?: boolean; truncated?: boolean; diff?: Array<{ path: string; previousPath?: string }>; removed?: string[]; siblings?: ProductEnvironment[]; compare?: unknown; git?: Record<string, unknown> } = {}) {
    const outbox = new FakeOutbox();
    const targets = new InMemoryRunTargetStore();
    const issued: string[] = [];
    const compared: unknown[] = [];
    const git = {
        getPullRequestHead: async () => (o.head === null ? null : { headSha: HEAD, baseSha: BASE, fork: false, state: 'open', ...o.head }),
        getPullRequestDiff: async () => ({ files: (o.diff ?? [{ path: 'src/a.ts' }, { path: 'src/new.ts', previousPath: 'src/old.ts' }]).map((f) => ({ patch: '', ...f })), truncated: !!o.truncated, ...(o.removed ? { removedFiles: o.removed } : {}) }),
        readFileAtCommit: async () => (o.recipe === undefined ? recipe : o.recipe),
        ...(o.git ?? {}),
        ...(o.compare === 'absent' ? {} : { compareWithMain: async (i: unknown) => (compared.push(i), o.compare === 'throws' ? Promise.reject(new Error('git api down')) : ('compare' in o ? o.compare : { mergeBase: BASE, behindBy: 1 })) }),
    } as unknown as RuntimeGitPort;
    const tokens = { issue: async () => (issued.push('t'), `ghs_${issued.length}`) };
    const setups = { get: jest.fn(async () => (o.setupSha === null ? null : { sha: o.setupSha ?? MAIN, ...(o.setupRecipe ? { recipe: { path: '.kodus/workspace.yaml', state: 'found', sha: o.setupRecipe.sha ?? o.setupSha ?? MAIN, content: o.setupRecipe.content, origin: o.setupRecipe.origin } } : {}) })) };
    const store = { get: async () => env(), listByRepository: async () => o.siblings ?? [env()] };
    const step = new RuntimeSuiteRequester(store as any, git, tokens, outbox as any, clock, config({ revisionCommands: o.revisionCommands ?? true }), setups as any, targets, { findTypeIntegration: async () => PlatformType.GITHUB }, o.noGate ? undefined : runtimeReleaseGate(o.released ?? true), undefined, undefined, o.exists ? { exists: o.exists } : undefined, o.mergeCheck);
    return { step, outbox, targets, issued, compared, setups };
}
const commands = (ob: FakeOutbox) => ob.rows.filter((r) => r.payload.event_name === 'runtime.suite.requested').map((r) => r.payload.payload);

describe('asking for the suite of a pull request (CI mode)', () => {
    it.each([true, false])('reports a missing merge on the head without issuing a token (checks API %s)', async available => {
        const checks = {
            isChecksApiAvailable: jest.fn().mockResolvedValue(available),
            findCheckRun: jest.fn().mockResolvedValue(null),
            createCheckRun: jest.fn().mockResolvedValue(23),
            updateCheckRun: jest.fn().mockResolvedValue(true),
            createCommitStatus: jest.fn().mockResolvedValue('posted'),
        };
        const catalog = { list: async () => ({ teamId: TEAM, repositories: [
            { repositoryId: REPO, repositoryName: 'acme/shop', integrationId: 'conn', github: true },
        ] }) };
        const w = world({ mergeCheck: new MergeUnavailableCheck(catalog, checks) });
        expect(await w.step.requestCi({ environment: env({ suiteCiPolicy: { merge: true } }), prNumber: 42, ...(available ? { expectedHead: HEAD } : {}) }))
            .toEqual({ status: 'skipped', reason: 'merge_unavailable' });
        expect(commands(w.outbox)).toEqual([]);
        expect(w.issued).toEqual([]);
        if (available) {
            expect(checks.createCheckRun.mock.calls[0][0].headSha).toBe(HEAD);
            expect(checks.updateCheckRun.mock.calls[0][0].conclusion).toBe('FAILURE');
        } else {
            expect(checks.createCommitStatus.mock.calls[0][0].sha).toBe(HEAD);
            expect(checks.createCommitStatus.mock.calls[0][0].conclusion).toBe('FAILURE');
        }
    });

    it('keeps legacy manual commands valid and refuses a merge checkout during rollout', async () => {
        const w = world({ revisionCommands: false, head: { mergeSha: 'f'.repeat(40) } });
        const request = { environment: env(), prNumber: 42, askedBy: '4' };
        await w.step.requestCi(request);
        expect(commands(w.outbox)[0]).not.toHaveProperty('manualCi');
        expect(await w.step.requestCi({ ...request, environment: env({ suiteCiPolicy: { merge: true } }) }))
            .toEqual({ status: 'skipped', reason: 'worker_upgrade_required' });
        expect(commands(w.outbox)).toHaveLength(1);
    });

    it('keys a manual merge request by both the comment and the tested merge', () => {
        const id = (merge: string) => suiteCiId(env(), 42, HEAD, '4', undefined, merge);
        expect(id(BASE)).not.toBe(id(MAIN));
        expect(id(BASE)).toBe(id(BASE));
    });

    it('checks out the exact test merge while retaining the current head and deduplicates only the same merge', async () => {
        const head = { mergeSha: 'e'.repeat(40) };
        const stored = new Set<string>();
        const w = world({ head, exists: async (_, id) => stored.has(id) });
        const request = { environment: { ...env(), suiteCiPolicy: { merge: true, paths: ['src/**'] } }, prNumber: 42 };
        await w.step.requestCi(request);
        const first = commands(w.outbox)[0];
        expect(first).toMatchObject({ mergeSha: head.mergeSha, prSha: HEAD });
        stored.add(first.suiteRunId);
        expect(await w.step.requestCi(request)).toMatchObject({ reason: 'already_requested' });
        head.mergeSha = 'f'.repeat(40);
        await w.step.requestCi(request);
        expect(commands(w.outbox)[1].suiteRunId).not.toBe(first.suiteRunId);
        expect(await world().step.requestCi(request)).toMatchObject({ reason: 'merge_unavailable' });
    });

    it('distinguishes a pending GitHub merge from a conflict after the short retry window', async () => {
        jest.useFakeTimers();
        try {
            const w = world({ head: { mergePending: true } });
            const result = w.step.requestCi({ environment: { ...env(), suiteCiPolicy: { merge: true } }, prNumber: 42 });
            await jest.advanceTimersByTimeAsync(5000);
            expect(await result).toEqual({ status: 'skipped', reason: 'merge_pending' });
            expect(w.issued).toHaveLength(0);
        } finally {
            jest.useRealTimers();
        }
    });

    it('runs when the base workflow cannot be read', async () => {
        const workflow = '.github/workflows/e2e.yml';
        const readFileAtCommit = jest.fn(async ({ path }: { path: string }) => {
            if (path === workflow) throw new Error('Git unavailable');
            return recipe;
        });
        const w = world({ git: { readFileAtCommit } });
        expect(await w.step.requestCi({ environment: { ...env(), suiteCiPolicy: { workflow } }, prNumber: 42 })).toEqual({ status: 'requested', suiteRunId: suiteCiId(env(), 42, HEAD) });
        expect(readFileAtCommit).toHaveBeenCalledWith(expect.objectContaining({ path: workflow, sha: BASE }));
    });

    it('filters before issuing tokens but never skips uncertain diffs, renames, removals or manual requests', async () => {
        const request = { environment: { ...env(), suiteCiPolicy: { paths: ['dashboard/**'] } }, prNumber: 42 };
        const w = world({ head: { changedFilesCount: 2 } });
        expect(await w.step.requestCi(request)).toMatchObject({ reason: 'outside_paths' });
        expect(w.issued).toHaveLength(0);
        expect(await w.step.requestCi({ ...request, askedBy: '22' })).toMatchObject({ status: 'requested' });
        expect(commands(w.outbox)[0].manualCi).toBe(true);
        for (const fixture of [{}, { truncated: true }, { diff: [] }, { head: { changedFilesCount: 99 } }, { diff: [{ path: 'docs/file', previousPath: 'dashboard/page' }] }, { removed: ['dashboard/page'] }]) {
            expect(await world(fixture).step.requestCi(request)).toMatchObject({ status: 'requested' });
        }
    });

    it("an environment sharing its repository runs its suite only for the PRs its scope covers, under its own check; a person who asked always gets it", async () => {
        const scoped = env({ name: 'mobile', scope: { paths: ['apps/mobile/**'] } });
        const outside = world({ diff: [{ path: 'legacy/app/a.ts' }] });
        expect(await outside.step.requestCi({ environment: scoped, prNumber: 42 })).toEqual({ status: 'skipped', reason: 'outside_scope' });
        expect(outside.issued).toHaveLength(0);
        // Decided before this environment's setup or recipe is read.
        expect(outside.setups.get).not.toHaveBeenCalled();
        expect(await outside.step.requestCi({ environment: scoped, prNumber: 42, askedBy: '22' })).toMatchObject({ status: 'requested' });
        const inside = world({ diff: [{ path: 'apps/mobile/waiter/a.tsx' }], siblings: [env({ environmentId: 'env-old', createdAt: '2026-01-01T00:00:00.000Z' }), scoped] });
        const result = await inside.step.requestCi({ environment: scoped, prNumber: 42 });
        expect(result).toMatchObject({ status: 'requested' });
        expect((await inside.targets.get((result as { suiteRunId: string }).suiteRunId))!.publishEnvironment).toEqual({ key: expect.stringMatching(/^[0-9a-f]{16}$/), name: 'mobile' });
    });

    it('pins the approved revision, deduplicates repeated reviews and reruns after a base change', async () => {
        const head = { baseSha: BASE };
        const stored = new Set<string>();
        const w = world({ head, exists: async (_, id) => stored.has(id) });
        const input = { environment: { ...env(), suiteCiEvents: ['approved'] as ProductEnvironment['suiteCiEvents'] }, prNumber: 42, eventHead: HEAD };
        expect(await w.step.requestCi({ ...input, eventHead: MAIN })).toMatchObject({ reason: 'head_changed' });
        expect(await w.step.requestCi(input)).toMatchObject({ status: 'requested' });
        stored.add(commands(w.outbox)[0].suiteRunId);
        expect(await w.step.requestCi(input)).toMatchObject({ reason: 'already_requested' });
        head.baseSha = MAIN;
        expect(await w.step.requestCi(input)).toMatchObject({ status: 'requested' });
        expect(commands(w.outbox)).toHaveLength(2);
        expect(stored.has(commands(w.outbox)[1].suiteRunId)).toBe(false);
    });

    it('a webhook arriving after recovery does not issue more tokens or queue the same suite again', async () => {
        const stored = new Set<string>();
        const exists = jest.fn(async (org: string, id: string) => org === ORG && stored.has(id));
        const w = world({ exists });
        const input = { environment: env(), prNumber: 42 };
        await w.step.requestCi({ ...input, expectedHead: HEAD });
        const id = commands(w.outbox)[0].suiteRunId;
        stored.add(id);
        const issued = w.issued.length;
        expect(await w.step.requestCi(input)).toEqual({ status: 'skipped', reason: 'already_requested' });
        expect(exists).toHaveBeenCalledWith(ORG, id);
        expect(w.issued).toHaveLength(issued);
        expect(commands(w.outbox)).toHaveLength(1);
        expect(w.compared).toHaveLength(1);
        await w.step.requestCi({ ...input, askedBy: 'new-comment' });
        expect(commands(w.outbox)).toHaveLength(2);
        expect(commands(w.outbox)[1].suiteRunId).not.toBe(id);
    });

    it('a failed duplicate lookup does not lose an incoming webhook', async () => {
        const w = world({ exists: async () => { throw new Error('read unavailable'); } });
        expect(await w.step.requestCi({ environment: env(), prNumber: 42 })).toMatchObject({ status: 'requested' });
        expect(commands(w.outbox)).toHaveLength(1);
    });

    it('does not recover a stale head after another push', async () => {
        const w = world();
        expect(await w.step.requestCi({ environment: env(), prNumber: 42, expectedHead: BASE })).toEqual({ status: 'skipped', reason: 'head_changed' });
        expect(w.issued).toHaveLength(0);
        expect(w.outbox.rows).toHaveLength(0);
    });

    // A design partner's monorepo would have had no e2e until someone committed .kodus/: the Runs already boot the recipe Kody
    // wrote, and the suite now runs from it too. A recipe committed in the repository still decides, a suite or none.
    describe("the suite of the recipe the environment booted, when the repository has none committed", () => {
        it('runs from the recipe Kody wrote and the environment booted at the main commit', async () => {
            const w = world({ recipe: null, setupRecipe: { content: recipe, origin: 'authored' } });
            expect(await w.step.requestCi({ environment: env(), prNumber: 42 })).toMatchObject({ status: 'requested' });
            expect(commands(w.outbox)[0]).toMatchObject({ mode: 'ci', mainSha: MAIN, suiteSource: 'environment' });
        });

        it('issues only the requested shard tokens and the reserved claims for a submitted suite', async () => {
            const w = world({ recipe: null, setupRecipe: { content: recipe, origin: 'submitted' } });
            expect(await w.step.requestCi({ environment: env(), prNumber: 42 })).toMatchObject({ status: 'requested' });
            expect(w.issued).toHaveLength(10);
        });

        it('says the suite came from the repository when it is committed', async () => {
            const w = world({ setupRecipe: { content: recipe, origin: 'authored' } });
            await w.step.requestCi({ environment: env(), prNumber: 42 });
            expect(commands(w.outbox)[0]).toMatchObject({ suiteSource: 'repository' });
        });

        it('runs nothing when the committed recipe declares no suite, whatever the environment booted', async () => {
            const w = world({ recipe: 'version: 1\nservices:\n  compose:\n    public: app\n', setupRecipe: { content: recipe, origin: 'authored' } });
            expect(await w.step.requestCi({ environment: env(), prNumber: 42 })).toEqual({ status: 'skipped', reason: 'no_suite' });
        });

        it('runs nothing from a recipe booted at another commit than the main one', async () => {
            const w = world({ recipe: null, setupRecipe: { content: recipe, origin: 'authored', sha: 'f'.repeat(40) } });
            expect(await w.step.requestCi({ environment: env(), prNumber: 42 })).toEqual({ status: 'skipped', reason: 'no_suite' });
        });
    });

    it('a suite asked by hand is a run of its own on the same head, and the same comment asks for the same run', async () => {
        const ids: string[] = [];
        for (const askedBy of [undefined, 'c-1', 'c-1', 'c-2']) {
            const w = world();
            await w.step.requestCi({ environment: env(), prNumber: 42, ...(askedBy ? { askedBy } : {}) });
            ids.push(commands(w.outbox)[0].suiteRunId);
        }
        expect(ids[1]).toBe(ids[2]);
        expect(new Set(ids).size).toBe(3);
    });

    it('issues one suite_requested of mode ci with the PR, the main commit of the template, the changed files and one token per claim', async () => {
        const w = world();
        const out = await w.step.requestCi({ environment: env(), prNumber: 42 });
        expect(out).toMatchObject({ status: 'requested' });
        const [cmd] = commands(w.outbox);
        expect(cmd).toMatchObject({ mode: 'ci', organizationId: ORG, environmentId: 'env-1', repositoryId: REPO, repositoryFullName: 'acme/shop', prNumber: 42, prSha: HEAD, mergeBase: BASE, mainSha: MAIN });
        expect(cmd.suiteRunId).toBe(cmd.key);
        // A rename is both paths: the old one selects too.
        expect(cmd.changedFiles).toEqual(['src/a.ts', 'src/new.ts', 'src/old.ts']);
        // The listing, two shards, the fresh host and six main re-run hosts: ten claims, the first token in repoToken.
        expect(cmd.moreRepoTokens).toHaveLength(9);
        expect(w.issued).toHaveLength(10);
        expect(openSealed(cmd.repoToken, cmd.key)).toBe('ghs_1');
    });

    it('sends the files the PR removes, so the suite does not run a spec the PR deletes, and none when the diff was cut', async () => {
        const w = world({ removed: ['e2e/gone.cy.ts', 'e2e/old.cy.ts'] });
        await w.step.requestCi({ environment: env(), prNumber: 42 });
        expect(commands(w.outbox)[0].removedFiles).toEqual(['e2e/gone.cy.ts', 'e2e/old.cy.ts']);
        const cut = world({ removed: ['e2e/gone.cy.ts'], truncated: true });
        await cut.step.requestCi({ environment: env(), prNumber: 42 });
        expect(commands(cut.outbox)[0]).not.toHaveProperty('removedFiles');
        const none = world();
        await none.step.requestCi({ environment: env(), prNumber: 42 });
        expect(commands(none.outbox)[0]).not.toHaveProperty('removedFiles');
    });

    describe('how far main moved (the platform compare API)', () => {
        const MERGE_BASE = 'e'.repeat(40);
        const ask = async (compare: unknown, over: Parameters<typeof world>[0] = {}) => {
            const w = world({ compare, ...over });
            await w.step.requestCi({ environment: env(), prNumber: 42 });
            return { cmd: commands(w.outbox)[0], w };
        };

        it('puts the true merge base in the command, not the base the PR was opened against, and how many commits main is ahead of it', async () => {
            const { cmd, w } = await ask({ mergeBase: MERGE_BASE, behindBy: 3 });
            expect(cmd).toMatchObject({ mergeBase: MERGE_BASE, mainSha: MAIN, mainBehind: 3 });
            expect(w.compared).toEqual([expect.objectContaining({ main: MAIN, head: HEAD })]);
        });

        it('counts no further than the classifier needs (21: one past the 20 commits a baseline may lag), so the answer stays bounded', async () => {
            expect((await ask({ mergeBase: MERGE_BASE, behindBy: 4_000 })).cmd.mainBehind).toBe(21);
        });

        it('a merge base that is main itself is a drift of zero', async () => {
            expect((await ask({ mergeBase: MAIN, behindBy: 0 })).cmd).toMatchObject({ mergeBase: MAIN, mainBehind: 0 });
        });

        it.each([
            ['a platform with no compare API', 'unsupported_platform'],
            ['commits the API does not know', null],
            ['a Git API that failed', 'throws'],
            ['a git port with no compare at all', 'absent'],
        ])('keeps the base the PR was opened against and claims no drift for %s', async (_n, compare) => {
            const { cmd } = await ask(compare);
            expect(cmd.mergeBase).toBe(BASE);
            expect(cmd).not.toHaveProperty('mainBehind');
        });
    });

    describe('a benchmark (a private CI measurement on a pinned head)', () => {
        const bench = (o: Parameters<typeof world>[0] = {}, patch: Partial<Parameters<RuntimeSuiteRequester['requestCi']>[0]> = {}) => {
            const w = world(o);
            return { w, out: w.step.requestCi({ environment: env(), prNumber: 42, askedBy: 'req-1', expectedHead: HEAD, benchmark: { maxShards: 1, reuseRunner: true, specs: ['cypress/e2e/a.cy.ts'] }, ...patch }) };
        };

        it('sends a manual CI command with the benchmark and its specs, stores no publish target and mints tokens for the capped shards only', async () => {
            const { w, out } = bench();
            expect(await out).toMatchObject({ status: 'requested' });
            const [cmd] = commands(w.outbox);
            expect(cmd).toMatchObject({ mode: 'ci', manualCi: true, prSha: HEAD, benchmark: { maxShards: 1, reuseRunner: true }, specs: ['cypress/e2e/a.cy.ts'] });
            expect(await w.targets.get(cmd.suiteRunId)).toBeNull();
            // The listing, one shard (the recipe asks two), the fresh host and six main re-run hosts.
            expect(w.issued).toHaveLength(9);
        });

        it('never raises the shards past the recipe', async () => {
            const { w, out } = bench({}, { benchmark: { maxShards: 24, reuseRunner: false } });
            await out;
            expect(w.issued).toHaveLength(10);
        });

        it('is its own run beside the PR CI and beside another benchmark of the same head', async () => {
            const w = world();
            await w.step.requestCi({ environment: env(), prNumber: 42 });
            for (const reuseRunner of [true, false]) await w.step.requestCi({ environment: env(), prNumber: 42, askedBy: 'req-1', expectedHead: HEAD, benchmark: { maxShards: 1, reuseRunner } });
            expect(new Set(commands(w.outbox).map((c) => c.suiteRunId)).size).toBe(3);
        });

        it('refuses a moved head and a request without a pinned head', async () => {
            expect(await bench({ head: { headSha: 'e'.repeat(40) } }).out).toEqual({ status: 'skipped', reason: 'head_changed' });
            const unpinned = bench({}, { expectedHead: undefined });
            expect(await unpinned.out).toEqual({ status: 'skipped', reason: 'worker_upgrade_required' });
            expect(commands(unpinned.w.outbox)).toEqual([]);
        });

        // Production runs with API_RUNTIME_REVISION_COMMANDS off: a manual CI there carries no manualCi, a benchmark always does.
        it('carries manualCi while revision commands are off, where a manual CI does not', async () => {
            const { w, out } = bench({ revisionCommands: false });
            expect(await out).toMatchObject({ status: 'requested' });
            expect(commands(w.outbox)[0]).toMatchObject({ manualCi: true, benchmark: { maxShards: 1, reuseRunner: true } });
            await w.step.requestCi({ environment: env(), prNumber: 42, askedBy: '7' });
            expect(commands(w.outbox)[1]).not.toHaveProperty('manualCi');
        });

        it('writes no merge-unavailable check on the PR', async () => {
            const publish = jest.fn();
            const w = world({ mergeCheck: { publish } });
            expect(await w.step.requestCi({ environment: env({ suiteCiPolicy: { merge: true } }), prNumber: 42, askedBy: 'req-1', expectedHead: HEAD, benchmark: { maxShards: 1, reuseRunner: false } }))
                .toEqual({ status: 'skipped', reason: 'merge_unavailable' });
            expect(publish).not.toHaveBeenCalled();
        });
    });

    it('stores the publish target under the suite run id before the command, so the check can be written', async () => {
        const w = world();
        await w.step.requestCi({ environment: env(), prNumber: 42 });
        const [cmd] = commands(w.outbox);
        expect(await w.targets.get(cmd.suiteRunId)).toMatchObject({ runId: cmd.suiteRunId, attempt: 1, organizationId: ORG, repositoryId: REPO, pullRequestNumber: 42, headSha: HEAD, platform: PlatformType.GITHUB, fork: false });
    });

    it('the same push is the same suite run, and a new push is another', async () => {
        const w = world();
        await w.step.requestCi({ environment: env(), prNumber: 42 });
        await w.step.requestCi({ environment: env(), prNumber: 42 });
        const w2 = world({ head: { headSha: 'e'.repeat(40) } });
        await w2.step.requestCi({ environment: env(), prNumber: 42 });
        const [a, b] = commands(w.outbox);
        expect(a.suiteRunId).toBe(b.suiteRunId);
        expect(commands(w2.outbox)[0].suiteRunId).not.toBe(a.suiteRunId);
    });

    it('leaves the changed files out when the diff was cut: unknown is never a short list', async () => {
        const w = world({ truncated: true });
        await w.step.requestCi({ environment: env(), prNumber: 42 });
        expect(commands(w.outbox)[0]).not.toHaveProperty('changedFiles');
    });

    it.each([
        ['a fork, which waits for a maintainer before any code of it runs', { head: { fork: true } }, 'fork'],
        ['a draft, which has no suite run until it is ready for review', { head: { draft: true } }, 'draft'],
        ['a closed pull request', { head: { state: 'closed' as const } }, 'not_open'],
        ['a pull request the Git API does not know', { head: null }, 'no_pull_request'],
        ['an environment whose recipe declares no suite', { recipe: 'version: 1\nservices:\n  compose:\n    public: app\n' }, 'no_suite'],
        ['an environment that was never set up, so there is no main commit', { setupSha: null }, 'no_setup'],
        ['an org the Runtime is not released to', { released: false }, 'not_released'],
        // A deployment that binds no gate opens nothing: the paid Runtime is closed by default.
        ['a deployment that binds no release gate', { noGate: true }, 'not_released'],
    ])('asks for nothing, and mints nothing, for %s', async (_n, opts, reason) => {
        const w = world(opts as never);
        expect(await w.step.requestCi({ environment: env(), prNumber: 42 })).toEqual({ status: 'skipped', reason });
        expect(commands(w.outbox)).toEqual([]);
        expect(w.issued).toEqual([]);
    });

    // docs/runtime/e2e-suites.md section 6.3: the recipe's PR selection, applied by the product at the PR head.
    describe('the PR selection the recipe declares', () => {
        const RULE = '  pr_selection:\n    always: { tag: tier, value: critical }\n    areas: { file: e2e/areas.json, tag: domain, when: { tag: tier, value: daily } }\n';
        const withRule = `${recipe}${RULE}`;
        const AREAS = JSON.stringify({ billing: ['src/billing/**'], search: ['src/search/**'] });
        const files: Record<string, string> = {
            'cypress/e2e/a.cy.ts': '// @tier critical\nit()',
            'cypress/e2e/b.cy.ts': '// @tier daily\n// @domain billing\nit()',
            'cypress/e2e/c.cy.ts': '// @tier daily\n// @domain search\nit()',
            'e2e/areas.json': AREAS,
        };
        const reads: Array<{ paths: string[]; sha: string }> = [];
        const gitAt = (over: { files?: Record<string, string | null>; tree?: unknown; readThrows?: boolean } = {}) => ({
            listFileSizesAtCommit: async () => over.tree ?? [...Object.keys(files), 'src/billing/pay.ts'].map((path) => ({ path, size: 10 })),
            readFilesAtCommit: async (i: { paths: string[]; sha: string }) => {
                reads.push({ paths: i.paths, sha: i.sha });
                if (over.readThrows) throw new Error('git api down');
                const all = { ...files, ...over.files };
                return new Map(i.paths.map((p) => [p, all[p] ?? null]));
            },
        });
        const ask = async (over: Parameters<typeof world>[0] = {}) => {
            const w = world({ recipe: withRule, diff: [{ path: 'src/billing/pay.ts' }], git: gitAt(), ...over });
            await w.step.requestCi({ environment: env(), prNumber: 42 });
            return commands(w.outbox)[0];
        };

        it('sends the always specs and the specs of the touched areas, read at the PR head', async () => {
            reads.length = 0;
            expect((await ask()).prSelection).toEqual({ specs: ['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts'], total: 3, always: '@tier critical', areas: ['billing'] });
            expect(reads).toEqual([{ paths: ['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts', 'cypress/e2e/c.cy.ts', 'e2e/areas.json'], sha: HEAD }]);
        });

        // An app in a subdirectory: the PR's files are from the repository root, the map's globs from areas.root.
        it('matches the changed files inside areas.root with its prefix taken off, and no file outside it', async () => {
            const rooted = withRule.replace('areas: { file: e2e/areas.json,', 'areas: { file: e2e/areas.json, root: legacy/app,');
            expect((await ask({ recipe: rooted, diff: [{ path: 'legacy/app/src/billing/pay.ts' }] })).prSelection).toMatchObject({ specs: ['cypress/e2e/a.cy.ts', 'cypress/e2e/b.cy.ts'], areas: ['billing'] });
            // The same path from the repository root is outside the root: only the always specs run.
            expect((await ask({ recipe: rooted, diff: [{ path: 'src/billing/pay.ts' }] })).prSelection).toMatchObject({ specs: ['cypress/e2e/a.cy.ts'], areas: [] });
            // Without the root, a subdirectory app's files match nothing: the behavior a recipe without the field keeps.
            expect((await ask({ diff: [{ path: 'legacy/app/src/billing/pay.ts' }] })).prSelection).toMatchObject({ specs: ['cypress/e2e/a.cy.ts'], areas: [] });
        });

        // Fail safe: anything the product cannot read or trust sends no selection, and the worker selects as it does without one.
        it.each([
            ['the recipe has no rule', { recipe }],
            ['the diff was cut', { truncated: true }],
            ['the platform cannot batch-read', { git: { listFileSizesAtCommit: gitAt().listFileSizesAtCommit } }],
            ['the read fails', { git: gitAt({ readThrows: true }) }],
            ['the area map is missing', { git: gitAt({ files: { 'e2e/areas.json': null } }) }],
            ['the area map is not JSON', { git: gitAt({ files: { 'e2e/areas.json': '{' } }) }],
            ['a spec header cannot be read', { git: gitAt({ files: { 'cypress/e2e/c.cy.ts': null } }) }],
            ['a spec is larger than the read cap', { git: gitAt({ tree: [...Object.keys(files).map((path) => ({ path, size: 10 })), { path: 'cypress/e2e/big.cy.ts', size: 10_000_000 }] }) }],
            ['nothing is selected', { git: gitAt({ files: { 'cypress/e2e/a.cy.ts': 'it()' } }), diff: [{ path: 'README.md' }] }],
        ])('sends none when %s', async (_name, over) => {
            expect(await ask(over as Parameters<typeof world>[0])).not.toHaveProperty('prSelection');
        });
    });
});
