import { runtimeCommandHandlers } from './runtime-command-handlers';
import { RuntimeCommandName } from '@libs/runtime/contracts/runtime-commands';
import { InMemoryRunProjectionStore } from '@libs/runtime/run/testing';

import { InMemoryPrAdmissionStore } from '../../shared/admission/testing';
import { InMemoryCommandStore, InMemoryDistributedLocks } from '../../shared/persistence/testing';
import { SuiteRequestedHandler } from './suite-requested.handler';

// docs/runtime/e2e-suites.md section 11: a suite run starts from its own command, on the Run lane, and the handler only
// enqueues it (a handler never waits on a workflow).

const body = (over: Record<string, unknown> = {}) => ({
    suiteRunId: '0b8e3c2a-6d1f-4a57-9c3e-1f2a3b4c5d6e',
    organizationId: 'org-a',
    environmentId: 'env-shop',
    repositoryId: 'repo-1',
    mode: 'baseline',
    mainSha: 'a'.repeat(40),
    requestedAt: '2026-11-23T12:00:00.000Z',
    key: 'suite-1',
    ...over,
});

describe('SuiteRequestedHandler', () => {
    it('hands a valid request to the engine and returns without waiting for the run', async () => {
        const started: unknown[] = [];
        const h = new SuiteRequestedHandler({ start: async (c) => (started.push(c), 'wf-1') });
        expect(await h.handle(body())).toBeUndefined();
        expect(started).toEqual([expect.objectContaining({ suiteRunId: '0b8e3c2a-6d1f-4a57-9c3e-1f2a3b4c5d6e', mode: 'baseline' })]);
    });

    // dev 2026-12-09: a PR with no Proof Run got a new head; its old CI suite kept the org's suite queue and 20 hosts, and the new one never started.
    it("a CI suite for a new head cancels the PR's suites for other heads before it starts; a baseline cancels nothing", async () => {
        const order: string[] = [];
        const asked: unknown[] = [];
        const cancel = { cancelPullRequest: async (i: unknown) => (asked.push(i), order.push('cancel'), 1) };
        const h = new SuiteRequestedHandler({ start: async () => (order.push('start'), 'wf-1') }, cancel);
        await h.handle(body({ mode: 'ci', prNumber: 9, prSha: 'b'.repeat(40), mergeBase: 'a'.repeat(40) }));
        expect(asked).toEqual([{ organizationId: 'org-a', repositoryId: 'repo-1', prNumber: 9, keepHead: 'b'.repeat(40) }]);
        expect(order).toEqual(['cancel', 'start']);
        await h.handle(body());
        expect(asked).toHaveLength(1);
        const failing = new SuiteRequestedHandler({ start: async () => (order.push('start'), 'wf-1') }, { cancelPullRequest: async () => Promise.reject(new Error('db down')) });
        await failing.handle(body({ mode: 'ci', prNumber: 9, prSha: 'b'.repeat(40), mergeBase: 'a'.repeat(40) }));
        expect(order.at(-1)).toBe('start');
    });

    it("a benchmark starts beside the PR's CI and cancels none of its suites", async () => {
        const asked: unknown[] = [];
        const started: unknown[] = [];
        const h = new SuiteRequestedHandler({ start: async (c) => (started.push(c), 'wf-1') }, { cancelPullRequest: async (i: unknown) => (asked.push(i), 1) });
        await h.handle(body({ mode: 'ci', prNumber: 9, prSha: 'b'.repeat(40), mergeBase: 'a'.repeat(40), manualCi: true, benchmark: { maxShards: 2, reuseRunner: true } }));
        expect(asked).toEqual([]);
        expect(started).toEqual([expect.objectContaining({ benchmark: { maxShards: 2, reuseRunner: true } })]);
    });

    it('answers invalid for a request that breaks the contract, and starts nothing', async () => {
        const started: unknown[] = [];
        const h = new SuiteRequestedHandler({ start: async (c) => (started.push(c), 'wf-1') });
        // A PR suite names its PR, its head and the merge base; a baseline names none.
        expect(await h.handle(body({ mode: 'ci' }))).toMatchObject({ invalid: expect.any(String) });
        expect(await h.handle(body({ prNumber: 3 }))).toMatchObject({ invalid: expect.any(String) });
        expect(started).toEqual([]);
    });

    it('is a handler of the command only when the worker has an engine for it', () => {
        const base = { engine: {} as any, projection: new InMemoryRunProjectionStore(), commands: new InMemoryCommandStore(), admissions: new InMemoryPrAdmissionStore(), locks: new InMemoryDistributedLocks() };
        expect(runtimeCommandHandlers(base).some((h) => h.event === RuntimeCommandName.SuiteRequested)).toBe(false);
        expect(runtimeCommandHandlers({ ...base, suites: { start: async () => 'wf' } }).some((h) => h.event === RuntimeCommandName.SuiteRequested)).toBe(true);
    });
});
