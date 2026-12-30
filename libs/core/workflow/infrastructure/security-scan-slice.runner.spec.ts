import { EventEmitter } from 'events';

import { SliceChildExitError } from '@libs/core/workflow/domain/errors/slice-child-exit.error';

import {
    containerMemoryBytes,
    isSliceChildPreemptedExit,
    isSliceHostLostExit,
    parseSliceChildExit,
    SecurityScanSliceHost,
    SecurityScanSlicePool,
    sliceHostHeapMb,
    type ForkSliceHost,
    type SliceHostCommand,
    type SliceHostOptions,
} from './security-scan-slice.runner';
import {
    SECURITY_SCAN_ADMIT_WAIT_MS,
    SECURITY_SCAN_JOB_QUEUE,
    SECURITY_SCAN_PARENT_WAIT_MS,
    SECURITY_SCAN_SLICE_EXIT_HOST_LOST,
    SECURITY_SCAN_SLICE_EXIT_PREEMPTED,
    SECURITY_SCAN_SLICE_HOST_ENV,
} from './security-scan-runtime';
import { WORKFLOW_JOB_QUEUE_ARGUMENTS } from './workflow-queue-arguments';

class FakeHost extends EventEmitter {
    connected = true;
    pid = 4242;
    sent: SliceHostCommand[] = [];
    send = jest.fn(
        (command: SliceHostCommand, cb?: (e: Error | null) => void) => {
            this.sent.push(command);
            cb?.(null);
            return true;
        },
    );
    disconnect = jest.fn(() => {
        this.connected = false;
    });
    runIdFor(jobId: string): string {
        const run = this.sent.find(
            (c) => c.type === 'run' && c.jobId === jobId,
        );
        if (!run) throw new Error(`no run for ${jobId}`);
        return run.runId;
    }
    runs(): string[] {
        return this.sent
            .filter((c) => c.type === 'run')
            .map((c) => (c as { jobId: string }).jobId);
    }
    finish(jobId: string, code: number): void {
        this.emit('message', {
            type: 'exit',
            runId: this.runIdFor(jobId),
            code,
        });
    }
    heap(used: number, limit = 1000): void {
        this.emit('message', { type: 'heap', used, limit });
    }
}

const flush = () => new Promise((r) => setImmediate(r));

function forkOf(children: FakeHost[]) {
    return jest.fn(() => {
        const next = children.shift();
        if (!next) throw new Error('no fake host left');
        return next as unknown as ReturnType<ForkSliceHost>;
    });
}

function hostWith(children: FakeHost[], extra: SliceHostOptions = {}) {
    const fork = forkOf(children);
    const host = new SecurityScanSliceHost({
        fork,
        env: { FOO: 'bar' },
        execPath: '/usr/bin/node',
        scriptPath: '/app/dist/apps/worker/main.js',
        abortGraceMs: 1_000,
        ...extra,
    });
    return { host, fork };
}

