import { type ChildProcess, spawn } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { Pool } from 'pg';

import { isolatedDatabase } from '../../testing/isolated-database';

// Two releases at once, each in its own process (DBOS is one executor per process), on one system database: what the
// worker drain relies on (docs/runtime/run-path.md, "Deploys"). An old task finishes its PENDING workflow while a new
// task of another release takes new work; a dead executor's workflow is recovered by a live executor of its release,
// and the superseded execution's late step checkpoint is refused (DBOS owner_xid), so the step's recorded output is
// the live executor's.
const database = isolatedDatabase(process.env.RUNTIME_IT_DATABASE_URL ?? '', 'release_overlap');
const skip = !database.url || process.env.SKIP_INTEGRATION === 'true';

/** The executor process: plain JS, so it runs on node alone, from the repository root (where @dbos-inc/dbos-sdk resolves). */
const CHILD = `
const { DBOS } = require('@dbos-inc/dbos-sdk');
const fs = require('fs');
const E = process.env;
const say = (m) => process.stdout.write(m + '\\n');
let stepOne;
const stepOneDone = new Promise((r) => (stepOne = r));
const wf = DBOS.registerWorkflow(async (id) => {
    await DBOS.runStep(async () => { say(id + ':one:' + E.EXEC); stepOne(); return 1; }, { name: 'one' });
    return DBOS.runStep(async () => {
        if (E.HOLD === '1') while (!fs.existsSync(E.GATE)) await new Promise((r) => setTimeout(r, 50));
        return E.VERSION + ':' + E.EXEC;
    }, { name: 'two' });
}, { name: 'overlap_wf' });
(async () => {
    DBOS.setConfig({ name: E.APP, systemDatabaseUrl: E.DB, applicationVersion: E.VERSION, executorID: E.EXEC, logLevel: 'error' });
    await DBOS.launch();
    await DBOS.registerQueue(E.QUEUE, { globalConcurrency: 10, minPollingIntervalMs: 25, onConflict: 'always_update' });
    say('launched');
    if (E.RESTART_DISPATCH === '1') { await DBOS.deactivateEventReceivers(); await DBOS.initEventReceivers(); say('dispatch_restarted'); }
    if (E.RECOVER) { const h = await DBOS.recoverWorkflows([E.RECOVER]); say('recovered:' + h.length); }
    if (E.START) {
        const h = await DBOS.startWorkflow(wf, { workflowID: E.START, queueName: E.QUEUE })(E.START);
        if (E.STOP_DISPATCH === '1') { await stepOneDone; await DBOS.deactivateEventReceivers(); say('dispatch_off'); }
        try { say(E.START + ':done:' + (await h.getResult())); } catch (e) { say(E.START + ':failed:' + (e && e.name)); }
    }
})().catch((e) => { say('fatal:' + (e && e.message)); process.exit(2); });
`;

