import { BYOKProvider } from '@libs/llm/model-providers';
import { conversationCacheControl, systemCacheControl } from './system-cache';

// Uses the REAL registry (provider modules self-register via the barrel import
// inside system-cache.ts) so the test exercises the actual per-provider wiring —
// the point of the refactor is that behavior is registry-driven, not a regex.
const EPHEMERAL = { anthropic: { cacheControl: { type: 'ephemeral' } } };

describe('systemCacheControl — registry-driven, protocol-aware', () => {
    it('emits the anthropic ephemeral hint for the anthropic provider', () => {
        expect(
            systemCacheControl({ provider: 'anthropic', model: 'claude-sonnet-4' }),
        ).toEqual(EPHEMERAL);
    });

    it('emits it for anthropic_compatible (alias → same module, same protocol)', () => {
        expect(
            systemCacheControl({
                provider: 'anthropic_compatible',
                model: 'kimi-k2-code',
            }),
        ).toEqual(EPHEMERAL);
    });

    it('does NOT emit for a Claude served via OpenRouter (the cross-provider bug the regex had)', () => {
        // openrouter speaks the openai protocol → no anthropic inline hint, even
        // though the model name contains "claude". The old regex got this wrong.
        expect(
            systemCacheControl({
                provider: 'open_router',
                model: 'anthropic/claude-3.5-sonnet',
            }),
        ).toBeUndefined();
    });

    it('does NOT emit for providers that cache implicitly (openai)', () => {
        expect(
            systemCacheControl({ provider: 'openai', model: 'gpt-4o' }),
        ).toBeUndefined();
    });

    it('falls back to name detection when no provider (managed/env default)', () => {
        expect(systemCacheControl({ model: 'claude-sonnet-4' })).toEqual(
            EPHEMERAL,
        );
        expect(systemCacheControl({ model: 'gpt-4o' })).toBeUndefined();
    });

    it('accepts a built model object (`.modelId`) for the fallback path', () => {
        expect(
            systemCacheControl({ model: { modelId: 'claude-3-opus' } }),
        ).toEqual(EPHEMERAL);
    });

    it('is undefined for an unknown provider with a non-Claude model', () => {
        expect(
            systemCacheControl({ provider: 'totally-unknown', model: 'foo' }),
        ).toBeUndefined();
    });

    // Only the Anthropic-family deployments get a marker — the Gemini/Nova/Llama
    // models on those same providers cache implicitly. Bedrock's adapter reads
    // `bedrock.cachePoint`, not the anthropic marker.
    it('emits a Bedrock cachePoint for Claude-on-Bedrock, not for a non-Claude Bedrock model', () => {
        expect(
            systemCacheControl({
                provider: 'amazon_bedrock',
                model: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
            }),
        ).toEqual({ bedrock: { cachePoint: { type: 'default' } } });
        expect(
            systemCacheControl({
                provider: 'amazon_bedrock',
                model: 'amazon.nova-pro-v1:0',
            }),
        ).toBeUndefined();
    });

    it('emits the hint for Claude-on-Vertex, not for Gemini-on-Vertex', () => {
        expect(
            systemCacheControl({
                provider: 'google_vertex',
                model: 'claude-3-5-sonnet-v2@20241022',
            }),
        ).toEqual(EPHEMERAL);
        expect(
            systemCacheControl({
                provider: 'google_vertex',
                model: 'gemini-2.5-pro',
            }),
        ).toBeUndefined();
    });
});

describe("conversationCacheControl — automatic caching on Anthropic's own API only", () => {
    it.each([undefined, 'https://api.anthropic.com/v1'])(
        'returns the request options for the anthropic provider at %s',
        (baseURL) => {
            expect(
                conversationCacheControl({
                    provider: BYOKProvider.ANTHROPIC,
                    model: 'claude-opus-5-6',
                    baseURL,
                }),
            ).toEqual(EPHEMERAL);
        },
    );

    it.each([
        ['anthropic', 'claude-opus-5-6', 'https://llm.example.test/v1'],
        [
            'anthropic',
            'claude-opus-5-6',
            'https://api.anthropic.com.example.test',
        ],
        ['anthropic', 'claude-opus-5-6', 'not a url'],
        [
            'anthropic_compatible',
            'claude-opus-5-6',
            'https://api.anthropic.com',
        ],
        ['amazon_bedrock', 'us.anthropic.claude-opus-5-6', undefined],
        ['google_vertex', 'claude-opus-5-6', undefined],
        ['google_gemini', 'gemini-2.5-pro', undefined],
        ['open_router', 'anthropic/claude-opus-5.6', undefined],
        ['openai', 'gpt-5.6', undefined],
        ['moonshot', 'kimi-k2', undefined],
        ['totally-unknown', 'claude-opus-5-6', undefined],
    ])('returns nothing for %s / %s at %s', (provider, model, baseURL) => {
        expect(
            conversationCacheControl({ provider, model, baseURL } as Parameters<
                typeof conversationCacheControl
            >[0]),
        ).toBeUndefined();
    });

    it('returns nothing when ANTHROPIC_BASE_URL sends the SDK to a proxy', () => {
        const before = process.env.ANTHROPIC_BASE_URL;
        process.env.ANTHROPIC_BASE_URL = 'https://llm.example.test/v1';
        try {
            expect(
                conversationCacheControl({
                    provider: BYOKProvider.ANTHROPIC,
                    model: 'claude-opus-5-6',
                }),
            ).toBeUndefined();
        } finally {
            if (before === undefined) delete process.env.ANTHROPIC_BASE_URL;
            else process.env.ANTHROPIC_BASE_URL = before;
        }
    });

    it('returns nothing without a slot (managed/env default)', () => {
        expect(conversationCacheControl(undefined)).toBeUndefined();
    });
});
