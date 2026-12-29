import type { EnvironmentSetupRecord } from '@libs/runtime/run';

import { EnvironmentViewBuilder } from '../application/use-cases/environment-view';
import { RequestEnvironmentSetupUseCase } from '../application/use-cases/request-environment-setup.use-case';
import type { EnvironmentSetupStatus, ProductEnvironment } from '../domain/ports';
import { isSetupInFlight } from '../domain/setup-in-flight';

// Which setup answers the product row's latest request, read through the environment view and the status route the
// screens poll. A request B made while an earlier setup A still ran waits for A (SETUP_TURN_MAX_WAIT_MS, 3 h); past
// that wait it ends without a record (it never replaces A while A runs), and A's record keeps B's request
// (yieldedRequestedAt). Only then is A's end the answer: a B still queued has yet to start, however old its request.

const ORG = 'org-1';
const ENV = 'env-1';
const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-20T00:00:00.000Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();

const product = (setupRequestedAt: string): ProductEnvironment => ({
    environmentId: ENV,
    organizationId: ORG,
    teamId: 'team-1',
    repositoryId: 'repo-1',
    repositoryName: 'acme/shop',
    state: 'setup_requested',
    setupRequestedAt,
    createdAt: at(0),
    updatedAt: setupRequestedAt,
});

const record = (patch: Partial<EnvironmentSetupRecord>): EnvironmentSetupRecord =>
    ({
        environmentId: ENV,
        organizationId: ORG,
        repositoryId: 'repo-1',
        key: `${ENV}:${patch.requestedAt}`,
        state: 'setting_up',
        steps: [],
        blockers: [],
        requestedAt: at(0),
        updatedAt: at(0),
        ...patch,
    }) as EnvironmentSetupRecord;

function world(env: ProductEnvironment, setup: EnvironmentSetupRecord | null, now: number) {
    const builder = new EnvironmentViewBuilder(
        { listByOrganization: async () => [env], get: async (_o: string, id: string) => (id === env.environmentId ? env : null) } as never,
        { list: async () => [] } as never,
        { blockedForRuns: async () => [], approvals: async () => [] } as never,
        () => new Date(now),
        {
            get: async () => setup,
            statuses: async (): Promise<EnvironmentSetupStatus[]> =>
                setup
                    ? [{ environmentId: ENV, state: setup.state, requestedAt: setup.requestedAt, updatedAt: setup.updatedAt, ...(setup.yieldedRequestedAt ? { yieldedRequestedAt: setup.yieldedRequestedAt } : {}) }]
                    : [],
        } as never,
    );
    const requested: string[] = [];
    const request = new RequestEnvironmentSetupUseCase(
        {} as never,
        {} as never,
        { request: async (e: ProductEnvironment) => (requested.push(e.environmentId), e) } as never,
        undefined,
        builder,
        () => new Date(now),
    );
    return {
        state: async () => {
            const found = await builder.source(ORG, ENV);
            const view = await builder.view(found!.env, found!.runs, false);
            const [status] = await builder.statuses(ORG, null);
            // The route the screens poll and the page's view agree, or the web reads the view again on every poll.
            expect(status.state).toBe(view.state);
            return view.state;
        },
        startFor: () => request.startFor(env, { uuid: 'user-1' }),
        requested,
    };
}

