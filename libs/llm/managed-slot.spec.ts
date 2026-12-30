/**
 * Unit tests for the env / managed / self-host default-model resolution cascade.
 *
 * This file is the no-BYOK half of the single resolution funnel: when there is
 * no client slot, `resolveManagedSlot` decides which managed model + creds to
 * build, and `resolveEnvProvider` is the single-source prefix/key cascade that
 * both it and `getModelName` read. It was the one funnel primitive without a
 * dedicated spec (see the BYOK resolution audit), so these lock its branches.
 *
 * createOpenAICompatible is mocked so the two documented inline exceptions
 * (self-hosted / fireworks / deepseek) can be asserted by their config without
 * touching the real SDK.
 */
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
    resolveEnvProvider,
    resolveManagedSlot,
    hasManagedModelKey,
    getModelName,
} from './managed-slot';
import { vertexModelFromAdc } from './model-builders';
import { BYOKProvider } from './model-providers';

jest.mock('@ai-sdk/openai-compatible', () => ({
    createOpenAICompatible: jest.fn((cfg: any) => {
        const factory = (model: string) => ({ __compat: cfg, model });
        return factory;
    }),
}));

// Mock the vertex ADC builder so the keyless path can be asserted by its args
// (project/model/location) without touching the real @ai-sdk/google-vertex SDK.
jest.mock('./model-builders', () => ({
    ...jest.requireActual('./model-builders'),
    vertexModelFromAdc: jest.fn(
        (model: string, project: string, location?: string) => ({
            __adc: { model, project, location },
        }),
    ),
}));

// Every env var the cascade reads. Cleared before each test so a stray value
// from the developer's shell can't leak into an assertion, restored after.
const ENV_KEYS = [
    'API_LLM_PROVIDER_MODEL',
    'API_OPEN_AI_API_KEY',
    'API_OPENAI_FORCE_BASE_URL',
    'API_VERTEX_AI_API_KEY',
    'API_VERTEX_AI_LOCATION',
    'API_GOOGLE_AI_API_KEY',
    'GOOGLE_GENERATIVE_AI_API_KEY',
    'API_FIREWORKS_API_KEY',
    'FIREWORKS_API_KEY',
    'API_FIREWORKS_BASE_URL',
    'API_DEEPSEEK_API_KEY',
    'DEEPSEEK_API_KEY',
    'API_MOONSHOT_API_KEY',
    'MOONSHOT_API_KEY',
    // GCE / Cloud Run set GOOGLE_CLOUD_PROJECT by default, so it MUST be cleared
    // per test — otherwise the developer's ambient project leaks the ADC path in.
    'GOOGLE_CLOUD_PROJECT',
    'GCLOUD_PROJECT',
];

let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
    savedEnv = {};
    for (const k of ENV_KEYS) {
        savedEnv[k] = process.env[k];
        delete process.env[k];
    }
    (createOpenAICompatible as jest.Mock).mockClear();
    (vertexModelFromAdc as jest.Mock).mockClear();
});

afterEach(() => {
    for (const k of ENV_KEYS) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
    }
});

