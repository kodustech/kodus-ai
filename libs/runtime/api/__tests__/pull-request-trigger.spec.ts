// The real download-token issuer pulls in the GitHub service, which reads the (untracked) EE environment.
jest.mock('../../../ee/configs/environment/environment', () => ({ environment: {} }), { virtual: true });

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { RepositoryDownloadTokenError } from '@libs/platform/infrastructure/adapters/services/github/repository-download-token';
import { SkippedTriggerReplyPublisher } from '@libs/runtime-publish/application/skipped-trigger-reply';
import type { CodeManagementPort } from '@libs/runtime-publish/domain/runtime-publish.ports';
import { runtimeTriggerOutboxMessage, RuntimeRunCancelRequestedSchema, RuntimeRunRequestedSchema, type RuntimePullRequestObserved } from '@libs/runtime/run';

import { RuntimePullRequestDescriptions } from '../application/pr-author-description.service';
import type { PullRequestAuthorDescriptionStore, PullRequestKey } from '../domain/ports';
import { RuntimeRunRequestBuilder } from '../application/run-request-builder.service';
import { RuntimeRunEnqueuer } from '../application/runtime-run-enqueuer.service';
import { RuntimePullRequestTriggerUseCase, UNREADABLE_REPOSITORY_WARNING_WINDOW_MS } from '../application/use-cases/pull-request-trigger.use-case';
import { ASKED_RUNS_REACHED_REPLY, askedRunsReached } from '../application/asked-runs';
import { askedRunsPerDayOf } from '../domain/trigger-rules';
import type { PullRequestHead, RuntimeGitPort, RuntimeRepoTokenIssuer, RuntimeRepositorySettingsRecord, RuntimeReviewSettingsReader } from '../domain/ports';
import { CodeManagementRepoTokenIssuer } from '../infrastructure/repo-token-issuer.adapter';
import { ASKED_RUNS_LIMIT, BASE_SHA, clock, config, FakeOutbox, NOW, ORG, REPO, run, SECRET, SHA, runtimeReleaseGate, storeWith, TEAM } from './fixtures';
import { InMemoryPublicationStore, InMemoryRunTargetStore } from '@libs/runtime-publish/testing';

const NEW_SHA = 'c'.repeat(40);

const event = (patch: Partial<RuntimePullRequestObserved> = {}): RuntimePullRequestObserved => ({
    organizationId: ORG,
    teamId: TEAM,
    repository: { id: REPO, name: 'acme/shop' },
    prNumber: 7,
    event: 'opened',
    headSha: SHA,
    labels: [],
    author: { login: 'dev', isBot: false },
    observedAt: NOW.toISOString(),
    // Every platform's handler names the comment it read `@kody proof` in.
    ...(patch.event === 'comment' ? { commentId: '555' } : {}),
    ...patch,
});

const rules = (patch: Partial<RuntimeRepositorySettingsRecord> = {}): RuntimeRepositorySettingsRecord => ({
    repositoryId: REPO,
    pilot: true,
    whoCanAsk: 'writers',
    mode: 'rules',
    rules: [{ conditions: [{ field: 'changed_paths', matches: 'src/orders/**' }] }],
    runOnAgentPullRequests: false,
    runOnNewPushes: false,
    ...patch,
});

const RECIPE_WITH_OVERLAY = 'version: 1\nservices:\n  compose:\n    files: [docker-compose.yml, ./.kodus/runtime/compose.yml]\n    public: api\n  expose:\n    - { service: api, port: 3000, kind: http }\n';

async function setup(opts: {
    settings?: RuntimeRepositorySettingsRecord[];
    reviewSettings?: RuntimeReviewSettingsReader;
    runs?: ReturnType<typeof run>[];
    head?: PullRequestHead | null;
    setupState?: 'active' | 'setting_up' | 'blocked' | null;
    canWrite?: boolean | undefined;
    member?: boolean | undefined;
    paths?: string[];
    truncated?: boolean;
    forkPullRequests?: string | null;
    /** The PR's comments, shared across setups to replay a redelivery on the same platform and store. */
    platform?: ReturnType<typeof fakePlatform>;
    publications?: InMemoryPublicationStore;
    /** What the integration's own credential can do on the repository, as the provider answers it. */
    readAccess?: 'ok' | 'denied' | 'unknown';
    issuer?: RuntimeRepoTokenIssuer;
    /** Whether the org may use the Runtime (alpha track and flag); on by default. */
    released?: boolean;
    suiteCi?: { onPullRequest: jest.Mock };
    /** The PR author's descriptions, shared across setups to replay events before and after the review replaced the body. */
    descriptions?: RuntimePullRequestDescriptions;
    /** The environment's setup is active but names no baked image to pin. */
    noImage?: boolean;
    /** The recipe the serving setup read from the default branch, and the files the PR's base commit holds. */
    recipe?: string;
    baseFiles?: Record<string, string>;
    /** The files the PR's head commit holds (default: the base's); an Error is a Git read that fails. */
    headFiles?: Record<string, string | Error>;
    /** How many files the provider says the PR changes, when it says. */
    changedFilesCount?: number;
    /** The files the serving setup recorded with the recipe, which every claim lays itself (Kody's authored files, a committed recipe's build files). */
    recipeLaid?: { files?: Array<{ path: string; content: string }>; buildFiles?: Array<{ path: string; content: string }> };
    /** No Git connection of the org serves the repository (the platform resolver answers none). */
    noConnection?: boolean;
    /** The connection lookup fails (the database is down), as against no connection serving the repository. */
    lookupDown?: Error;
    /** What the Git API says of the comment the event names (default: it is the commenter's command). */
    commandStored?: boolean;
} = {}) {
    const head = opts.head === undefined ? { headSha: SHA, baseSha: BASE_SHA, fork: false, state: 'open' as const, ...(opts.changedFilesCount !== undefined ? { changedFilesCount: opts.changedFilesCount } : {}) } : opts.head;
    const git = {
        // The real adapter's routing: with no connection serving the repository, the platform factory throws.
        getPullRequestHead: async () => {
            if (opts.noConnection) throw new Error("Repository service for type 'null' not found.");
            return head;
        },
        getPullRequestDiff: async () => ({
            files: (opts.paths ?? ['src/orders/orders.controller.ts']).map((path) => ({ path, patch: '@@ -1 +1 @@\n-a\n+b' })),
            truncated: opts.truncated ?? false,
        }),
        userCanWrite: async () => opts.canWrite,
        isOrganizationMember: async () => opts.member,
        isCommandByIdentity: jest.fn(async () => ('commandStored' in opts ? opts.commandStored : true)),
        repositoryReadAccess: jest.fn(async () => opts.readAccess ?? 'ok'),
        acknowledgeComment: jest.fn(async () => undefined),
        readFileAtCommit: jest.fn(async ({ path, sha }: { path: string; sha: string }) => {
            const text = (sha === BASE_SHA ? opts.baseFiles : (opts.headFiles ?? opts.baseFiles))?.[path] ?? null;
            if (text instanceof Error) throw text;
            return text;
        }),
    } as unknown as RuntimeGitPort & { repositoryReadAccess: jest.Mock; acknowledgeComment: jest.Mock; isCommandByIdentity: jest.Mock; readFileAtCommit: jest.Mock };
    const outbox = new FakeOutbox();
    const targets = new InMemoryRunTargetStore();
    const platform = opts.platform ?? fakePlatform(opts.noConnection);
    const publications = opts.publications ?? new InMemoryPublicationStore();
    const enqueuer = new RuntimeRunEnqueuer(targets, outbox as any, {
        findTypeIntegration: async () => {
            if (opts.lookupDown) throw opts.lookupDown;
            return opts.noConnection ? null : PlatformType.GITHUB;
        },
    });
    const env = { environmentId: 'env-1', organizationId: ORG, teamId: TEAM, repositoryId: REPO, repositoryName: 'acme/shop', state: 'active', createdAt: '', updatedAt: '', ...(opts.forkPullRequests !== undefined ? { forkPullRequests: opts.forkPullRequests } : {}) };
    const builder = new RuntimeRunRequestBuilder(
        git,
        opts.issuer ?? { issue: async () => 'repo-token' },
        { get: async () => ({ environmentId: 'env-1', organizationId: ORG, teamId: TEAM, repositoryId: REPO, ...(opts.noImage ? {} : { imageId: 'img-1' }), ...(opts.recipe ? { servingRecipe: { sha: 'c'.repeat(40), recipe: { path: '.kodus/workspace.runtime.yaml', sha: 'c'.repeat(40), state: 'found' as const, content: opts.recipe, ...opts.recipeLaid } } } : {}), expose: [] }) },
        config({ runTokenSecret: SECRET }),
        clock,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        opts.descriptions,
    );
    const setupState = opts.setupState === undefined ? 'active' : opts.setupState;
    const pool = { onPullRequest: jest.fn(async (_env: unknown) => undefined) };
    const useCase = new RuntimePullRequestTriggerUseCase(
        { listRepositories: async () => opts.settings ?? [rules()] },
        { findByRepository: async (org: string, repo: string) => (org === ORG && repo === REPO ? (env as any) : null) },
        await storeWith(...(opts.runs ?? [])),
        git,
        builder,
        enqueuer,
        { get: async (org: string) => (setupState && org === ORG ? ({ state: setupState, organizationId: ORG } as any) : null) },
        pool,
        undefined,
        new SkippedTriggerReplyPublisher(
            publications,
            { resolve: async (_orgTeam, repositoryId) => (repositoryId === REPO ? { id: REPO, name: 'shop', owner: 'acme', fullName: 'acme/shop' } : null) },
            platform.port,
            { ownAuthor: async () => ({ userIds: [KODY_ACCOUNT] }) },
        ),
        runtimeReleaseGate(opts.released ?? true),
        opts.suiteCi as any,
        opts.descriptions,
        opts.reviewSettings,
        { askedRunsPerPrDay: ASKED_RUNS_LIMIT },
    );
    const requested = () => outbox.rows.filter((r) => r.payload.event_name === 'runtime.run.requested').map((r) => RuntimeRunRequestedSchema.parse(stripType(r.payload.payload)));
    const cancels = () => outbox.rows.filter((r) => r.payload.event_name === 'runtime.run.cancel_requested').map((r) => RuntimeRunCancelRequestedSchema.parse(stripType(r.payload.payload)));
    return { useCase, outbox, targets, requested, cancels, pool, platform, publications, git };
}

