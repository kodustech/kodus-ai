import { loadRuntimeApiConfig } from '../infrastructure/runtime-api.config';
import { RuntimeSuiteCiTrigger } from '../application/suite-ci-trigger.service';
import { ORG, REPO, SHA, TEAM } from './fixtures';

jest.mock('@libs/core/log/logger', () => ({ createLogger: () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }) }));

// docs/runtime/e2e-suites.md section 11: CI mode starts from the PR's own events. Off unless the deployment asks for it: the
// suite holds several hosts for tens of minutes, so no organization gets it by surprise.

const event = (over: Record<string, unknown> = {}) => ({ organizationId: ORG, teamId: TEAM, repository: { id: REPO, name: 'acme/shop' }, prNumber: 42, event: 'synchronize', headSha: SHA, labels: [], observedAt: '2026-11-23T12:00:00.000Z', ...over }) as any;
const environment = { environmentId: 'env-1', organizationId: ORG, teamId: TEAM, repositoryId: REPO, repositoryName: 'acme/shop', createdAt: '2026-11-01T00:00:00.000Z' };

function world(o: { suiteCi?: boolean; env?: object | null; all?: object[] } = {}) {
    const asked: unknown[] = [];
    const requester = { requestCi: jest.fn(async (i: unknown) => (asked.push(i), { status: 'requested' as const, suiteRunId: 's' })) };
    const one = o.env === undefined ? environment : o.env;
    const store = {
        findByRepository: async () => one,
        listByOrganization: async () => o.all ?? (one ? [one] : []),
        get: async (_o: string, id: string) => (id === 'env-2' ? { ...environment, environmentId: 'env-2' } : null),
    };
    const trigger = new RuntimeSuiteCiTrigger({ suiteCi: o.suiteCi ?? true } as any, store as any, requester);
    return { trigger, asked, requester };
}

it('only accepts current approvals when configured, including during recovery, and leaves manual requests alone', async () => {
    const approved = event({ event: 'approved' });
    expect(await world().trigger.onPullRequest(approved)).toMatchObject({ reason: 'event' });
    const w = world({ env: { ...environment, suiteCi: true, suiteCiEvents: ['approved'] } });
    for (const name of ['opened', 'synchronize', 'ready_for_review', 'reopened']) {
        expect(await w.trigger.onPullRequest(event({ event: name }))).toMatchObject({ reason: 'event' });
    }
    await w.trigger.onPullRequest(event(), undefined, { environmentId: 'env-1', headSha: SHA });
    await w.trigger.onPullRequest({ ...approved, headSha: undefined });
    expect(w.asked).toHaveLength(0);
    await w.trigger.onPullRequest(approved);
    await w.trigger.onPullRequest(event({ event: 'comment', flows: true, commentId: '22' }));
    expect(w.asked).toEqual([expect.objectContaining({ eventHead: SHA }), expect.objectContaining({ askedBy: '22' })]);
});

describe('the suite config of the product', () => {
    it('is off unless API_RUNTIME_SUITE_CI is true', () => {
        expect(loadRuntimeApiConfig({} as NodeJS.ProcessEnv).suiteCi).toBe(false);
        expect(loadRuntimeApiConfig({ API_RUNTIME_SUITE_CI: 'true' } as unknown as NodeJS.ProcessEnv).suiteCi).toBe(true);
        expect(loadRuntimeApiConfig({ API_RUNTIME_SUITE_CI: '1' } as unknown as NodeJS.ProcessEnv).suiteCi).toBe(false);
    });
});