(skip ? describe.skip : describe)('two releases at once, one process each (integration, isolated Postgres)', () => {
    const suffix = randomUUID().slice(0, 8);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-overlap-'));
    let children: ChildProcess[] = [];
    let pool: Pool;
    const app = `overlap-${suffix}`;
    // Each test its own queue (an executor dequeues only the queues it registered), and its processes are killed when it
    // ends: an executor of an earlier test, still running, must not claim a later test's workflow.
    let queue = '';
    let test = 0;

    function executor(env: Record<string, string>) {
        const lines: string[] = [];
        const child = spawn(process.execPath, ['-e', CHILD], {
            cwd: path.resolve(__dirname, '../../../../..'),
            env: { ...process.env, DB: database.url, APP: app, QUEUE: queue, ...env },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        children.push(child);
        child.stdout!.on('data', (b: Buffer) => lines.push(...b.toString().split('\n').filter(Boolean)));
        const waitFor = async (prefix: string | RegExp, ms = 20_000) => {
            for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) {
                const hit = lines.find((l) => (typeof prefix === 'string' ? l.startsWith(prefix) : prefix.test(l)));
                if (hit) return hit;
                const fatal = lines.find((l) => l.startsWith('fatal:'));
                if (fatal) throw new Error(fatal);
            }
            throw new Error(`no "${String(prefix)}" from ${env.EXEC} within ${ms} ms; saw ${JSON.stringify(lines)}`);
        };
        return { lines, waitFor };
    }

    const status = async (id: string) =>
        (await pool.query(`SELECT status, executor_id, application_version FROM dbos.workflow_status WHERE workflow_uuid = $1`, [id])).rows[0];
    const stepOutput = async (id: string, name: string) =>
        (await pool.query(`SELECT output FROM dbos.operation_outputs WHERE workflow_uuid = $1 AND function_name = $2`, [id, name])).rows.map((r) => r.output as string);

    beforeAll(async () => {
        await database.create();
        pool = new Pool({ connectionString: database.url, max: 2 });
    });
    beforeEach(() => {
        test++;
        queue = `overlap-${suffix}-${test}`;
    });
    afterEach(async () => {
        const running = children.filter((c) => c.exitCode === null && c.signalCode === null);
        for (const c of running) c.kill('SIGKILL');
        await Promise.all(running.map((c) => new Promise((r) => c.once('exit', r))));
        children = [];
    });
    afterAll(async () => {
        await pool?.end();
        await database.drop();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('an old executor finishes its PENDING workflow while a new release takes and runs new work', async () => {
        const gate = path.join(dir, 'gate-a');
        const old = executor({ VERSION: `v1-${suffix}`, EXEC: 'w-a', START: 'wf-old', HOLD: '1', GATE: gate });
        await old.waitFor('wf-old:one:w-a');
        expect(await status('wf-old')).toEqual({ status: 'PENDING', executor_id: 'w-a', application_version: `v1-${suffix}` });

        const next = executor({ VERSION: `v2-${suffix}`, EXEC: 'w-b', START: 'wf-new' });
        expect(await next.waitFor('wf-new:done:')).toBe(`wf-new:done:v2-${suffix}:w-b`);
        expect(await status('wf-new')).toEqual({ status: 'SUCCESS', executor_id: 'w-b', application_version: `v2-${suffix}` });
        // The new release never touched the old one's running workflow.
        expect(await status('wf-old')).toEqual({ status: 'PENDING', executor_id: 'w-a', application_version: `v1-${suffix}` });

        fs.writeFileSync(gate, '');
        expect(await old.waitFor('wf-old:done:')).toBe(`wf-old:done:v1-${suffix}:w-a`);
        expect(await status('wf-old')).toEqual({ status: 'SUCCESS', executor_id: 'w-a', application_version: `v1-${suffix}` });
    }, 60_000);

    it('a stalled executor recovered by a live one of its release cannot write its late step', async () => {
        const gate = path.join(dir, 'gate-b');
        const stalled = executor({ VERSION: `v1-${suffix}`, EXEC: 'w-d', START: 'wf-stall', HOLD: '1', GATE: gate, STOP_DISPATCH: '1' });
        await stalled.waitFor('dispatch_off');
        expect(await status('wf-stall')).toMatchObject({ status: 'PENDING', executor_id: 'w-d' });

        // The sweep's case 1: a live executor of v1 exists, so DBOS.recoverWorkflows([dead id]) and it resumes from step two.
        const rescuer = executor({ VERSION: `v1-${suffix}`, EXEC: 'w-c', RECOVER: 'w-d' });
        expect(await rescuer.waitFor('recovered:')).toBe('recovered:1');
        for (let i = 0; i < 400 && (await status('wf-stall'))?.status !== 'SUCCESS'; i++) await new Promise((r) => setTimeout(r, 50));
        expect(await status('wf-stall')).toEqual({ status: 'SUCCESS', executor_id: 'w-c', application_version: `v1-${suffix}` });
        // Step one is not run again: the rescuer replays its checkpoint.
        expect(rescuer.lines.some((l) => l.startsWith('wf-stall:one:'))).toBe(false);

        // The stalled execution wakes up and finishes its step: its checkpoint is refused, the rescuer's stays.
        fs.writeFileSync(gate, '');
        await stalled.waitFor(/^wf-stall:(done|failed):/);
        await new Promise((r) => setTimeout(r, 500));
        const two = await stepOutput('wf-stall', 'two');
        expect(two).toHaveLength(1);
        expect(two[0]).toContain('w-c');
        expect(await status('wf-stall')).toMatchObject({ status: 'SUCCESS', executor_id: 'w-c' });
    }, 60_000);

    // A drain undone (worker/drain undrain -> RunEngineService.resume): dispatch stopped, then started again, dequeues.
    it('an executor whose dispatch was stopped and started again dequeues and runs new work', async () => {
        const resumed = executor({ VERSION: `v1-${suffix}`, EXEC: 'w-e', RESTART_DISPATCH: '1', START: 'wf-resumed' });
        await resumed.waitFor('dispatch_restarted');
        expect(await resumed.waitFor('wf-resumed:done:')).toBe(`wf-resumed:done:v1-${suffix}:w-e`);
        expect(await status('wf-resumed')).toEqual({ status: 'SUCCESS', executor_id: 'w-e', application_version: `v1-${suffix}` });
    }, 60_000);
});