describe('resolveEnvProvider — the self-hosted prefix/key cascade', () => {
    it('returns null in cloud (auto) mode', () => {
        // API_LLM_PROVIDER_MODEL unset → defaults to "auto".
        expect(resolveEnvProvider()).toBeNull();
        process.env.API_LLM_PROVIDER_MODEL = 'auto';
        expect(resolveEnvProvider()).toBeNull();
    });

    it('gemini-* + AI Studio key → google_ai_studio', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'gemini-2.5-pro';
        process.env.API_GOOGLE_AI_API_KEY = 'aistudio-key';
        expect(resolveEnvProvider()).toEqual({
            kind: 'gemini_studio',
            name: 'google_ai_studio',
            apiKey: 'aistudio-key',
        });
    });

    it('gemini-* with only a Vertex key → google_vertex (with location)', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'gemini-2.5-flash';
        process.env.API_VERTEX_AI_API_KEY = 'vertex-sa-json';
        process.env.API_VERTEX_AI_LOCATION = 'us-east5';
        expect(resolveEnvProvider()).toEqual({
            kind: 'gemini_vertex',
            name: 'google_vertex',
            apiKey: 'vertex-sa-json',
            vertexLocation: 'us-east5',
        });
    });

    it('AI Studio key wins over Vertex key for gemini-*', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'gemini-2.5-pro';
        process.env.API_GOOGLE_AI_API_KEY = 'studio';
        process.env.API_VERTEX_AI_API_KEY = 'vertex';
        expect(resolveEnvProvider()?.kind).toBe('gemini_studio');
    });

    it('claude-* + native OpenAI-slot key (no proxy) → anthropic native', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'claude-sonnet-4-5';
        process.env.API_OPEN_AI_API_KEY = 'sk-ant';
        expect(resolveEnvProvider()).toEqual({
            kind: 'claude_anthropic',
            name: 'anthropic',
            apiKey: 'sk-ant',
            baseURL: undefined,
        });
    });

    it('native Anthropic key takes precedence over Claude-on-Vertex', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'claude-opus-4-5';
        process.env.API_OPEN_AI_API_KEY = 'sk-ant';
        process.env.API_VERTEX_AI_API_KEY = 'vertex';
        expect(resolveEnvProvider()?.kind).toBe('claude_anthropic');
    });

    it('claude-* with only a Vertex key → claude_vertex', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'claude-3-5-sonnet';
        process.env.API_VERTEX_AI_API_KEY = 'vertex-sa';
        process.env.API_VERTEX_AI_LOCATION = 'us-central1';
        expect(resolveEnvProvider()).toMatchObject({
            kind: 'claude_vertex',
            name: 'google_vertex',
            apiKey: 'vertex-sa',
            vertexLocation: 'us-central1',
        });
    });

    it('any other model + OpenAI-style key → openai_compatible with default baseURL', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'llama-3.3-70b';
        process.env.API_OPEN_AI_API_KEY = 'sk-x';
        expect(resolveEnvProvider()).toEqual({
            kind: 'openai_compat',
            name: 'openai_compatible',
            apiKey: 'sk-x',
            baseURL: 'https://api.openai.com/v1',
        });
    });

    it('a forced proxy baseURL routes a gemini/claude id through openai_compatible', () => {
        // The proxy only speaks OpenAI chat; the prefix auto-detect must NOT
        // send it to Anthropic/Google native.
        process.env.API_LLM_PROVIDER_MODEL = 'claude-sonnet-4-5';
        process.env.API_OPEN_AI_API_KEY = 'proxy-key';
        process.env.API_OPENAI_FORCE_BASE_URL = 'https://openrouter.ai/api/v1';
        expect(resolveEnvProvider()).toEqual({
            kind: 'openai_compat',
            name: 'openai_compatible',
            apiKey: 'proxy-key',
            baseURL: 'https://openrouter.ai/api/v1',
        });
    });

    it('an explicit api.anthropic.com baseURL stays Anthropic native', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'claude-sonnet-4-5';
        process.env.API_OPEN_AI_API_KEY = 'sk-ant';
        process.env.API_OPENAI_FORCE_BASE_URL = 'https://api.anthropic.com';
        expect(resolveEnvProvider()).toMatchObject({
            kind: 'claude_anthropic',
            baseURL: 'https://api.anthropic.com',
        });
    });

    // gpt-6-sol on chat completions refuses an agent loop's tools together with
    // reasoning_effort; on OpenAI's own endpoint it goes to the native SDK.
    it('an OpenAI reasoning model on OpenAI itself → openai native, with or without the base URL', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'gpt-6-sol';
        process.env.API_OPEN_AI_API_KEY = 'sk-x';
        expect(resolveEnvProvider()).toEqual({ kind: 'openai_native', name: 'openai', apiKey: 'sk-x' });
        process.env.API_OPENAI_FORCE_BASE_URL = 'https://api.openai.com/v1';
        expect(resolveEnvProvider()).toEqual({ kind: 'openai_native', name: 'openai', apiKey: 'sk-x' });
    });

    it('an OpenAI reasoning model behind a proxy, or a non-reasoning one, stays openai_compatible', () => {
        process.env.API_OPEN_AI_API_KEY = 'sk-x';
        process.env.API_LLM_PROVIDER_MODEL = 'gpt-6-sol';
        process.env.API_OPENAI_FORCE_BASE_URL = 'https://litellm.example.com/v1';
        expect(resolveEnvProvider()).toMatchObject({ kind: 'openai_compat', baseURL: 'https://litellm.example.com/v1' });
        delete process.env.API_OPENAI_FORCE_BASE_URL;
        process.env.API_LLM_PROVIDER_MODEL = 'gpt-4o';
        expect(resolveEnvProvider()).toMatchObject({ kind: 'openai_compat', baseURL: 'https://api.openai.com/v1' });
    });

    it('self-hosted mode with no usable key → null (falls through to cloud default)', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'gemini-2.5-pro';
        expect(resolveEnvProvider()).toBeNull();
    });
});

