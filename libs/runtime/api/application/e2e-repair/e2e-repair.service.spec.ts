jest.mock('./e2e-repair.agent', () => ({ ...jest.requireActual('./e2e-repair.agent'), repairE2eTest: jest.fn() }));

import type { FailingMainTest } from '../../domain/e2e-repair';
import { repairE2eTest } from './e2e-repair.agent';
import { RuntimeE2eRepair } from './e2e-repair.service';

const agentRun = repairE2eTest as jest.Mock;
const SPEC = 'cypress/e2e/a.cy.ts';
const env = { organizationId: 'org', teamId: 'team', environmentId: 'env', repositoryId: 'repo', repositoryName: 'acme/shop', suiteCi: true };
const failing: FailingMainTest = { spec: SPEC, title: 'buys', signature: 'boom', mainSha: 'm'.repeat(40), error: 'boom 1' };
const draft = {
    cause: 'product_bug',
    summary: 'close at 23h',
    rootCause: 'ends early, ask @someone',
    evidence: [{ path: 'src/a.ts', quote: 'end = 1' }],
    fix: 'end at 23h',
    changes: [{ path: 'src/a.ts', before: 'old', after: 'new' }],
};
const fixed = { status: 'fixed', draft, usage: { inputTokens: 100, outputTokens: 20 }, steps: 4 };

function setup(over: { rows?: FailingMainTest[]; env?: Partial<typeof env> | null; released?: boolean; perDay?: number; git?: Record<string, unknown>; workspace?: null; suite?: any; reserve?: unknown; postFails?: boolean; open?: () => Promise<any> } = {}) {
    const store = new Map<string, any>();
    const counts = new Map<string, number>();
    const state = { suite: over.suite ?? null, posted: [] as any[], prs: [] as any[] };
    const workspace = { grep: jest.fn(), listDir: jest.fn(), close: jest.fn(async () => undefined) };
    const git = {
        getDefaultBranchHead: jest.fn(async () => ({ status: 'ok', branch: 'main', sha: 'head1' })),
        readFileAtCommit: jest.fn(async () => 'old'),
        openPullRequestWithFiles: jest.fn(async (i: any) => (state.prs.push(i), { number: 7, url: 'u' })),
        findOpenPullRequestByBranch: jest.fn(async () => null),
        ...over.git,
    };
    const usage = { reserve: jest.fn(async (i: any) => (over.reserve === null ? null : { reservationId: 'res', tokens: i.decide({ run: 0, pullRequest: 0, orgToday: 0 }) })), settle: jest.fn(async () => undefined), cancel: jest.fn(async () => undefined) };
    const comments = { post: jest.fn(async (i: any) => (over.postFails ? false : (state.posted.push(i), true))) };
    const receipts = {
        claim: jest.fn(async ({ key }: any) => {
            const held = store.get(key);
            if (held) return held.outcome ? { state: 'done', outcome: held.outcome } : { state: held.lapsed ? 'taken_over' : 'running' };
            store.set(key, {});
            return { state: 'fresh' };
        }),
        complete: jest.fn(async (key: string, _o: string, outcome: any) => void store.set(key, { outcome })),
        release: jest.fn(async (key: string) => void store.delete(key)),
        answered: jest.fn(async (prefix: string) => [...store].filter(([key, v]) => key.startsWith(prefix) && v.outcome).map(([key, v]) => ({ key, outcome: v.outcome }))),
    };
    const counter = { take: jest.fn(async (key: string, max: number) => { const n = counts.get(key) ?? 0; if (n >= max) return false; counts.set(key, n + 1); return true; }) };
    const reader = { failingOnMain: jest.fn(async () => over.rows ?? [failing]), latestOnPullRequest: jest.fn(async () => state.suite) };
    const service = new RuntimeE2eRepair(
        { environments: [{ organizationId: 'org', environmentId: 'env' }], perEnvironmentPerDay: over.perDay ?? 2 },
        { suiteCi: false, llmBudget: { perRun: 1e6, perPullRequest: 1e6, perOrgPerDay: 5e6, perSetup: 1_600_000 } } as any,
        reader as any,
        { open: jest.fn(over.open ?? (async () => (over.workspace === null ? null : workspace))) },
        comments,
        { get: jest.fn(async () => (over.env === null ? null : { ...env, ...over.env })) } as any,
        git as any,
        { forOrganization: jest.fn(async () => ({ runner: {} as any, model: 'm' })) },
        usage as any,
        { getOrganization: jest.fn(async () => null) } as any,
        receipts as any,
        counter,
        { isEnabledFor: jest.fn(async () => over.released ?? true) } as any,
        () => new Date('2026-01-05T10:00:00Z'),
    );
    return { service, state, git, usage, comments, receipts, reader, workspace, store };
}