/** The account the integration's token belongs to: who Kody posts as. */
const KODY_ACCOUNT = 'kody-bot';

/** The PR's comments as the Git platform keeps them; `loseNextAnswer` posts the comment, then fails the call. */
function fakePlatform(noConnection = false) {
    const comments: Array<{ id: number; body: string; user: { id: string } }> = [];
    const state = { loseNextAnswer: false, refuseComments: false };
    const port: CodeManagementPort = {
        // Two connections on the team: by org and team alone none answers, the one that lists the repository does.
        connectionIdFor: async (_team, repository) => (!noConnection && repository.id === REPO ? 'conn-github' : undefined),
        getTypeIntegration: async (organizationAndTeamData) => ((organizationAndTeamData as { integrationId?: string }).integrationId === 'conn-github' ? PlatformType.GITHUB : null),
        createIssueComment: async ({ body }) => {
            if (state.refuseComments) throw new Error('Not Found');
            const comment = { id: comments.length + 1, body, user: { id: KODY_ACCOUNT } };
            comments.push(comment);
            if (state.loseNextAnswer) {
                state.loseNextAnswer = false;
                throw new Error('socket hang up');
            }
            return comment;
        },
        getAllCommentsInPullRequest: async () => [...comments],
        createResponseToComment: async () => null,
        updateIssueComment: async () => null,
    };
    return { comments, state, port };
}

const stripType = ({ workflowType: _t, ...rest }: any) => rest;

describe('the suite CI trigger on a PR event', () => {
    it('retries a verified approval while GitHub computes the merge, without retrying a conflict', async () => {
        const suiteCi = { onPullRequest: jest.fn()
            .mockResolvedValueOnce({ status: 'skipped', reason: 'merge_pending' })
            .mockResolvedValueOnce({ status: 'skipped', reason: 'merge_unavailable' }) };
        const s = await setup({ suiteCi });
        const approval = event({ event: 'approved' });
        await expect(s.useCase.execute(approval)).rejects.toThrow(new Error('GitHub is still preparing the approved merge commit'));
        expect(await s.useCase.execute(approval)).toEqual({ action: 'skipped', reason: 'suite_only' });
    });

    it('passes approval only to Flows and skips the Proof decision', async () => {
        const suiteCi = { onPullRequest: jest.fn() };
        const s = await setup({ suiteCi });
        expect(await s.useCase.execute(event({ event: 'approved' }))).toEqual({ action: 'skipped', reason: 'suite_only' });
        expect(suiteCi.onPullRequest).toHaveBeenCalledWith(expect.objectContaining({ event: 'approved' }));
    });

    it.each(['opened', 'synchronize', 'ready_for_review'])('is asked on %s, after the Run decision, with the event as the Git API read it later', async (name) => {
        const suiteCi = { onPullRequest: jest.fn(async () => ({ status: 'skipped', reason: 'disabled' })) };
        const s = await setup({ suiteCi });
        await s.useCase.execute(event({ event: name }));
        expect(suiteCi.onPullRequest).toHaveBeenCalledWith(expect.objectContaining({ prNumber: 7, event: name }));
    });

    it('is not asked for a pull request closed, a comment, or an org the Runtime is not released to', async () => {
        const suiteCi = { onPullRequest: jest.fn() };
        await (await setup({ suiteCi, head: { headSha: SHA, baseSha: BASE_SHA, fork: false, state: 'closed' } })).useCase.execute(event({ event: 'closed' }));
        await (await setup({ suiteCi, canWrite: true })).useCase.execute(event({ event: 'comment', commenter: { id: '42', login: 'maria' } }));
        await (await setup({ suiteCi, released: false })).useCase.execute(event());
        expect(suiteCi.onPullRequest).not.toHaveBeenCalled();
    });

    it('is asked on `@kody proof --all` from someone allowed to ask, and not on a plain `@kody proof` or from someone who is not', async () => {
        const suiteCi = { onPullRequest: jest.fn(async () => ({ status: 'requested', suiteRunId: 's' })) };
        await (await setup({ suiteCi, canWrite: true })).useCase.execute(event({ event: 'comment', flows: true, commentId: 'c-1', commenter: { id: '42', login: 'maria' } }));
        expect(suiteCi.onPullRequest).toHaveBeenCalledTimes(1);
        expect(suiteCi.onPullRequest).toHaveBeenCalledWith(expect.objectContaining({ event: 'comment', flows: true }));
        await (await setup({ suiteCi, canWrite: false })).useCase.execute(event({ event: 'comment', flows: true, commentId: 'c-2', commenter: { id: '43', login: 'eve' } }));
        expect(suiteCi.onPullRequest).toHaveBeenCalledTimes(1);
    });

    it('never changes what the Run trigger decided, whatever the suite trigger does', async () => {
        const plain = await setup();
        const expected = await plain.useCase.execute(event());
        const failing = await setup({ suiteCi: { onPullRequest: jest.fn(async () => Promise.reject(new Error('boom'))) } });
        expect(await failing.useCase.execute(event())).toEqual(expected);
        expect(failing.requested()).toHaveLength(plain.requested().length);
    });
});

