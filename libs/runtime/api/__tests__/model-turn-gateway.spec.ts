import { existsSync } from 'fs';
import { join } from 'path';
import { createHmac, randomUUID } from 'crypto';
import {
    ConflictException,
    ForbiddenException,
    HttpException,
    UnauthorizedException,
} from '@nestjs/common';
import { sealSecret, sealingKeyFrom } from '@libs/runtime/run';
import { HmacCanaryVault } from '../../../../apps/runtime/src/worker/canary/canary';
import { LlmBudgetBusyError, LlmProviderUnavailableError } from '../domain/ports';
import { signRunToken } from '../domain/run-token';
import {
    clock,
    config,
    InMemoryLlmUsage,
    NOW,
    run,
    SECRET,
    SEAL_KEY,
    storeWith,
} from './fixtures';

const load = () => {
    const path = join(
        __dirname,
        '../application/use-cases/model-turn-gateway.use-case.ts',
    );
    expect(existsSync(path)).toBe(true);
    return require(path).RuntimeModelTurnGatewayUseCase;
};
const request = (runId: string) => ({
    v: 1,
    scope: { runId, attempt: 1, turnId: randomUUID() },
    task: 'runtime.plan',
    toolset: 'runtime-planner-v1',
    call: {
        prompt: [
            { role: 'user', content: [{ type: 'text', text: 'data only' }] },
        ],
        tools: [
            {
                type: 'function',
                name: 'submit_plan',
                inputSchema: { type: 'object' },
            },
        ],
        maxOutputTokens: 200,
    },
});
const generation = () => ({
    content: [{ type: 'text', text: 'bounded answer' }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: {
        reported: true,
        inputTokens: { total: 30, cacheRead: 10 },
        outputTokens: { total: 5 },
    },
    warnings: [],
});
class Receipts {
    rows = new Map<string, any>();
    async claim(key: string, fingerprint: string, _expiresAt: Date) {
        const old = this.rows.get(key);
        if (old) return { fresh: false, ...old };
        this.rows.set(key, { fingerprint });
        return { fresh: true };
    }
    async complete(key: string, fingerprint: string, response: unknown) {
        const old = this.rows.get(key);
        if (!old || old.fingerprint !== fingerprint)
            throw Error('receipt conflict');
        old.response = response;
    }
}
async function setup(perRun = 20_000, claims: { fork?: boolean } = {}, usage = new InMemoryLlmUsage()) {
    const r = run({ state: 'testing' });
    const plain = signRunToken(
        {
            runId: r.runId,
            attempt: r.attempt,
            organizationId: r.organizationId,
            teamId: r.teamId,
            repositoryId: r.repositoryId,
            prNumber: r.prNumber,
            maxTokens: 20_000,
            exp: NOW.getTime() / 1000 + 3600,
            ...claims,
        },
        SECRET,
    );
    const sealedToken = sealSecret(plain, sealingKeyFrom(SEAL_KEY), r.runId);
    const receipts = new Receipts();
    const provider = {
        complete: jest.fn(async (input: any) => {
            const lease = await input.modelCallBudget.before({
                prompt: input.request.call.prompt,
                tools: input.request.call.tools,
                maxOutputTokens: input.maxOutputTokens,
            });
            const out = generation();
            await lease.finish({
                outcome: 'completed',
                usage: {
                    inputTokens: out.usage.inputTokens,
                    outputTokens: out.usage.outputTokens,
                },
            });
            return { generation: out, model: 'trusted-slot-model' };
        }),
    };
    const uc = new (load())(
        config({
            llmBudget: { perRun, perPullRequest: 30_000, perOrgPerDay: 40_000 },
        }),
        clock,
        await storeWith(r),
        usage,
        provider,
        receipts,
    );
    const input = {
        authorization: `Bearer ${plain}`,
        sealedToken,
        body: request(r.runId),
    };
    return { uc, r, plain, sealedToken, usage, receipts, provider, input };
}
describe('fixed Runtime model-turn gateway', () => {
    it("a budget too busy to hold a raw attempt answers 502 with the busy budget as the line's cause", async () => {
        const h = await setup();
        const reserve = h.usage.reserve.bind(h.usage);
        jest.spyOn(h.usage, 'reserve')
            .mockImplementationOnce(reserve)
            .mockImplementation(async () => {
                throw new LlmBudgetBusyError();
            });
        const err = await h.uc.execute(h.input).catch((e) => e);
        expect(err).toBeInstanceOf(HttpException);
        expect(err.getStatus()).toBe(502);
        expect(err.getResponse()).toMatchObject({ code: 'llm_unavailable' });
        expect(err).toMatchObject({ failure: 'llm_budget_busy' });
        expect(err.cause).toBeInstanceOf(LlmBudgetBusyError);
    });

    it('resolves scope from a signed token, budgets one turn and replays its persisted receipt', async () => {
        const h = await setup();
        const out = await h.uc.execute(h.input);
        expect(out.scope).toEqual(h.input.body.scope);
        expect(out.generation).toEqual(generation());
        expect(out.budget.usageBasis).toBe('provider_reported');
        expect(h.provider.complete).toHaveBeenCalledWith(
            expect.objectContaining({
                organizationId: h.r.organizationId,
                teamId: h.r.teamId,
                repositoryId: h.r.repositoryId,
                runId: h.r.runId,
            }),
        );
        expect(h.usage.rows).toHaveLength(1);
        expect(await h.usage.totalForRun(h.r.runId)).toBe(35);
        expect(await h.uc.execute(h.input)).toEqual(out);
        expect(h.provider.complete).toHaveBeenCalledTimes(1);
        expect(h.usage.rows).toHaveLength(1);
        expect(JSON.stringify([...h.receipts.rows])).not.toContain(h.plain);
        expect(JSON.stringify([...h.receipts.rows])).not.toContain(
            h.sealedToken,
        );
    });
    it('rejects invalid authentication, wrong attempt/scope, extra model routing and missing sealed context before calling a provider', async () => {
        const h = await setup();
        await expect(
            h.uc.execute({ ...h.input, authorization: undefined }),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        await expect(
            h.uc.execute({ ...h.input, sealedToken: undefined }),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        await expect(
            h.uc.execute({
                ...h.input,
                sealedToken: sealSecret(
                    h.plain,
                    sealingKeyFrom(SEAL_KEY),
                    'other',
                ),
            }),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        await expect(
            h.uc.execute({
                ...h.input,
                body: {
                    ...h.input.body,
                    scope: { ...h.input.body.scope, attempt: 2 },
                },
            }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        await expect(
            h.uc.execute({
                ...h.input,
                body: { ...h.input.body, provider: 'untrusted' },
            }),
        ).rejects.toThrow();
        const wrongTeam = signRunToken(
            {
                runId: h.r.runId,
                attempt: 1,
                organizationId: h.r.organizationId,
                teamId: 'other-team',
                repositoryId: h.r.repositoryId,
                prNumber: h.r.prNumber,
                exp: NOW.getTime() / 1000 + 3600,
            },
            SECRET,
        );
        await expect(
            h.uc.execute({
                ...h.input,
                authorization: `Bearer ${wrongTeam}`,
                sealedToken: sealSecret(
                    wrongTeam,
                    sealingKeyFrom(SEAL_KEY),
                    h.r.runId,
                ),
            }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        await expect(
            h.uc.execute({
                ...h.input,
                authorization: 'Bearer malformed',
                body: { malformed: true },
            }),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        expect(h.provider.complete).not.toHaveBeenCalled();
        expect(h.usage.rows).toHaveLength(0);
    });
    it('independently refuses the exact existing planted canary without changing its derivation', async () => {
        const h = await setup();
        const key = createHmac('sha256', sealingKeyFrom(SEAL_KEY))
            .update('kody-runtime/canary/v1')
            .digest();
        const bait = new HmacCanaryVault(key).forRun({
            runId: h.r.runId,
            runToken: h.sealedToken,
        })[0];
        h.input.body.call.prompt[0].content[0].text = bait.value;
        await expect(h.uc.execute(h.input)).rejects.toMatchObject({
            response: expect.objectContaining({ code: 'canary_leak' }),
        });
        expect(h.provider.complete).not.toHaveBeenCalled();
        expect(h.usage.rows).toHaveLength(0);
    });
    it('does not run a duplicate in-flight turn or a changed request under the same turn id', async () => {
        const h = await setup();
        let release!: (out: any) => void;
        h.provider.complete.mockImplementation(async (input: any) => {
            const lease = await input.modelCallBudget.before({
                prompt: input.request.call.prompt,
                tools: input.request.call.tools,
                maxOutputTokens: input.maxOutputTokens,
            });
            const out: any = await new Promise((resolve) => {
                release = resolve;
            });
            await lease.finish({
                outcome: 'completed',
                usage: {
                    inputTokens: out.generation.usage.inputTokens,
                    outputTokens: out.generation.usage.outputTokens,
                },
            });
            return out;
        });
        const pending = h.uc.execute(h.input);
        for (let n = 0; n < 100 && !release; n++) await Promise.resolve();
        expect(release).toBeDefined();
        await expect(h.uc.execute(h.input)).rejects.toBeInstanceOf(
            ConflictException,
        );
        release({ generation: generation() });
        await pending;
        h.input.body.call.prompt[0].content[0].text = 'different request';
        await expect(h.uc.execute(h.input)).rejects.toBeInstanceOf(
            ConflictException,
        );
        expect(h.provider.complete).toHaveBeenCalledTimes(1);
    });
    it('keeps uncertain failure/partial usage reserved and never repeats a possibly consumed turn', async () => {
        const h = await setup();
        // A raw attempt started (its lease was taken), then the provider failed: it may have spent tokens.
        h.provider.complete.mockImplementationOnce(async (input: any) => {
            await input.modelCallBudget.before({
                prompt: input.request.call.prompt,
                maxOutputTokens: input.maxOutputTokens,
            });
            throw new Error('secret provider exception');
        });
        await expect(h.uc.execute(h.input)).rejects.toMatchObject({
            response: expect.objectContaining({ code: 'llm_unavailable' }),
        });
        expect(await h.usage.totalForRun(h.r.runId)).toBeGreaterThan(0);
        await expect(h.uc.execute(h.input)).rejects.toBeInstanceOf(
            ConflictException,
        );
        expect(h.provider.complete).toHaveBeenCalledTimes(1);
        const next = await setup();
        next.provider.complete.mockImplementationOnce(async (input: any) => {
            const lease = await input.modelCallBudget.before({
                prompt: input.request.call.prompt,
                tools: input.request.call.tools,
                maxOutputTokens: input.maxOutputTokens,
            });
            const out: any = {
                ...generation(),
                usage: {
                    reported: true,
                    inputTokens: { total: 30 },
                    outputTokens: {},
                },
            };
            await lease.finish({
                outcome: 'completed',
                usage: {
                    inputTokens: out.usage.inputTokens,
                    outputTokens: out.usage.outputTokens,
                },
            });
            return { generation: out };
        });
        const out = await next.uc.execute(next.input);
        expect(out.generation.usage).toEqual({
            reported: true,
            inputTokens: { total: 30 },
            outputTokens: {},
        });
        expect(out.budget.usageBasis).toBe('reservation');
        expect(await next.usage.totalForRun(next.r.runId)).toBeGreaterThan(30);
        expect(next.usage.rows).toEqual([
            expect.objectContaining({ pending: true }),
        ]);
    });
    it.each([
        ['every attempt was refused (503)', [503, 503], false],
        ['one attempt failed some other way', [503, 500], true],
        ['an attempt left no status', [503, undefined], true],
    ])('a turn that failed keeps its attempts counted unless the provider refused them all: %s', async (_name, statuses, counted) => {
        const h = await setup();
        h.provider.complete.mockImplementationOnce(async (input: any) => {
            const errors: unknown[] = [];
            for (const statusCode of statuses) {
                const lease = await input.modelCallBudget.before({ prompt: input.request.prompt, maxOutputTokens: 10 });
                await lease.finish({ outcome: 'failed' });
                errors.push(Object.assign(new Error('call failed'), statusCode ? { statusCode } : {}));
            }
            throw Object.assign(new Error('Failed after 2 attempts'), { errors });
        });
        await expect(h.uc.execute(h.input)).rejects.toMatchObject({ response: expect.objectContaining({ code: 'llm_unavailable' }) });
        expect((await h.usage.totalForRun(h.r.runId)) > 0).toBe(counted);
    });
    it('a provider that refuses before any model attempt (no slot, a refused plan) leaves nothing counted', async () => {
        const h = await setup();
        h.provider.complete.mockRejectedValueOnce(
            new LlmProviderUnavailableError('no model for this organization'),
        );
        await expect(h.uc.execute(h.input)).rejects.toMatchObject({
            response: expect.objectContaining({ code: 'llm_unavailable' }),
        });
        expect(await h.usage.totalForRun(h.r.runId)).toBe(0);
        expect(h.usage.rows).toEqual([]);
    });
    it('a provider that fails before any model attempt (a database error reading the slot) leaves nothing counted', async () => {
        const h = await setup();
        h.provider.complete.mockRejectedValueOnce(new Error('connection terminated unexpectedly'));
        await expect(h.uc.execute(h.input)).rejects.toMatchObject({
            response: expect.objectContaining({ code: 'llm_unavailable' }),
        });
        expect(h.usage.rows).toEqual([]);
    });
    it('a provider that answers without asking for an attempt keeps the turn reserved: it may have spent tokens unmetered', async () => {
        const h = await setup();
        h.provider.complete.mockResolvedValueOnce({ generation: generation(), model: 'trusted-slot-model' });
        await expect(h.uc.execute(h.input)).rejects.toMatchObject({
            response: expect.objectContaining({ code: 'llm_unavailable' }),
        });
        expect(h.usage.rows).toEqual([expect.objectContaining({ pending: true })]);
    });
    it('a turn aborted after its reservation but before the provider is called leaves nothing counted', async () => {
        const h = await setup();
        const abort = new AbortController();
        const reserve = h.usage.reserve.bind(h.usage);
        jest.spyOn(h.usage, 'reserve').mockImplementationOnce(
            async (...args: Parameters<typeof reserve>) => {
                const held = await reserve(...args);
                abort.abort();
                return held;
            },
        );
        await expect(
            h.uc.execute({ ...h.input, signal: abort.signal }),
        ).rejects.toBeInstanceOf(HttpException);
        expect(h.provider.complete).not.toHaveBeenCalled();
        expect(h.usage.rows).toEqual([]);
    });
    it("a fork Run's turns count on the org's fork share and stop there, before the provider, while the org's own Runs keep the rest of the day", async () => {
        // setup(): 40_000 a day for the org, so a quarter (10_000) for every fork Run of the org together.
        const counted = await setup(20_000, { fork: true });
        await counted.uc.execute(counted.input);
        expect(counted.usage.rows).toEqual([expect.objectContaining({ runId: counted.r.runId, fork: true, pending: false })]);

        const usage = new InMemoryLlmUsage();
        await usage.record({ runId: 'fork-1', organizationId: counted.r.organizationId, repositoryId: counted.r.repositoryId, prNumber: 1, task: 'runtime.plan', inputTokens: 10_000, outputTokens: 0, at: NOW, fork: true });
        const fork = await setup(20_000, { fork: true }, usage);
        const e = await fork.uc.execute(fork.input).catch((err: unknown) => err);
        expect(e).toBeInstanceOf(HttpException);
        expect(e.getStatus()).toBe(429);
        expect(e.getResponse()).toMatchObject({ code: 'llm_budget_exceeded', details: { scope: 'fork_day', limit: 10_000 } });
        expect(fork.provider.complete).not.toHaveBeenCalled();
        expect(usage.rows.filter((row) => row.runId === fork.r.runId)).toEqual([]);

        const member = await setup(20_000, {}, usage);
        await member.uc.execute(member.input);
        expect(member.provider.complete).toHaveBeenCalledTimes(1);
        expect(usage.rows.find((row) => row.runId === member.r.runId)).not.toHaveProperty('fork');
    });
    it('refuses a token budget before the provider and never returns raw provider diagnostics', async () => {
        const h = await setup();
        h.input.body.call.prompt[0].content[0].text = 'x'.repeat(70_000);
        const e = await h.uc.execute(h.input).catch((err: unknown) => err);
        expect(e).toBeInstanceOf(HttpException);
        expect(e.getStatus()).toBe(429);
        expect(h.provider.complete).not.toHaveBeenCalled();
    });
    it('a budget refusal before the provider carries a message and its scope, spent and limit, so the exceptions filter keeps its code', async () => {
        const h = await setup();
        h.input.body.call.prompt[0].content[0].text = 'x'.repeat(70_000);
        const e = await h.uc.execute(h.input).catch((err: unknown) => err);
        expect(e.getResponse()).toMatchObject({
            code: 'llm_budget_exceeded',
            message: expect.stringContaining('LLM budget'),
            details: { scope: expect.any(String), spent: expect.any(Number), limit: expect.any(Number) },
        });
    });
    it('denies a later raw attempt before it starts when an unknown earlier attempt consumed the scope budget', async () => {
        const h = await setup(1800);
        const rawCalls: string[] = [];
        h.provider.complete.mockImplementationOnce(async (input: any) => {
            const raw = {
                prompt: input.request.call.prompt,
                tools: input.request.call.tools,
                maxOutputTokens: input.maxOutputTokens,
            };
            const first = await input.modelCallBudget.before(raw);
            rawCalls.push('first');
            await first.finish({ outcome: 'failed' });
            await input.modelCallBudget.before(raw);
            rawCalls.push('second');
            throw Error('should not reach');
        });
        await expect(h.uc.execute(h.input)).rejects.toMatchObject({
            status: 429,
            response: { message: expect.stringContaining('LLM budget'), details: { scope: expect.any(String), limit: expect.any(Number) } },
        });
        expect(rawCalls).toEqual(['first']);
        expect(await h.usage.totalForRun(h.r.runId)).toBeGreaterThan(1000);
    });
});

it('retains a raw repair budget refusal even when an SDK repair helper catches it, before repair dispatch', async () => {
    const h = await setup();
    let repairDispatched = false;
    h.provider.complete.mockImplementationOnce(async (input: any) => {
        const raw = {
            prompt: input.request.call.prompt,
            tools: input.request.call.tools,
            maxOutputTokens: input.maxOutputTokens,
        };
        const first = await input.modelCallBudget.before(raw);
        await first.finish({
            outcome: 'completed',
            usage: { inputTokens: { total: 30 }, outputTokens: { total: 5 } },
        });
        try {
            await input.modelCallBudget.before({
                ...raw,
                tools: undefined,
                responseFormat: {
                    type: 'json',
                    schema: { description: 'x'.repeat(30_000) },
                },
            });
            repairDispatched = true;
        } catch {
            /* The SDK repair helper returns null on a refused repair. */
        }
        return { generation: generation() };
    });
    await expect(h.uc.execute(h.input)).rejects.toMatchObject({
        status: 429,
        response: expect.objectContaining({
            code: 'llm_budget_exceeded',
            message: expect.stringContaining('LLM budget'),
            details: { scope: expect.any(String), spent: expect.any(Number), limit: expect.any(Number) },
        }),
    });
    expect(repairDispatched).toBe(false);
    expect(await h.usage.totalForRun(h.r.runId)).toBe(35);
});

it('returns current scoped budget after parallel raw repair leases settle in either order', async () => {
    const h = await setup();
    h.provider.complete.mockImplementationOnce(async (input: any) => {
        const raw = {
            prompt: input.request.call.prompt,
            tools: input.request.call.tools,
            maxOutputTokens: input.maxOutputTokens,
        };
        const [one, two] = await Promise.all([
            input.modelCallBudget.before(raw),
            input.modelCallBudget.before(raw),
        ]);
        const outcome = {
            outcome: 'completed',
            usage: { inputTokens: { total: 30 }, outputTokens: { total: 5 } },
        };
        await two.finish(outcome);
        await one.finish(outcome);
        return { generation: generation() };
    });
    const response = await h.uc.execute(h.input);
    expect(response.budget.remainingTokens).toBe(20_000 - 70);
    expect(response.generation.usage).toEqual({
        reported: true,
        inputTokens: { total: 60 },
        outputTokens: { total: 10 },
    });
});

describe('a key the model writes at the end of a value of a tool call', () => {
    const key = ['sk', 'live', 'a1B2c3D4e5F6g7H8i9J0k1L2'].join('_');
    const answered = async (input: unknown) => {
        const h = await setup();
        const complete = h.provider.complete.getMockImplementation()!;
        h.provider.complete.mockImplementation(async (i: any) => {
            const r = await complete(i);
            return { ...r, generation: { ...r.generation, content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'submit_plan', input }] } } as any;
        });
        return h.uc.execute(h.input);
    };

    it('leaves the product masked, alone, at the end or in the middle', async () => {
        for (const command of [`export K=${key}`, key, `K=${key} run`]) {
            const out = JSON.stringify(await answered(JSON.stringify({ commands: [command] })));
            expect(out).not.toContain(key);
            expect(out).toContain('[redacted:');
        }
    });

    it.each([
        ['a signed text', 'RestrictedAnswerError', { type: 'text', text: `use "${key}" here`, providerMetadata: { google: { thoughtSignature: 's' } } }],
        ['a signed reasoning', 'RestrictedAnswerError', { type: 'reasoning', text: `use "${key}" here`, providerMetadata: { anthropic: { signature: 's' } } }],
        ['a field name', 'RestrictedAnswerError', { type: 'tool-call', toolCallId: 'c1', toolName: 'submit_plan', input: JSON.stringify({ [key]: 1 }) }],
        ['an unfinished call of a turn that was not cut', 'ModelTurnValidationError', { type: 'tool-call', toolCallId: 'c1', toolName: 'submit_plan', input: `{"commands":["K=\\"${key}\\"` }],
    ])('refuses the turn when it stands in %s', async (_where, failure, part) => {
        const h = await setup();
        const complete = h.provider.complete.getMockImplementation()!;
        h.provider.complete.mockImplementation(async (i: any) => {
            const r = await complete(i);
            return { ...r, generation: { ...r.generation, content: [part] } } as any;
        });
        await expect(h.uc.execute(h.input)).rejects.toMatchObject({ status: 502, failure });
    });

    it.each([
        ['raw', `{"commands":["K=\\"${key}`],
        ['as the SDK hands it over', JSON.stringify(`{"commands":["K=${key}`)],
    ])('a turn cut while it wrote a call comes back cut and without the call: %s', async (_how, input) => {
        const h = await setup();
        const complete = h.provider.complete.getMockImplementation()!;
        h.provider.complete.mockImplementation(async (i: any) => {
            const r = await complete(i);
            const content = [{ type: 'reasoning', text: 'thinking' }, { type: 'tool-call', toolCallId: 'c1', toolName: 'submit_plan', input }];
            return { ...r, generation: { ...r.generation, finishReason: { unified: 'length', raw: 'length' }, content } } as any;
        });
        const { generation: cut } = await h.uc.execute(h.input);
        expect(cut).toMatchObject({ finishReason: { unified: 'length' }, content: [{ type: 'reasoning', text: 'thinking' }] });
        expect(cut.content).toHaveLength(1);
    });

    // Behavior (2026-12-28): a planner quoted a token it had read while it thought; the turn was refused, asked again and
    // thought the same, 95 s each time, until the planning was out of time.
    it.each(['text', 'reasoning'])('is masked in a %s nobody signed, and the turn stands', async (type) => {
        const h = await setup();
        const complete = h.provider.complete.getMockImplementation()!;
        h.provider.complete.mockImplementation(async (i: any) => {
            const r = await complete(i);
            return { ...r, generation: { ...r.generation, content: [{ type, text: `the header is ${key} there` }] } } as any;
        });
        const [part] = (await h.uc.execute(h.input)).generation.content as any[];
        expect(part.text).toBe('the header is [redacted:stripe-access-token] there');
    });

    it('leaves a clean call exactly as the model wrote it, and refuses a key in one that is not JSON', async () => {
        const clean = '{ "commands": ["ls"] }';
        expect((await answered(clean)).generation.content[0].input).toBe(clean);
        await expect(answered(`run ${key} now`)).rejects.toBeInstanceOf(HttpException);
    });
});