beforeEach(() => agentRun.mockReset().mockResolvedValue(fixed));

describe('RuntimeE2eRepair', () => {
    it('opens one pull request for a failure, says it is not proven, and never tries it again', async () => {
        const t = setup();
        await t.service.tick();
        await t.service.tick();
        expect(agentRun).toHaveBeenCalledTimes(1);
        expect(t.state.prs).toHaveLength(1);
        expect(t.state.prs[0]).toMatchObject({ baseBranch: 'main', branch: expect.stringMatching(/^kody\/e2e-repair-[0-9a-f]{12}$/), title: 'fix(e2e): close at 23h', files: [{ path: 'src/a.ts', content: 'new' }] });
        expect(t.state.prs[0].body).toContain('Not proven yet');
        expect(t.state.prs[0].body).not.toContain('@someone');
        expect(t.workspace.close).toHaveBeenCalledTimes(1);
        expect(t.usage.settle).toHaveBeenCalledWith('res', { inputTokens: 100, outputTokens: 20, model: 'm' });
    });

    it('asks a person to confirm a test that changed what it expects', async () => {
        agentRun.mockResolvedValue({ ...fixed, draft: { ...draft, cause: 'outdated_test' } });
        const t = setup();
        await t.service.tick();
        expect(t.state.prs[0].body).toContain('Merge it only if the product was meant to change');
    });

    it.each([
        ['passed', '**Proven:**'],
        ['failed', '**Not fixed:**'],
        ['skipped', '**Not proven:**'],
    ])('reads the test itself on the pull request, once per commit: %s', async (status, said) => {
        const t = setup();
        await t.service.tick();
        await t.service.tick();
        expect(t.state.posted).toEqual([]);
        // The spec is green in all three: only the test tells.
        t.state.suite = { suiteRunId: 's', headSha: 'c1', results: [{ spec: SPEC, status: 'passed', tests: [{ title: 'buys', status, attempts: [{}] }] }] };
        await t.service.tick();
        await t.service.tick();
        expect(t.state.posted).toHaveLength(1);
        expect(t.state.posted[0]).toMatchObject({ prNumber: 7, body: expect.stringContaining(said) });
        t.state.suite = { ...t.state.suite, headSha: 'c2' };
        await t.service.tick();
        expect(t.state.posted).toHaveLength(2);
    });

    it('tries the comment again when the platform did not take it', async () => {
        const t = setup({ postFails: true, suite: { suiteRunId: 's', headSha: 'c1', results: [] } });
        for (let i = 0; i < 3; i++) await t.service.tick();
        expect(t.comments.post).toHaveBeenCalledTimes(2);
    });

    it('keeps a comment that may have been posted, and looks for it before posting again', async () => {
        const t = setup({ suite: { suiteRunId: 's', headSha: 'c1', results: [] } });
        t.comments.post.mockRejectedValueOnce(new Error('timeout'));
        for (let i = 0; i < 3; i++) await t.service.tick();
        expect(t.comments.post).toHaveBeenCalledTimes(1);
        for (const v of t.store.values()) if (!v.outcome) v.lapsed = true;
        await t.service.tick();
        const [first, second] = t.comments.post.mock.calls.map(([i]: any) => i);
        expect(first.mayBePosted).toBe(false);
        expect(second).toEqual({ ...first, mayBePosted: true });
    });

    it('says the proof of a repair whose test no longer fails on main', async () => {
        const t = setup();
        await t.service.tick();
        t.reader.failingOnMain.mockResolvedValue([]);
        t.state.suite = { suiteRunId: 's', headSha: 'c1', results: [] };
        await t.service.tick();
        expect(t.state.posted).toHaveLength(1);
        // Every repair of 30 days at the highest daily limit, so none is past the page.
        expect(t.receipts.answered.mock.lastCall![2 as never]).toBe(31 * 20);
    });

    it('ends an attempt whose clone outlives it, and closes the sandbox when it comes', async () => {
        const ended = new AbortController();
        const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(ended.signal);
        const late = { close: jest.fn(async () => undefined) };
        let opened: (w: unknown) => void = () => undefined;
        const t = setup({ open: () => (setImmediate(() => ended.abort()), new Promise((r) => (opened = r))) });
        await t.service.tick();
        timeout.mockRestore();
        expect(agentRun).not.toHaveBeenCalled();
        expect(t.usage.cancel).toHaveBeenCalledWith('res');
        opened(late);
        await new Promise(setImmediate);
        expect(late.close).toHaveBeenCalledTimes(1);
    });

    it('keeps the whole reservation counted when the provider reports no usage', async () => {
        agentRun.mockResolvedValue({ ...fixed, usage: {} });
        const t = setup();
        await t.service.tick();
        expect(t.usage.settle).toHaveBeenCalledWith('res', { inputTokens: 1_200_000, outputTokens: 0, model: 'm' });
    });

    it('remembers a failure it could not explain, and opens nothing', async () => {
        agentRun.mockResolvedValue({ status: 'no_fix', reason: 'the cause could not be proved', usage: {}, steps: 3 });
        const t = setup();
        await t.service.tick();
        await t.service.tick();
        expect(agentRun).toHaveBeenCalledTimes(1);
        expect(t.state.prs).toEqual([]);
    });

    it('tries again after a run that broke, only within the day limit', async () => {
        agentRun.mockResolvedValue({ status: 'broke', usage: {}, steps: 1 });
        const t = setup({ perDay: 2 });
        for (let i = 0; i < 4; i++) await t.service.tick();
        expect(agentRun).toHaveBeenCalledTimes(2);
    });

    it('keeps the reservation counted and closes the sandbox when the agent throws', async () => {
        agentRun.mockRejectedValue(new Error('timeout'));
        const t = setup();
        await t.service.tick();
        expect(t.usage.settle).toHaveBeenCalledWith('res', expect.objectContaining({ inputTokens: 1_200_000, outputTokens: 0 }));
        expect(t.workspace.close).toHaveBeenCalled();
        expect(t.receipts.release).toHaveBeenCalled();
    });

    it('makes one attempt per tick, one per error and not one per test', async () => {
        const t = setup({ rows: [failing, { ...failing, spec: 'b.cy.ts' }, { ...failing, spec: 'c.cy.ts', signature: 'other' }] });
        await t.service.tick();
        expect(agentRun).toHaveBeenCalledTimes(1);
        expect(agentRun.mock.calls[0][0].candidate.tests).toHaveLength(2);
        await t.service.tick();
        expect(agentRun).toHaveBeenCalledTimes(2);
        await t.service.tick();
        expect(agentRun).toHaveBeenCalledTimes(2);
    });

    it('never undoes what main changed while the agent worked', async () => {
        const heads = ['head1', 'head2'];
        const t = setup({ git: { getDefaultBranchHead: jest.fn(async () => ({ status: 'ok', branch: 'main', sha: heads.shift() ?? 'head2' })), readFileAtCommit: jest.fn(async () => 'someone changed it') } });
        await t.service.tick();
        expect(t.state.prs).toEqual([]);
        expect(t.receipts.release).toHaveBeenCalled();
    });

    it('takes over the pull request an attempt that died had opened', async () => {
        const t = setup({ git: { findOpenPullRequestByBranch: jest.fn(async () => ({ number: 9 })) }, suite: { suiteRunId: 's', headSha: 'c1', results: [] } });
        await t.service.tick();
        await t.service.tick();
        expect(agentRun).not.toHaveBeenCalled();
        expect(t.state.posted[0].prNumber).toBe(9);
    });

    it.each([
        ['is not released', { released: false }],
        ['is gone', { env: null }],
        ['does not run the suite on pull requests', { env: { suiteCi: false } }],
    ])('leaves an environment alone when it %s', async (_n, over) => {
        const t = setup(over as any);
        await t.service.tick();
        expect(t.reader.failingOnMain).not.toHaveBeenCalled();
    });

    it.each([
        ['no sandbox', { workspace: null }],
        ['no tokens left', { reserve: null }],
    ])('does not remember the failure when there was %s', async (_n, over) => {
        const t = setup(over as any);
        await t.service.tick();
        expect(agentRun).not.toHaveBeenCalled();
        expect(t.store.size).toBe(0);
    });
});
