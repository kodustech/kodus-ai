import { ObservabilityService } from './observability.service';

describe('ObservabilityService Mongo exporter toggle', () => {
    const originalMongoEnabled = process.env.OBSERVABILITY_MONGO_ENABLED;

    afterEach(() => {
        process.env.OBSERVABILITY_MONGO_ENABLED = originalMongoEnabled;
    });

    function buildService(): ObservabilityService {
        const configServiceMock = {
            get: jest.fn(),
        } as any;
        return new ObservabilityService(configServiceMock);
    }

    const baseDbConfig = {
        url: 'mongodb://localhost:27017/kodus',
        database: 'kodus',
    } as any;

    it('includes mongodb exporter config by default', () => {
        delete process.env.OBSERVABILITY_MONGO_ENABLED;
        const service = buildService();

        const cfg = (service as any).createObservabilityConfig(baseDbConfig, {
            serviceName: 'kodus-worker',
            enableCollections: true,
        });

        expect(cfg.mongodb).toBeDefined();
        expect(cfg.mongodb.enableObservability).toBe(true);
    });

    it('omits mongodb exporter config when OBSERVABILITY_MONGO_ENABLED=false', () => {
        process.env.OBSERVABILITY_MONGO_ENABLED = 'false';
        const service = buildService();

        const cfg = (service as any).createObservabilityConfig(baseDbConfig, {
            serviceName: 'kodus-worker',
            enableCollections: true,
        });

        expect(cfg.mongodb).toBeUndefined();
    });

    it.each([' FALSE ', 'False', '0', 'off', 'No'])(
        'treats %p as disabled (kill-switch is liberal in what counts as off)',
        (value) => {
            process.env.OBSERVABILITY_MONGO_ENABLED = value;
            const service = buildService();

            const cfg = (service as any).createObservabilityConfig(
                baseDbConfig,
                {
                    serviceName: 'kodus-worker',
                    enableCollections: true,
                },
            );

            expect(cfg.mongodb).toBeUndefined();
        },
    );

    it('keeps mongodb exporter enabled for non-off values', () => {
        process.env.OBSERVABILITY_MONGO_ENABLED = 'true';
        const service = buildService();

        const cfg = (service as any).createObservabilityConfig(baseDbConfig, {
            serviceName: 'kodus-worker',
            enableCollections: true,
        });

        expect(cfg.mongodb).toBeDefined();
    });
});

/**
 * A structured call billed by the provider but rejected by the output parse
 * (AI_NoObjectGeneratedError) used to leave the span with `error: true` and no
 * `gen_ai.usage.*` at all — the spend appeared in Langfuse and never in the
 * Mongo cost dataset.
 */