describe('Runtime PR trigger (PR 2)', () => {
    it('a PR event from an org the Runtime is not released to is skipped as not_enabled, before any read or enqueue', async () => {
        const s = await setup({ released: false });
        const getHead = jest.spyOn(s.git, 'getPullRequestHead');
        await expect(s.useCase.execute(event())).resolves.toEqual({ action: 'skipped', reason: 'not_enabled' });
        expect(getHead).not.toHaveBeenCalled();
        expect(s.requested()).toHaveLength(0);
        expect(s.pool.onPullRequest).not.toHaveBeenCalled();
    });

    it('a `@kody runtime` from an org the Runtime is not released to gets no answer on the PR', async () => {
        const s = await setup({ released: false, canWrite: true });
        await expect(s.useCase.execute(event({ event: 'comment', commenter: { id: '42', login: 'maria' } }))).resolves.toEqual({ action: 'skipped', reason: 'not_enabled' });
        expect(s.platform.comments).toHaveLength(0);
        expect(s.requested()).toHaveLength(0);
    });

    it('a PR closed in an org the Runtime is not released to still stops the Runs it had accepted', async () => {
        const s = await setup({ released: false, runs: [run({ state: 'testing' })], head: { headSha: SHA, baseSha: BASE_SHA, fork: false, state: 'closed' } });
        await expect(s.useCase.execute(event({ event: 'closed' }))).resolves.toEqual({ action: 'cancelled', reason: 'pr_closed' });
        expect(s.cancels()).toHaveLength(1);
    });

    it('honors the review preference before running matching environment rules', async () => {
        const s = await setup({ reviewSettings: { load: async () => () => false } });
        await expect(s.useCase.execute(event())).resolves.toEqual({ action: 'skipped', reason: 'off' });
        expect(s.requested()).toHaveLength(0);
        expect(s.pool.onPullRequest).not.toHaveBeenCalled();
    });

    it('enables a prepared environment on request without activating automatic tests', async () => {
        const s = await setup({
            settings: [],
            canWrite: true,
            reviewSettings: { load: async () => () => true },
        });
        await expect(s.useCase.execute(event())).resolves.toEqual({ action: 'skipped', reason: 'on_request_only' });
        await expect(s.useCase.execute(event({ event: 'comment', commenter: { id: '42', login: 'maria' } })))
            .resolves.toMatchObject({ action: 'enqueued', trigger: 'comment' });
    });

    it('a PR that matches a rule enqueues a Run with its publish target, from the outbox envelope', async () => {
        const { useCase, targets, requested } = await setup();
        const outcome = await useCase.execute(runtimeTriggerOutboxMessage(event(), 'm-1').payload);
        expect(outcome).toMatchObject({ action: 'enqueued', trigger: 'pull_request' });
        const [req] = requested();
        expect(req).toMatchObject({ trigger: 'pull_request', pullRequest: { number: 7, headSha: SHA, fork: false }, repository: { id: REPO } });
        expect(await targets.get(req.runId)).toMatchObject({ pullRequestNumber: 7, platform: PlatformType.GITHUB, headSha: SHA });
    });

    it("a PR event on a ready environment restarts the pool's warm-up; a failing pool never stops the Run", async () => {
        const ready = await setup();
        await ready.useCase.execute(event());
        expect(ready.pool.onPullRequest).toHaveBeenCalledWith(expect.objectContaining({ environmentId: 'env-1' }));
        const notReady = await setup({ setupState: 'setting_up' });
        await notReady.useCase.execute(event());
        expect(notReady.pool.onPullRequest).not.toHaveBeenCalled();
        const broken = await setup();
        broken.pool.onPullRequest.mockRejectedValueOnce(new Error('db down'));
        expect(await broken.useCase.execute(event())).toMatchObject({ action: 'enqueued' });
    });

    it('does not run when the mode is off, on request only, or no rule matches', async () => {
        expect(await (await setup({ settings: [] })).useCase.execute(event())).toEqual({ action: 'skipped', reason: 'off' });
        expect(await (await setup({ settings: [rules({ mode: 'off' })] })).useCase.execute(event())).toEqual({ action: 'skipped', reason: 'off' });
        expect(await (await setup({ settings: [rules({ mode: 'on_request' })] })).useCase.execute(event())).toEqual({ action: 'skipped', reason: 'on_request_only' });
        expect(await (await setup({ paths: ['docs/readme.md'] })).useCase.execute(event())).toEqual({ action: 'skipped', reason: 'rule_not_matched' });
    });

    it('fails the event, enqueuing nothing and answering nothing, when the setup store cannot be read', async () => {
        const s = await setup({});
        jest.spyOn((s.useCase as any).setups, 'get').mockImplementation(async () => {
            throw new Error('connection terminated unexpectedly');
        });
        const warn = jest.spyOn((s.useCase as any).logger, 'warn').mockImplementation(() => undefined);
        await expect(s.useCase.execute(event())).rejects.toThrow();
        await expect(s.useCase.execute(event({ event: 'comment', commenter: { id: '42', login: 'maria' } }))).rejects.toThrow();
        expect(s.outbox.rows).toHaveLength(0);
        expect(s.platform.comments).toHaveLength(0);
        // The broker's handler logs only the message: the trigger logs each failure once, with its ids.
        expect(warn).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(warn.mock.calls[0][0])).toContain('env-1');
    });

    it('needs an environment whose setup is ready, an open PR and no draft', async () => {
        expect(await (await setup({ setupState: 'setting_up' })).useCase.execute(event())).toEqual({ action: 'skipped', reason: 'environment_not_ready', setup: 'setting_up' });
        expect(await (await setup({ settings: [rules({ repositoryId: 'other' })] })).useCase.execute(event({ repository: { id: 'other', name: 'x/y' } }))).toEqual({
            action: 'skipped',
            reason: 'no_environment',
        });
        expect(await (await setup({ head: { headSha: SHA, baseSha: BASE_SHA, fork: false, state: 'merged' } })).useCase.execute(event())).toEqual({
            action: 'skipped',
            reason: 'pr_not_open',
        });
        // Draft comes from the Git API: the event's flag decides nothing (ADR-057).
        expect(await (await setup({ head: { headSha: SHA, baseSha: BASE_SHA, fork: false, state: 'open', draft: true } })).useCase.execute(event())).toEqual({
            action: 'skipped',
            reason: 'draft',
        });
        expect(await (await setup()).useCase.execute(event({ draft: true }))).toMatchObject({ action: 'enqueued' });
    });

    it('labels come from the Git API, not from the event', async () => {
        const settings = [rules({ rules: [{ conditions: [{ field: 'label', includes: 'runtime' }] }] })];
        expect(await (await setup({ settings })).useCase.execute(event({ labels: ['runtime'] }))).toEqual({ action: 'skipped', reason: 'rule_not_matched' });
        const labelled = await setup({ settings, head: { headSha: SHA, baseSha: BASE_SHA, fork: false, state: 'open', labels: ['Runtime'] } });
        expect(await labelled.useCase.execute(event())).toMatchObject({ action: 'enqueued' });
    });

    it('a late synchronize of an older head never cancels the Run of the real head (out-of-order webhooks)', async () => {
        // The Git API says the head is SHA, a Run is live on it; the stale event names OLD.
        const s = await setup({ runs: [run({ state: 'testing', headSha: SHA })] });
        const outcome = await s.useCase.execute(event({ event: 'synchronize', headSha: 'd'.repeat(40) }));
        expect(s.cancels()).toEqual([]);
        expect(outcome).toEqual({ action: 'skipped', reason: 'already_ran_on_head' });
    });

    it('a late closed on a PR the Git API says is open cancels nothing', async () => {
        const s = await setup({ runs: [run({ state: 'booting' })] });
        expect(await s.useCase.execute(event({ event: 'closed' }))).toEqual({ action: 'skipped', reason: 'pr_still_open' });
        expect(s.cancels()).toEqual([]);
    });

    it('a redelivered event enqueues the same Run (derived runId)', async () => {
        const a = await setup();
        const b = await setup();
        await a.useCase.execute(event());
        await b.useCase.execute(event());
        expect(a.requested()[0].runId).toBe(b.requested()[0].runId);
    });

    it('a truncated diff carries the marker entry, so the Run is partly tested at best', async () => {
        const s = await setup({ truncated: true });
        await s.useCase.execute(event());
        const [req] = s.requested();
        expect(req.diffTruncated).toBe(true);
        expect(req.diff[req.diff.length - 1].path).toBe('.kodus-runtime/diff-truncated');
    });

    it('drops a malformed event instead of retrying it', async () => {
        expect(await (await setup()).useCase.execute({ organizationId: ORG })).toEqual({ action: 'skipped', reason: 'invalid_event' });
    });

    it('runs once per head: a duplicate webhook or a Run already finished on that head starts nothing', async () => {
        const live = await setup({ runs: [run({ state: 'testing', headSha: SHA })] });
        expect(await live.useCase.execute(event({ event: 'reopened' }))).toEqual({ action: 'skipped', reason: 'already_ran_on_head' });
        const done = await setup({ runs: [run({ state: 'no_regressions', headSha: SHA })] });
        expect(await done.useCase.execute(event({ event: 'ready_for_review' }))).toEqual({ action: 'skipped', reason: 'already_ran_on_head' });
        expect(done.requested()).toHaveLength(0);
    });

    it('a new push cancels the live Run of the old head, and runs again only when the repo asks for it', async () => {
        const off = await setup({ runs: [run({ state: 'testing', headSha: SHA })], head: { headSha: NEW_SHA, baseSha: BASE_SHA, fork: false, state: 'open' } });
        expect(await off.useCase.execute(event({ event: 'synchronize', headSha: NEW_SHA }))).toEqual({ action: 'skipped', reason: 'new_pushes_off' });
        expect(off.cancels()).toEqual([{ organizationId: ORG, repositoryId: REPO, prNumber: 7, reason: 'superseded', headSha: NEW_SHA }]);

        const on = await setup({
            settings: [rules({ runOnNewPushes: true })],
            runs: [run({ state: 'no_regressions', headSha: SHA })],
            head: { headSha: NEW_SHA, baseSha: BASE_SHA, fork: false, state: 'open' },
        });
        expect(await on.useCase.execute(event({ event: 'synchronize', headSha: NEW_SHA }))).toMatchObject({ action: 'enqueued' });
        expect(on.requested()[0].pullRequest.headSha).toBe(NEW_SHA);
        expect(on.cancels()).toHaveLength(0);
    });

    it('a closed PR cancels its live Runs, even with the Runtime off', async () => {
        const closed = { headSha: SHA, baseSha: BASE_SHA, fork: false, state: 'closed' as const };
        const { useCase, cancels } = await setup({ settings: [], runs: [run({ state: 'booting' })], head: closed });
        expect(await useCase.execute(event({ event: 'closed' }))).toEqual({ action: 'cancelled', reason: 'pr_closed' });
        expect(cancels()).toEqual([{ organizationId: ORG, repositoryId: REPO, prNumber: 7, reason: 'pr_closed' }]);
        // With no Run live, the close still goes to the worker: the sessions that hold the PR's code go with it.
        const idle = await setup({ runs: [], head: closed });
        expect(await idle.useCase.execute(event({ event: 'closed' }))).toEqual({ action: 'skipped', reason: 'nothing_live' });
        expect(idle.cancels()).toEqual([{ organizationId: ORG, repositoryId: REPO, prNumber: 7, reason: 'pr_closed' }]);
        const merged = await setup({ runs: [], head: { ...closed, state: 'merged' } });
        expect(await merged.useCase.execute(event({ event: 'closed' }))).toEqual({ action: 'skipped', reason: 'nothing_live' });
        expect(merged.cancels()).toEqual([{ organizationId: ORG, repositoryId: REPO, prNumber: 7, reason: 'pr_closed' }]);
    });

    // Review of #2981: the connection check before the Git calls must not swallow a close; the cancel needs no connection.
    it('a close stops the PR even when no Git connection serves its repository any more', async () => {
        const s = await setup({ runs: [run({ state: 'booting' })], noConnection: true });
        expect(await s.useCase.execute(event({ event: 'closed' }))).toEqual({ action: 'cancelled', reason: 'pr_closed' });
        expect(s.cancels()).toEqual([{ organizationId: ORG, repositoryId: REPO, prNumber: 7, reason: 'pr_closed' }]);
        const idle = await setup({ noConnection: true });
        expect(await idle.useCase.execute(event({ event: 'closed' }))).toEqual({ action: 'skipped', reason: 'nothing_live' });
        expect(idle.cancels()).toHaveLength(1);
    });

    it('a close the platform sent stops the PR even when the Git API cannot read it', async () => {
        const s = await setup({ runs: [run({ state: 'booting' })], head: null });
        expect(await s.useCase.execute(event({ event: 'closed' }))).toEqual({ action: 'cancelled', reason: 'pr_closed' });
        expect(s.cancels()).toHaveLength(1);
    });

    it("the sweep's close stops a PR only when the Git API says it is closed or merged, never when the API cannot say", async () => {
        // A rate limit, a 5xx or a network error reads as no head.
        const unread = await setup({ runs: [run({ state: 'testing' })], head: null });
        expect(await unread.useCase.execute(event({ event: 'closed' }), { closeOnlyWhenConfirmed: true })).toEqual({ action: 'skipped', reason: 'pr_state_unknown' });
        const idle = await setup({ runs: [], head: null });
        expect(await idle.useCase.execute(event({ event: 'closed' }), { closeOnlyWhenConfirmed: true })).toEqual({ action: 'skipped', reason: 'pr_state_unknown' });
        expect([...unread.cancels(), ...idle.cancels()]).toEqual([]);

        const merged = await setup({ runs: [run({ state: 'testing' })], head: { headSha: SHA, baseSha: BASE_SHA, fork: false, state: 'merged' } });
        expect(await merged.useCase.execute(event({ event: 'closed' }), { closeOnlyWhenConfirmed: true })).toEqual({ action: 'cancelled', reason: 'pr_closed' });
        expect(merged.cancels()).toHaveLength(1);
    });

    it('a late close of a PR open again removes nothing: no Run is cancelled, no session goes', async () => {
        const open = { headSha: SHA, baseSha: BASE_SHA, fork: false, state: 'open' as const };
        const reopened = await setup({ runs: [run({ state: 'booting' })], head: open });
        expect(await reopened.useCase.execute(event({ event: 'closed' }))).toEqual({ action: 'skipped', reason: 'pr_still_open' });
        expect(reopened.cancels()).toEqual([]);
    });

    it("a closed PR with nothing live still tells the Runtime, so its Runs' previews end; a comment on a closed PR does not", async () => {
        const closed = { headSha: SHA, baseSha: BASE_SHA, fork: false, state: 'closed' as const };
        const s = await setup({ runs: [], head: closed });
        expect(await s.useCase.execute(event({ event: 'closed' }))).toEqual({ action: 'skipped', reason: 'nothing_live' });
        expect(s.cancels()).toEqual([{ organizationId: ORG, repositoryId: REPO, prNumber: 7, reason: 'pr_closed' }]);
        const comment = await setup({ runs: [], head: closed });
        await comment.useCase.execute(event({ event: 'comment', commenter: { id: '42', login: 'maria' } }));
        expect(comment.cancels()).toEqual([]);
    });

    it('agent and bot PRs run only when the repo turns that on', async () => {
        // The author is the Git API's; the event saying "bot" or "human" decides nothing.
        const botHead = { headSha: SHA, baseSha: BASE_SHA, fork: false, state: 'open' as const, authorLogin: 'devin-ai-integration[bot]' };
        expect(await (await setup({ head: botHead })).useCase.execute(event())).toEqual({ action: 'skipped', reason: 'bot_author' });
        const allowed = await setup({ head: botHead, settings: [rules({ runOnAgentPullRequests: true })] });
        expect(await allowed.useCase.execute(event())).toMatchObject({ action: 'enqueued' });
        // Its PR side runs as a fork's: no org secret, no approved egress host (the worker marks the claim).
        expect(allowed.requested()[0].pullRequest.authorIsBot).toBe(true);
        const human = await setup();
        expect(await human.useCase.execute(event({ author: { login: 'devin-ai-integration[bot]', isBot: true } }))).toMatchObject({ action: 'enqueued' });
        // The event's word is not the Git API's: a head a person authored keeps the org's secrets.
        expect(human.requested()[0].pullRequest.authorIsBot).toBeUndefined();
    });

    it('@kody proof counts only as the Git API stores the comment, whoever the event names', async () => {
        const comment = event({ event: 'comment', commenter: { id: '42', login: 'maria' }, commentId: '901' });
        const stored = await setup({ settings: [rules({ mode: 'on_request' })], canWrite: true });
        expect(await stored.useCase.execute(comment)).toMatchObject({ action: 'enqueued', trigger: 'comment' });
        expect(stored.git.isCommandByIdentity).toHaveBeenCalledWith(
            expect.objectContaining({ prNumber: 7, commentId: '901', identity: { id: '42', login: 'maria' } }),
        );
        // A delivery naming a maintainer the comment is not by, or a comment that is not there: denied, even for a writer.
        const notStored = await setup({ settings: [rules({ mode: 'on_request' })], canWrite: true, commandStored: false });
        expect(await notStored.useCase.execute(comment)).toEqual({ action: 'skipped', reason: 'commenter_not_allowed' });
        const anyoneInOrg = await setup({ settings: [rules({ whoCanAsk: 'anyone_in_org' })], member: true, commandStored: false });
        expect(await anyoneInOrg.useCase.execute(comment)).toEqual({ action: 'skipped', reason: 'commenter_not_allowed' });
        // The Git API cannot say: denied.
        const unknown = await setup({ settings: [rules({ mode: 'on_request' })], canWrite: true, commandStored: undefined });
        expect(await unknown.useCase.execute(comment)).toEqual({ action: 'skipped', reason: 'commenter_not_allowed' });
        // A comment event that names no comment: nothing to read back, denied.
        const unnamed = await setup({ settings: [rules({ mode: 'on_request' })], canWrite: true });
        expect(await unnamed.useCase.execute({ ...comment, commentId: undefined })).toEqual({ action: 'skipped', reason: 'commenter_not_allowed' });
    });

    it('@kody runtime runs on request whatever the rules, and only for someone allowed to ask', async () => {
        const comment = event({ event: 'comment', commenter: { id: '42', login: 'maria' } });
        const ok = await setup({ settings: [rules({ mode: 'on_request' })], canWrite: true });
        expect(await ok.useCase.execute(comment)).toMatchObject({ action: 'enqueued', trigger: 'comment' });
        expect(ok.requested()[0].trigger).toBe('comment');

        expect(await (await setup({ canWrite: false })).useCase.execute(comment)).toEqual({ action: 'skipped', reason: 'commenter_not_allowed' });
        // The platform cannot say: denied.
        expect(await (await setup({ canWrite: undefined })).useCase.execute(comment)).toEqual({ action: 'skipped', reason: 'commenter_not_allowed' });
        // Anyone in the org is checked as membership on the Git API; unknown or no denies.
        expect(await (await setup({ settings: [rules({ whoCanAsk: 'anyone_in_org' })], canWrite: false, member: true })).useCase.execute(comment)).toMatchObject({ action: 'enqueued' });
        expect(await (await setup({ settings: [rules({ whoCanAsk: 'anyone_in_org' })], member: false })).useCase.execute(comment)).toEqual({ action: 'skipped', reason: 'commenter_not_allowed' });
        expect(await (await setup({ settings: [rules({ whoCanAsk: 'anyone_in_org' })], member: undefined })).useCase.execute(comment)).toEqual({ action: 'skipped', reason: 'commenter_not_allowed' });
        // Asking again on a head that already ran is allowed; a live Run on it is not doubled.
        const again = await setup({ canWrite: true, runs: [run({ state: 'regression', headSha: SHA })] });
        expect(await again.useCase.execute(comment)).toMatchObject({ action: 'enqueued' });
        const busy = await setup({ canWrite: true, runs: [run({ state: 'testing', headSha: SHA })] });
        expect(await busy.useCase.execute(comment)).toEqual({ action: 'skipped', reason: 'already_running' });
    });

    it('@kody runtime starts at most the daily number of comment Runs on one PR, and says why it stops', async () => {
        const comment = event({ event: 'comment', commenter: { id: '42', login: 'maria' }, commentId: 'c-new' });
        const recent = new Date().toISOString();
        const sha = (i: number) => i.toString(16).padStart(40, 'd');
        const asked = Array.from({ length: ASKED_RUNS_LIMIT }, (_, i) => run({ trigger: 'comment', headSha: sha(i), requestedAt: recent }));
        const full = await setup({ canWrite: true, runs: asked });
        const outcome = await full.useCase.execute(comment);
        expect(outcome).toMatchObject({ action: 'skipped', reason: 'comment_runs_per_day_reached' });
        expect((outcome as { detail?: string }).detail).toContain(`${ASKED_RUNS_LIMIT} Runs asked by hand`);
        expect(full.requested()).toEqual([]);

        // Older comment Runs and Runs started another way do not count.
        const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
        const others = [
            ...asked.slice(1),
            run({ trigger: 'comment', headSha: sha(100), requestedAt: old }),
            run({ trigger: 'pull_request', headSha: sha(101), requestedAt: recent }),
        ];
        expect(await (await setup({ canWrite: true, runs: others })).useCase.execute(comment)).toMatchObject({ action: 'enqueued', trigger: 'comment' });
        // A PR event never reads the cap.
        expect(await (await setup({ runs: asked, settings: [rules({ runOnNewPushes: true })] })).useCase.execute(event())).toMatchObject({ action: 'enqueued', trigger: 'pull_request' });
        // `@kody proof --all` (the e2e suite) is never refused by the daily count.
        expect(await (await setup({ canWrite: true, runs: asked })).useCase.execute({ ...comment, flows: true })).toMatchObject({ action: 'enqueued', trigger: 'comment' });
    });

    it('nobody is held to a daily count unless the deployment sets API_RUNTIME_ASKED_RUNS_PER_PR_DAY', async () => {
        const errors: string[] = [];
        const log = (message: string) => void errors.push(message);
        for (const none of [undefined, '', ' ', '0']) expect(askedRunsPerDayOf(none, log)).toBeUndefined();
        expect(askedRunsPerDayOf('250', log)).toBe(250);
        expect(errors).toEqual([]);
        // A typo meant a limit: the one in force before applies, and an error names the value.
        for (const typo of ['250x', '-1', '1.5', '10001']) expect(askedRunsPerDayOf(typo, log)).toBe(100);
        expect(errors).toHaveLength(4);
        expect(errors[0]).toBe('API_RUNTIME_ASKED_RUNS_PER_PR_DAY is not a whole number from 0 to 10000 (got "250x"): 100 Runs a day apply. Set a whole number, or 0 or nothing for no limit.');
        const list = async () => { throw new Error('nothing to count'); };
        expect(await askedRunsReached({ list }, { organizationId: 'o', repositoryId: 'r', prNumber: 1 }, 'e', undefined)).toBe(false);
    });

    it('@kody runtime and the Runs asked from Kodus (Run again, Run on this PR) share one daily count on a pull request', async () => {
        const comment = event({ event: 'comment', commenter: { id: '42', login: 'maria' }, commentId: 'c-new' });
        const recent = new Date().toISOString();
        const sha = (i: number) => i.toString(16).padStart(40, 'd');
        const asked = Array.from({ length: ASKED_RUNS_LIMIT }, (_, i) => run({ trigger: i % 2 ? 'comment' : 'run_again', headSha: sha(i), requestedAt: recent }));
        const full = await setup({ canWrite: true, runs: asked });
        expect(await full.useCase.execute(comment)).toMatchObject({ action: 'skipped', reason: 'comment_runs_per_day_reached' });
        expect(full.requested()).toEqual([]);
    });

    describe('a fork PR follows the environment policy (ADR-030)', () => {
        const forkHead = { headSha: SHA, baseSha: BASE_SHA, fork: true, state: 'open' as const };
        const comment = event({ event: 'comment', commenter: { id: '1', login: 'm' } });

        it('skip: no Run, on a PR event or a comment, and no warm-up', async () => {
            const { useCase, requested, pool } = await setup({ head: forkHead, canWrite: true, forkPullRequests: 'skip' });
            expect(await useCase.execute(event())).toEqual({ action: 'skipped', reason: 'fork_pull_requests_skipped' });
            expect(await useCase.execute(comment)).toEqual({ action: 'skipped', reason: 'fork_pull_requests_skipped' });
            expect(requested()).toHaveLength(0);
            expect(pool.onPullRequest).not.toHaveBeenCalled();
        });

        it.each([undefined, null, 'require_approval', 'bogus'])('%s: the Run waits for a maintainer (no opt-out flag)', async (policy) => {
            const { useCase, requested, pool } = await setup({ head: forkHead, forkPullRequests: policy as string | null | undefined });
            expect(await useCase.execute(event())).toMatchObject({ action: 'enqueued' });
            const [req] = requested();
            expect(req.pullRequest.fork).toBe(true);
            expect(req.pullRequest).not.toHaveProperty('forkApprovalRequired');
            expect(req.budget!.maxTokens).toBe(config().llmBudget.perRun);
            expect(pool.onPullRequest).not.toHaveBeenCalled();
        });

        it('run: the Run starts without an approval, without warm-up', async () => {
            const { useCase, requested, pool } = await setup({ head: forkHead, forkPullRequests: 'run' });
            expect(await useCase.execute(event())).toMatchObject({ action: 'enqueued' });
            const [req] = requested();
            expect(req.pullRequest).toMatchObject({ fork: true, forkApprovalRequired: false });
            expect(req.budget!.maxTokens).toBe(config().llmBudget.perRun);
            expect(pool.onPullRequest).not.toHaveBeenCalled();
        });

        it('a PR from the same repository ignores the policy: full budget, warm-up, no fork flags', async () => {
            const { useCase, requested, pool } = await setup({ forkPullRequests: 'skip' });
            expect(await useCase.execute(event())).toMatchObject({ action: 'enqueued' });
            const [req] = requested();
            expect(req.pullRequest.fork).toBe(false);
            expect(req.pullRequest).not.toHaveProperty('forkApprovalRequired');
            expect(req.budget!.maxTokens).toBe(config().llmBudget.perRun);
            expect(pool.onPullRequest).toHaveBeenCalledTimes(1);
        });
    });
    describe('a skipped @kody runtime answers on the PR', () => {
        const comment = (patch: Partial<RuntimePullRequestObserved> = {}) => event({ event: 'comment', commenter: { id: '42', login: 'maria' }, commentId: 'c-1', ...patch });

        it('a skipped comment trigger answers once per head and reason', async () => {
            const platform = fakePlatform();
            const publications = new InMemoryPublicationStore();
            const head = { headSha: SHA, baseSha: BASE_SHA, fork: false, state: 'open' as const };
            const s = await setup({ setupState: 'setting_up', canWrite: true, head, platform, publications });
            await s.useCase.execute(comment());
            // The same event redelivered, and a second comment on the same head: still one answer.
            await s.useCase.execute(comment());
            await s.useCase.execute(comment({ commentId: 'c-2' }));
            expect(platform.comments.map((c) => c.body.split('\n')[0])).toEqual([
                'Kody Proof did not run because the environment is still finishing its setup. Wait a few minutes, then comment `@kody proof` again.',
            ]);
            // Another reason on the same head, and the same reason on a new head, each answer once.
            await (await setup({ setupState: 'blocked', canWrite: true, head, platform, publications })).useCase.execute(comment());
            head.headSha = NEW_SHA;
            await s.useCase.execute(comment({ commentId: 'c-3' }));
            expect(platform.comments).toHaveLength(3);
            expect(platform.comments[1].body).toContain("the environment's setup stopped on a blocker");
            expect(platform.comments[2].body).toContain('still finishing its setup');
        });

        it.each([
            ['off', { settings: [] }, 'it is off for this repository'],
            ['pr_not_open', { head: { headSha: SHA, baseSha: BASE_SHA, fork: false, state: 'closed' } }, 'this pull request is closed'],
            ['fork_pull_requests_skipped', { head: { headSha: SHA, baseSha: BASE_SHA, fork: true, state: 'open' }, forkPullRequests: 'skip' }, 'does not run pull requests from forks'],
            ['already_running', { runs: [run({ state: 'testing', headSha: SHA })] }, 'already running on this commit'],
            ['environment_not_ready', { setupState: null }, 'has not been set up yet'],
            // Not "could not pin every repository" (workspace_unresolved): the environment's own image is what is missing.
            ['environment_not_prepared', { noImage: true }, 'no prepared image yet'],
            // The recipe (from the default branch) names a compose file the PR's base commit does not have: that base cannot boot.
            ['base_predates_recipe', { recipe: RECIPE_WITH_OVERLAY, baseFiles: { 'docker-compose.yml': 'services: {}\n' } }, "base commit predates the environment's recipe"],
        ] satisfies Array<[string, Parameters<typeof setup>[0], string]>)('%s: the comment is answered with why and what to do', async (reason, opts, words) => {
            const s = await setup({ canWrite: true, ...opts });
            expect(await s.useCase.execute(comment())).toMatchObject({ action: 'skipped', reason });
            expect(s.platform.comments).toHaveLength(1);
            expect(s.platform.comments[0].body).toContain(words);
        });

        it('base_predates_recipe: the answer names the branch the PR targets, which is what has to get the compose files', async () => {
            const s = await setup({ canWrite: true, recipe: RECIPE_WITH_OVERLAY, baseFiles: { 'docker-compose.yml': 'services: {}\n' }, head: { headSha: SHA, baseSha: BASE_SHA, baseBranch: 'release/1.2', fork: false, state: 'open' } });
            expect(await s.useCase.execute(comment())).toMatchObject({ action: 'skipped', reason: 'base_predates_recipe' });
            expect(s.platform.comments[0].body).toContain('Once `release/1.2` has the recipe\'s compose files, update this branch with it');
        });

        it('runs when the base commit has every compose file the recipe names, reading them at the base', async () => {
            const s = await setup({ canWrite: true, recipe: RECIPE_WITH_OVERLAY, baseFiles: { 'docker-compose.yml': 'services: {}\n', '.kodus/runtime/compose.yml': 'services: {}\n' } });
            expect(await s.useCase.execute(comment())).toMatchObject({ action: 'enqueued' });
            expect(s.git.readFileAtCommit).toHaveBeenCalledWith(expect.objectContaining({ sha: BASE_SHA, path: '.kodus/runtime/compose.yml' }));
        });

        describe("the environment's compose files changed on the base since the branch", () => {
            /** The answer's line (its hidden marker follows it after a blank line). */
            const STALE_ON_MAIN = 'Kody Proof did not run because `.kodus/runtime/compose.yml`, a compose file of the environment, changed in `main` since this branch was made, so the base and this pull request would boot different environments. Update this branch with `main`, then comment `@kody proof` again.';
            const lineOf = (body: string) => body.split('\n\n')[0];
            const BOTH = { 'docker-compose.yml': 'services: {}\n', '.kodus/runtime/compose.yml': 'services: { web: {} }\n' };
            const STALE = { ...BOTH, '.kodus/runtime/compose.yml': 'services: {}\n' };

            it('a compose file that differs at the head and that the PR does not change stops the Run with its own reason', async () => {
                const s = await setup({ canWrite: true, recipe: RECIPE_WITH_OVERLAY, baseFiles: BOTH, headFiles: STALE, head: { headSha: SHA, baseSha: BASE_SHA, baseBranch: 'main', fork: false, state: 'open' } });
                expect(await s.useCase.execute(comment())).toMatchObject({ action: 'skipped', reason: 'base_environment_changed' });
                expect(s.platform.comments).toHaveLength(1);
                expect(lineOf(s.platform.comments[0].body)).toBe(STALE_ON_MAIN);
                expect(s.git.readFileAtCommit).toHaveBeenCalledWith(expect.objectContaining({ sha: SHA, path: '.kodus/runtime/compose.yml' }));
            });

            it('a compose file the base has and the head lacks is a difference too', async () => {
                const s = await setup({ canWrite: true, recipe: RECIPE_WITH_OVERLAY, baseFiles: BOTH, headFiles: { 'docker-compose.yml': 'services: {}\n' } });
                expect(await s.useCase.execute(comment())).toMatchObject({ action: 'skipped', reason: 'base_environment_changed' });
            });

            it('runs when the PR itself changes the compose file (the recipe names it with ./)', async () => {
                const s = await setup({ canWrite: true, recipe: RECIPE_WITH_OVERLAY, baseFiles: BOTH, headFiles: STALE, paths: ['src/a.ts', '.kodus/runtime/compose.yml'] });
                expect(await s.useCase.execute(comment())).toMatchObject({ action: 'enqueued' });
            });

            it('runs when the compose file cannot be read at the head: a read error is not a difference', async () => {
                const s = await setup({ canWrite: true, recipe: RECIPE_WITH_OVERLAY, baseFiles: BOTH, headFiles: { ...BOTH, '.kodus/runtime/compose.yml': new Error('Git API 502') } });
                expect(await s.useCase.execute(comment())).toMatchObject({ action: 'enqueued' });
            });

            it('a cut patch does not turn it off: the provider counts as many changed files as the list holds', async () => {
                const s = await setup({ canWrite: true, recipe: RECIPE_WITH_OVERLAY, baseFiles: BOTH, headFiles: STALE, truncated: true, changedFilesCount: 1 });
                expect(await s.useCase.execute(comment())).toMatchObject({ action: 'skipped', reason: 'base_environment_changed' });
            });

            it("runs on a fork's PR whose head has no compose file to read there: a fork's file the token cannot read is unknown", async () => {
                const fork = { headSha: SHA, baseSha: BASE_SHA, fork: true, state: 'open' as const };
                const missing = await setup({ canWrite: true, forkPullRequests: 'run', recipe: RECIPE_WITH_OVERLAY, baseFiles: BOTH, headFiles: { 'docker-compose.yml': 'services: {}\n' }, head: fork });
                expect(await missing.useCase.execute(comment())).toMatchObject({ action: 'enqueued' });
                // A file the fork's head does answer, and that differs, still stops it.
                const differs = await setup({ canWrite: true, forkPullRequests: 'run', recipe: RECIPE_WITH_OVERLAY, baseFiles: BOTH, headFiles: STALE, head: fork });
                expect(await differs.useCase.execute(comment())).toMatchObject({ action: 'skipped', reason: 'base_environment_changed' });
            });

            it('a push in automatic mode is answered too, once per pull request, not on every push', async () => {
                const platform = fakePlatform();
                const publications = new InMemoryPublicationStore();
                const pushed = async (headSha: string) => {
                    const s = await setup({ platform, publications, settings: [rules({ runOnNewPushes: true })], runs: [run({ state: 'no_regressions', headSha: SHA })], recipe: RECIPE_WITH_OVERLAY, baseFiles: BOTH, headFiles: STALE, head: { headSha, baseSha: BASE_SHA, baseBranch: 'main', fork: false, state: 'open' } });
                    return s.useCase.execute(event({ event: 'synchronize', headSha }));
                };
                expect(await pushed(NEW_SHA)).toMatchObject({ action: 'skipped', reason: 'base_environment_changed' });
                expect(platform.comments).toHaveLength(1);
                expect(lineOf(platform.comments[0].body)).toBe(STALE_ON_MAIN);
                expect(await pushed('d'.repeat(40))).toMatchObject({ action: 'skipped', reason: 'base_environment_changed' });
                expect(platform.comments).toHaveLength(1);
            });

            it('a push whose answer cannot be posted (a locked conversation) is logged and goes on: no retry, and Proof Flows still asked', async () => {
                const platform = fakePlatform();
                platform.state.refuseComments = true;
                const suiteCi = { onPullRequest: jest.fn(async () => undefined) };
                const s = await setup({ platform, suiteCi, settings: [rules({ runOnNewPushes: true })], runs: [run({ state: 'no_regressions', headSha: SHA })], recipe: RECIPE_WITH_OVERLAY, baseFiles: BOTH, headFiles: STALE, head: { headSha: NEW_SHA, baseSha: BASE_SHA, baseBranch: 'main', fork: false, state: 'open' } });
                expect(await s.useCase.execute(event({ event: 'synchronize', headSha: NEW_SHA }))).toMatchObject({ action: 'skipped', reason: 'base_environment_changed' });
                expect(platform.comments).toHaveLength(0);
                expect(suiteCi.onPullRequest).toHaveBeenCalledTimes(1);
            });

            it.each([
                ['the diff was cut and the provider gives no count', { truncated: true }],
                ['the provider counts more changed files than the list holds', { changedFilesCount: 2 }],
            ])('runs when the changed-files list may be incomplete: %s', async (_, more) => {
                const s = await setup({ canWrite: true, recipe: RECIPE_WITH_OVERLAY, baseFiles: BOTH, headFiles: STALE, ...more });
                expect(await s.useCase.execute(comment())).toMatchObject({ action: 'enqueued' });
            });

            it('runs when the head has the same compose files as the base', async () => {
                const s = await setup({ canWrite: true, recipe: RECIPE_WITH_OVERLAY, baseFiles: BOTH, changedFilesCount: 1 });
                expect(await s.useCase.execute(comment())).toMatchObject({ action: 'enqueued' });
            });
        });

        describe('a compose file the claim lays itself is never looked for at the base', () => {
            const AUTHORED = "version: 1\nservices:\n  compose:\n    files: ['./.kodus/compose.yaml']\n    public: api\n  expose:\n    - { service: api, port: 3000, kind: http }\n";
            const laid = [{ path: '.kodus/compose.yaml', content: 'services: {}\n' }];

            it.each([
                ["Kody's authored files", { files: laid }],
                ["a committed recipe's .kodus/ build files", { buildFiles: laid }],
            ])('%s: a comment runs on a base that has none of them', async (_, recipeLaid) => {
                const s = await setup({ canWrite: true, recipe: AUTHORED, recipeLaid, baseFiles: {} });
                expect(await s.useCase.execute(comment())).toMatchObject({ action: 'enqueued' });
                expect(s.git.readFileAtCommit).not.toHaveBeenCalledWith(expect.objectContaining({ path: '.kodus/compose.yaml' }));
            });

            it("a push in automatic mode runs too, and a compose file in neither list still has to be at the base", async () => {
                const on = { settings: [rules({ runOnNewPushes: true })], runs: [run({ state: 'no_regressions', headSha: SHA })], head: { headSha: NEW_SHA, baseSha: BASE_SHA, fork: false, state: 'open' as const } };
                const s = await setup({ ...on, recipe: AUTHORED, recipeLaid: { buildFiles: laid }, baseFiles: {} });
                expect(await s.useCase.execute(event({ event: 'synchronize', headSha: NEW_SHA }))).toMatchObject({ action: 'enqueued' });
                const other = await setup({ ...on, recipe: AUTHORED, recipeLaid: { buildFiles: [{ path: '.kodus/Dockerfile', content: 'FROM node\n' }] }, baseFiles: {} });
                expect(await other.useCase.execute(event({ event: 'synchronize', headSha: NEW_SHA }))).toMatchObject({ action: 'skipped', reason: 'base_predates_recipe' });
                // A claim lays Kody's files or, when there are none, the build files: never the build files beside Kody's.
                const both = await setup({ ...on, recipe: AUTHORED, recipeLaid: { files: [{ path: '.kodus/Dockerfile', content: 'FROM node\n' }], buildFiles: laid }, baseFiles: {} });
                expect(await both.useCase.execute(event({ event: 'synchronize', headSha: NEW_SHA }))).toMatchObject({ action: 'skipped', reason: 'base_predates_recipe' });
            });
        });

        it("a comment past the day's asked Runs answers with the limit every way of asking shares", async () => {
            const recent = new Date().toISOString();
            const asked = Array.from({ length: ASKED_RUNS_LIMIT }, (_, i) => run({ trigger: 'comment', headSha: i.toString(16).padStart(40, 'd'), requestedAt: recent }));
            const s = await setup({ canWrite: true, runs: asked });
            await s.useCase.execute(comment());
            // The shared line, with its mention in code so it notifies no one.
            expect(s.platform.comments[0].body.split('\n')[0]).toBe(ASKED_RUNS_REACHED_REPLY.replace('@kody proof', '`@kody proof`'));
        });

        it('someone who may not ask gets no answer, whatever the reason', async () => {
            const notAllowed = await setup({ canWrite: false });
            expect(await notAllowed.useCase.execute(comment())).toEqual({ action: 'skipped', reason: 'commenter_not_allowed' });
            // A reason decided before the permission check still tells a stranger nothing.
            for (const opts of [{ settings: [] }, { setupState: 'setting_up' as const }]) {
                const s = await setup({ canWrite: false, ...opts });
                await s.useCase.execute(comment());
                expect(s.platform.comments).toEqual([]);
            }
            const anonymous = await setup({ settings: [] });
            await anonymous.useCase.execute(comment({ commenter: undefined }));
            expect(anonymous.platform.comments).toEqual([]);
        });

        it('a skipped PR push or open never answers on the PR', async () => {
            for (const opts of [{ setupState: 'setting_up' as const }, { paths: ['docs/readme.md'] }, { settings: [] }]) {
                const s = await setup(opts);
                await s.useCase.execute(event());
                expect(s.platform.comments).toEqual([]);
            }
        });

        it('an answer whose platform reply was lost is found on the retry, not posted twice', async () => {
            const s = await setup({ setupState: 'setting_up', canWrite: true });
            s.platform.state.loseNextAnswer = true;
            await expect(s.useCase.execute(comment())).rejects.toThrow('socket hang up');
            await s.useCase.execute(comment());
            expect(s.platform.comments).toHaveLength(1);
            expect([...s.publications.rows.values()]).toMatchObject([{ kind: 'skip_reply', status: 'published', comment: { id: 1 } }]);
        });

        it("another author's comment carrying the answer's marker is not taken for Kody's answer", async () => {
            const s = await setup({ setupState: 'setting_up', canWrite: true });
            s.platform.state.loseNextAnswer = true;
            await expect(s.useCase.execute(comment())).rejects.toThrow('socket hang up');
            // The PR author copies Kody's lost post, marker included, and Kody's own is gone.
            const [lost] = s.platform.comments.splice(0, 1);
            s.platform.comments.push({ id: 7, body: lost.body, user: { id: 'pr-author' } });
            await s.useCase.execute(comment());
            expect(s.platform.comments.map((c) => c.user.id)).toEqual(['pr-author', KODY_ACCOUNT]);
            expect([...s.publications.rows.values()]).toMatchObject([{ kind: 'skip_reply', status: 'published', comment: { id: 2 } }]);
        });

        it('a comment that starts a Run gets an eyes reaction at once; one that does not, or from a stranger, gets none', async () => {
            const started = await setup({ canWrite: true });
            expect(await started.useCase.execute(comment())).toMatchObject({ action: 'enqueued' });
            expect(started.git.acknowledgeComment).toHaveBeenCalledWith(expect.objectContaining({ organizationId: ORG, repositoryId: REPO, prNumber: 7, commentId: 'c-1' }));

            const skipped = await setup({ canWrite: true, setupState: 'setting_up' });
            await skipped.useCase.execute(comment());
            expect(skipped.git.acknowledgeComment).not.toHaveBeenCalled();

            const stranger = await setup({ canWrite: false });
            await stranger.useCase.execute(comment());
            expect(stranger.git.acknowledgeComment).not.toHaveBeenCalled();

            const push = await setup();
            await push.useCase.execute(event());
            expect(push.git.acknowledgeComment).not.toHaveBeenCalled();
        });

        it('a reaction the platform refuses never fails the event or the Run', async () => {
            const s = await setup({ canWrite: true });
            s.git.acknowledgeComment.mockRejectedValueOnce(new Error('Not Found'));
            await expect(s.useCase.execute(comment())).resolves.toMatchObject({ action: 'enqueued' });
            expect(s.requested()).toHaveLength(1);
        });

        it('the answer carries no internal id', async () => {
            const s = await setup({ setupState: 'setting_up', canWrite: true });
            await s.useCase.execute(comment());
            const [{ body }] = s.platform.comments;
            for (const id of [ORG, TEAM, REPO, SHA, 'env-1', 'c-1']) expect(body).not.toContain(id);
        });
    });
    // A `@kody runtime` on a repository the product's own Git connection cannot
    // serve was silent: an empty PR read became `pr_not_found`, answered only to
    // a commenter the dead connection could not check, and a PAT connection's
    // refused download token failed the event until it dead-lettered.
    describe('a @kody runtime the Git connection cannot serve is answered with what the admin must fix', () => {
        const comment = (patch: Partial<RuntimePullRequestObserved> = {}) => event({ event: 'comment', commenter: { id: '42', login: 'maria' }, commentId: 'c-1', ...patch });
        const patIssuer = () =>
            new CodeManagementRepoTokenIssuer({ connectionIdFor: async () => 'conn', getTypeIntegration: async () => PlatformType.GITHUB } as any, {
                issueRepositoryDownloadToken: async () => {
                    throw new RepositoryDownloadTokenError('unsupported_auth', 'No credential is stored for this connection');
                },
            }, { findRepositoryListings: async () => [{ integrationId: 'conn', repository: {} }] });

        it('a repository Kodus can no longer read (the GitHub App removed) answers that an admin must reconnect it', async () => {
            const s = await setup({ head: null, readAccess: 'denied', canWrite: true });
            expect(await s.useCase.execute(comment())).toEqual({ action: 'skipped', reason: 'repository_unreachable' });
            expect(s.platform.comments).toHaveLength(1);
            const [line] = s.platform.comments[0].body.split('\n');
            expect(line).toContain('Kodus cannot reach this repository');
            expect(line).toContain('reinstall the Kodus GitHub App');
            for (const id of [ORG, TEAM, REPO, SHA, 'env-1', 'c-1']) expect(s.platform.comments[0].body).not.toContain(id);
        });

        // QA, 2026-12-10: no connection of the team served the repository, and the event failed five times and dead-lettered
        // with nothing on the PR.
        // Decided before any Git call: the real adapter throws on the head read when no connection serves the repository
        // (review of #2981). No connection can post the answer either, so the event is dropped, not dead-lettered.
        it('a repository no Git connection serves is skipped before any Git call, never retried', async () => {
            const s = await setup({ canWrite: true, noConnection: true });
            await expect(s.useCase.execute(comment())).resolves.toEqual({ action: 'skipped', reason: 'git_connection_unresolved' });
            expect(s.platform.comments).toEqual([]);
            expect(s.git.acknowledgeComment).not.toHaveBeenCalled();
            expect(s.requested()).toEqual([]);
            // A PR push decides the same skip: dropped, never thrown into the broker's retries.
            const push = await setup({ noConnection: true });
            await expect(push.useCase.execute(event())).resolves.toEqual({ action: 'skipped', reason: 'git_connection_unresolved' });
        });

        it('a connection lookup that fails is thrown for the broker to retry, never answered as a missing connection', async () => {
            const down = new Error('connection terminated');
            const s = await setup({ canWrite: true, lookupDown: down });
            await expect(s.useCase.execute(comment())).rejects.toBe(down);
            expect(s.platform.comments).toEqual([]);
            expect(s.requested()).toEqual([]);
        });

        it('a PR Kodus could not read on a connection that still reads the repository keeps the not-found answer', async () => {
            const s = await setup({ head: null, readAccess: 'unknown', canWrite: true });
            expect(await s.useCase.execute(comment())).toEqual({ action: 'skipped', reason: 'pr_not_found' });
        });

        it('a connection with no stored credential is told an admin must reconnect it, and its PR pushes stop retrying', async () => {
            const s = await setup({ canWrite: true, issuer: patIssuer(), settings: [rules({ mode: 'on_request' })] });
            expect(await s.useCase.execute(comment())).toEqual({ action: 'skipped', reason: 'repository_unreachable' });
            expect(s.platform.comments).toHaveLength(1);
            expect(s.platform.comments[0].body.split('\n')[0]).toContain('Kodus cannot reach this repository');
            expect(s.requested()).toEqual([]);

            // A push on the same connection decides the same refusal: dropped, never failed into the broker's retries.
            const push = await setup({ issuer: patIssuer() });
            await expect(push.useCase.execute(event())).resolves.toEqual({ action: 'skipped', reason: 'repository_unreachable' });
            expect(push.platform.comments).toEqual([]);
        });

        it.each([
            ['the connection cannot say who commented', { canWrite: undefined }, false],
            ['the platform refuses the post', { canWrite: true }, true],
        ] as const)('when %s, it logs one warning and stops: no comment, no retry', async (_label, opts, refuse) => {
            const s = await setup({ head: null, readAccess: 'denied', ...opts });
            s.platform.state.refuseComments = refuse;
            const warn = jest.spyOn((s.useCase as any).logger, 'warn').mockImplementation(() => undefined);
            await expect(s.useCase.execute(comment())).resolves.toEqual({ action: 'skipped', reason: 'repository_unreachable' });
            expect(s.platform.comments).toEqual([]);
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0][0]).toMatchObject({
                message: expect.stringContaining('the comment is not answered'),
                metadata: { organizationId: ORG, repositoryId: REPO, prNumber: 7, reason: 'repository_unreachable' },
            });
            // Nothing the platform said reaches the log.
            expect(JSON.stringify(warn.mock.calls[0][0])).not.toContain('Not Found');
        });
    });

    // A push on a repository the Git connection can no longer read ended as a
    // silent pr_not_found: nobody could see that the org's App lost access.
    describe('a PR event on a repository the Git connection cannot read warns once per window', () => {
        const unreadable = (warn: jest.SpyInstance) => warn.mock.calls.filter(([entry]) => String(entry?.message).includes('cannot read this repository'));

        afterEach(() => jest.restoreAllMocks());

        it('an empty PR read on a connection that is denied logs one warning with the ids and the reason, and stays pr_not_found', async () => {
            const s = await setup({ head: null, readAccess: 'denied' });
            const warn = jest.spyOn((s.useCase as any).logger, 'warn').mockImplementation(() => undefined);
            await expect(s.useCase.execute(event({ event: 'synchronize' }))).resolves.toEqual({ action: 'skipped', reason: 'pr_not_found' });
            expect(unreadable(warn)).toHaveLength(1);
            expect(unreadable(warn)[0][0]).toMatchObject({
                metadata: { organizationId: ORG, repositoryId: REPO, prNumber: 7, reason: 'repository_unreachable' },
            });
            expect(s.platform.comments).toEqual([]);
        });

        it('more pushes on the same repository within the window ask the platform nothing more and log nothing more; after it, it asks again', async () => {
            const now = jest.spyOn(Date, 'now').mockReturnValue(NOW.getTime());
            const s = await setup({ head: null, readAccess: 'denied' });
            const warn = jest.spyOn((s.useCase as any).logger, 'warn').mockImplementation(() => undefined);
            await s.useCase.execute(event());
            await s.useCase.execute(event({ event: 'synchronize', prNumber: 8 }));
            now.mockReturnValue(NOW.getTime() + UNREADABLE_REPOSITORY_WARNING_WINDOW_MS - 1);
            await s.useCase.execute(event({ event: 'synchronize' }));
            expect(s.git.repositoryReadAccess).toHaveBeenCalledTimes(1);
            expect(unreadable(warn)).toHaveLength(1);

            now.mockReturnValue(NOW.getTime() + UNREADABLE_REPOSITORY_WARNING_WINDOW_MS);
            await s.useCase.execute(event({ event: 'synchronize' }));
            expect(s.git.repositoryReadAccess).toHaveBeenCalledTimes(2);
            expect(unreadable(warn)).toHaveLength(2);
        });

        it.each(['ok', 'unknown'] as const)('a connection that reads the repository (%s) logs no warning', async (readAccess) => {
            const s = await setup({ head: null, readAccess });
            const warn = jest.spyOn((s.useCase as any).logger, 'warn').mockImplementation(() => undefined);
            await expect(s.useCase.execute(event())).resolves.toEqual({ action: 'skipped', reason: 'pr_not_found' });
            expect(s.git.repositoryReadAccess).toHaveBeenCalledTimes(1);
            expect(unreadable(warn)).toEqual([]);
        });

        it('a PR read that answers never asks the platform for a diagnosis', async () => {
            const s = await setup({ readAccess: 'denied' });
            await s.useCase.execute(event());
            await s.useCase.execute(event({ event: 'closed' }));
            expect(s.git.repositoryReadAccess).not.toHaveBeenCalled();
        });
    });
});