describe('resolveManagedSlot — env → managed slot / inline exception', () => {
    it('env gemini_studio → GOOGLE_GEMINI slot carrying the env model + plaintext key', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'gemini-2.5-pro';
        process.env.API_GOOGLE_AI_API_KEY = 'studio-key';
        const r = resolveManagedSlot('unused-default', {});
        expect(r).toEqual({
            kind: 'slot',
            slot: {
                provider: BYOKProvider.GOOGLE_GEMINI,
                apiKey: 'studio-key',
                model: 'gemini-2.5-pro',
            },
        });
    });

    it('env vertex (gemini or claude) → the single GOOGLE_VERTEX slot with location', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'gemini-2.5-flash';
        process.env.API_VERTEX_AI_API_KEY = 'sa-json';
        process.env.API_VERTEX_AI_LOCATION = 'us-east5';
        const r = resolveManagedSlot('x', {});
        expect(r).toMatchObject({
            kind: 'slot',
            slot: {
                provider: BYOKProvider.GOOGLE_VERTEX,
                model: 'gemini-2.5-flash',
                vertexLocation: 'us-east5',
            },
        });
    });

    it('env claude_anthropic → ANTHROPIC slot (baseURL threaded)', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'claude-sonnet-4-5';
        process.env.API_OPEN_AI_API_KEY = 'sk-ant';
        const r = resolveManagedSlot('x', {});
        expect(r).toMatchObject({
            kind: 'slot',
            slot: {
                provider: BYOKProvider.ANTHROPIC,
                apiKey: 'sk-ant',
                model: 'claude-sonnet-4-5',
            },
        });
    });

    it('env openai_compat → INLINE exception built from the env baseURL/key', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'llama-3.3-70b';
        process.env.API_OPEN_AI_API_KEY = 'sk-x';
        const r = resolveManagedSlot('x', { structuredOutputs: true });
        expect(r.kind).toBe('inline');
        expect(createOpenAICompatible).toHaveBeenCalledWith(
            expect.objectContaining({
                name: 'self-hosted',
                apiKey: 'sk-x',
                baseURL: 'https://api.openai.com/v1',
                supportsStructuredOutputs: true,
            }),
        );
    });

    it('env openai_native → OPENAI slot with the plaintext env key and no base URL (native SDK, /v1/responses)', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'gpt-6-sol';
        process.env.API_OPEN_AI_API_KEY = 'sk-x';
        process.env.API_OPENAI_FORCE_BASE_URL = 'https://api.openai.com/v1';
        const r = resolveManagedSlot('x', { structuredOutputs: true });
        expect(r).toEqual({ kind: 'slot', slot: { provider: BYOKProvider.OPENAI, apiKey: 'sk-x', model: 'gpt-6-sol' } });
        expect(createOpenAICompatible).not.toHaveBeenCalled();
        expect(getModelName()).toBe('openai:gpt-6-sol');
    });

    it('env openai_compat pointed at OpenCode Go (opencode.ai/zen) → INLINE exception carries an x-opencode-session header (issue #1880)', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'deepseek-v4-flash';
        process.env.API_OPEN_AI_API_KEY = 'sk-x';
        process.env.API_OPENAI_FORCE_BASE_URL = 'https://opencode.ai/zen/go/v1';

        resolveManagedSlot('x', {});

        const call = (createOpenAICompatible as jest.Mock).mock.calls.at(-1)![0];
        expect(call.headers['x-opencode-session']).toMatch(/^[0-9a-f]{32}$/);
    });

    it('env openai_compat pointed anywhere else (default api.openai.com) never carries an x-opencode-session header', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'llama-3.3-70b';
        process.env.API_OPEN_AI_API_KEY = 'sk-x';

        resolveManagedSlot('x', {});

        const call = (createOpenAICompatible as jest.Mock).mock.calls.at(-1)![0];
        expect(call).not.toHaveProperty('headers');
    });

    it('env openai_compat forwards API_LLM_CUSTOM_HEADERS with {{session_id}} expanded and user winning over x-opencode-session', () => {
        process.env.API_CRYPTO_KEY = 'b'.repeat(64);
        process.env.API_LLM_PROVIDER_MODEL = 'deepseek-v4-flash';
        process.env.API_OPEN_AI_API_KEY = 'sk-x';
        process.env.API_OPENAI_FORCE_BASE_URL = 'https://opencode.ai/zen/go/v1';
        process.env.API_LLM_CUSTOM_HEADERS = JSON.stringify({
            'CommandCode-Session-Id': '{{session_id}}',
            'X-OpenCode-Session': 'user-win',
        });

        try {
            const { deriveSlotSessionId } = require('./opencode-go');
            const expectedSessionId = deriveSlotSessionId({
                model: 'deepseek-v4-flash',
                baseURL: 'https://opencode.ai/zen/go/v1',
            });
            resolveManagedSlot('x', {});
            const call = (createOpenAICompatible as jest.Mock).mock.calls.at(-1)![0];
            expect(call.headers['CommandCode-Session-Id']).toBe(
                expectedSessionId,
            );
            expect(call.headers['X-OpenCode-Session']).toBe('user-win');
            expect(call.headers['x-opencode-session']).toBeUndefined();
        } finally {
            delete process.env.API_LLM_CUSTOM_HEADERS;
        }
    });

    it('malformed API_LLM_CUSTOM_HEADERS fails closed with CONFIG_INVALID', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'llama-3.3-70b';
        process.env.API_OPEN_AI_API_KEY = 'sk-x';
        process.env.API_LLM_CUSTOM_HEADERS = '{bad-json';

        try {
            expect(resolveEnvProvider()).toMatchObject({ kind: 'invalid' });
            expect(() => resolveManagedSlot('x', {})).toThrow(
                /API_LLM_CUSTOM_HEADERS/,
            );
        } finally {
            delete process.env.API_LLM_CUSTOM_HEADERS;
        }
    });

    it('cloud + fireworks default model → INLINE fireworks (the managed default)', () => {
        process.env.API_FIREWORKS_API_KEY = 'fw-key';
        const r = resolveManagedSlot(
            'accounts/fireworks/models/deepseek-v4-flash-0731',
            {},
        );
        expect(r.kind).toBe('inline');
        expect(createOpenAICompatible).toHaveBeenCalledWith(
            expect.objectContaining({
                name: 'fireworks',
                apiKey: 'fw-key',
                baseURL: 'https://api.fireworks.ai/inference/v1',
                supportsStructuredOutputs: true,
            }),
        );
    });

    it('deepseek-* default → INLINE deepseek (legacy fallback)', () => {
        process.env.API_DEEPSEEK_API_KEY = 'ds-key';
        const r = resolveManagedSlot('deepseek-chat', {});
        expect(r.kind).toBe('inline');
        expect(createOpenAICompatible).toHaveBeenCalledWith(
            expect.objectContaining({ name: 'deepseek', apiKey: 'ds-key' }),
        );
    });

    it('kimi-* default → MOONSHOT slot (routed through the registry, not inline)', () => {
        process.env.API_MOONSHOT_API_KEY = 'moon-key';
        const r = resolveManagedSlot('kimi-k2', {});
        expect(r).toEqual({
            kind: 'slot',
            slot: {
                provider: BYOKProvider.MOONSHOT,
                apiKey: 'moon-key',
                model: 'kimi-k2',
            },
        });
    });

    it('any other cloud default → GOOGLE_GEMINI slot', () => {
        process.env.API_GOOGLE_AI_API_KEY = 'g-key';
        const r = resolveManagedSlot('gemini-3-pro-preview', {});
        expect(r).toEqual({
            kind: 'slot',
            slot: {
                provider: BYOKProvider.GOOGLE_GEMINI,
                apiKey: 'g-key',
                model: 'gemini-3-pro-preview',
            },
        });
    });

    it('managed slots carry a PLAINTEXT env key — never an empty string when the key is set', () => {
        process.env.API_GOOGLE_AI_API_KEY = 'plain-key';
        const r = resolveManagedSlot('gemini-3-pro-preview', {});
        expect(r).toMatchObject({ slot: { apiKey: 'plain-key' } });
    });
});

