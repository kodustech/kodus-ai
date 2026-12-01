import { formatModelLabel } from './model-label';

describe('formatModelLabel', () => {
    it.each([
        ['kimi-k2.6', 'Kimi K2.6'],
        ['kimi-k2.7-code', 'Kimi K2.7 Code'],
        ['gemini-2.5-pro', 'Gemini 2.5 Pro'],
        ['gemini-3-flash-preview', 'Gemini 3 Flash Preview'],
        ['glm-5.2', 'GLM 5.2'], // acronym → all caps
        ['glm-4.6', 'GLM 4.6'],
        ['gpt-5.4', 'GPT 5.4'], // acronym → all caps
        ['deepseek-v3', 'Deepseek V3'], // brand casing not derivable — override territory
        ['some-unknown-7b', 'Some Unknown 7b'],
        // Fireworks spells a version with p, after a k or a v too.
        ['glm-5p3-flash', 'GLM 5.3 Flash'],
        ['deepseek-v4p1-flash', 'Deepseek V4.1 Flash'],
        // Anthropic spells a version with hyphens: the two numbers are one version.
        ['claude-sonnet-4-6', 'Claude Sonnet 4.6'],
        ['claude-opus-4-7', 'Claude Opus 4.7'],
        ['claude-3-5-sonnet', 'Claude 3.5 Sonnet'],
        ['claude-sonnet-4-5-20250929', 'Claude Sonnet 4.5 20250929'],
        ['claude-opus-4-0613', 'Claude Opus 4'], // a trailing MMDD pin is still dropped
        ['claude-opus-5', 'Claude Opus 5'],
        // A -YYYY-MM-DD snapshot date is a pin: month and day must not fuse into a version.
        ['gpt-4o-2024-08-06', 'GPT 4o'],
        ['o3-mini-2025-01-31', 'O3 Mini'],
        ['gpt-4o-mini-2024-07-18', 'GPT 4o Mini'],
        ['gpt-4.1-2025-04-14', 'GPT 4.1'],
    ])('%s → %s', (id, expected) => {
        expect(formatModelLabel(id)).toBe(expected);
    });

    it('takes the last segment of a deep-pathed id', () => {
        expect(formatModelLabel('accounts/fireworks/models/deepseek-v3')).toBe(
            'Deepseek V3',
        );
    });

    it('keeps version tokens verbatim (never turns 2.6 into 2 6)', () => {
        expect(formatModelLabel('kimi-k2.6')).not.toContain(' 6');
        expect(formatModelLabel('kimi-k2.6')).toContain('K2.6');
    });

    it('is a no-op on empty input', () => {
        expect(formatModelLabel('')).toBe('');
    });
});

// The picker no longer ships curated displayNames — every model name is derived
// from its id by `formatModelLabel`. These are the well-known brand ids whose
// derived label must stay faithful; if a future id stops matching, this fails and
// tells you to fix the id (or the formatter).
describe('well-known brand ids derive the intended label', () => {
    const DERIVED_IS_FAITHFUL: Array<[string, string]> = [
        ['kimi-k2.6', 'Kimi K2.6'],
        ['kimi-k2.7-code', 'Kimi K2.7 Code'],
        ['gemini-2.5-pro', 'Gemini 2.5 Pro'],
        ['glm-5.2', 'GLM 5.2'],
    ];

    it.each(DERIVED_IS_FAITHFUL)(
        '%s is served as "%s" (from the id, no override)',
        (id, expected) => {
            expect(formatModelLabel(id)).toBe(expected);
        },
    );

    it('returns an empty label for an id that is not a string', () => {
        expect(formatModelLabel({ length: 5 } as unknown as string)).toBe('');
        expect(formatModelLabel(['gpt-5'] as unknown as string)).toBe('');
    });
});