describe('SecurityScanSliceHost', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    it('forks one host for many slices, with its own heap ceiling', async () => {
        const child = new FakeHost();
        const { host, fork } = hostWith([child], { heapMb: 900 });

        const first = host.run('job-1');
        const second = host.run('job-2');

        expect(fork).toHaveBeenCalledTimes(1);
        expect(fork).toHaveBeenCalledWith(
            '/app/dist/apps/worker/main.js',
            [],
            expect.objectContaining({
                execPath: '/usr/bin/node',
                execArgv: ['--max-old-space-size=900'],
                stdio: 'inherit',
                env: expect.objectContaining({
                    FOO: 'bar',
                    [SECURITY_SCAN_SLICE_HOST_ENV]: '1',
                }),
            }),
        );
        expect(host.inFlight).toBe(2);

        child.finish('job-2', 0);
        await second;
        child.finish('job-1', 0);
        await first;
        expect(host.inFlight).toBe(0);
    });

    it('rejects only the slice that failed', async () => {
        const child = new FakeHost();
        const { host } = hostWith([child]);

        const ok = host.run('job-1');
        const bad = host.run('job-2');
        child.finish('job-2', 1);

        await expect(bad).rejects.toThrow(/exited 1 for job job-2/);
        child.finish('job-1', 0);
        await ok;
    });

    it('stops an aborted slice inside the host and reports it preempted', async () => {
        const child = new FakeHost();
        const { host } = hostWith([child]);
        const abort = new AbortController();

        const done = host.run('job-1', { abortSignal: abort.signal });
        const other = host.run('job-2');
        abort.abort();

        expect(child.sent).toContainEqual({
            type: 'abort',
            runId: child.runIdFor('job-1'),
        });
        child.finish('job-1', SECURITY_SCAN_SLICE_EXIT_PREEMPTED);
        const error = await done.catch((e) => e);
        expect(isSliceChildPreemptedExit(error)).toBe(true);

        // The other slice keeps running in the same host.
        expect(host.inFlight).toBe(1);
        child.finish('job-2', 0);
        await other;
    });

    it('gives up an aborted slice the host never answers', async () => {
        jest.useFakeTimers();
        const child = new FakeHost();
        const { host } = hostWith([child]);
        const abort = new AbortController();

        const caught = host
            .run('job-1', { abortSignal: abort.signal })
            .catch((e) => e);
        abort.abort();
        await jest.advanceTimersByTimeAsync(1_000);

        expect(isSliceChildPreemptedExit(await caught)).toBe(true);
        expect(host.inFlight).toBe(0);
    });

    it('aborts and rejects a slice past the parent wait', async () => {
        jest.useFakeTimers();
        const child = new FakeHost();
        const { host } = hostWith([child]);

        const done = host.run('job-1', { parentWaitMs: 1_000 });
        const rejected = expect(done).rejects.toThrow(/exceeded 1000ms/);
        await jest.advanceTimersByTimeAsync(1_000);
        await rejected;
        expect(child.sent).toContainEqual({
            type: 'abort',
            runId: child.runIdFor('job-1'),
        });
    });

    it('reports every slice of a host that died as host lost, and forks a new host next', async () => {
        const dead = new FakeHost();
        const next = new FakeHost();
        const { host, fork } = hostWith([dead, next]);

        const first = host.run('job-1').catch((e) => e);
        const second = host.run('job-2').catch((e) => e);
        dead.emit('exit', null, 'SIGKILL');

        for (const error of [await first, await second]) {
            expect(isSliceHostLostExit(error)).toBe(true);
            expect(error.signal).toBe('SIGKILL');
        }

        const third = host.run('job-3');
        expect(fork).toHaveBeenCalledTimes(2);
        next.finish('job-3', 0);
        await third;
    });

    it('never reports a slice as done when its host exited 0', async () => {
        const child = new FakeHost();
        const { host } = hostWith([child]);

        const done = host.run('job-1');
        child.emit('exit', 0, null);

        const error = await done.catch((e) => e);
        expect(error).toBeInstanceOf(SliceChildExitError);
        expect(error.code).toBe(SECURITY_SCAN_SLICE_EXIT_HOST_LOST);
    });

    it('is replaced after recycleAfter slices, once the ones it holds end', async () => {
        const old = new FakeHost();
        const fresh = new FakeHost();
        const { host, fork } = hostWith([old, fresh], { recycleAfter: 2 });

        const a = host.run('job-1');
        const b = host.run('job-2');
        expect(host.accepts(1)).toBe(false);
        old.finish('job-1', 0);
        await a;
        expect(old.disconnect).not.toHaveBeenCalled();
        old.finish('job-2', 0);
        await b;
        expect(old.disconnect).toHaveBeenCalled();
        // Its exit after the disconnect fails nothing.
        old.emit('exit', 0, null);

        expect(host.accepts(1)).toBe(true);
        const c = host.run('job-3');
        expect(fork).toHaveBeenCalledTimes(2);
        fresh.finish('job-3', 0);
        await c;
    });

    it('takes no slice past the admit share, and retires past the recycle share', () => {
        const child = new FakeHost();
        const { host } = hostWith([child], { recycleHeapRatio: 0.85 });
        void host.run('job-1').catch(() => undefined);

        child.heap(600);
        expect(host.accepts(0.7)).toBe(true);
        child.heap(750);
        expect(host.accepts(0.7)).toBe(false);
        child.heap(900);
        child.heap(100);
        // Retired: no slice until a fresh host replaces it.
        expect(host.accepts(0.7)).toBe(false);
    });
});

