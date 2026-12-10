import { buildCacheLogFields, isBlocked } from '@libs/runtime/environment';
import type { BuildCacheReport } from '@libs/runtime/environment';

import { shopRunRequest } from '../../e2e/fixtures';
import { runRuntimeRun } from './run-orchestrator';
import { inMemoryRunDeps } from './testing';

// The build cache signal on a Run (docs/runtime/build-cache.md "Signals"): each side's report is kept apart from the boot
// phases, and an ALARM fires when a side was granted the cache, the environment's template is ready, and the build
// imported nothing of it.

const seed = async (projection: any, req: ReturnType<typeof shopRunRequest>) =>
    projection.upsert(req.runId, {
        attempt: req.attempt,
        correlationId: req.correlationId,
        organizationId: req.organizationId,
        teamId: req.teamId,
        repositoryId: req.repository.id,
        repositoryName: req.repository.name,
        prNumber: req.pullRequest.number,
        headSha: req.pullRequest.headSha,
        baseSha: req.pullRequest.baseSha,
        environmentId: req.environment.environmentId,
        imageId: req.environment.imageId,
        state: 'queued',
        requestedAt: req.requestedAt,
    });

type SideCache = { cache?: BuildCacheReport; granted?: boolean };

async function runWith(sides: { base?: SideCache; pr?: SideCache }, opts: { templateReady?: boolean | 'throws' | 'absent' } = {}) {
    const ctx = inMemoryRunDeps();
    const { deps, projection, logged } = ctx;
    const hasReady = jest.fn(async () => {
        if (opts.templateReady === 'throws') throw new Error('db down');
        return opts.templateReady !== false;
    });
    if (opts.templateReady !== 'absent') deps.templates = { hasReady };
    const acquire = deps.env.acquire.bind(deps.env);
    deps.env.acquire = async (r) => {
        const c = await acquire(r);
        const s = sides[r.ref.side as 'base' | 'pr'];
        if (isBlocked(c) || !s) return c;
        return { ...c, timing: { prepareMs: 1_000, ...(s.cache ? { buildSteps: { steps: 1, done: 1, cached: 0, errored: 0, slowest: [], buildCache: s.cache } } : {}) }, ...(s.granted ? { cacheGranted: true } : {}) };
    };
    const req = shopRunRequest();
    await seed(projection, req);
    await runRuntimeRun(req, deps);
    const alarms = logged.filter((l) => l.alarm === true && l.msg === 'run.build_cache_not_reaching');
    return { run: (await projection.get(req.runId))!, logged, alarms, hasReady, req };
}

const HIT: BuildCacheReport = [{ service: 'app', input: 'cold', imported: 'hit', exported: 'off' }];
const MISS: BuildCacheReport = [{ service: 'app', input: 'cold', imported: 'not_found', exported: 'off' }];
const OFF: BuildCacheReport = [{ service: 'app', input: 'state_overlay', imported: 'off', exported: 'off' }];

describe('the build cache signal of a Run', () => {
    it('keeps each side per side, apart from bootTiming, with a service name cleaned', async () => {
        const perService: BuildCacheReport = [
            { service: 'api', input: 'state_seed', imported: 'hit', exported: 'off' },
            { service: 'web', input: 'cold', imported: 'not_found', exported: 'off' },
        ];
        const { run } = await runWith({ base: { cache: HIT }, pr: { cache: perService } });
        expect(run.buildCache).toEqual([
            { side: 'base', ...HIT[0] },
            { side: 'pr', service: 'api', input: 'state_seed', imported: 'hit', exported: 'off' },
            { side: 'pr', service: 'web', input: 'cold', imported: 'not_found', exported: 'off' },
        ]);
        expect(JSON.stringify(run.bootTiming)).not.toContain('buildCache');
    });

    it('keeps the manifests digest and file count a cell sent, and nothing for one that sent none', async () => {
        const withDigest: BuildCacheReport = [{ service: 'api', input: 'cold', imported: 'hit', exported: 'off', manifests: '0123456789abcdef', manifestFiles: 7 }];
        const { run } = await runWith({ base: { cache: withDigest }, pr: { cache: HIT } });
        expect(run.buildCache).toEqual([
            { side: 'base', service: 'api', input: 'cold', imported: 'hit', exported: 'off', manifests: '0123456789abcdef', manifestFiles: 7 },
            { side: 'pr', ...HIT[0] },
        ]);
        expect(run.buildCache![1]).not.toHaveProperty('manifests');
        expect(buildCacheLogFields(withDigest)).toEqual(expect.objectContaining({ buildManifests: '0123456789abcdef' }));
        expect(buildCacheLogFields(HIT)).not.toHaveProperty('buildManifests');
    });

    it('a cell that sends none leaves the field absent', async () => {
        const { run } = await runWith({ base: {}, pr: {} });
        expect(run).not.toHaveProperty('buildCache');
    });

    it.each([
        ['not_found', MISS],
        ['off', OFF],
    ])('ALARM: the cache was granted, the template is ready and the import answered %s', async (_n, cache) => {
        const { alarms } = await runWith({ base: { cache: HIT, granted: true }, pr: { cache, granted: true } });
        expect(alarms).toEqual([expect.objectContaining({ level: 'warn', alarm: true, side: 'pr', buildCacheInput: cache === MISS ? 'cold' : 'state_overlay', buildCacheImported: cache[0].imported })]);
    });

    it('the alarm names each side that missed, and never a service name', async () => {
        const { alarms } = await runWith({ base: { cache: MISS, granted: true }, pr: { cache: [{ ...MISS[0], service: 'secret-service-name' }], granted: true } });
        expect(alarms.map((a) => a.side).sort()).toEqual(['base', 'pr']);
        expect(JSON.stringify(alarms)).not.toContain('secret-service-name');
    });

    it('no alarm while the template is not ready: a cache nobody seeded yet is expected to be missing', async () => {
        const { alarms } = await runWith({ pr: { cache: MISS, granted: true } }, { templateReady: false });
        expect(alarms).toEqual([]);
    });

    it('no alarm when the cache was not granted to that side (nothing was promised)', async () => {
        const { alarms, hasReady } = await runWith({ pr: { cache: MISS } });
        expect(alarms).toEqual([]);
        expect(hasReady).not.toHaveBeenCalled();
    });

    it('no alarm on a hit, nor on a build that ran nothing (input none)', async () => {
        const { alarms } = await runWith({ base: { cache: HIT, granted: true }, pr: { cache: [{ service: 'app', input: 'none', imported: 'off', exported: 'off' }], granted: true } });
        expect(alarms).toEqual([]);
    });

    it('a template that cannot be read says so and raises no alarm, and the Run goes on', async () => {
        const { alarms, logged, run } = await runWith({ pr: { cache: MISS, granted: true } }, { templateReady: 'throws' });
        expect(alarms).toEqual([]);
        expect(logged).toContainEqual(expect.objectContaining({ msg: 'run.build_cache_template_unread', level: 'warn' }));
        expect(run.state).not.toBe('errored');
    });

    it('a worker wired with no template reader raises nothing', async () => {
        const { alarms } = await runWith({ pr: { cache: MISS, granted: true } }, { templateReady: 'absent' });
        expect(alarms).toEqual([]);
    });
});