/** The product store of PR author descriptions, in memory. */
class InMemoryAuthorDescriptions implements PullRequestAuthorDescriptionStore {
    readonly rows = new Map<string, string>();
    private id = (k: PullRequestKey) => `${k.organizationId}/${k.repositoryId}/${k.prNumber}`;
    async remember(k: PullRequestKey, description: string) {
        this.rows.set(this.id(k), description);
    }
    async lastAuthored(k: PullRequestKey) {
        return this.rows.get(this.id(k)) ?? null;
    }
}

describe('the PR author\'s description when the code review replaced it', () => {
    const AUTHOR = 'Fixes GET /orders/:id so an item with no description returns an empty string, not null.';
    const KODY_ONLY = '<!-- kody-pr-summary:start -->\nThis PR changes the order item description handling.\n<!-- kody-pr-summary:end -->';

    it("a Run started after the review replaced the body with Kody's summary carries what the author wrote when the PR opened", async () => {
        const store = new InMemoryAuthorDescriptions();
        const descriptions = new RuntimePullRequestDescriptions(store);
        const opened = await setup({ descriptions, setupState: 'setting_up', head: { headSha: SHA, baseSha: BASE_SHA, fork: false, state: 'open', description: AUTHOR } });
        // The environment is not ready yet: no Run, but the author's words are kept.
        await opened.useCase.execute(event());
        expect(opened.requested()).toHaveLength(0);

        const later = await setup({ descriptions, head: { headSha: NEW_SHA, baseSha: BASE_SHA, fork: false, state: 'open', description: KODY_ONLY } });
        await later.useCase.execute(event({ event: 'reopened', headSha: NEW_SHA }));
        expect(later.requested()).toHaveLength(1);
        expect(later.requested()[0].pullRequest.description).toBe(AUTHOR);
    });

    it('a body that is only Kody\'s summary never replaces what the author wrote', async () => {
        const store = new InMemoryAuthorDescriptions();
        const descriptions = new RuntimePullRequestDescriptions(store);
        await descriptions.remember({ organizationId: ORG, repositoryId: REPO, prNumber: 7 }, AUTHOR);
        await descriptions.remember({ organizationId: ORG, repositoryId: REPO, prNumber: 7 }, KODY_ONLY);
        expect([...store.rows.values()]).toEqual([AUTHOR]);
    });

    it('a PR whose author wrote nothing, and nothing was kept, goes with the body as it is', async () => {
        const descriptions = new RuntimePullRequestDescriptions(new InMemoryAuthorDescriptions());
        expect(await descriptions.forRun({ organizationId: ORG, repositoryId: REPO, prNumber: 7 }, KODY_ONLY)).toBe(KODY_ONLY);
    });

    it("another org's kept description is never read", async () => {
        const store = new InMemoryAuthorDescriptions();
        const descriptions = new RuntimePullRequestDescriptions(store);
        await descriptions.remember({ organizationId: 'other-org', repositoryId: REPO, prNumber: 7 }, AUTHOR);
        expect(await descriptions.forRun({ organizationId: ORG, repositoryId: REPO, prNumber: 7 }, KODY_ONLY)).toBe(KODY_ONLY);
    });

    it('a store that fails leaves the Run with the body as the Git API answered it', async () => {
        const failing: PullRequestAuthorDescriptionStore = {
            remember: async () => {
                throw new Error('db down');
            },
            lastAuthored: async () => {
                throw new Error('db down');
            },
        };
        const descriptions = new RuntimePullRequestDescriptions(failing);
        await expect(descriptions.remember({ organizationId: ORG, repositoryId: REPO, prNumber: 7 }, AUTHOR)).resolves.toBeUndefined();
        expect(await descriptions.forRun({ organizationId: ORG, repositoryId: REPO, prNumber: 7 }, KODY_ONLY)).toBe(KODY_ONLY);
    });
});