describe('hasManagedModelKey — fail-soft skip-vs-run guard', () => {
    it('cloud: true only when a Fireworks key is present (the managed default)', () => {
        expect(hasManagedModelKey()).toBe(false);
        process.env.API_FIREWORKS_API_KEY = 'fw';
        expect(hasManagedModelKey()).toBe(true);
    });

    it('cloud: a stale DeepSeek key does NOT count (matches what Fireworks branch builds)', () => {
        process.env.API_DEEPSEEK_API_KEY = 'ds';
        expect(hasManagedModelKey()).toBe(false);
    });

    it('self-hosted: true when any relevant provider key is present', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'gemini-2.5-pro';
        expect(hasManagedModelKey()).toBe(false);
        process.env.API_GOOGLE_AI_API_KEY = 'g';
        expect(hasManagedModelKey()).toBe(true);
    });

    it('self-hosted Gemini + ambient project (ADC), no keys → true', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'gemini-2.5-pro';
        process.env.GOOGLE_CLOUD_PROJECT = 'adc-proj';
        expect(hasManagedModelKey()).toBe(true);
    });

    it('self-hosted NON-Google model + ambient project, no keys → false', () => {
        // GCE / Cloud Run set GOOGLE_CLOUD_PROJECT for every deployment; it must
        // NOT count as a backing key for a model that does not resolve via ADC —
        // otherwise a keyless self-hosted OpenAI-compatible deployment would run
        // secondary passes against an unresolvable managed model.
        process.env.API_LLM_PROVIDER_MODEL = 'some-openai-model';
        process.env.GOOGLE_CLOUD_PROJECT = 'ambient-proj';
        expect(hasManagedModelKey()).toBe(false);
    });
});

