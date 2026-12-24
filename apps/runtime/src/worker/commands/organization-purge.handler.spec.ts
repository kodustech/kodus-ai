import { isRunLaneEvent, RuntimeCommandName, runtimeCommandOutboxMessage, runtimeCommandRoute } from '@libs/runtime/contracts/runtime-commands';
import { InMemoryRunProjectionStore } from '@libs/runtime/run/testing';

import { InMemoryEvidenceStore } from '../../shared/evidence/testing';
import { InMemoryOrganizationPurgeStore } from '../../shared/persistence/testing';
import { OrganizationPurgeNotReadyError, OrganizationPurgeRequestedHandler } from './organization-purge.handler';

const AT = '2026-11-20T10:00:00.000Z';
const STEP = '0b6f2c1e-7a4d-4c3b-9f1e-2d8a5c6b7e90';
const command = (over: Record<string, unknown> = {}) => ({ organizationId: 'org-a', requestedAt: AT, reason: 'organization_deleted', ...over });
const live = (runId: string, organizationId: string) => ({ runId, organizationId, attempt: 1, correlationId: `c-${runId}`, headSha: 'a'.repeat(40), state: 'testing' as const, updatedAt: AT });

function setup() {
    const projection = new InMemoryRunProjectionStore();
    const purge = new InMemoryOrganizationPurgeStore();
    const evidence = new InMemoryEvidenceStore();
    const released: string[] = [];
    const stopped: string[] = [];
    const engine = {
        // The finalization the engine starts: the Run ends and its claims with it, as the workflow would.
        stop: jest.fn(async (run: { runId: string; organizationId: string }, state: string) => {
            stopped.push(`${run.runId}:${state}`);
            await projection.upsert(run.runId, { state: 'cancelled' } as never);
            return 'stop';
        }),
    };
    const releaser = {
        release: jest.fn(async (ref: { claimId: string; organizationId: string }) => {
            released.push(ref.claimId);
            purge.release(ref.organizationId, ref.claimId);
        }),
    };
    const handler = new OrganizationPurgeRequestedHandler(engine, projection, purge, releaser, evidence);
    return { projection, purge, evidence, engine, releaser, handler, released, stopped };
}

const key = (organizationId: string, runId: string) => `${organizationId}/${runId}/pr/${STEP}/output`;

