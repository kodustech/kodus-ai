import { Pool } from 'pg';

import { ensureRuntimeSchema } from '../../shared/persistence/runtime-schema';
import { isolatedDatabase } from '../../testing/isolated-database';
import { PgSuiteRuns, type SuiteRunRecord } from './pg-suite-runs';

const database = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'suite_runs');
const url = database.url;
const skip = !url || process.env.SKIP_INTEGRATION === 'true';

const run: SuiteRunRecord = {
    suiteRunId: '0b5c2f6e-6f1d-4c53-9a43-1d1f5f3a9c11',
    organizationId: 'org-a',
    environmentId: 'env-1',
    repositoryId: 'repo-1',
    mode: 'ci',
    prNumber: 7,
    prSha: 'a'.repeat(40),
    mergeBase: 'b'.repeat(40),
    mainSha: 'b'.repeat(40),
    requestedAt: new Date('2026-11-23T12:00:00.000Z'),
};

(skip ? describe.skip : describe)('the suite run, shard and result tables (real Postgres)', () => {
    let pool: Pool;
    let store: PgSuiteRuns;

    beforeAll(async () => {
        await database.create();
        pool = new Pool({ connectionString: url, max: 2 });
        await ensureRuntimeSchema(pool);
        store = new PgSuiteRuns(pool);
    });
    afterAll(async () => {
        await pool?.end();
        await database.drop();
    });
    beforeEach(async () => {
        for (const t of ['runtime_suite_results', 'runtime_suite_shards', 'runtime_suite_runs']) await pool.query(`DELETE FROM runtime.${t}`);
    });

    it('keeps the tested merge and original PR head distinct across persistence', async () => {
        const mergeSha = 'c'.repeat(40);
        await store.create({ ...run, mergeSha, manualCi: true, selection: { mode: 'full', reason: 'shadow', total: 4 } });
        expect((await store.get('org-a', run.suiteRunId))?.selection).toEqual({ mode: 'full', reason: 'shadow', total: 4 });
        expect(await store.get('org-a', run.suiteRunId)).toMatchObject({ mergeSha, manualCi: true, prSha: run.prSha, selection: { mode: 'full', total: 4 } });
    });

    it('a request delivered twice creates one run: the second finds it', async () => {
        expect(await store.create(run)).toEqual({ created: true });
        expect(await store.create(run)).toEqual({ created: false });
        expect((await store.get('org-a', run.suiteRunId))!.state).toBe('requested');
        // Another organization never sees it.
        expect(await store.get('org-b', run.suiteRunId)).toBeNull();
    });

    it('keeps the effective quarantine snapshot after a duplicate finish', async () => {
        const quarantineDecisions = [{spec:'pay',version:2,reason:'flaky',executed:true,suppressedTitles:['refund'],newTitles:['refund']}];
        await store.create(run);
        await store.finish('org-a',run.suiteRunId,'passed',new Date(),{quarantineDecisions});
        await store.finish('org-a',run.suiteRunId,'failed',new Date());
        expect(await store.get('org-a',run.suiteRunId)).toMatchObject({state:'passed',quarantineDecisions});
    });

    it('stores the plan once per shard, and a replan of the same shard replaces its specs', async () => {
        await store.create(run);
        await store.savePlan('org-a', run.suiteRunId, [{ shard: 0, specs: ['a.cy.ts', 'b.cy.ts'] }, { shard: 1, specs: ['c.cy.ts'] }]);
        await store.savePlan('org-a', run.suiteRunId, [{ shard: 1, specs: ['c.cy.ts', 'd.cy.ts'] }]);
        expect(await store.shards('org-a', run.suiteRunId)).toEqual([
            { shard: 0, state: 'planned', specs: ['a.cy.ts', 'b.cy.ts'] },
            { shard: 1, state: 'planned', specs: ['c.cy.ts', 'd.cy.ts'] },
        ]);
    });

    it('moves a requested run to running once, and never moves a finished one back', async () => {
        await store.create(run);
        const state = async () => (await store.get('org-a', run.suiteRunId))?.state;
        await store.markRunning('org-b', run.suiteRunId);
        expect(await state()).toBe('requested');
        await store.markRunning('org-a', run.suiteRunId);
        expect(await state()).toBe('running');
        await store.finish('org-a', run.suiteRunId, 'passed', new Date('2026-11-24T10:05:00Z'));
        await store.markRunning('org-a', run.suiteRunId);
        expect(await state()).toBe('passed');
    });

    it('records when a shard started and finished, only for its own organization', async () => {
        await store.create(run);
        await store.savePlan('org-a', run.suiteRunId, [{ shard: 0, specs: ['a.cy.ts'] }]);
        await store.markShard('org-a', run.suiteRunId, 0, 'running', new Date('2026-11-24T10:00:00Z'));
        await store.markShard('org-b', run.suiteRunId, 0, 'finished', new Date('2026-11-24T10:09:00Z'));
        await store.markShard('org-a', run.suiteRunId, 0, 'finished', new Date('2026-11-24T10:05:00Z'));
        const r = await pool.query(`SELECT state, started_at, finished_at FROM runtime.runtime_suite_shards WHERE suite_run_id = $1`, [run.suiteRunId]);
        expect(r.rows).toEqual([{ state: 'finished', started_at: new Date('2026-11-24T10:00:00Z'), finished_at: new Date('2026-11-24T10:05:00Z') }]);
    });

    it('appends the memory facts of each service a shard found down, only for its own organization, and reads them back with the shard', async () => {
        await store.create(run);
        await store.savePlan('org-a', run.suiteRunId, [{ shard: 0, specs: ['a.cy.ts'] }, { shard: 1, specs: ['b.cy.ts'] }]);
        const app = { service: 'app', claimId: 'c1', memoryCurrent: 100, memoryMax: null, oomKill: 2, top: [{ pid: 4, rssKb: 9, elapsedSec: 10, name: 'java' }] };
        await store.recordShardDiagnostics('org-a', run.suiteRunId, 0, app);
        await store.recordShardDiagnostics('org-a', run.suiteRunId, 0, { service: 'db', claimId: 'c1', top: [] });
        // A replay of the same claim and service appends nothing; another claim does.
        await store.recordShardDiagnostics('org-a', run.suiteRunId, 0, { ...app, memoryCurrent: 999 });
        await store.recordShardDiagnostics('org-b', run.suiteRunId, 1, app);
        const [s0, s1] = await store.shards('org-a', run.suiteRunId);
        expect(s0.diagnostics).toEqual([app, { service: 'db', claimId: 'c1', top: [] }]);
        expect(s1.diagnostics).toBeUndefined();
        await store.recordShardDiagnostics('org-a', run.suiteRunId, 0, { ...app, claimId: 'c2' });
        expect((await store.shards('org-a', run.suiteRunId))[0].diagnostics).toHaveLength(3);
        // A host that was never planned (the fresh or main host) gets an empty row instead of losing the record.
        const marker = { service: 'db', claimId: 'c9', top: [], unreadable: 'no_answer' };
        await store.recordShardDiagnostics('org-a', run.suiteRunId, 62, marker);
        expect((await store.shards('org-a', run.suiteRunId)).find((s) => s.shard === 62)).toEqual({ shard: 62, state: 'planned', specs: [], diagnostics: [marker] });
    });

    it('stores the blocker of a shard whose claim was refused: on its row, the last one standing, never across organizations, and on a shard never planned', async () => {
        await store.create(run);
        await store.savePlan('org-a', run.suiteRunId, [{ shard: 0, specs: ['a.cy.ts'] }]);
        const first = { kind: 'resources', signature: 'no_capacity', message: 'No host had room' };
        await store.recordShardBlocker('org-a', run.suiteRunId, 0, first);
        await store.recordShardBlocker('org-b', run.suiteRunId, 0, { kind: 'platform', signature: 'x', message: 'other org' });
        expect((await store.shards('org-a', run.suiteRunId))[0]).toMatchObject({ shard: 0, specs: ['a.cy.ts'], blocker: first });
        const second = { kind: 'platform', signature: 'repo_fetch', message: 'Could not fetch' };
        await store.recordShardBlocker('org-a', run.suiteRunId, 0, second);
        await store.recordShardBlocker('org-a', run.suiteRunId, 62, first);
        const shards = await store.shards('org-a', run.suiteRunId);
        expect(shards.find((s) => s.shard === 0)?.blocker).toEqual(second);
        expect(shards.find((s) => s.shard === 62)).toMatchObject({ specs: [], blocker: first });
    });

    it('keeps one result per spec and phase however often a shard reports it, and a rerun is its own phase', async () => {
        await store.create(run);
        const failed = { spec: 'a.cy.ts', status: 'failed' as const, durationMs: 900, errorSignature: 'timeout', tests: [] };
        await store.recordResults('org-a', run.suiteRunId, { phase: 'shard', shard: 0 }, [failed]);
        await store.recordResults('org-a', run.suiteRunId, { phase: 'shard', shard: 0 }, [failed, { spec: 'b.cy.ts', status: 'passed', durationMs: 100, tests: [] }]);
        await store.recordResults('org-a', run.suiteRunId, { phase: 'rerun_pr', shard: 0 }, [{ ...failed, status: 'passed', errorSignature: undefined }]);
        const got = await store.results('org-a', run.suiteRunId);
        expect(got.map((r) => `${r.phase}:${r.spec}:${r.status}`)).toEqual(['rerun_pr:a.cy.ts:passed', 'shard:a.cy.ts:failed', 'shard:b.cy.ts:passed']);
        expect(got.find((r) => r.phase === 'shard' && r.spec === 'a.cy.ts')!.errorSignature).toBe('timeout');
        expect(await store.results('org-b', run.suiteRunId)).toEqual([]);
    });

    it('keeps the artifacts of a failed spec beside its result, only for the row of that phase, and reads them back', async () => {
        await store.create(run);
        const failed = { spec: 'a.cy.ts', status: 'failed' as const, durationMs: 900, tests: [] };
        await store.recordResults('org-a', run.suiteRunId, { phase: 'shard', shard: 0 }, [failed, { spec: 'b.cy.ts', status: 'passed', durationMs: 100, tests: [] }]);
        const artifacts = [{ name: 'cypress/screenshots/a.cy.ts/fail.png', key: 'org-a/run/pr/step/suite-artifact', contentType: 'image/png', bytes: 42 }];
        await store.recordArtifacts('org-a', run.suiteRunId, { phase: 'shard', shard: 0 }, [{ spec: 'a.cy.ts', artifacts }, { spec: 'gone.cy.ts', artifacts }]);
        // Another organization's id changes nothing.
        await store.recordArtifacts('org-b', run.suiteRunId, { phase: 'shard', shard: 0 }, [{ spec: 'b.cy.ts', artifacts }]);
        const got = await store.results('org-a', run.suiteRunId);
        expect(got.find((r) => r.spec === 'a.cy.ts')?.artifacts).toEqual(artifacts);
        expect(got.find((r) => r.spec === 'b.cy.ts')?.artifacts).toBeUndefined();
        // Reporting the spec again keeps what was kept for it.
        await store.recordResults('org-a', run.suiteRunId, { phase: 'shard', shard: 0 }, [failed]);
        expect((await store.results('org-a', run.suiteRunId)).find((r) => r.spec === 'a.cy.ts')?.artifacts).toEqual(artifacts);
    });

    it('ends a run once: the first conclusion stays', async () => {
        await store.create(run);
        await store.finish('org-a', run.suiteRunId, 'passed', new Date('2026-11-23T12:20:00.000Z'));
        await store.finish('org-a', run.suiteRunId, 'failed', new Date('2026-11-23T12:30:00.000Z'));
        const r = (await store.get('org-a', run.suiteRunId))!;
        expect(r.state).toBe('passed');
        expect(r.finishedAt?.toISOString()).toBe('2026-11-23T12:20:00.000Z');
    });

    it('answers the latest earlier run of a PR for the re-push rule', async () => {
        await store.create(run);
        await store.create({ ...run, suiteRunId: '1c5c2f6e-6f1d-4c53-9a43-1d1f5f3a9c12', prSha: 'c'.repeat(40), requestedAt: new Date('2026-11-23T13:00:00.000Z') });
        await store.create({ ...run, suiteRunId: '2c5c2f6e-6f1d-4c53-9a43-1d1f5f3a9c13', prNumber: 8, requestedAt: new Date('2026-11-23T14:00:00.000Z') });
        expect((await store.latestForPr('org-a', 'env-1', 7))!.prSha).toBe('c'.repeat(40));
        expect(await store.latestForPr('org-a', 'env-1', 99)).toBeNull();
        // From before a run: the run never reads itself as its previous.
        expect((await store.latestForPr('org-a', 'env-1', 7, new Date('2026-11-23T13:00:00.000Z')))!.prSha).toBe('a'.repeat(40));
        expect(await store.latestForPr('org-a', 'env-1', 7, new Date('2026-11-23T12:00:00.000Z'))).toBeNull();
    });

    it('keeps the classification a finished run ends with, and the first conclusion stays', async () => {
        await store.create(run);
        const classification = { tests: [{ spec: 'a.cy.ts', title: 't', class: 'regression', blocks: true, finding: true, baseDrift: 0 }], massFailure: false, requestTemplateBuild: false };
        await store.finish('org-a', run.suiteRunId, 'failed', new Date('2026-11-23T12:30:00.000Z'), { classification: classification as never });
        await store.finish('org-a', run.suiteRunId, 'passed', new Date('2026-11-23T12:40:00.000Z'), { classification: undefined });
        const stored = await store.get('org-a', run.suiteRunId);
        expect(stored?.state).toBe('failed');
        expect(stored?.classification).toEqual(classification);
    });

    it('keeps how the specs were chosen from the start, and the baseline and the drift the run was judged with at its end', async () => {
        const selection = { mode: 'full', reason: 'map_missing', total: 12 } as const;
        await store.create({ ...run, selection });
        expect((await store.get('org-a', run.suiteRunId))?.selection).toEqual(selection);
        await store.finish('org-a', run.suiteRunId, 'passed', new Date('2026-11-23T12:30:00.000Z'), { baselineSha: 'c'.repeat(40), baseDrift: 3 });
        const stored = await store.get('org-a', run.suiteRunId);
        expect(stored).toMatchObject({ baselineSha: 'c'.repeat(40), baseDrift: 3 });
        // A run that never said how it chose has no selection to report.
        await store.create({ ...run, suiteRunId: '0b5c2f6e-6f1d-4c53-9a43-1d1f5f3a9c12' });
        expect((await store.get('org-a', '0b5c2f6e-6f1d-4c53-9a43-1d1f5f3a9c12'))?.selection).toBeUndefined();
    });

    it('keeps the machine time the hosts were held for at the end of the run, and a run that never measured it has none, not zero', async () => {
        await store.create(run);
        await store.create({ ...run, suiteRunId: 'r-unmeasured' });
        await store.finish('org-a', run.suiteRunId, 'passed', new Date('2026-11-23T12:30:00.000Z'), { firstPassMs: 11 * 60_000, rerunMs: 3 * 60_000 });
        await store.finish('org-a', 'r-unmeasured', 'passed', new Date('2026-11-23T12:30:00.000Z'));
        expect(await store.get('org-a', run.suiteRunId)).toMatchObject({ firstPassMs: 660_000, rerunMs: 180_000 });
        const old = (await store.get('org-a', 'r-unmeasured'))!;
        expect(old.firstPassMs).toBeUndefined();
        expect(old.rerunMs).toBeUndefined();
    });

    it('a shadow is no run of the PR: it never feeds the re-push rule and a new push does not cancel it', async () => {
        await store.create(run);
        await store.create({ ...run, suiteRunId: 'r-shadow', mode: 'shadow', prSha: 'd'.repeat(40), requestedAt: new Date('2026-11-23T13:00:00.000Z') });
        expect((await store.latestForPr('org-a', 'env-1', 7))!.suiteRunId).toBe(run.suiteRunId);
        expect((await store.livePullRequestRuns('org-a', 'repo-1', 7)).map((r) => r.suiteRunId)).toEqual([run.suiteRunId]);
    });

    it('a benchmark keeps its settings apart from the selection, never feeds the re-push rule and a new push or a closed PR does not cancel it', async () => {
        await store.create(run);
        const benchmark = { maxShards: 4, reuseRunner: true };
        await store.create({ ...run, suiteRunId: 'r-bench', manualCi: true, benchmark, prSha: 'd'.repeat(40), requestedAt: new Date('2026-11-23T13:00:00.000Z'), selection: { mode: 'full', reason: 'shadow', total: 4 } });
        expect(await store.get('org-a', 'r-bench')).toMatchObject({ manualCi: true, benchmark, selection: { mode: 'full', reason: 'shadow', total: 4 } });
        expect((await store.get('org-a', 'r-bench'))?.selection).not.toHaveProperty('benchmark');
        expect((await store.get('org-a', run.suiteRunId))).not.toHaveProperty('benchmark');
        expect((await store.latestForPr('org-a', 'env-1', 7))!.suiteRunId).toBe(run.suiteRunId);
        expect((await store.livePullRequestRuns('org-a', 'repo-1', 7, 'e'.repeat(40))).map((r) => r.suiteRunId)).toEqual([run.suiteRunId]);
        expect((await store.livePullRequestRuns('org-a', 'repo-1', 7)).map((r) => r.suiteRunId)).toEqual([run.suiteRunId]);
    });

    it('lists the live runs of one PR in one repository of one organization, except those of the head it keeps, and never a baseline or a finished run', async () => {
        const other = (suiteRunId: string, over: Partial<SuiteRunRecord>) => store.create({ ...run, suiteRunId, ...over });
        await other('r-old', { prSha: 'a'.repeat(40) });
        await other('r-new', { prSha: 'c'.repeat(40) });
        await other('r-done', { prSha: 'd'.repeat(40) });
        await store.finish('org-a', 'r-done', 'passed', new Date());
        await other('r-baseline', { mode: 'baseline', prNumber: undefined, prSha: undefined, mergeBase: undefined });
        await other('r-pr8', { prNumber: 8 });
        await other('r-repo2', { repositoryId: 'repo-2' });
        await other('r-org-b', { organizationId: 'org-b' });
        const ids = async (keep?: string) => (await store.livePullRequestRuns('org-a', 'repo-1', 7, keep)).map((r) => r.suiteRunId).sort();
        expect(await ids('c'.repeat(40))).toEqual(['r-old']);
        // A closed PR keeps nothing.
        expect(await ids()).toEqual(['r-new', 'r-old']);
    });

    it('ending a run closes a live one cancelled once, of any mode, and leaves an ended run, another organization and an unknown id alone', async () => {
        await store.create({ ...run, suiteRunId: 'r-base', mode: 'baseline', prNumber: undefined, prSha: undefined, mergeBase: undefined });
        await store.create({ ...run, suiteRunId: 'r-done' });
        await store.finish('org-a', 'r-done', 'passed', new Date());
        expect(await store.endRun('org-b', 'r-base')).toBe(false);
        expect(await store.endRun('org-a', 'r-base')).toBe(true);
        expect(await store.endRun('org-a', 'r-base')).toBe(false);
        expect(await store.endRun('org-a', 'r-done')).toBe(false);
        expect(await store.endRun('org-a', 'nope')).toBe(false);
        expect((await store.get('org-a', 'r-base'))).toMatchObject({ state: 'cancelled' });
        expect((await store.get('org-a', 'r-done'))!.state).toBe('passed');
    });

    it('closing the shards of an ended run finishes the ones still planned or running, keeps the time of one that finished, and touches no other run or organization', async () => {
        await store.create(run);
        await store.create({ ...run, suiteRunId: 'r-other' });
        await store.savePlan('org-a', run.suiteRunId, [{ shard: 0, specs: ['a'] }, { shard: 1, specs: ['b'] }, { shard: 2, specs: ['c'] }]);
        await store.savePlan('org-a', 'r-other', [{ shard: 0, specs: ['a'] }]);
        await store.markShard('org-a', run.suiteRunId, 0, 'running', new Date('2026-11-23T12:01:00.000Z'));
        await store.markShard('org-a', run.suiteRunId, 1, 'running', new Date('2026-11-23T12:01:00.000Z'));
        await store.markShard('org-a', run.suiteRunId, 1, 'finished', new Date('2026-11-23T12:05:00.000Z'));
        await store.closeShards('org-b', run.suiteRunId, new Date('2026-11-23T12:30:00.000Z'));
        expect((await store.shards('org-a', run.suiteRunId)).map((x) => x.state)).toEqual(['running', 'finished', 'planned']);
        await store.closeShards('org-a', run.suiteRunId, new Date('2026-11-23T12:30:00.000Z'));
        expect((await store.shards('org-a', run.suiteRunId)).map((x) => x.state)).toEqual(['finished', 'finished', 'finished']);
        expect((await pool.query(`SELECT finished_at FROM runtime.runtime_suite_shards WHERE suite_run_id = $1 AND shard = 1`, [run.suiteRunId])).rows[0].finished_at).toEqual(new Date('2026-11-23T12:05:00.000Z'));
        expect((await store.shards('org-a', 'r-other')).map((x) => x.state)).toEqual(['planned']);
    });
});
