import { InMemoryRunProjectionStore } from '@libs/runtime/run/testing';
import { publishKey, RuntimePublishRequestedSchema, type RuntimePublishRequested } from '@libs/runtime/run';

import { shopRunRequest } from '../../e2e/fixtures';
import { RunRequestedHandler } from './run-requested.handler';
import { InMemoryPrAdmissionStore } from '../../shared/admission/testing';
import { InMemoryDistributedLocks } from '../../shared/persistence/testing';

// Nothing reached the PR while a Run waited in the queue: its first publish was the booting comment, once the
// workflow started. The Run says it is queued as soon as it is enqueued, under the keys the later phases replace.
describe('RunRequestedHandler: a queued Run shows on the PR at once', () => {
    const build = (published: RuntimePublishRequested[], opts: { failPublish?: boolean } = {}) => {
        const engine = { start: jest.fn(async () => 'id'), stop: jest.fn() };
        const publisher = {
            request: jest.fn(async (msg: RuntimePublishRequested) => {
                if (opts.failPublish) throw new Error('broker down');
                published.push(msg);
            }),
        };
        const projection = new InMemoryRunProjectionStore();
        const handler = new RunRequestedHandler(engine as any, projection, { isStopped: async () => false } as any, new InMemoryDistributedLocks(), new InMemoryPrAdmissionStore(), undefined, { publisher });
        return { handler, engine, publisher, projection };
    };

    it('publishes the queued comment and the queued check after the Run is enqueued, under the keys later phases replace', async () => {
        const published: RuntimePublishRequested[] = [];
        const req = shopRunRequest();
        const { handler, engine } = build(published);
        await handler.requested(req);
        expect(engine.start).toHaveBeenCalledTimes(1);
        expect(published).toHaveLength(2);
        const [comment, check] = published;
        expect(comment).toEqual(expect.objectContaining({ kind: 'comment', key: publishKey(req.runId, req.attempt, 'comment', 'queued'), progress: expect.objectContaining({ phase: 'queued', requestedAt: req.requestedAt }) }));
        expect(check).toEqual(expect.objectContaining({ kind: 'check', key: publishKey(req.runId, req.attempt, 'check'), check: expect.objectContaining({ status: 'queued' }) }));
        for (const msg of published) expect(RuntimePublishRequestedSchema.safeParse(msg).success).toBe(true);
    });

    it('a Run already live is not announced again: a redelivery publishes the same keys, which the product deduplicates', async () => {
        const published: RuntimePublishRequested[] = [];
        const req = shopRunRequest();
        const { handler } = build(published);
        await handler.requested(req);
        await handler.requested(req);
        expect(new Set(published.map((m) => m.key)).size).toBe(2);
    });

    it('a simulation and a fork waiting for a maintainer publish no queued state', async () => {
        const published: RuntimePublishRequested[] = [];
        const { handler } = build(published);
        await handler.requested({ ...shopRunRequest(), trigger: 'simulate' } as any);
        const fork = shopRunRequest();
        await handler.requested({ ...fork, runId: '5f0d3c2b-1a2b-4c3d-8e4f-5a6b7c8d9e0f', pullRequest: { ...fork.pullRequest, headSha: 'b'.repeat(40), fork: true } });
        expect(published).toEqual([]);
    });

    it('a broker that refuses the queued state never fails the enqueue', async () => {
        const { handler, engine, publisher } = build([], { failPublish: true });
        await expect(handler.requested(shopRunRequest())).resolves.toBeUndefined();
        expect(engine.start).toHaveBeenCalledTimes(1);
        expect(publisher.request).toHaveBeenCalled();
    });
});