describe('OrganizationPurgeRequestedHandler', () => {
    it("deletes the organization's evidence and rows, and nothing of another organization", async () => {
        const { purge, evidence, handler } = setup();
        await evidence.put(key('org-a', 'run-1'), '{}', 'application/json');
        await evidence.put(key('org-ab', 'run-1'), '{}', 'application/json');
        purge.rows.set('org-a', { runtime_runs: 3, runtime_run_events: 40 });
        purge.rows.set('org-b', { runtime_runs: 5 });

        await expect(handler.handle(command())).resolves.toBeUndefined();

        expect([...evidence.objects.keys()]).toEqual([key('org-ab', 'run-1')]);
        expect(purge.rows.get('org-a')).toBeUndefined();
        expect(purge.rows.get('org-b')).toEqual({ runtime_runs: 5 });
        expect(purge.cordoned).toEqual(['org-a']);
    });

    it("deletes the organization's staged source tarballs after its evidence, and a failure retries before any row goes", async () => {
        const { projection, purge, engine, releaser } = setup();
        const order: string[] = [];
        const evidence = {
            deletePrefix: jest.fn(async (p: string) => (order.push(`evidence:${p}`), 0)),
            deleteSources: jest.fn(async (org: string) => (order.push(`sources:${org}`), 3)),
        };
        purge.rows.set('org-a', { runtime_runs: 1 });
        await new OrganizationPurgeRequestedHandler(engine, projection, purge, releaser, evidence).handle(command());
        expect(order).toEqual(['evidence:org-a/', 'sources:org-a']);
        expect(purge.rows.get('org-a')).toBeUndefined();

        purge.rows.set('org-a', { runtime_runs: 1 });
        evidence.deleteSources.mockRejectedValueOnce(new Error('s3 delete_objects failed: 503'));
        await expect(new OrganizationPurgeRequestedHandler(engine, projection, purge, releaser, evidence).handle(command())).rejects.toThrow('503');
        expect(purge.rows.get('org-a')).toEqual({ runtime_runs: 1 });
    });

    it('cancels the live Runs of the organization only and releases its claims, then deletes in the same delivery once they ended', async () => {
        const { projection, purge, handler, released, stopped } = setup();
        await projection.upsert('run-a', live('run-a', 'org-a'));
        await projection.upsert('run-b', live('run-b', 'org-b'));
        purge.claims.set('org-a', [{ claimId: 'claim-1', runId: 'run-a' }, { claimId: 'claim-2', runId: null }]);
        purge.claims.set('org-b', [{ claimId: 'claim-3', runId: 'run-b' }]);
        purge.rows.set('org-a', { runtime_runs: 1 });

        await handler.handle(command());

        expect(stopped).toEqual(['run-a:cancelled']);
        expect(released).toEqual(['claim-1', 'claim-2']);
        expect(purge.deleteCalls).toBe(1);
        expect(purge.claims.get('org-b')).toHaveLength(1);
        expect((await projection.get('run-b', { organizationId: 'org-b' }))?.state).toBe('testing');
    });

    it('deletes nothing and fails the delivery while a Run or a claim is still live, so the broker retries it', async () => {
        const { projection, purge, evidence, engine, releaser, handler } = setup();
        // A finalization that has not ended the Run yet, and a hub that cannot release the claim now.
        engine.stop.mockImplementation(async () => 'stop');
        releaser.release.mockRejectedValue(new Error('hub unavailable'));
        await projection.upsert('run-a', live('run-a', 'org-a'));
        purge.claims.set('org-a', [{ claimId: 'claim-1', runId: 'run-a' }]);
        purge.rows.set('org-a', { runtime_runs: 1 });
        await evidence.put(key('org-a', 'run-a'), '{}', 'application/json');

        await expect(handler.handle(command())).rejects.toMatchObject({ liveRuns: 1, liveClaims: 1 });
        await expect(handler.handle(command())).rejects.toBeInstanceOf(OrganizationPurgeNotReadyError);

        expect(purge.deleteCalls).toBe(0);
        expect(purge.rows.get('org-a')).toEqual({ runtime_runs: 1 });
        expect(evidence.objects.size).toBe(1);
    });

    it('keeps every row when the evidence cannot be deleted, so the retry finds them', async () => {
        const { purge, evidence, handler } = setup();
        purge.rows.set('org-a', { runtime_runs: 1 });
        jest.spyOn(evidence, 'deletePrefix').mockRejectedValue(new Error('s3 delete_objects failed: 503'));
        await expect(handler.handle(command())).rejects.toThrow('503');
        expect(purge.rows.get('org-a')).toEqual({ runtime_runs: 1 });
    });

    describe("the Run streams the hub keeps as files", () => {
        it('asks for them once no Run or claim is live, before the evidence and the rows, and counts them in the summary', async () => {
            const { projection, purge, engine, releaser } = setup();
            const order: string[] = [];
            const evidence = { deletePrefix: jest.fn(async () => (order.push('evidence'), 0)), deleteSources: jest.fn(async () => (order.push('sources'), 0)) };
            const streams = { purge: jest.fn(async (org: string) => (order.push(`streams:${org}`), 4)) };
            jest.spyOn(purge, 'deleteOrganization').mockImplementation(async () => (order.push('rows'), { deleted: {}, hostsKept: 0, snapshotsQueued: 0 }));
            const handler = new OrganizationPurgeRequestedHandler(engine, projection, purge, releaser, evidence, null, streams);
            const logged: Array<Record<string, unknown>> = [];
            jest.spyOn((handler as unknown as { logger: { log(l: Record<string, unknown>): void } }).logger, 'log').mockImplementation((l) => void logged.push(l));

            await handler.handle(command());

            expect(order).toEqual(['streams:org-a', 'evidence', 'sources', 'rows']);
            expect(logged).toEqual([expect.objectContaining({ msg: 'organization_purge.done', runStreamFiles: 4 })]);
        });

        it('keeps the evidence and every row when the hub cannot be asked, so the retry finds them', async () => {
            const { projection, purge, evidence, engine, releaser } = setup();
            purge.rows.set('org-a', { runtime_runs: 1 });
            await evidence.put(key('org-a', 'run-1'), '{}', 'application/json');
            const streams = { purge: jest.fn(async () => Promise.reject(new Error('hub unreachable: ECONNRESET'))) };
            await expect(new OrganizationPurgeRequestedHandler(engine, projection, purge, releaser, evidence, null, streams).handle(command())).rejects.toThrow('hub unreachable');
            expect(purge.rows.get('org-a')).toEqual({ runtime_runs: 1 });
            expect(evidence.objects.size).toBe(1);
        });

        it('does not ask while a Run or a claim of the organization is still live', async () => {
            const { projection, purge, evidence, engine, releaser } = setup();
            engine.stop.mockImplementation(async () => 'stop');
            await projection.upsert('run-a', live('run-a', 'org-a'));
            const streams = { purge: jest.fn(async () => 0) };
            await expect(new OrganizationPurgeRequestedHandler(engine, projection, purge, releaser, evidence, null, streams).handle(command())).rejects.toBeInstanceOf(OrganizationPurgeNotReadyError);
            expect(streams.purge).not.toHaveBeenCalled();
        });

        it('goes on, and says so, when the hub has no route for it yet', async () => {
            const { projection, purge, evidence, engine, releaser } = setup();
            purge.rows.set('org-a', { runtime_runs: 1 });
            const handler = new OrganizationPurgeRequestedHandler(engine, projection, purge, releaser, evidence, null, { purge: async () => null });
            const warned: Array<Record<string, unknown>> = [];
            jest.spyOn((handler as unknown as { logger: { warn(l: Record<string, unknown>): void } }).logger, 'warn').mockImplementation((l) => void warned.push(l));
            await handler.handle(command());
            expect(purge.rows.get('org-a')).toBeUndefined();
            expect(warned).toEqual([expect.objectContaining({ msg: 'organization_purge.run_streams_not_asked', organizationId: 'org-a' })]);
        });
    });

    describe('the cells holding data at rest (D13)', () => {
        const withCells = (answers: Array<{ cellsPending: number; cellsPurged: number }>) => {
            const t = setup();
            const calls: string[] = [];
            const cells = {
                purge: jest.fn(async (org: string) => {
                    calls.push(`cells:${org}:rows=${t.purge.deleteCalls}:evidence=${t.evidence.objects.size}`);
                    return answers.shift() ?? { cellsPending: 0, cellsPurged: 1 };
                }),
            };
            const handler = new OrganizationPurgeRequestedHandler(t.engine, t.projection, t.purge, t.releaser, t.evidence, cells);
            return { ...t, cells, calls, handler };
        };

        it('asks the cells after the claims are released and before the evidence and the rows go', async () => {
            const { purge, evidence, handler, calls } = withCells([{ cellsPending: 0, cellsPurged: 2 }]);
            await evidence.put(key('org-a', 'run-1'), '{}', 'application/json');
            purge.rows.set('org-a', { runtime_runs: 1 });
            await handler.handle(command());
            // Asked while the rows and the evidence still stood: they are how the data is found again.
            expect(calls).toEqual(['cells:org-a:rows=0:evidence=1']);
            expect(purge.deleteCalls).toBe(1);
            expect(evidence.objects.size).toBe(0);
        });

        it('deletes nothing and fails the delivery while a cell has not acknowledged, so the broker asks again', async () => {
            const { purge, evidence, handler } = withCells([{ cellsPending: 1, cellsPurged: 1 }, { cellsPending: 0, cellsPurged: 2 }]);
            await evidence.put(key('org-a', 'run-1'), '{}', 'application/json');
            purge.rows.set('org-a', { runtime_runs: 1 });
            await expect(handler.handle(command())).rejects.toMatchObject({ cellsPending: 1, liveRuns: 0, liveClaims: 0 });
            expect(purge.deleteCalls).toBe(0);
            expect(purge.rows.get('org-a')).toEqual({ runtime_runs: 1 });
            expect(evidence.objects.size).toBe(1);
            // The retry: every cell has acknowledged now.
            await expect(handler.handle(command())).resolves.toBeUndefined();
            expect(purge.rows.get('org-a')).toBeUndefined();
        });

        it('does not ask a cell while a Run or a claim of the organization is still live', async () => {
            const { projection, purge, engine, releaser, evidence } = setup();
            const cells = { purge: jest.fn(async () => ({ cellsPending: 0, cellsPurged: 0 })) };
            engine.stop.mockImplementation(async () => 'stop');
            releaser.release.mockRejectedValue(new Error('hub unavailable'));
            await projection.upsert('run-a', live('run-a', 'org-a'));
            purge.claims.set('org-a', [{ claimId: 'claim-1', runId: 'run-a' }]);
            const handler = new OrganizationPurgeRequestedHandler(engine, projection, purge, releaser, evidence, cells);
            await expect(handler.handle(command())).rejects.toMatchObject({ liveRuns: 1, liveClaims: 1 });
            expect(cells.purge).not.toHaveBeenCalled();
        });

        it('works without a cell leg (a worker with no hub to ask)', async () => {
            const { purge, handler } = setup();
            purge.rows.set('org-a', { runtime_runs: 1 });
            await handler.handle(command());
            expect(purge.rows.get('org-a')).toBeUndefined();
        });
    });

    it('is idempotent: a second command finds nothing and ends', async () => {
        const { purge, handler } = setup();
        purge.rows.set('org-a', { runtime_runs: 1 });
        await handler.handle(command());
        await expect(handler.handle(command({ reason: 'owner_requested', requestedBy: { userId: 'u-1' } }))).resolves.toBeUndefined();
        expect(purge.deleteCalls).toBe(2);
    });

    it('works without an evidence store configured', async () => {
        const { projection, purge, engine, releaser } = setup();
        purge.rows.set('org-a', { runtime_runs: 1 });
        await new OrganizationPurgeRequestedHandler(engine, projection, purge, releaser, null).handle(command());
        expect(purge.rows.get('org-a')).toBeUndefined();
    });

    it('logs the counts and never an evidence key, a token or a host', async () => {
        const { purge, evidence, handler } = setup();
        const logs: unknown[] = [];
        const logger = (handler as unknown as { logger: { log: (m: unknown) => void } }).logger;
        jest.spyOn(logger, 'log').mockImplementation((m) => logs.push(m));
        await evidence.put(key('org-a', 'run-1'), '{}', 'application/json');
        purge.rows.set('org-a', { runtime_runs: 2, runtime_run_events: 7 });
        purge.snapshotsQueued = 3;
        await handler.handle(command());
        expect(logs).toEqual([
            { msg: 'organization_purge.done', organizationId: 'org-a', reason: 'organization_deleted', rows: 9, tables: { runtime_runs: 2, runtime_run_events: 7 }, evidenceObjects: 1, sourceObjects: 0, poolsCordoned: 1, hostsKept: 0, snapshotsQueued: 3, cellsPurged: 0 },
        ]);
    });

    it('sends a malformed command to the dead-letter queue and touches nothing', async () => {
        const { purge, handler } = setup();
        purge.rows.set('org-a', { runtime_runs: 1 });
        expect(await handler.handle({ requestedAt: AT, reason: 'organization_deleted' })).toMatchObject({ invalid: 'invalid organization purge' });
        expect(await handler.handle(command({ organizationId: '' }))).toMatchObject({ invalid: 'invalid organization purge' });
        expect(await handler.handle(command({ reason: 'because' }))).toMatchObject({ invalid: 'invalid organization purge' });
        expect(purge.deleteCalls).toBe(0);
    });

    it('is the handler of its command name on the control lane', () => {
        const message = runtimeCommandOutboxMessage(RuntimeCommandName.OrganizationPurgeRequested, { organizationId: 'org-a', requestedAt: AT, reason: 'owner_requested', requestedBy: { userId: 'u-1' } }, 'm-1');
        expect(message.routingKey).toBe(runtimeCommandRoute(RuntimeCommandName.StopRequested).routingKey);
        expect(isRunLaneEvent(RuntimeCommandName.OrganizationPurgeRequested)).toBe(false);
        expect(setup().handler.event).toBe('runtime.organization.purge_requested');
    });
});