// Keyless Vertex (Application Default Credentials) — ported from main's
// byok-to-vercel ADC tests into the refactored env cascade. The feature: a
// self-hosted deployment with an ambient GOOGLE_CLOUD_PROJECT (GKE Workload
// Identity / Cloud Run) runs Vertex with NO API key.
describe('resolveEnvProvider — keyless Vertex (ADC)', () => {
    it('gemini-* + ambient project, no keys → vertex_adc (isClaude false)', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'gemini-2.5-pro';
        process.env.GOOGLE_CLOUD_PROJECT = 'adc-proj';
        expect(resolveEnvProvider()).toEqual({
            kind: 'vertex_adc',
            name: 'google_vertex',
            project: 'adc-proj',
            vertexLocation: undefined,
            isClaude: false,
        });
    });

    it('accepts GCLOUD_PROJECT as an alias', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'gemini-2.5-pro';
        process.env.GCLOUD_PROJECT = 'alias-proj';
        expect(resolveEnvProvider()).toMatchObject({
            kind: 'vertex_adc',
            project: 'alias-proj',
        });
    });

    it('claude-* + ambient project, no keys → vertex_adc (isClaude true)', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'claude-sonnet-4-5';
        process.env.GOOGLE_CLOUD_PROJECT = 'env-proj';
        expect(resolveEnvProvider()).toMatchObject({
            kind: 'vertex_adc',
            project: 'env-proj',
            isClaude: true,
        });
    });

    it('an explicit Vertex SA key WINS over ADC (gemini)', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'gemini-2.5-pro';
        process.env.GOOGLE_CLOUD_PROJECT = 'adc-proj';
        process.env.API_VERTEX_AI_API_KEY = 'sa-json';
        expect(resolveEnvProvider()).toMatchObject({ kind: 'gemini_vertex' });
    });

    it('an explicit API_OPEN_AI_API_KEY WINS over ambient ADC (gemini)', () => {
        // GOOGLE_CLOUD_PROJECT is set by default on GCE/Cloud Run, so it must
        // not hijack a deployment that only opted into an OpenAI key.
        process.env.API_LLM_PROVIDER_MODEL = 'gemini-2.5-pro';
        process.env.GOOGLE_CLOUD_PROJECT = 'ambient-proj';
        process.env.API_OPEN_AI_API_KEY = 'sk-openai';
        expect(resolveEnvProvider()).toMatchObject({ kind: 'openai_compat' });
    });

    it('no project → no ADC (falls through)', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'gemini-2.5-pro';
        expect(resolveEnvProvider()).toBeNull();
    });
});