describe('the CI trigger', () => {
    it('rechecks the explicit switch and environment before recovery and pins the expected head', async () => {
        const recovery = { environmentId: 'env-1', headSha: SHA };
        for (const env of [environment, { ...environment, suiteCi: false }, { ...environment, suiteCi: true, environmentId: 'other' }]) {
            const w = world({ env });
            await w.trigger.onPullRequest(event(), undefined, recovery);
            expect(w.asked).toHaveLength(0);
        }
        const w = world({ env: { ...environment, suiteCi: true } });
        await w.trigger.onPullRequest(event(), undefined, recovery);
        expect(w.asked).toMatchObject([{ expectedHead: SHA, prNumber: 42 }]);
        for (const mismatch of [{ teamId: 'another-team' }, { repository: { id: REPO, name: 'other/shop' } }]) {
            expect(await w.trigger.onPullRequest(event(mismatch), undefined, recovery)).toEqual({ status: 'skipped', reason: 'disabled' });
        }
        expect(w.asked).toHaveLength(1);
    });

    it.each(['opened', 'reopened', 'ready_for_review', 'synchronize'])('asks for the suite of the repository environment on %s', async (name) => {
        const w = world();
        expect(await w.trigger.onPullRequest(event({ event: name }))).toMatchObject({ status: 'requested' });
        expect(w.asked).toEqual([{ environment, prNumber: 42 }]);
    });

    it.each([['closed'], ['comment']])('does nothing on %s', async (name) => {
        const w = world();
        expect(await w.trigger.onPullRequest(event({ event: name }))).toEqual({ status: 'skipped', reason: 'event' });
        expect(w.asked).toEqual([]);
    });

    it('does nothing where the deployment did not turn it on, or the repository has no environment', async () => {
        const off = world({ suiteCi: false });
        expect(await off.trigger.onPullRequest(event())).toEqual({ status: 'skipped', reason: 'disabled' });
        expect(off.asked).toEqual([]);
        expect(await world({ env: null }).trigger.onPullRequest(event())).toEqual({ status: 'skipped', reason: 'no_environment' });
    });

    it('follows the environment\'s own switch over the deployment\'s default: on where the deployment is off, off where it is on, and the default when the switch is not set', async () => {
        const onHere = world({ suiteCi: false, env: { ...environment, suiteCi: true } });
        expect(await onHere.trigger.onPullRequest(event())).toMatchObject({ status: 'requested' });
        const offHere = world({ suiteCi: true, env: { ...environment, suiteCi: false } });
        expect(await offHere.trigger.onPullRequest(event())).toEqual({ status: 'skipped', reason: 'disabled' });
        expect(offHere.asked).toEqual([]);
        for (const unset of [undefined, null]) {
            expect(await world({ suiteCi: true, env: { ...environment, suiteCi: unset } }).trigger.onPullRequest(event())).toMatchObject({ status: 'requested' });
            expect(await world({ suiteCi: false, env: { ...environment, suiteCi: unset } }).trigger.onPullRequest(event())).toEqual({ status: 'skipped', reason: 'disabled' });
        }
    });

    it('runs on `@kody proof --all` even where the switch is off, as a run of its own keyed by the comment', async () => {
        const w = world({ suiteCi: false, env: { ...environment, suiteCi: false } });
        expect(await w.trigger.onPullRequest(event({ event: 'comment', flows: true, commentId: 'c-9' }))).toMatchObject({ status: 'requested' });
        expect(w.asked).toEqual([{ environment: { ...environment, suiteCi: false }, prNumber: 42, askedBy: 'c-9' }]);
        expect(await world({ env: null }).trigger.onPullRequest(event({ event: 'comment', flows: true }))).toEqual({ status: 'skipped', reason: 'no_environment' });
    });

    it('runs `--all` on the environment the Proof Run was decided for, not whichever the repository lookup returns', async () => {
        const w = world();
        await w.trigger.onPullRequest(event({ event: 'comment', flows: true, commentId: 'c-9' }), 'env-2');
        expect(w.asked).toEqual([{ environment: { ...environment, environmentId: 'env-2' }, prNumber: 42, askedBy: 'c-9' }]);
    });

    it("runs every environment of the repository whose switch is on, oldest first, never one that is off or another repository's", async () => {
        // Several environments of one repository (environment-scope.ts): each has its own suite and check; the requester
        // drops the ones whose scope the PR does not touch.
        const env = (id: string, createdAt: string, suiteCi: boolean | null, repositoryId = REPO) => ({ ...environment, environmentId: id, createdAt, suiteCi, repositoryId });
        const all = [env('off', '2026-12-08T00:00:00.000Z', null), env('newer-on', '2026-12-07T00:00:00.000Z', true), env('on', '2026-12-06T00:00:00.000Z', true), env('other-repo', '2026-12-01T00:00:00.000Z', true, 'other')];
        const w = world({ suiteCi: false, all });
        expect(await w.trigger.onPullRequest(event())).toMatchObject({ status: 'requested' });
        expect(w.asked).toEqual([
            { environment: all[2], prNumber: 42 },
            { environment: all[1], prNumber: 42 },
        ]);
        const none = world({ suiteCi: false, all: [env('off', '2026-12-08T00:00:00.000Z', null), env('off-2', '2026-12-09T00:00:00.000Z', false)] });
        expect(await none.trigger.onPullRequest(event())).toEqual({ status: 'skipped', reason: 'disabled' });
        expect(await world({ all: [env('other-repo', '2026-12-01T00:00:00.000Z', true, 'other')] }).trigger.onPullRequest(event())).toEqual({ status: 'skipped', reason: 'no_environment' });
    });

    it('one environment that fails to ask never keeps the next one of the repository from its suite', async () => {
        const env = (id: string, createdAt: string) => ({ ...environment, environmentId: id, createdAt, suiteCi: true });
        const all = [env('first', '2026-12-06T00:00:00.000Z'), env('second', '2026-12-07T00:00:00.000Z')];
        const w = world({ all });
        w.requester.requestCi.mockRejectedValueOnce(new Error('git down'));
        expect(await w.trigger.onPullRequest(event())).toMatchObject({ status: 'requested' });
        expect(w.requester.requestCi.mock.calls.map(([i]) => (i as { environment: { environmentId: string } }).environment.environmentId)).toEqual(['first', 'second']);
        expect(w.asked).toHaveLength(1);
    });

    it('never throws: a suite that cannot be asked for is logged, and the Run trigger goes on', async () => {
        const w = world();
        w.requester.requestCi.mockRejectedValueOnce(new Error('git down'));
        expect(await w.trigger.onPullRequest(event())).toEqual({ status: 'skipped', reason: 'failed' });
    });
});
