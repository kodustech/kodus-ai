import { EnvironmentViewBuilder } from '../application/use-cases/environment-view';

// Dev 2026-12-04: a template that failed bake 3 times stopped rebuilding and the screen said nothing.
// The view names the stop so an admin can try again; a template that is ready or still retrying shows nothing.

const ORG = 'org-1';
const ENV = 'env-1';
const NOW = new Date('2026-12-05T12:00:00.000Z');
const product = { environmentId: ENV, organizationId: ORG, repositoryId: 'repo-1', repositoryName: 'acme/shop', state: 'active', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z' };

const builder = (stopped: unknown, readyFor: unknown = null, failed: unknown = null) =>
    new EnvironmentViewBuilder(
        { listByOrganization: async () => [product], get: async () => product } as any,
        { list: async () => [] } as any,
        { blockedForRuns: async () => [], approvals: async () => [] } as any,
        () => NOW,
        { get: async () => null } as any,
        undefined,
        undefined,
        undefined,
        undefined,
        { readyFor: async () => readyFor, stoppedFor: async (o: string, e: string) => (o === ORG && e === ENV ? stopped : null), failedFor: async (o: string, e: string) => (o === ORG && e === ENV ? failed : null) } as any,
    );
const viewOf = async (b: EnvironmentViewBuilder) => {
    const found = await b.source(ORG, ENV);
    return b.view(found!.env, found!.runs, false);
};

describe("an environment's template that stopped retrying", () => {
    it('is named on the view with the failures, the reason and when it stopped', async () => {
        const view = await viewOf(builder({ failures: 3, reason: 'bake_failed: cell never registered', stoppedAt: '2026-12-04T23:00:00.000Z' }));
        expect(view.templateRetry).toEqual({ state: 'stopped', failures: 3, reason: 'bake_failed: cell never registered', stoppedAt: '2026-12-04T23:00:00.000Z' });
    });

    it('is absent when the template is not stopped, and a failing read loses the line, never the environment', async () => {
        expect((await viewOf(builder(null))).templateRetry).toBeUndefined();
        const broken = new EnvironmentViewBuilder(
            { listByOrganization: async () => [product], get: async () => product } as any,
            { list: async () => [] } as any,
            { blockedForRuns: async () => [], approvals: async () => [] } as any,
            () => NOW,
            { get: async () => null } as any,
            undefined, undefined, undefined, undefined,
            { readyFor: async () => null, stoppedFor: async () => Promise.reject(new Error('db down')) } as any,
        );
        expect((await viewOf(broken)).templateRetry).toBeUndefined();
    });
});

// prod 2026-12-16: the setup was green, the template bake failed and every Run booted cold while the screen said nothing.
describe("an environment whose template build failed with none ready", () => {
    it('is named on the view as failed with the cause, so the screen says Runs boot cold', async () => {
        const view = await viewOf(builder(null, null, { reason: 'bake_failed:error: RUN npm ci: exit status 1', failedAt: '2026-12-16T10:00:00.000Z' }));
        expect(view.templateRetry).toEqual({ state: 'failed', reason: 'bake_failed:error: RUN npm ci: exit status 1', failedAt: '2026-12-16T10:00:00.000Z' });
    });

    it('names the stop first when the template also stopped retrying', async () => {
        const view = await viewOf(builder({ failures: 3, reason: 'bake_failed:error', stoppedAt: '2026-12-16T11:00:00.000Z' }, null, { reason: 'bake_failed:error', failedAt: '2026-12-16T10:00:00.000Z' }));
        expect(view.templateRetry).toMatchObject({ state: 'stopped' });
    });
});
