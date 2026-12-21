import { EventEmitter } from 'events';

import { SliceChildExitError } from '@libs/core/workflow/domain/errors/slice-child-exit.error';

import {
    isSliceChildPreemptedExit,
    parseSliceChildExit,
    SecurityScanSliceHost,
    type ForkSliceHost,
    type SliceHostCommand,
} from './security-scan-slice.runner';
import {
    SECURITY_SCAN_SLICE_EXIT_PREEMPTED,
    SECURITY_SCAN_SLICE_HOST_ENV,
} from './security-scan-runtime';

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
    runIdFor(jobId: string): string {
        const run = this.sent.find(
            (c) => c.type === 'run' && c.jobId === jobId,
        );
        if (!run) throw new Error(`no run for ${jobId}`);
        return run.runId;
    }
    finish(jobId: string, code: number): void {
        this.emit('message', {
            type: 'exit',
            runId: this.runIdFor(jobId),
            code,
        });
    }
}

function hostWith(...children: FakeHost[]) {
    const queue = [...children];
    const fork = jest.fn(
        () => queue.shift() as unknown as ReturnType<ForkSliceHost>,
    );
    const host = new SecurityScanSliceHost({
        fork,
        env: { FOO: 'bar' },
        execPath: '/usr/bin/node',
        scriptPath: '/app/dist/apps/worker/main.js',
        abortGraceMs: 1_000,
    });
    return { host, fork };
}

describe('SecurityScanSliceHost', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    it('forks one host for many slices and sends each one to it', async () => {
        const child = new FakeHost();
        const { host, fork } = hostWith(child);

        const first = host.run('job-1');
        const second = host.run('job-2');

        expect(fork).toHaveBeenCalledTimes(1);
        expect(fork).toHaveBeenCalledWith(
            '/app/dist/apps/worker/main.js',
            [],
            expect.objectContaining({
                execPath: '/usr/bin/node',
                execArgv: [],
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
        const { host } = hostWith(child);

        const ok = host.run('job-1');
        const bad = host.run('job-2');
        child.finish('job-2', 1);

        await expect(bad).rejects.toThrow(/exited 1 for job job-2/);
        child.finish('job-1', 0);
        await ok;
    });

    it('stops an aborted slice inside the host and reports it preempted', async () => {
        const child = new FakeHost();
        const { host } = hostWith(child);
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
        const { host } = hostWith(child);
        const abort = new AbortController();

        const done = host.run('job-1', { abortSignal: abort.signal });
        const caught = done.catch((e) => e);
        abort.abort();
        await jest.advanceTimersByTimeAsync(1_000);

        expect(isSliceChildPreemptedExit(await caught)).toBe(true);
        expect(host.inFlight).toBe(0);
    });

    it('aborts and rejects a slice past the parent wait', async () => {
        jest.useFakeTimers();
        const child = new FakeHost();
        const { host } = hostWith(child);

        const done = host.run('job-1', { parentWaitMs: 1_000 });
        const rejected = expect(done).rejects.toThrow(/exceeded 1000ms/);
        await jest.advanceTimersByTimeAsync(1_000);
        await rejected;
        expect(child.sent).toContainEqual({
            type: 'abort',
            runId: child.runIdFor('job-1'),
        });
    });

    it('fails every slice of a host that died, and forks a new host next', async () => {
        const dead = new FakeHost();
        const next = new FakeHost();
        const { host, fork } = hostWith(dead, next);

        const first = host.run('job-1');
        const second = host.run('job-2');
        dead.emit('exit', null, 'SIGKILL');

        await expect(first).rejects.toThrow(/exited SIGKILL for job job-1/);
        await expect(second).rejects.toThrow(/exited SIGKILL for job job-2/);

        const third = host.run('job-3');
        expect(fork).toHaveBeenCalledTimes(2);
        next.finish('job-3', 0);
        await third;
    });

    it('never reports a slice as done when its host exited 0', async () => {
        const child = new FakeHost();
        const { host } = hostWith(child);

        const done = host.run('job-1');
        child.emit('exit', 0, null);

        const error = await done.catch((e) => e);
        expect(error).toBeInstanceOf(SliceChildExitError);
        expect(error.code).toBeNull();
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