describe('Proof review policy (runtimePolicy)', () => {
    const withPreference = (pref: {
        enabled?: boolean;
        mode?: 'off' | 'manual' | 'risk' | 'automatic';
        riskUnavailable?: 'off' | 'manual';
        riskAssessmentActive?: boolean;
    }) => ({
        load: async () => () => pref,
    });

    it('when mode is risk, PR open waits for risk assessment and risk_found enqueues a Run', async () => {
        const s = await setup({
            settings: [rules({ mode: 'on_request' })],
            reviewSettings: withPreference({
                enabled: true,
                mode: 'risk',
                riskAssessmentActive: true,
            }),
        });
        expect(await s.useCase.execute(event({ event: 'opened' }))).toEqual({
            action: 'skipped',
            reason: 'awaiting_risk_assessment',
        });
        expect(s.requested()).toHaveLength(0);

        expect(
            await s.useCase.execute(event({ event: 'risk_found' })),
        ).toMatchObject({ action: 'enqueued', trigger: 'pull_request' });
        expect(s.requested()).toHaveLength(1);
    });

    it('when mode is risk and risk assessment is off, falls back to on-request or off per riskUnavailable', async () => {
        const manualFallback = await setup({
            settings: [rules({ mode: 'rules' })],
            reviewSettings: withPreference({
                enabled: true,
                mode: 'risk',
                riskUnavailable: 'manual',
                riskAssessmentActive: false,
            }),
        });
        expect(
            await manualFallback.useCase.execute(event({ event: 'opened' })),
        ).toEqual({ action: 'skipped', reason: 'on_request_only' });

        const offFallback = await setup({
            settings: [rules({ mode: 'rules' })],
            reviewSettings: withPreference({
                enabled: true,
                mode: 'risk',
                riskUnavailable: 'off',
                riskAssessmentActive: false,
            }),
        });
        expect(
            await offFallback.useCase.execute(event({ event: 'opened' })),
        ).toEqual({ action: 'skipped', reason: 'off' });
    });

    it('when mode is automatic, enqueues eligible PRs even when environment mode is on_request', async () => {
        const s = await setup({
            settings: [rules({ mode: 'on_request' })],
            reviewSettings: withPreference({
                enabled: true,
                mode: 'automatic',
            }),
        });
        expect(await s.useCase.execute(event({ event: 'opened' }))).toMatchObject({
            action: 'enqueued',
            trigger: 'pull_request',
        });
        expect(s.requested()).toHaveLength(1);
    });
});
