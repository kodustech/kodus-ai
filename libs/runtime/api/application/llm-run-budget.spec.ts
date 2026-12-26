import { HttpException } from '@nestjs/common';

import { llmBudgetExceeded, llmPayerOf } from './llm-run-budget';

const warn = jest.fn();
jest.mock('@libs/core/log/logger', () => ({ createLogger: () => ({ warn: (...a: unknown[]) => warn(...a), log: jest.fn(), error: jest.fn(), debug: jest.fn() }) }));

describe('llmBudgetExceeded', () => {
    beforeEach(() => warn.mockClear());
    const refusal = { exhausted: 'pull_request', spent: 612_000, limit: 600_000 };

    it('answers 429 with the code, scope, spent and limit', () => {
        const e = llmBudgetExceeded(refusal);
        expect(e).toBeInstanceOf(HttpException);
        expect(e.getStatus()).toBe(429);
        expect(e.getResponse()).toMatchObject({ code: 'llm_budget_exceeded', scope: 'pull_request', spent: 612_000, limit: 600_000 });
    });

    it('carries a message, so the global exception filter keeps the code and the details in the answer', () => {
        // The filter copies `code` and `details` only from a response that has a `message`.
        const body = llmBudgetExceeded(refusal).getResponse() as Record<string, unknown>;
        expect(typeof body.message).toBe('string');
        expect(body.message).toContain('pull_request');
        expect(body.details).toEqual({ scope: 'pull_request', spent: 612_000, limit: 600_000 });
    });

    it('logs the refusal with its scope, spent, limit and the run id', () => {
        llmBudgetExceeded(refusal, { runId: 'run-1', organizationId: 'org-1' });
        expect(warn).toHaveBeenCalledTimes(1);
        const line = warn.mock.calls[0][0];
        expect(line.metadata).toMatchObject({ runId: 'run-1', organizationId: 'org-1', scope: 'pull_request', spent: 612_000, limit: 600_000 });
    });
});

describe('llmPayerOf', () => {
    beforeEach(() => warn.mockClear());

    it('with no payer resolver wired, answers kodus (the managed maximum) and says so in the log once, not on every call', async () => {
        await expect(llmPayerOf(undefined, 'org-1')).resolves.toBe('kodus');
        await expect(llmPayerOf(undefined, 'org-2')).resolves.toBe('kodus');
        const missing = warn.mock.calls.filter(([entry]) => /payer/i.test((entry as { message?: string })?.message ?? ''));
        expect(missing).toHaveLength(1);
    });

    it('a resolver that fails answers kodus', async () => {
        await expect(llmPayerOf({ paidBy: async () => Promise.reject(new Error('down')) }, 'org-1')).resolves.toBe('kodus');
    });
});