describe('the setup that answers the latest request, as the environment view shows it', () => {
    // A requested at 0 runs past 6 h; B requested at 3 h waits for it and expires at 6 h; A ends at 6 h 5 min.
    const requestB = at(3 * HOUR);
    const now = T0 + 6 * HOUR + 10 * 60_000;

    it.each(['active', 'blocked'] as const)('shows the earlier setup ended %s after a request that waited past its turn and wrote nothing', async (state) => {
        const a = record({ state, requestedAt: at(0), updatedAt: at(6 * HOUR + 5 * 60_000), finishedAt: at(6 * HOUR + 5 * 60_000), yieldedRequestedAt: requestB });
        const w = world(product(requestB), a, now);
        expect(await w.state()).toBe(state);
        // Nothing is on its way: a new request is taken.
        expect(await w.startFor()).toMatchObject({ inFlight: false });
        expect(w.requested).toEqual([ENV]);
    });

    it('a fresh request after the last setup ended stays on its way until its own record appears (no duplicate)', async () => {
        // A ended at 1 h; B asked at 1 h 10 min; 2 s later the worker has not written B's record yet.
        const a = record({ state: 'active', requestedAt: at(0), updatedAt: at(HOUR), finishedAt: at(HOUR) });
        const asked = at(HOUR + 10 * 60_000);
        const w = world(product(asked), a, T0 + HOUR + 10 * 60_000 + 2_000);
        expect(await w.state()).toBe('setup_requested');
        expect(await w.startFor()).toMatchObject({ inFlight: true });
        expect(w.requested).toEqual([]);
        const b = world(product(asked), record({ state: 'setting_up', requestedAt: asked, updatedAt: at(HOUR + 10 * 60_000 + 3_000) }), T0 + HOUR + 10 * 60_000 + 4_000);
        expect(await b.state()).toBe('setting_up');
        expect(await b.startFor()).toMatchObject({ inFlight: true });
    });

    it('a request that waits its turn behind a running setup stays on its way when that setup ends, until its own starts', async () => {
        // B asked (a recipe change, say) at 1 h while A ran; A ends at 2 h; B's turn poll has not written B's record yet.
        // Taking A's end as the answer here would show Ready and accept a duplicate for those seconds.
        const a = record({ state: 'active', requestedAt: at(0), updatedAt: at(2 * HOUR), finishedAt: at(2 * HOUR) });
        const w = world(product(at(HOUR)), a, T0 + 2 * HOUR + 2_000);
        expect(await w.state()).toBe('setup_requested');
        expect(await w.startFor()).toMatchObject({ inFlight: true });
        expect(w.requested).toEqual([]);
    });

    it('a request still queued past 3 h stays requested when the earlier setup ends, until its own record appears', async () => {
        // B waits behind other repositories' setups in the org queue: it has not started, so it neither expired nor wrote.
        const a = record({ state: 'active', requestedAt: at(0), updatedAt: at(4 * HOUR), finishedAt: at(4 * HOUR) });
        expect(await world(product(requestB), a, now).state()).toBe('setup_requested');
        const b = record({ state: 'blocked', requestedAt: requestB, updatedAt: at(7 * HOUR), finishedAt: at(7 * HOUR) });
        expect(await world(product(requestB), b, T0 + 7 * HOUR).state()).toBe('blocked');
    });

    it('a setup that yielded for an older request does not answer a newer one', async () => {
        const a = record({ state: 'active', requestedAt: at(0), updatedAt: at(6 * HOUR), finishedAt: at(6 * HOUR), yieldedRequestedAt: requestB });
        const w = world(product(at(6 * HOUR + 60_000)), a, now);
        expect(await w.state()).toBe('setup_requested');
        expect(await w.startFor()).toMatchObject({ inFlight: true });
    });

    it('a setup that ended before the request is never its answer, however old the request', async () => {
        // The request was lost: nothing answered it, and the screens say the setup did not finish (past 3 h).
        const a = record({ state: 'active', requestedAt: at(0), updatedAt: at(HOUR), finishedAt: at(HOUR) });
        const w = world(product(at(2 * HOUR)), a, T0 + 6 * HOUR);
        expect(await w.state()).toBe('setup_requested');
        expect(isSetupInFlight(product(at(2 * HOUR)), a, new Date(T0 + 6 * HOUR))).toBe(false);
    });

    it('a record still running is never taken as an end', async () => {
        const a = record({ state: 'setting_up', requestedAt: at(0), updatedAt: at(6 * HOUR + 5 * 60_000) });
        expect(await world(product(requestB), a, now).state()).toBe('setup_requested');
    });
});
