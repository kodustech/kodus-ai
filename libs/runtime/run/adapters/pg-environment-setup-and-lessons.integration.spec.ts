import { randomUUID } from 'crypto';

import { Pool } from 'pg';

import { ensureRuntimeSchema } from '../../../../apps/runtime/src/shared/persistence/runtime-schema';
import { isolatedDatabase } from '../../../../apps/runtime/src/testing/isolated-database';
import type { Lesson } from '../../blockers/lessons';
import { PgLessonStore } from '../../blockers/pg-lesson.store';

import type { EnvironmentSetupRecord } from '../environment-setup';
import { PgEnvironmentSetupStore } from './pg-environment-setup.store';
import { PgSql } from './pg-sql';
import { PgTemplateSetupStore } from './pg-template-setup.store';

// The setups and the lessons the runtime-worker writes, against a real
// Postgres (runtime.runtime_environment_setups and runtime.runtime_lessons,
// v21). Opt-in: RUNTIME_IT_DATABASE_URL, in a leased database of its own.
const database = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'setups_lessons');
const skip = !database.url || process.env.SKIP_INTEGRATION === 'true';

(skip ? describe.skip : describe)('environment setups and lessons (integration, real Postgres)', () => {
    let pool: Pool;
    let setups: PgEnvironmentSetupStore;
    let lessons: PgLessonStore;
    let templates: PgTemplateSetupStore;

    beforeAll(async () => {
        await database.create();
        pool = new Pool({ connectionString: database.url, max: 4 });
        await ensureRuntimeSchema(pool);
        const sql = new PgSql(() => pool);
        setups = new PgEnvironmentSetupStore(sql);
        lessons = new PgLessonStore(sql);
        templates = new PgTemplateSetupStore(sql);
    });
    afterAll(async () => {
        await pool?.end();
        await database.drop();
    });

    const setup = (patch: Partial<EnvironmentSetupRecord> = {}): EnvironmentSetupRecord => ({
        environmentId: randomUUID(),
        organizationId: 'org-a',
        repositoryId: 'repo-1',
        key: `setup-${randomUUID()}`,
        state: 'setting_up',
        steps: [{ name: 'requested', state: 'done', startedAt: '2026-11-12T10:00:00.000Z' }],
        blockers: [],
        requestedAt: '2026-11-12T10:00:00.000Z',
        updatedAt: '2026-11-12T10:00:00.000Z',
        ...patch,
    });

    // Two setups of one environment raced and the older one's record arrived last: the product read it as a setup
    // still running and held the next push back. A save of an older request never replaces the newer one's row.
    it('keeps an admitted setup readable after a later success, a failed rebuild and a worker restart', async () => {
        const active = setup({state:'active', imageId:'image-a', configurationRevision:'r1'});
        await setups.save(active);
        const later = {...active, key:'second', imageId:'image-b', configurationRevision:'r2'};
        await setups.save(later);
        await setups.save({...later,key:'failed',state:'blocked'});
        const reader = new PgEnvironmentSetupStore(new PgSql(() => pool));
        expect(await reader.getRevision(active.environmentId,active.organizationId,active.key)).toMatchObject({imageId:'image-a',configurationRevision:'r1'});
        expect(await reader.getRevision(active.environmentId,active.organizationId,'second')).toMatchObject({imageId:'image-b',configurationRevision:'r2'});
        expect(await reader.getRevision(active.environmentId,'other',active.key)).toBeNull();
        expect(await reader.getRevision(active.environmentId,active.organizationId,'failed')).toBeNull();
    });

    // A setup that waited past its limit for an earlier one still running (setup:turn_timeout) saves with
    // yieldTo: it never replaces that setup's row, so the earlier one's end (active, served) still lands.
    it('a save that yields to a running setup never replaces it, and the running one still ends active and served', async () => {
        const earlier = setup({ requestedAt: '2026-11-12T10:00:00.000Z' });
        await setups.save(earlier);
        const waiter = { ...earlier, key: `setup-${randomUUID()}`, requestedAt: '2026-11-12T13:00:00.000Z', updatedAt: '2026-11-12T16:00:00.000Z' };
        await setups.save(waiter, { yieldTo: [earlier.key] });
        expect(await setups.get(earlier.environmentId)).toEqual(earlier);
        await setups.save({ ...waiter, state: 'blocked', blockers: [{ kind: 'platform', signature: 'setup:turn_timeout', message: 'timed out', at: '2026-11-12T16:00:00.000Z' }] }, { yieldTo: [earlier.key] });
        expect(await setups.get(earlier.environmentId)).toEqual({ ...earlier, yieldedRequestedAt: waiter.requestedAt });

        await setups.save({ ...earlier, state: 'active', imageId: 'image-a', updatedAt: '2026-11-12T16:30:00.000Z' });
        expect(await setups.get(earlier.environmentId)).toMatchObject({ key: earlier.key, state: 'active', imageId: 'image-a', yieldedRequestedAt: waiter.requestedAt });
        expect(await setups.getRevision(earlier.environmentId, earlier.organizationId, earlier.key)).toMatchObject({ imageId: 'image-a' });

        // A new setup that waited for nothing replaces it, and the request that yielded is no longer the latest.
        await setups.save({ ...waiter, state: 'blocked' });
        expect(await setups.get(earlier.environmentId)).toMatchObject({ key: waiter.key, state: 'blocked' });
        expect(await setups.get(earlier.environmentId)).not.toHaveProperty('yieldedRequestedAt');
    });

    it('a save that yields leaves a blocked setup still learning its row: its blocker and what it learns stay', async () => {
        const earlier = setup({ requestedAt: '2026-11-12T10:00:00.000Z' });
        await setups.save(earlier);
        const failed = { ...earlier, state: 'blocked' as const, blockers: [{ kind: 'platform' as const, signature: 'build_failed', message: 'the build failed', at: '2026-11-12T15:59:00.000Z' }], finishedAt: '2026-11-12T15:59:00.000Z' };
        await setups.save(failed);
        const waiter = { ...earlier, key: `setup-${randomUUID()}`, requestedAt: '2026-11-12T13:00:00.000Z' };
        await setups.save(waiter, { yieldTo: [earlier.key] });
        await setups.save({ ...waiter, state: 'blocked' }, { yieldTo: [earlier.key] });
        const learn = { state: 'learned' } as never;
        await setups.save({ ...failed, learn });
        expect(await setups.get(earlier.environmentId)).toMatchObject({ key: earlier.key, state: 'blocked', blockers: failed.blockers, learn, yieldedRequestedAt: waiter.requestedAt });
    });

    it.each([['no setup', false], ['an older setup', true]])('a setup that yielded while the row held %s gives it to the one it waited for', async (_row, older) => {
        const environmentId = randomUUID();
        if (older) await setups.save(setup({ environmentId, state: 'active', requestedAt: '2026-11-11T10:00:00.000Z' }));
        const earlier = setup({ environmentId, requestedAt: '2026-11-12T10:00:00.000Z' });
        const waiter = setup({ environmentId, requestedAt: '2026-11-12T10:05:00.000Z' });
        await setups.save(waiter, { yieldTo: [earlier.key] });
        await setups.save({ ...waiter, state: 'blocked' }, { yieldTo: [earlier.key] });
        expect(await setups.get(environmentId)).toMatchObject({ key: waiter.key, state: 'blocked' });
        // A setup it did not wait for is still dropped as older.
        await setups.save(setup({ environmentId, requestedAt: '2026-11-12T09:00:00.000Z' }));
        expect(await setups.get(environmentId)).toMatchObject({ key: waiter.key });

        await setups.save(earlier);
        await setups.save({ ...earlier, state: 'active', imageId: 'image-a' });
        const row = await setups.get(environmentId);
        expect(row).toMatchObject({ key: earlier.key, state: 'active', yieldedRequestedAt: waiter.requestedAt });
        expect(row).not.toHaveProperty('yieldedTo');
        expect(await setups.getRevision(environmentId, earlier.organizationId, earlier.key)).toMatchObject({ imageId: 'image-a' });
    });

    it('a running setup the sweep ends keeps the request that yielded to it', async () => {
        const earlier = setup({ requestedAt: '2026-11-12T10:00:00.000Z' });
        await setups.save(earlier);
        const waiter = { ...earlier, key: `setup-${randomUUID()}`, requestedAt: '2026-11-12T13:00:00.000Z' };
        await setups.save({ ...waiter, state: 'blocked' }, { yieldTo: [earlier.key] });
        const progress = { phase: null, updatedAt: '2026-11-12T16:00:00.000Z' } as never;
        await setups.saveProgress(earlier.environmentId, earlier.key, progress);
        expect(await setups.endRunning({ ...earlier, state: 'blocked' })).toBe(true);
        expect(await setups.get(earlier.environmentId)).toMatchObject({ state: 'blocked', yieldedRequestedAt: waiter.requestedAt, progress });
    });

    // A setup whose workflow will never end it (cancelled, errored, of a release no worker runs): the worker's sweep
    // finds it and ends it blocked, only while the row still holds that setup running, and never as a serving revision.
    it('lists the setups still running and ends one only while the row still holds it running', async () => {
        const stranded = setup({ updatedAt: '2026-11-12T09:00:00.000Z' });
        await setups.save(stranded);
        await setups.save(setup({ state: 'active', updatedAt: '2026-11-12T08:00:00.000Z' }));
        const running = await setups.running(1_000);
        expect(running.filter((r) => r.environmentId === stranded.environmentId)).toEqual([stranded]);
        expect(running.every((r) => r.state === 'setting_up')).toBe(true);

        const ended: EnvironmentSetupRecord = { ...stranded, state: 'blocked', finishedAt: '2026-11-12T11:00:00.000Z', updatedAt: '2026-11-12T11:00:00.000Z', blockers: [{ kind: 'platform', signature: 'setup:cancelled', message: 'cancelled', at: '2026-11-12T11:00:00.000Z' }] };
        expect(await setups.endRunning(ended)).toBe(true);
        expect(await setups.get(stranded.environmentId)).toEqual(ended);
        expect(await setups.getRevision(stranded.environmentId, stranded.organizationId, stranded.key)).toBeNull();
        // Already ended: a second sweep writes nothing.
        expect(await setups.endRunning({ ...ended, updatedAt: '2026-11-12T12:00:00.000Z' })).toBe(false);
        expect((await setups.get(stranded.environmentId))?.updatedAt).toBe('2026-11-12T11:00:00.000Z');

        // A newer setup of the environment now runs: the old one's end never lands over it.
        const newer = setup({ environmentId: stranded.environmentId, key: 'newer', requestedAt: '2026-11-12T12:00:00.000Z', updatedAt: '2026-11-12T12:00:00.000Z' });
        await setups.save(newer);
        expect(await setups.endRunning({ ...ended, updatedAt: '2026-11-12T13:00:00.000Z' })).toBe(false);
        expect(await setups.get(stranded.environmentId)).toEqual(newer);
        await expect(setups.endRunning({ ...newer, state: 'active' })).rejects.toThrow('endRunning writes a setup that ended blocked');
    });

    it('keeps the progress saved after the sweep read the setup it ends', async () => {
        const read = setup({ updatedAt: '2026-11-12T09:00:00.000Z' });
        await setups.save(read);
        const progress = { phases: [{ phase: 'boot', state: 'started' as const, at: '2026-11-12T10:30:00.000Z' }], lines: ['late line'], updatedAt: '2026-11-12T10:30:00.000Z' };
        await setups.saveProgress(read.environmentId, read.key, progress);

        const ended: EnvironmentSetupRecord = { ...read, state: 'blocked', finishedAt: '2026-11-12T11:00:00.000Z', updatedAt: '2026-11-12T11:00:00.000Z', blockers: [{ kind: 'platform', signature: 'setup:cancelled', message: 'cancelled', at: '2026-11-12T11:00:00.000Z' }] };
        expect(await setups.endRunning(ended)).toBe(true);
        expect(await setups.get(read.environmentId)).toEqual({ ...ended, progress });
    });

    it('drops the late save of a setup requested before the one the environment already holds', async () => {
        const older = setup({ requestedAt: '2026-11-12T10:00:00.000Z', key: 'older' });
        const newer = setup({ environmentId: older.environmentId, requestedAt: '2026-11-12T10:03:00.000Z', key: 'newer', state: 'active', finishedAt: '2026-11-12T10:08:00.000Z' });
        await setups.save(newer);
        await setups.save({ ...older, updatedAt: '2026-11-12T10:09:00.000Z' });
        expect(await setups.get(older.environmentId)).toEqual(newer);
        // The newer setup's own later saves, and a newer request, still land.
        const settled = { ...newer, updatedAt: '2026-11-12T10:10:00.000Z' };
        await setups.save(settled);
        expect(await setups.get(older.environmentId)).toEqual(settled);
        const newest = setup({ environmentId: older.environmentId, requestedAt: '2026-11-12T10:20:00.000Z', key: 'newest' });
        await setups.save(newest);
        expect((await setups.get(older.environmentId))?.key).toBe('newest');
    });

    it("an environment keeps only its latest setup, and another org's read of it finds nothing", async () => {
        const first = setup({ expose: [{ service: 'web', port: 3000 } as never], imageId: 'img-1' });
        await setups.save(first);
        const next = setup({ environmentId: first.environmentId, state: 'active', finishedAt: '2026-11-12T10:05:00.000Z', recipe: { path: '.kodus/workspace.yaml', sha: 'c'.repeat(40), state: 'found' } });
        await setups.save(next);

        expect(await setups.get(first.environmentId)).toEqual(next);
        expect(await setups.get(first.environmentId, 'org-b')).toBeNull();
        expect(await setups.states('org-a', [first.environmentId, randomUUID()])).toEqual(new Map([[first.environmentId, 'active']]));
    });

    it("a boot's progress reaches the setup that runs it, and a late poll never writes over a finished one", async () => {
        const running = setup();
        await setups.save(running);
        const progress = { phases: [{ phase: 'build', state: 'started' as const, at: '2026-11-12T10:01:00.000Z' }], lines: ['step 1/9'], updatedAt: '2026-11-12T10:01:00.000Z' };
        await setups.saveProgress(running.environmentId, running.key, progress);
        expect((await setups.get(running.environmentId))?.progress).toEqual(progress);

        await setups.save({ ...running, state: 'active', progress: undefined });
        await setups.saveProgress(running.environmentId, running.key, { ...progress, lines: ['late'] });
        await setups.saveProgress(running.environmentId, 'another-setup', { ...progress, lines: ['other'] });
        expect((await setups.get(running.environmentId))?.progress ?? null).toBeNull();
    });

    it("a template build's setups are kept one per key, apart from the environment's own record", async () => {
        const own = setup({ state: 'active', imageId: 'img-live' });
        await setups.save(own);
        const key = (host: string) => `template:org-a/${own.environmentId}:${host}`;
        const first = setup({ environmentId: own.environmentId, key: key('tpl-1'), state: 'blocked' });
        const second = setup({ environmentId: own.environmentId, key: key('tpl-2') });
        await templates.save(first);
        await templates.save(second);
        await templates.save({ ...second, state: 'active', updatedAt: '2026-11-12T10:09:00.000Z' });

        expect(await templates.get(key('tpl-1'))).toEqual(first);
        expect((await templates.get(key('tpl-2')))?.state).toBe('active');
        expect(await templates.get(key('tpl-2'), 'org-b')).toBeNull();
        expect(await setups.get(own.environmentId)).toEqual(own);
    });

    it("a template setup's progress reaches it while it runs, never after it ends", async () => {
        const running = setup({ key: 'template:org-a/env-p:tpl-1' });
        await templates.save(running);
        const progress = { phases: [], lines: ['step 1/9'], updatedAt: '2026-11-12T10:01:00.000Z' };
        await templates.saveProgress(running.environmentId, running.key, progress);
        expect((await templates.get(running.key))?.progress).toEqual(progress);
        await templates.save({ ...running, state: 'blocked' });
        await templates.saveProgress(running.environmentId, running.key, { ...progress, lines: ['late'] });
        expect((await templates.get(running.key))?.progress ?? null).toBeNull();
    });

    const lesson = (patch: Partial<Lesson> = {}): Lesson => ({
        lessonId: randomUUID().replaceAll('-', ''),
        organizationId: 'org-a',
        scope: 'repo',
        repositoryId: 'repo-1',
        environmentId: 'env-1',
        signature: 'missing_env:SESSION_SECRET',
        kind: 'missing_env',
        problem: 'The app needs SESSION_SECRET',
        cause: 'The app reads an environment variable the machine did not set.',
        fix: { id: 'set_env:SESSION_SECRET', action: 'set_env' as never, summary: 'Set SESSION_SECRET in services.compose.env of the recipe.' },
        origin: { sha: 'c'.repeat(40), blockedSetupKey: 's1', fixedSetupKey: 's2', at: '2026-11-12T10:00:00.000Z' },
        helped: 1,
        state: 'active',
        firstAt: '2026-11-12T10:00:00.000Z',
        lastAt: '2026-11-12T10:00:00.000Z',
        ...patch,
    });

    it('the same lesson proven again counts once more, a retired one stays retired, and a promoted one applies across the org', async () => {
        const org = `org-${randomUUID()}`;
        const l = lesson({ organizationId: org });
        await lessons.record(l);
        await lessons.record({ ...l, lastAt: '2026-11-12T11:00:00.000Z' });
        expect(await lessons.listForRepo(org, 'repo-1')).toEqual([{ ...l, helped: 2, lastAt: '2026-11-12T11:00:00.000Z' }]);
        expect(await lessons.listForRepo(org, 'repo-2')).toEqual([]);

        expect(await lessons.update({ lessonId: l.lessonId, organizationId: org, action: 'promote', by: 'admin', at: '2026-11-12T12:00:00.000Z' })).toBe(true);
        expect((await lessons.listForRepo(org, 'repo-2')).map((x) => [x.scope, x.promotedBy])).toEqual([['org', 'admin']]);
        // Another org can neither see nor change it.
        expect(await lessons.listForRepo('org-other', 'repo-1')).toEqual([]);
        expect(await lessons.update({ lessonId: l.lessonId, organizationId: 'org-other', action: 'retire', by: 'x', at: '2026-11-12T12:00:00.000Z' })).toBe(false);

        expect(await lessons.update({ lessonId: l.lessonId, organizationId: org, action: 'retire', by: 'admin', at: '2026-11-12T13:00:00.000Z' })).toBe(true);
        await lessons.record(l);
        expect(await lessons.listForRepo(org, 'repo-1')).toEqual([]);
        expect(await lessons.listByOrganization(org)).toEqual([]);
    });

    it('the learn loop reads the lessons that helped most first', async () => {
        const org = `org-${randomUUID()}`;
        const once = lesson({ organizationId: org, lastAt: '2026-11-12T12:00:00.000Z' });
        const twice = lesson({ organizationId: org, signature: 'external_service:registry' });
        await lessons.record(once);
        await lessons.record(twice);
        await lessons.record(twice);
        expect((await lessons.listForRepo(org, 'repo-1')).map((x) => x.lessonId)).toEqual([twice.lessonId, once.lessonId]);
        // The Lessons screen: the most recent first.
        expect((await lessons.listByOrganization(org)).map((x) => x.lessonId)).toEqual([once.lessonId, twice.lessonId]);
    });
});
