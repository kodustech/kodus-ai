import { type ChildProcess, spawn } from 'child_process';
import { randomUUID } from 'crypto';

import { DBOS } from '@dbos-inc/dbos-sdk';
import { Pool } from 'pg';

import { isolatedDatabase } from '../../testing/isolated-database';
import { RunEngineService, SETUP_WORKFLOW } from './run-engine.service';

// The sweep recovers every PENDING workflow of a dead executor (RUNTIME_EXECUTOR_ID=@auto), not only those of a live Run:
// a setup left PENDING by a task that died holds its queue's concurrency (DBOS counts PENDING workflows of every
// version against it) until someone resumes it. Here a task (a child process, executor w-dead) dies in the middle of an
// environment setup; the sweep of a live executor of the same release (this process, w-live) recovers it, and w-live
// resumes it from its last step.
const database = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'dead_executor_recovery');
const skip = !database.url || process.env.SKIP_INTEGRATION === 'true';

const CHILD = `
const { DBOS } = require('@dbos-inc/dbos-sdk');
const E = process.env;
const say = (m) => process.stdout.write(m + '\\n');
const wf = DBOS.registerWorkflow(async (id) => {
    await DBOS.runStep(async () => { say(id + ':one:' + E.EXEC); return 1; }, { name: 'one' });
    return DBOS.runStep(async () => { await new Promise(() => undefined); }, { name: 'two' });
}, { name: E.WF_NAME });
(async () => {
    DBOS.setConfig({ name: E.APP, systemDatabaseUrl: E.DB, applicationVersion: E.VERSION, executorID: E.EXEC, logLevel: 'error' });
    await DBOS.launch();
    await DBOS.registerQueue(E.QUEUE, { globalConcurrency: 1, minPollingIntervalMs: 25, onConflict: 'always_update' });
    await DBOS.startWorkflow(wf, { workflowID: E.START, queueName: E.QUEUE })(E.START);
})().catch((e) => { say('fatal:' + (e && e.message)); process.exit(2); });
`;

(skip ? describe.skip : describe)('sweep: every PENDING workflow of a dead executor is recovered (integration, isolated Postgres)', () => {
    const suffix = randomUUID().slice(0, 8);
    const app = `dead-exec-${suffix}`;
    const queue = `dead-exec-${suffix}`;
    const version = `v1-${suffix}`;
    let child: ChildProcess | undefined;
    let pool: Pool;

    const status = async (id: string) => (await pool.query(`SELECT status, executor_id FROM dbos.workflow_status WHERE workflow_uuid = $1`, [id])).rows[0];

    beforeAll(async () => {
        await database.create();
        pool = new Pool({ connectionString: database.url, max: 2 });
    });
    afterAll(async () => {
        child?.kill('SIGKILL');
        await DBOS.shutdown({ deregister: true });
        await pool?.end();
        await database.drop();
    });

    it('a setup a dead task left PENDING is recovered by the sweep and finished by a live executor of its release', async () => {
        const id = `setup-${suffix}`;
        const lines: string[] = [];
        child = spawn(process.execPath, ['-e', CHILD], {
            cwd: `${__dirname}/../../../../..`,
            env: { ...process.env, DB: database.url, APP: app, QUEUE: queue, VERSION: version, EXEC: 'w-dead', START: id, WF_NAME: SETUP_WORKFLOW },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stdout!.on('data', (b: Buffer) => lines.push(...b.toString().split('\n').filter(Boolean)));
        for (let i = 0; i < 400 && !lines.some((l) => l.startsWith(`${id}:one:`)); i++) {
            if (lines.some((l) => l.startsWith('fatal:'))) throw new Error(lines.join('\n'));
            await new Promise((r) => setTimeout(r, 50));
        }
        expect(lines).toContain(`${id}:one:w-dead`);
        // The task dies with the setup in its second step.
        child.kill('SIGKILL');
        await new Promise((r) => child!.once('exit', r));
        expect(await status(id)).toEqual({ status: 'PENDING', executor_id: 'w-dead' });

        // This process: a live executor of the same release, with the same workflow registered.
        const ran: string[] = [];
        const setupWf = DBOS.registerWorkflow(async (wid: string) => {
            await DBOS.runStep(async () => (ran.push(`${wid}:one`), 1), { name: 'one' });
            return DBOS.runStep(async () => (ran.push(`${wid}:two`), 'w-live'), { name: 'two' });
        }, { name: SETUP_WORKFLOW });
        void setupWf;
        DBOS.setConfig({ name: app, systemDatabaseUrl: database.url, applicationVersion: version, executorID: 'w-live', logLevel: 'error' });
        await DBOS.launch();
        await DBOS.registerQueue(queue, { globalConcurrency: 1, minPollingIntervalMs: 25, onConflict: 'always_update' });

        const projection = { listLive: async () => [], get: async () => null };
        const engine = new RunEngineService({ sweeper: false, releaseVersion: version, executorId: 'w-live' } as any, {} as any, projection as any, {} as any, {} as any, {} as any);
        const liveRows = [{ executorId: 'w-live', release: version, serving: true }];
        (engine as any).executors = { identity: { auto: true }, liveRows: async () => liveRows, isLive: async (e: string) => e === 'w-live', maySweep: async () => true, assertOwned: () => undefined };
        await engine.sweep(new Date());

        for (let i = 0; i < 400 && (await status(id))?.status !== 'SUCCESS'; i++) await new Promise((r) => setTimeout(r, 50));
        expect(await status(id)).toEqual({ status: 'SUCCESS', executor_id: 'w-live' });
        // Resumed from its last step: step one is replayed from its checkpoint, not run again.
        expect(ran).toEqual([`${id}:two`]);
    }, 60_000);
});