describe('ObservabilityService.runAiSdkLLMInSpan', () => {
    function buildService() {
        const service = new ObservabilityService({ get: jest.fn() } as any);
        const span = { setAttributes: jest.fn() };
        (service as any).getObsInstance = () => ({
            startSpan: () => span,
            withSpan: (_span: any, fn: () => any) => fn(),
            getContext: () => ({ correlationId: 'corr_test' }),
        });
        // Attributes the span carries from the start (org/team/type) are applied
        // by runInSpan; only the usage projection is under test here.
        const usageAttrs = () =>
            span.setAttributes.mock.calls
                .map(([attrs]) => attrs)
                .filter((attrs) => 'gen_ai.usage.total_tokens' in attrs);
        return { service, span, usageAttrs };
    }

    const usage = {
        inputTokens: 766,
        outputTokens: 2503,
        totalTokens: 3269,
    };

    it('records usage on success', async () => {
        const { service, usageAttrs } = buildService();

        await service.runAiSdkLLMInSpan({
            spanName: 'code-review-generalist-recovery',
            model: 'accounts/fireworks/models/deepseek-v4-flash-0731',
            attrs: { organizationId: 'org-1', type: 'system' },
            exec: async () => ({ usage }),
        });

        expect(usageAttrs()).toHaveLength(1);
        expect(usageAttrs()[0]['gen_ai.usage.total_tokens']).toBe(3269);
        // The success span must stay exactly what it was before the error path
        // existed — `finishReason` is stamped only from a failed call.
        expect(usageAttrs()[0]).not.toHaveProperty('finishReason');
    });

    it('records the billed usage when the call throws after the provider answered', async () => {
        const { service, usageAttrs } = buildService();
        const err = Object.assign(
            new Error('No object generated: response did not match schema.'),
            { name: 'AI_NoObjectGeneratedError', finishReason: 'stop', usage },
        );

        await expect(
            service.runAiSdkLLMInSpan({
                spanName: 'code-review-generalist-recovery',
                model: 'accounts/fireworks/models/deepseek-v4-flash-0731',
                attrs: { organizationId: 'org-1', type: 'system' },
                exec: async () => {
                    throw err;
                },
            }),
        ).rejects.toBe(err);

        const [attrs] = usageAttrs();
        expect(attrs['gen_ai.usage.total_tokens']).toBe(3269);
        expect(attrs.finishReason).toBe('stop');
        // tu is what the billing aggregation reads — an error span still has to
        // carry it, else the tokens stay invisible to the cost pipeline.
        expect(attrs.tu).toMatchObject({ total: 3269 });
    });

    it('writes no cost span when the call failed before any generation', async () => {
        const { service, usageAttrs } = buildService();

        await expect(
            service.runAiSdkLLMInSpan({
                spanName: 'code-review-generalist',
                exec: async () => {
                    throw new Error('fetch failed');
                },
            }),
        ).rejects.toThrow('fetch failed');

        expect(usageAttrs()).toHaveLength(0);
    });

    // #2389: an agent loop that throws after some steps reports what those
    // steps cost through `usageOnError`; the error carries none of it.
    describe('usage the caller measured for a failed call', () => {
        const steps = {
            inputTokens: 900,
            outputTokens: 90,
            totalTokens: 990,
        };

        it('is recorded for an abort that carries no usage', async () => {
            const { service, usageAttrs } = buildService();
            const abort = Object.assign(new Error('aborted'), {
                name: 'AbortError',
            });
            await expect(
                service.runAiSdkLLMInSpan({
                    spanName: 'heavy-lens',
                    exec: async () => {
                        throw abort;
                    },
                    usageOnError: () => steps,
                }),
            ).rejects.toBe(abort);
            expect(usageAttrs()[0]['gen_ai.usage.total_tokens']).toBe(990);
            expect(usageAttrs()[0].tu).toMatchObject({ total: 990 });
        });

        it.each(['direct', 'wrapped', 'independent'])(
            'prices only this call when cancellation carries another call’s usage (%s)',
            async (kind) => {
                const { service, usageAttrs } = buildService();
                const stop = new AbortController();
                const sibling = Object.assign(new Error('generalist'), {
                    usage,
                });
                const error =
                    kind === 'direct'
                        ? sibling
                        : kind === 'wrapped'
                          ? new Error('cancelled', { cause: sibling })
                          : Object.assign(new Error('own failure'), { usage });
                await expect(
                    service.runAiSdkLLMInSpan({
                        spanName: 'heavy-lens',
                        model: 'kodus:fireworks/accounts/fireworks/models/deepseek-v4p1-flash',
                        signal: stop.signal,
                        exec: async () => {
                            stop.abort(sibling);
                            throw error;
                        },
                        usageOnError: () => steps,
                    }),
                ).rejects.toBe(error);
                expect(usageAttrs()).toHaveLength(1);
                const attrs = usageAttrs()[0];
                expect(attrs['gen_ai.usage.total_tokens']).toBe(
                    kind === 'independent' ? 3269 : 990,
                );
                expect(attrs.kodusAmountUsd).toBe(
                    kind === 'independent' ? 0.003233 : 0.000378,
                );
            },
        );

        it("wins over an output error that carries only the last step's usage", async () => {
            const { service, usageAttrs } = buildService();
            const lastStep = Object.assign(new Error('No object generated'), {
                name: 'AI_NoObjectGeneratedError',
                finishReason: 'stop',
                usage: { inputTokens: 300, outputTokens: 30, totalTokens: 330 },
            });
            await service
                .runAiSdkLLMInSpan({
                    spanName: 'finder',
                    exec: async () => {
                        throw lastStep;
                    },
                    usageOnError: () => steps,
                })
                .catch(() => undefined);
            expect(usageAttrs()[0]['gen_ai.usage.total_tokens']).toBe(990);
            expect(usageAttrs()[0].finishReason).toBe('stop');
        });

        it('stamps the attributes the caller gives for a failed call, outside the billed usage', async () => {
            const { service, span, usageAttrs } = buildService();
            await service
                .runAiSdkLLMInSpan({
                    spanName: 'heavy-lens',
                    exec: async () => {
                        throw new Error('aborted');
                    },
                    attrsOnError: () => ({
                        abortedInFlight: true,
                        abortedInFlightInputTokensEstimate: 1200,
                    }),
                })
                .catch(() => undefined);
            const stamped = span.setAttributes.mock.calls.map(([a]: any) => a);
            expect(stamped).toContainEqual({
                abortedInFlight: true,
                abortedInFlightInputTokensEstimate: 1200,
            });
            // An estimate is never billed: no usage, no `tu`.
            expect(usageAttrs()).toHaveLength(0);
        });

        it('does not replace a larger usage the error reports', async () => {
            const { service, usageAttrs } = buildService();
            const err = Object.assign(new Error('No object generated'), {
                usage,
            });
            await service
                .runAiSdkLLMInSpan({
                    spanName: 'finder',
                    exec: async () => {
                        throw err;
                    },
                    usageOnError: () => ({ inputTokens: 1, outputTokens: 1 }),
                })
                .catch(() => undefined);
            expect(usageAttrs()[0]['gen_ai.usage.total_tokens']).toBe(3269);
        });
    });
});

describe('ObservabilityService.beforeApplicationShutdown', () => {
    it('waits for every observability instance to finish shutting down', async () => {
        const service = new ObservabilityService({ get: jest.fn() } as any);
        let finish!: () => void;
        const shutdown = jest.fn(
            () => new Promise<void>((resolve) => (finish = resolve)),
        );
        (service as any).instances.set('k', { shutdown });

        let done = false;
        const hook = service.beforeApplicationShutdown().then(() => {
            done = true;
        });
        await Promise.resolve();

        expect(shutdown).toHaveBeenCalledTimes(1);
        expect(done).toBe(false);

        finish();
        await hook;
        expect(done).toBe(true);
    });

    it('logs a failed shutdown with its instance key and still waits for the rest', async () => {
        const service = new ObservabilityService({ get: jest.fn() } as any);
        const error = jest.fn();
        (service as any).logger = { error };
        const ok = jest.fn().mockResolvedValue(undefined);
        (service as any).instances.set('bad', {
            shutdown: jest.fn().mockRejectedValue(new Error('flush failed')),
        });
        (service as any).instances.set('good', { shutdown: ok });

        await expect(service.beforeApplicationShutdown()).resolves.toBeUndefined();

        expect(ok).toHaveBeenCalledTimes(1);
        expect(error).toHaveBeenCalledTimes(1);
        expect(error.mock.calls[0][0].metadata).toEqual({ instance: 'bad' });
        expect(error.mock.calls[0][0].error.message).toBe('flush failed');
    });
});
