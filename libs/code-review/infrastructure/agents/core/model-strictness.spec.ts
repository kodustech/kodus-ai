import { InMemoryToolRegistry } from '@libs/agent-harness/infrastructure/tools/in-memory-tool-registry';
import { buildFinderAgentSpec } from './finder.agent';
import {
    requiresAppendOnlyHistoryForRun,
    supportsStrictTools,
    supportsStrictToolsForRun,
} from './model-strictness';
import { buildVerifierAgentSpec } from './verifier.agent';

describe('supportsStrictTools', () => {
    it('enables strict only for Gemini', () => {
        expect(supportsStrictTools('gemini-3.7-flash')).toBe(true);
        expect(supportsStrictTools('gemini_2_flash')).toBe(true);
        expect(supportsStrictTools('gpt-5.6-luna')).toBe(false);
        expect(supportsStrictTools('claude-opus-4-8')).toBe(false);
        expect(supportsStrictTools(undefined)).toBe(false);
    });
});

describe('supportsStrictToolsForRun — accounts for the failover target', () => {
    it('keeps strict when primary is Gemini and there is no fallback', () => {
        expect(supportsStrictToolsForRun('gemini-3.7-flash')).toBe(true);
    });

    it('keeps strict when both primary and fallback are Gemini', () => {
        expect(
            supportsStrictToolsForRun('gemini-3.7-flash', 'gemini-2-flash'),
        ).toBe(true);
    });

    it('DISABLES strict when the fallback is non-strict (Gemini → OpenAI) — the bug', () => {
        // A strict tool built for Gemini would be rejected by the OpenAI fallback
        // ("Invalid schema for function ...", every property must be required).
        expect(
            supportsStrictToolsForRun('gemini-3.7-flash', 'gpt-5.6-luna'),
        ).toBe(false);
    });

    it('stays disabled when the primary itself is non-strict', () => {
        expect(
            supportsStrictToolsForRun('gpt-5.6-luna', 'gemini-3.7-flash'),
        ).toBe(false);
        expect(supportsStrictToolsForRun('claude-opus-4-8')).toBe(false);
    });
});

describe('requiresAppendOnlyHistoryForRun — the run with no slot uses the env model', () => {
    const ENV_KEYS = [
        'API_LLM_PROVIDER',
        'API_LLM_PROVIDER_MODEL',
        'API_LLM_API_KEY',
        'API_LLM_BASE_URL',
        'API_LLM_REASONING_EFFORT',
        'API_OPEN_AI_API_KEY',
        'API_OPENAI_FORCE_BASE_URL',
        'API_ANTHROPIC_API_KEY',
    ] as const;
    const snapshot: Record<string, string | undefined> = {};

    beforeEach(() => {
        for (const k of ENV_KEYS) {
            snapshot[k] = process.env[k];
            delete process.env[k];
        }
    });
    afterEach(() => {
        for (const k of ENV_KEYS) {
            if (snapshot[k] === undefined) delete process.env[k];
            else process.env[k] = snapshot[k];
        }
    });

    const selfHostedOpus55 = () => {
        process.env.API_LLM_PROVIDER = 'anthropic';
        process.env.API_LLM_PROVIDER_MODEL = 'claude-opus-5-5';
        process.env.API_LLM_API_KEY = 'sk-ant-test';
        process.env.API_LLM_REASONING_EFFORT = 'medium';
    };

    it('reads the self-hosted env model when the run has no slot', () => {
        selfHostedOpus55();
        expect(requiresAppendOnlyHistoryForRun('resolved')).toBe(true);
        expect(requiresAppendOnlyHistoryForRun(undefined)).toBe(true);
    });

    it('reads the inferred env model (no API_LLM_PROVIDER) too', () => {
        process.env.API_LLM_PROVIDER_MODEL = 'claude-opus-5-5';
        process.env.API_OPEN_AI_API_KEY = 'sk-ant-test';
        process.env.API_OPENAI_FORCE_BASE_URL = '';
        expect(requiresAppendOnlyHistoryForRun('resolved')).toBe(true);
    });

    it('stays off on cloud (no env model) and on an env model without the check', () => {
        expect(requiresAppendOnlyHistoryForRun('resolved')).toBe(false);
        process.env.API_LLM_PROVIDER = 'anthropic';
        process.env.API_LLM_PROVIDER_MODEL = 'claude-opus-5';
        process.env.API_LLM_API_KEY = 'sk-ant-test';
        expect(requiresAppendOnlyHistoryForRun('resolved')).toBe(false);
    });

    it('a BYOK slot model wins over the env model', () => {
        selfHostedOpus55();
        expect(requiresAppendOnlyHistoryForRun('deepseek-v4-flash')).toBe(
            false,
        );
        expect(
            requiresAppendOnlyHistoryForRun(
                'deepseek-v4-flash',
                'claude-opus-5-5',
            ),
        ).toBe(true);
    });

    it('finder and verifier specs keep their tools on the env Claude model', () => {
        selfHostedOpus55();
        const finder = buildFinderAgentSpec({
            systemPrompt: 'find bugs',
            modelId: 'resolved',
            tools: new InMemoryToolRegistry([]),
            maxSteps: 3,
        });
        const verifier = buildVerifierAgentSpec({
            modelId: 'resolved',
            tools: new InMemoryToolRegistry([]),
        } as Parameters<typeof buildVerifierAgentSpec>[0]);
        expect(finder.appendOnlyHistory).toBe(true);
        expect(verifier.appendOnlyHistory).toBe(true);
    });
});
