import { channel } from 'node:diagnostics_channel';
import { createServer, get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
    commandSettled,
    commandStarted,
    recordJobRow,
    recordSandboxHold,
    recordStage,
    recordTokens,
    runWithJobCost,
    type JobCostReport,
    type SandboxHold,
} from './job-cost';

async function costOf(fn: () => Promise<unknown>): Promise<JobCostReport> {
    let report: JobCostReport | undefined;
    await runWithJobCost(fn, (r) => (report = r));
    return report!;
}

const hold = (): SandboxHold => ({
    type: 'e2b',
    consumer: 'review',
    created: true,
    acquireMs: 5,
    acquiredAt: new Date(),
    busy: { running: 0, since: 0, ms: 0, commands: 0 },
});

describe('job cost', () => {
    afterEach(() => jest.useRealTimers());

    it('keeps jobs that run at the same time apart', async () => {
        const job = (input: number, ms: number) =>
            costOf(async () => {
                recordTokens('byok', { inputTokens: input });
                await new Promise((r) => setTimeout(r, ms));
                recordTokens('byok', { inputTokens: input });
                recordStage(`stage-${input}`, ms);
            });

        const [a, b] = await Promise.all([job(1, 10), job(100, 2)]);

        expect(a.tokens?.byok).toMatchObject({ requests: 2, input: 2 });
        expect(a.stagesMs).toEqual({ 'stage-1': 10 });
        expect(b.tokens?.byok).toMatchObject({ requests: 2, input: 200 });
        expect(b.stagesMs).toEqual({ 'stage-100': 2 });
    });

    it('counts parallel commands once and stops the hold at the release', async () => {
        jest.useFakeTimers({ now: 1_000_000 });
        const report = await costOf(async () => {
            const h = hold();
            recordSandboxHold(h);
            commandStarted(h);
            jest.advanceTimersByTime(100);
            commandStarted(h);
            jest.advanceTimersByTime(100);
            commandSettled(h);
            commandSettled(h);
            jest.advanceTimersByTime(800);
            h.releasedAt = new Date();
            h.stopAt = new Date(Date.now() + 30_000);
            jest.advanceTimersByTime(5_000);
        });

        expect(report.durationMs).toBe(6_000);
        expect(report.sandboxes).toEqual([
            {
                type: 'e2b',
                consumer: 'review',
                created: true,
                acquireMs: 5,
                heldMs: 1_000,
                busyMs: 200,
                commands: 2,
                idleMs: 30_000,
            },
        ]);
    });

    it('marks a sandbox the job never gave back', async () => {
        const report = await costOf(async () => {
            const h = hold();
            recordSandboxHold(h);
            commandStarted(h);
        });

        expect(report.sandboxes?.[0]).toMatchObject({ open: true });
    });

    it('reports a failed job and rethrows its error', async () => {
        const emit = jest.fn();

        await expect(
            runWithJobCost(async () => {
                recordJobRow({
                    retryCount: 2,
                    createdAt: new Date(Date.now() - 60_000),
                });
                throw new TypeError('boom');
            }, emit),
        ).rejects.toThrow('boom');

        const [report] = emit.mock.calls[0];
        expect(report).toMatchObject({
            outcome: 'error',
            errorName: 'TypeError',
            retryCount: 2,
        });
        expect(report.sinceCreatedMs).toBeGreaterThanOrEqual(59_000);
    });

    it('never breaks the job when the line cannot be written', async () => {
        await expect(
            runWithJobCost(
                async () => 'done',
                () => {
                    throw new Error('logger down');
                },
            ),
        ).resolves.toBe('done');
    });

    it('leaves out what the job did not use, and ignores calls outside a job', async () => {
        recordTokens('system', { inputTokens: 1 });
        recordStage('x', 1);

        const report = await costOf(async () => undefined);

        expect(Object.keys(report).sort()).toEqual(['durationMs', 'outcome']);
    });

    describe('HTTP calls', () => {
        let server: Server;
        let url: string;

        beforeAll(async () => {
            server = createServer((_, res) => res.end('ok'));
            await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
            url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        });
        afterAll(() => {
            server.closeAllConnections();
            server.close();
        });

        it('counts real fetch and node:http requests on their job, without the host', async () => {
            const viaHttp = () =>
                new Promise<void>((resolve, reject) =>
                    get(url, (res) => {
                        res.resume();
                        res.on('end', resolve);
                    }).on('error', reject),
                );

            const [a, b] = await Promise.all([
                costOf(async () => {
                    await (await fetch(url)).text();
                    await viaHttp();
                }),
                costOf(async () => {
                    await (await fetch(url)).text();
                }),
            ]);

            expect(a.httpCalls).toEqual({ other: 2 });
            expect(b.httpCalls).toEqual({ other: 1 });
        });

        it('names the public services and nothing that only looks like one', async () => {
            const report = await costOf(async () => {
                for (const origin of [
                    'https://api.github.com',
                    'https://acme.ghe.com',
                    'https://gitlab.com',
                    'https://api.bitbucket.org',
                    'https://dev.azure.com',
                    'https://49983-abc.e2b.app',
                    'https://git.acme-notgithub.com',
                    'not a url',
                ])
                    channel('undici:request:create').publish({
                        request: { origin },
                    });
            });

            expect(report.httpCalls).toEqual({
                github: 2,
                gitlab: 1,
                bitbucket: 1,
                azure_devops: 1,
                e2b: 1,
                other: 1,
            });
        });
    });
});
