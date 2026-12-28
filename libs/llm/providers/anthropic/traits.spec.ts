import {
    requiresAppendOnlyHistory,
    normalizeAnthropicModelName,
    resolveAnthropicModelTraits,
    supportsSamplingParams,
    type AnthropicGeneration,
} from './traits';

describe('normalizeAnthropicModelName', () => {
    it.each([
        ['anthropic:claude-opus-5', 'claude-opus-5'],
        ['anthropic.claude-opus-5', 'claude-opus-5'],
        ['claude-opus-4-5@20251101', 'claude-opus-4-5'],
        ['claude-sonnet-4-5-20250929', 'claude-sonnet-4-5'],
        ['  Claude-Opus-5  ', 'claude-opus-5'],
        [undefined, ''],
        // Bedrock decorations, verbatim from production slots. Each one used to
        // fall through to `unknown`, which withholds temperature and omits the
        // thinking config — silently, on the models that need both.
        ['global.anthropic.claude-opus-4-7', 'claude-opus-4-7'],
        ['eu.anthropic.claude-opus-4-8', 'claude-opus-4-8'],
        ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'claude-sonnet-4-5'],
    ])('%s → %s', (input, expected) => {
        expect(normalizeAnthropicModelName(input)).toBe(expected);
    });

    it('a Bedrock-hosted Claude resolves to the SAME generation as the bare id', () => {
        // The host does not change the model. Anything else means the same
        // Claude answers one way on Anthropic and another way on Bedrock — the
        // divergence this whole layer exists to prevent.
        const pairs: Array<[string, string]> = [
            ['global.anthropic.claude-opus-4-7', 'claude-opus-4-7'],
            ['eu.anthropic.claude-opus-4-8', 'claude-opus-4-8'],
            ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'claude-sonnet-4-5'],
            ['anthropic.claude-sonnet-4-6', 'claude-sonnet-4-6'],
        ];
        for (const [hosted, bare] of pairs) {
            expect({
                id: hosted,
                traits: resolveAnthropicModelTraits(hosted),
            }).toEqual({ id: hosted, traits: resolveAnthropicModelTraits(bare) });
        }
    });
});

describe('resolveAnthropicModelTraits', () => {
    const cases: Array<[string, AnthropicGeneration]> = [
        // Legacy — budget_tokens is required, adaptive is rejected. The line is
        // 3.7, where extended thinking arrives: everything before it has no
        // thinking parameter at all, which is a different fact from "thinks with
        // a budget". This row used to say `legacy` for 3.5, agreeing with a
        // regex that answered both questions with one match — while
        // `anthropicReasoningConfig`, four functions away in the same file, drew
        // the line correctly and reported 3.5 as non-reasoning. The capability
        // table said no and the emitter sent thinking anyway.
        ['claude-3-7-sonnet-20250219', 'legacy'],
        ['claude-3-5-sonnet-20241022', 'pre-thinking'],
        ['claude-3-opus-20240229', 'pre-thinking'],
        ['claude-2.1', 'pre-thinking'],
        ['claude-opus-4-20250514', 'legacy'],
        ['claude-opus-4-1-20250805', 'legacy'],
        ['claude-opus-4-5', 'legacy'],
        ['claude-sonnet-4-5-20250929', 'legacy'],
        ['claude-haiku-4-5', 'legacy'],

        // 4.6 — adaptive, but still accepts sampling params.
        ['claude-opus-4-6', 'adaptive-4-6'],
        ['claude-sonnet-4-6', 'adaptive-4-6'],

        // 4.7+ and the 5 line — adaptive only, no sampling params.
        ['claude-opus-4-7', 'modern'],
        ['claude-opus-4-8', 'modern'],
        ['claude-opus-5', 'modern'],
        ['claude-sonnet-5', 'modern'],

        // Thinking cannot be switched off on these.
        ['claude-fable-5', 'always-thinking'],
        ['claude-mythos-5', 'always-thinking'],
        ['claude-mythos-preview', 'always-thinking'],

        // Not a Claude model id at all.
        ['kodus-generalist-review-agent', 'unknown'],
        ['gpt-5.2', 'unknown'],
        ['', 'unknown'],
    ];

    it.each(cases)('%s → %s', (model, generation) => {
        expect(resolveAnthropicModelTraits(model).generation).toBe(generation);
    });

    it('resolves a Claude newer than this file to adaptive + effort, never `disabled`', () => {
        // #1996: `claude-opus-5-5` fell through the `$`-anchored 5.x pattern to
        // `unknown`, so the effort on the slot never reached the request. Any
        // id not on the closed list of older generations is newer, so it takes
        // the adaptive shape — but whether it accepts `disabled` is not
        // something the id says (Opus 5 does, Opus 5.5 does not).
        for (const model of [
            'claude-opus-5-5',
            'claude-opus-6',
            'claude-opus-6-1',
            'claude-sonnet-7',
            'claude-haiku-5',
            'claude-opus-4-12',
            'claude-newname-7',
            // The same ids as the hosts spell them.
            'global.anthropic.claude-opus-5-5-v1:0',
            'anthropic.claude-opus-5-5',
            'claude-opus-5-5@20260901',
        ]) {
            expect({ model, traits: resolveAnthropicModelTraits(model) }).toEqual({
                model,
                traits: {
                    generation: 'adaptive-unrecognized',
                    thinkingShape: 'adaptive',
                    canDisableThinking: false,
                    supportsSamplingParams: false,
                },
            });
        }
    });

    it('keeps a suffixed alias of an older generation in that generation', () => {
        // The old patterns used to end in `$`, so a suffix sent the id to
        // `unknown` (no thinking config). With newer-by-default, the same miss
        // would send the adaptive shape to a model that 400s on it.
        const cases: Array<[string, AnthropicGeneration]> = [
            ['claude-opus-4-1-latest', 'legacy'],
            ['claude-sonnet-4-0', 'legacy'],
            ['claude-3-7-sonnet-latest', 'legacy'],
            ['claude-3-5-haiku-latest', 'pre-thinking'],
            ['claude-sonnet-4-6-latest', 'adaptive-4-6'],
            ['claude-instant-1.2', 'pre-thinking'],
            ['anthropic.claude-instant-v1', 'pre-thinking'],
            ['claude-v2', 'pre-thinking'],
            ['claude-1', 'pre-thinking'],
            ['claude-1.2', 'pre-thinking'],
            ['claude-v1', 'pre-thinking'],
            ['anthropic.claude-v1', 'pre-thinking'],
        ];
        for (const [model, generation] of cases) {
            expect({ model, generation: resolveAnthropicModelTraits(model).generation })
                .toEqual({ model, generation });
        }
    });

    it('maps generation to the wire shape', () => {
        expect(resolveAnthropicModelTraits('claude-sonnet-4-5')).toEqual({
            generation: 'legacy',
            thinkingShape: 'budget',
            canDisableThinking: true,
            supportsSamplingParams: true,
        });

        expect(resolveAnthropicModelTraits('claude-opus-5')).toEqual({
            generation: 'modern',
            thinkingShape: 'adaptive',
            canDisableThinking: true,
            supportsSamplingParams: false,
        });

        expect(resolveAnthropicModelTraits('claude-fable-5')).toEqual({
            generation: 'always-thinking',
            thinkingShape: 'adaptive',
            canDisableThinking: false,
            supportsSamplingParams: false,
        });

        expect(resolveAnthropicModelTraits('mystery-model')).toEqual({
            generation: 'unknown',
            thinkingShape: 'none',
            canDisableThinking: true,
            supportsSamplingParams: false,
        });
    });
});