describe('SecurityScanSlicePool', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    function pool(
        children: FakeHost[],
        quarantined: FakeHost[] = [],
        extra: Record<string, unknown> = {},
    ) {
        const fork = forkOf(children);
        const quarantineFork = forkOf(quarantined);
        const base = {
            env: {},
            execPath: '/usr/bin/node',
            scriptPath: '/app/main.js',
            abortGraceMs: 1_000,
        };
        return new SecurityScanSlicePool({
            ...base,
            fork,
            hosts: 2,
            admitPollMs: 10,
            quarantineSize: 2,
            quarantineHost: () =>
                new SecurityScanSliceHost({
                    ...base,
                    fork: quarantineFork,
                    name: 'quarantine',
                }),
            ...extra,
        });
    }

    it('spreads slices over its hosts, least loaded first', () => {
        const a = new FakeHost();
        const b = new FakeHost();
        const p = pool([a, b]);

        void p.run('job-1');
        return flush().then(async () => {
            void p.run('job-2');
            await flush();
            void p.run('job-3');
            await flush();
            expect(a.runs()).toEqual(['job-1', 'job-3']);
            expect(b.runs()).toEqual(['job-2']);
        });
    });

    it('loses only the slices of the host that died; they go back as host lost', async () => {
        const a = new FakeHost();
        const b = new FakeHost();
        const p = pool([a, b]);

        const one = p.run('job-1').catch((e) => e);
        await flush();
        const two = p.run('job-2');
        await flush();
        a.emit('exit', null, 'SIGKILL');

        expect(isSliceHostLostExit(await one)).toBe(true);
        b.finish('job-2', 0);
        await two;
    });

    it('runs the slices of a dead host in quarantine, apart from healthy ones', async () => {
        const a = new FakeHost();
        const b = new FakeHost();
        const q = new FakeHost();
        const aAgain = new FakeHost();
        const p = pool([a, b, aAgain], [q]);

        const one = p.run('job-1').catch((e) => e);
        await flush();
        const healthy = p.run('job-2');
        await flush();
        const three = p.run('job-3').catch((e) => e);
        await flush();
        a.emit('exit', null, 'SIGKILL'); // held job-1 and job-3
        await one;
        await three;

        const r1 = p.run('job-1');
        const r3 = p.run('job-3');
        await flush();
        expect(q.runs()).toEqual(['job-1', 'job-3']);
        expect(b.runs()).toEqual(['job-2']);

        q.finish('job-1', 0);
        q.finish('job-3', 0);
        await r1;
        await r3;
        // Cleared: back to the shared hosts.
        const again = p.run('job-1');
        await flush();
        expect(q.runs()).toEqual(['job-1', 'job-3']);
        expect(aAgain.runs()).toEqual(['job-1']);
        b.finish('job-2', 0);
        await healthy;
        void again.catch(() => undefined);
    });

    it('fails only the suspect that kills its host alone; a bystander from quarantine goes on', async () => {
        jest.useFakeTimers();
        const a = new FakeHost();
        const b = new FakeHost();
        const q1 = new FakeHost();
        const q2 = new FakeHost();
        const q3 = new FakeHost();
        // One quarantine host object, re-forked after each death.
        const p = pool([a, b], [q1, q2, q3]);
        const tick = () => jest.advanceTimersByTimeAsync(20);

        const poison = p.run('poison').catch((e) => e);
        await tick();
        const bystander = p.run('bystander').catch((e) => e);
        await tick();
        // Both on host-0 and host-1: kill both hosts, both are suspects.
        a.emit('exit', null, 'SIGKILL');
        b.emit('exit', null, 'SIGKILL');
        await poison;
        await bystander;

        // Quarantine, together: it dies again.
        const p2 = p.run('poison').catch((e) => e);
        const b2 = p.run('bystander').catch((e) => e);
        await tick();
        expect(q1.runs()).toEqual(['poison', 'bystander']);
        q1.emit('exit', null, 'SIGKILL');
        expect(isSliceHostLostExit(await p2)).toBe(true);
        expect(isSliceHostLostExit(await b2)).toBe(true);

        // Now each runs alone, one at a time.
        const p3 = p.run('poison').catch((e) => e);
        const b3 = p.run('bystander');
        await tick();
        expect(q2.runs()).toEqual(['poison']);
        q2.emit('exit', null, 'SIGKILL');
        const failed = await p3;
        expect(failed).toBeInstanceOf(SliceChildExitError);
        expect(isSliceHostLostExit(failed)).toBe(false);
        expect(isSliceChildPreemptedExit(failed)).toBe(false);

        await tick();
        expect(q3.runs()).toEqual(['bystander']);
        q3.finish('bystander', 0);
        await b3;
    });

    it('starts nothing for a slice already told to stop', async () => {
        const host = new FakeHost();
        const abort = new AbortController();
        abort.abort();
        const error = await pool([host])
            .run('job-1', { abortSignal: abort.signal })
            .catch((e) => e);
        expect(isSliceChildPreemptedExit(error)).toBe(true);
        expect(host.runs()).toEqual([]);
    });

    it('waits for heap room, and sends the slice back when none comes', async () => {
        jest.useFakeTimers();
        const a = new FakeHost();
        const b = new FakeHost();
        const p = pool([a, b], [], { admitWaitMs: 1_000 });

        void p.run('job-1').catch(() => undefined);
        await jest.advanceTimersByTimeAsync(0);
        void p.run('job-2').catch(() => undefined);
        await jest.advanceTimersByTimeAsync(0);
        a.heap(900);
        b.heap(900);

        const waiting = p.run('job-3').catch((e) => e);
        await jest.advanceTimersByTimeAsync(500);
        expect([...a.runs(), ...b.runs()]).not.toContain('job-3');
        await jest.advanceTimersByTimeAsync(600);
        const error = await waiting;
        expect(isSliceChildPreemptedExit(error)).toBe(true);
        expect(error.signal).toBe('no-room');
    });

    it('waits and runs within the time the broker gives one delivery', async () => {
        expect(
            SECURITY_SCAN_ADMIT_WAIT_MS + SECURITY_SCAN_PARENT_WAIT_MS,
        ).toBeLessThan(
            (WORKFLOW_JOB_QUEUE_ARGUMENTS as any)[SECURITY_SCAN_JOB_QUEUE][
                'x-consumer-timeout'
            ],
        );
        jest.useFakeTimers();
        const a = new FakeHost();
        const b = new FakeHost();
        const p = pool([a, b]);
        void p.run('job-1').catch(() => undefined);
        await jest.advanceTimersByTimeAsync(0);
        void p.run('job-2').catch(() => undefined);
        await jest.advanceTimersByTimeAsync(0);
        a.heap(900);
        b.heap(900);
        const waiting = p.run('job-3').catch((e) => e);
        await jest.advanceTimersByTimeAsync(
            SECURITY_SCAN_ADMIT_WAIT_MS + 5_000,
        );
        expect((await waiting).signal).toBe('no-room');
    });

    it('starts a waiting slice as soon as a host has room', async () => {
        jest.useFakeTimers();
        const a = new FakeHost();
        const b = new FakeHost();
        const p = pool([a, b]);

        void p.run('job-1').catch(() => undefined);
        await jest.advanceTimersByTimeAsync(0);
        void p.run('job-2').catch(() => undefined);
        await jest.advanceTimersByTimeAsync(0);
        a.heap(900);
        b.heap(900);

        void p.run('job-3').catch(() => undefined);
        await jest.advanceTimersByTimeAsync(50);
        b.heap(200);
        await jest.advanceTimersByTimeAsync(50);
        expect(b.runs()).toContain('job-3');
    });
});

