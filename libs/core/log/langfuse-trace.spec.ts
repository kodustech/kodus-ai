/**
 * Trace-level Langfuse attribution: the session key and the propagation
 * wrapper. Separate plane from `buildLangfuseTelemetry` (per-observation
 * metadata, covered in libs/llm/reasoning-options.spec.ts) — these are the
 * dimensions the Langfuse UI filters and groups BY.
 */
const propagated: { params: any[] } = { params: [] };
const updates: unknown[] = [];
const observed: string[] = [];
jest.mock('@langfuse/tracing', () => ({
    propagateAttributes: (params: any, fn: () => unknown) => {
        propagated.params.push(params);
        return fn();
    },
    getActiveTraceId: () => 'trace-1',
    startActiveObservation: (name: string, cb: (o: any) => unknown) => {
        observed.push(name);
        return cb({
            update: (arg: unknown) => {
                updates.push(arg);
                throw new Error('langfuse export failed');
            },
        });
    },
}));

import {
    pullRequestSessionId,
    withLangfuseObservation,
    withLangfuseTrace,
} from '@libs/core/log/langfuse';

describe('withLangfuseObservation', () => {
    const originalEnv = { ...process.env };
    afterEach(() => {
        process.env = { ...originalEnv };
    });

    it('runs fn once and returns its value when the observation update throws', async () => {
        process.env.LANGFUSE_TRACING = 'true';
        process.env.LANGFUSE_PUBLIC_KEY = 'pk-test';
        process.env.LANGFUSE_SECRET_KEY = 'sk-test';
        const fn = jest.fn().mockResolvedValue('ok');

        await expect(
            withLangfuseObservation('call', fn, { correlationId: 'c-1' }),
        ).resolves.toBe('ok');
        expect(fn).toHaveBeenCalledTimes(1);
        expect(fn).toHaveBeenCalledWith('trace-1');
    });

    it('records what output makes of the result, and still returns it when the update throws', async () => {
        process.env.LANGFUSE_TRACING = 'true';
        process.env.LANGFUSE_PUBLIC_KEY = 'pk-test';
        process.env.LANGFUSE_SECRET_KEY = 'sk-test';
        updates.length = 0;

        await expect(
            withLangfuseObservation(
                'open',
                async () => ({ wasCreated: true, secret: 'x' }),
                undefined,
                (r) => ({ wasCreated: r.wasCreated }),
            ),
        ).resolves.toEqual({ wasCreated: true, secret: 'x' });
        expect(updates).toEqual([{ output: { wasCreated: true } }]);
    });

    it('returns the result when building the output throws', async () => {
        process.env.LANGFUSE_TRACING = 'true';
        process.env.LANGFUSE_PUBLIC_KEY = 'pk-test';
        process.env.LANGFUSE_SECRET_KEY = 'sk-test';
        const buildOutput = jest.fn((): never => {
            throw new Error('bad output');
        });

        await expect(
            withLangfuseObservation(
                'open',
                async () => 'lease',
                undefined,
                buildOutput,
            ),
        ).resolves.toBe('lease');
        // The output was built, and its failure did not reach the caller.
        expect(buildOutput).toHaveBeenCalledTimes(1);
    });
});

describe('pullRequestSessionId', () => {
    it('is byte-identical for every agent working the same PR', () => {
        // The code-review agents and the business-rules agent reach this from
        // different call paths with differently-shaped context. If the strings
        // diverge, Langfuse silently files one PR under two sessions.
        const fromReview = pullRequestSessionId({
            organizationId: 'org-1',
            repositoryId: 'repo-9',
            pullRequestId: 42,
        });
        const fromBusinessRules = pullRequestSessionId({
            organizationId: 'org-1',
            repositoryId: 'repo-9',
            pullRequestId: 42,
        });

        expect(fromReview).toBe('org-1:repo-9:42');
        expect(fromBusinessRules).toBe(fromReview);
    });

    it('keeps the placeholders the code-review path already emits', () => {
        // Parity with the pre-existing review key: an unknown org and an
        // unknown repo have fixed spellings, so historical sessions still match.
        expect(pullRequestSessionId({ pullRequestId: 7 })).toBe(
            'unknown_org:repo:7',
        );
    });

    it('invents no session when there is no PR to group under', () => {
        expect(
            pullRequestSessionId({ organizationId: 'org-1' }),
        ).toBeUndefined();
        // A falsy PR number is "no PR", not PR zero — matches the review path.
        expect(
            pullRequestSessionId({ organizationId: 'org-1', pullRequestId: 0 }),
        ).toBeUndefined();
    });
});

describe('withLangfuseTrace', () => {
    const originalEnv = { ...process.env };
    beforeEach(() => {
        propagated.params = [];
        observed.length = 0;
        updates.length = 0;
    });
    afterEach(() => {
        process.env = { ...originalEnv };
    });

    function enableTracing() {
        process.env.LANGFUSE_TRACING = 'true';
        process.env.LANGFUSE_PUBLIC_KEY = 'pk-test';
        process.env.LANGFUSE_SECRET_KEY = 'sk-test';
    }

    it('passes through without propagating when tracing is disabled', async () => {
        delete process.env.LANGFUSE_TRACING;

        const result = await withLangfuseTrace(
            { traceName: 't', sessionId: 's' },
            async () => 'value',
        );

        expect(result).toBe('value');
        expect(propagated.params).toHaveLength(0);
    });

    it('drops absent identifiers instead of sending them as "undefined"', async () => {
        enableTracing();

        await withLangfuseTrace(
            {
                traceName: 'businessRulesValidation',
                metadata: {
                    organizationId: 'org-1',
                    // no repository in this context
                    repositoryId: undefined,
                },
            },
            async () => 'ok',
        );

        expect(propagated.params).toHaveLength(1);
        // Langfuse keeps string values only; an undefined would be dropped with
        // a warning, so it never leaves here.
        expect(propagated.params[0].metadata).toEqual({
            organizationId: 'org-1',
        });
    });

    it('propagates the trace identity and returns the wrapped result', async () => {
        enableTracing();

        const result = await withLangfuseTrace(
            {
                traceName: 'conversationAgent',
                sessionId: 'thread-1',
                userId: 'org-1',
            },
            async () => 'answer',
        );

        expect(result).toBe('answer');
        expect(propagated.params[0]).toMatchObject({
            traceName: 'conversationAgent',
            sessionId: 'thread-1',
            userId: 'org-1',
        });
    });

    it('opens one root observation that records input and output, and returns the result when the update throws', async () => {
        enableTracing();

        const result = await withLangfuseTrace(
            {
                traceName: 'conversationAgent',
                sessionId: 'thread-1',
                input: 'why is this slow?',
            },
            async () => ({ answer: 'the N+1 query', secret: 'x' }),
            (r) => r.answer,
        );

        expect(result).toEqual({ answer: 'the N+1 query', secret: 'x' });
        // Langfuse v4 reads the trace input/output from this root.
        expect(observed).toEqual(['conversationAgent']);
        expect(updates).toEqual([
            { input: 'why is this slow?' },
            { output: 'the N+1 query' },
        ]);
        // input is a root-observation field, not a propagated attribute.
        expect(propagated.params[0]).not.toHaveProperty('input');
    });
});