describe('supportsSamplingParams', () => {
    it('never withholds temperature from non-Anthropic providers', () => {
        // anthropic_compatible endpoints (Kimi Code, Z.ai, DeepSeek) speak the
        // Anthropic protocol but do accept temperature — and kimi-k2.7-code
        // requires temperature=1, so a blanket rule keyed on the protocol
        // rather than the provider would break it.
        expect(supportsSamplingParams(false, 'claude-opus-5')).toBe(true);
        expect(supportsSamplingParams(false, 'kimi-k2.7-code')).toBe(true);
    });

    it('withholds temperature from 4.7+ Anthropic models (400 otherwise)', () => {
        expect(supportsSamplingParams(true, 'claude-opus-5')).toBe(false);
        expect(supportsSamplingParams(true, 'claude-opus-4-7')).toBe(false);
        expect(supportsSamplingParams(true, 'claude-fable-5')).toBe(false);
    });

    it('keeps temperature for Anthropic models that still accept it', () => {
        expect(supportsSamplingParams(true, 'claude-sonnet-4-5')).toBe(true);
        expect(supportsSamplingParams(true, 'claude-opus-4-6')).toBe(true);
        expect(supportsSamplingParams(true, 'claude-3-7-sonnet')).toBe(true);
    });

    it('withholds temperature from an unidentified Anthropic model', () => {
        // Biased toward the request succeeding: a newer-than-known Claude 400s
        // on temperature, while dropping it only costs determinism.
        expect(supportsSamplingParams(true, undefined)).toBe(false);
        expect(supportsSamplingParams(true, 'claude-something-new')).toBe(false);
    });
});

describe('requiresAppendOnlyHistory', () => {
    it.each([
        // Fable / Mythos 5.1+ (5.2 on every account)
        'claude-fable-5-2',
        'claude-mythos-5-2',
        'claude-fable-5-1',
        'claude-mythos-5-1',
        // Opus / Sonnet / Haiku 5.5+ (some accounts)
        'claude-opus-5-5',
        'claude-sonnet-5-5',
        'claude-haiku-5-5',
        // later releases of the same lines
        'claude-opus-5-6',
        'claude-sonnet-6',
        'claude-fable-6',
        // host decorations
        'anthropic:claude-opus-5-5',
        'anthropic.claude-sonnet-5-5',
        'global.anthropic.claude-fable-5-2',
        'us.anthropic.claude-mythos-5-2',
        'us.anthropic.claude-opus-5-5-20260901-v1:0',
        'claude-opus-5-5@20260901',
        'claude-haiku-5-5-20261001',
        'anthropic/claude-opus-5.5',
        'anthropic/claude-sonnet-5.5:thinking',
        'anthropic/claude-fable-5-2',
        'publishers/anthropic/models/claude-opus-5-5',
        'claude-opus-5-5-fast',
        '  Claude-Opus-5-5  ',
    ])('holds for %s', (id) => {
        expect(requiresAppendOnlyHistory(id)).toBe(true);
    });

    it.each([
        'claude-opus-5',
        'claude-sonnet-5',
        'claude-fable-5',
        'claude-mythos-5',
        'claude-haiku-4-5',
        'claude-opus-4-8',
        'claude-opus-4-7',
        'claude-sonnet-4-6',
        'claude-sonnet-4-5-20250929',
        'claude-opus-5-20260101',
        'us.anthropic.claude-opus-5-v1:0',
        'anthropic/claude-opus-5',
        'anthropic/claude-sonnet-4.5',
        'claude-3-5-sonnet-20241022',
        'claude-3-7-sonnet',
        'gpt-6.3-astra',
        'kimi-k2.7-code',
        'deepseek-v4-flash',
        '',
        undefined,
    ])('does not hold for %s', (id) => {
        expect(requiresAppendOnlyHistory(id)).toBe(false);
    });
});
