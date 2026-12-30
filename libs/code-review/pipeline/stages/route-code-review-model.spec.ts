import { routeCodeReviewModel, routeReviewModelForMode } from './route-code-review-model';

const config = (over: Record<string, unknown> = {}) => ({
    version: 2,
    credentials: [{ id: 'c1', provider: 'openai', apiKey: 'enc-key', settings: {} }],
    models: [
        { id: 'm1', credentialId: 'c1', model: 'gpt-x', reasoningEffort: 'low' },
        { id: 'm2', credentialId: 'c1', model: 'gpt-y' },
    ],
    routing: { defaultModelId: 'm1' },
    ...over,
});

describe('routeCodeReviewModel', () => {
    it('routes nothing without a stored config: the env/managed default runs', () => {
        expect(routeCodeReviewModel(null, {})).toEqual({ resolvedModelSlot: undefined, blocked: false });
        expect(routeCodeReviewModel(undefined, {})).toEqual({ resolvedModelSlot: undefined, blocked: false });
    });

    it("routes the codeReview task to the config's default model, ciphertext kept", () => {
        const r = routeCodeReviewModel(config(), {});
        expect(r.blocked).toBe(false);
        expect(r.resolvedModelSlot).toMatchObject({ model: 'gpt-x', apiKey: 'enc-key', reasoningEffort: 'low' });
    });

    it('lets the model id override win over the NAME', () => {
        expect(routeCodeReviewModel(config(), { byokModelId: 'm2', byokModel: 'gpt-x' }).resolvedModelSlot?.model).toBe('gpt-y');
    });

    it('reports a stored config that routes the task nowhere', () => {
        const r = routeCodeReviewModel(config({ models: [], routing: {} }), {});
        expect(r.resolvedModelSlot).toBeUndefined();
        expect(r.blocked).toBe(true);
    });

    it('routes a heavy review to the Heavy model and a balanced one to the Balanced model', () => {
        const routed = config({
            models: [
                { id: 'm1', credentialId: 'c1', model: 'gpt-x' },
                { id: 'm2', credentialId: 'c1', model: 'gpt-y' },
                { id: 'm3', credentialId: 'c1', model: 'gpt-z' },
            ],
            routing: {
                defaultModelId: 'm1',
                taskOverrides: { codeReview: 'm2', codeReviewHeavy: 'm3' },
            },
        });
        expect(routeCodeReviewModel(routed, {}).resolvedModelSlot?.model).toBe('gpt-y');
        expect(routeCodeReviewModel(routed, {}, true).resolvedModelSlot?.model).toBe('gpt-z');
    });

    it('runs a heavy review with no Heavy model on the org default, not the Balanced one', () => {
        const routed = config({ routing: { defaultModelId: 'm1', taskOverrides: { codeReview: 'm2' } } });
        expect(routeCodeReviewModel(routed, {}, true).resolvedModelSlot?.model).toBe('gpt-x');
    });

    it("lets the repository's model run both modes", () => {
        const routed = config({ routing: { defaultModelId: 'm1', taskOverrides: { codeReviewHeavy: 'm1' } } });
        expect(routeCodeReviewModel(routed, { byokModelId: 'm2' }, true).resolvedModelSlot?.model).toBe('gpt-y');
        expect(routeCodeReviewModel(routed, { byokModelId: 'm2' }).resolvedModelSlot?.model).toBe('gpt-y');
    });
});

describe('routeReviewModelForMode', () => {
    const routed = config({
        models: [
            { id: 'm1', credentialId: 'c1', model: 'gpt-x' },
            { id: 'm2', credentialId: 'c1', model: 'gpt-y' },
            { id: 'm3', credentialId: 'c1', model: 'gpt-z' },
        ],
        routing: { defaultModelId: 'm1', taskOverrides: { codeReviewHeavy: 'm3' } },
    });

    it("runs Balanced and Heavy on the repository's model", () => {
        expect(routeReviewModelForMode(routed, { byokModelId: 'm2' }, {}).resolvedModelSlot?.model).toBe('gpt-y');
        expect(routeReviewModelForMode(routed, { byokModelId: 'm2' }, { heavy: true }).resolvedModelSlot?.model).toBe('gpt-y');
        expect(routeReviewModelForMode(routed, {}, { heavy: true }).resolvedModelSlot?.model).toBe('gpt-z');
    });

    it("runs Ultra's single-model steps on the org's codeReview model, whatever the repository picked", () => {
        expect(routeReviewModelForMode(routed, { byokModelId: 'm2' }, { ultra: true }).resolvedModelSlot?.model).toBe('gpt-x');
        expect(routeReviewModelForMode(routed, { byokModelId: 'm2' }, { ultra: true, heavy: true }).resolvedModelSlot?.model).toBe('gpt-x');
    });
});