describe('resolveManagedSlot / getModelName / hasManagedModelKey — keyless Vertex (ADC)', () => {
    it('builds the keyless Vertex model inline, passing project + location', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'gemini-2.5-pro';
        process.env.GOOGLE_CLOUD_PROJECT = 'env-proj';
        process.env.API_VERTEX_AI_LOCATION = 'us-east5';
        const res = resolveManagedSlot('gemini-2.5-pro', {} as any);
        expect(res).toEqual({
            kind: 'inline',
            model: { __adc: { model: 'gemini-2.5-pro', project: 'env-proj', location: 'us-east5' } },
        });
        expect(vertexModelFromAdc).toHaveBeenCalledWith(
            'gemini-2.5-pro',
            'env-proj',
            'us-east5',
        );
    });

    it('a failed ADC build falls through to the managed/cloud default', () => {
        (vertexModelFromAdc as jest.Mock).mockReturnValueOnce(null);
        process.env.API_LLM_PROVIDER_MODEL = 'gemini-2.5-pro';
        process.env.GOOGLE_CLOUD_PROJECT = 'env-proj';
        const res = resolveManagedSlot('gemini-2.5-pro', {} as any);
        // Not the inline ADC model — degraded to the cloud google_gemini slot.
        expect(res).toMatchObject({
            kind: 'slot',
            slot: { provider: BYOKProvider.GOOGLE_GEMINI },
        });
    });

    it('getModelName reports google_vertex for a model on ADC', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'gemini-2.5-pro';
        process.env.GOOGLE_CLOUD_PROJECT = 'env-proj';
        expect(getModelName(undefined)).toBe('google_vertex:gemini-2.5-pro');
    });

    it('hasManagedModelKey counts the ambient project (secondary passes run)', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'gemini-2.5-pro';
        expect(hasManagedModelKey()).toBe(false);
        process.env.GOOGLE_CLOUD_PROJECT = 'env-proj';
        expect(hasManagedModelKey()).toBe(true);
    });
});