describe('slice host memory', () => {
    it('reads the cgroup limit, else the machine', () => {
        const gb = 2 ** 30;
        expect(
            containerMemoryBytes((path) => {
                if (path === '/sys/fs/cgroup/memory.max') return String(3 * gb);
                throw new Error('absent');
            }, 16 * gb),
        ).toBe(3 * gb);
        expect(containerMemoryBytes(() => 'max', 16 * gb)).toBe(16 * gb);
    });

    it('splits 60% of the container between the hosts', () => {
        expect(sliceHostHeapMb(3072 * 2 ** 20, 2)).toBe(921);
        expect(sliceHostHeapMb(512 * 2 ** 20, 2)).toBe(512);
    });
});

describe('parseSliceChildExit', () => {
    it('reads numeric and signal exits', () => {
        expect(
            parseSliceChildExit(
                new SliceChildExitError({
                    jobId: 'job-1',
                    code: 1,
                    signal: null,
                }),
            ),
        ).toBe('1');
        expect(
            parseSliceChildExit(
                new SliceChildExitError({
                    jobId: 'job-1',
                    code: null,
                    signal: 'SIGKILL',
                }),
            ),
        ).toBe('SIGKILL');
        expect(
            isSliceChildPreemptedExit(
                new SliceChildExitError({
                    jobId: 'job-1',
                    code: SECURITY_SCAN_SLICE_EXIT_PREEMPTED,
                    signal: null,
                }),
            ),
        ).toBe(true);
    });
});
