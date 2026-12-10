import {
    hasRetiredSuggestionControl,
    withoutRetiredSuggestionControl,
} from './retired-suggestion-control';

describe('withoutRetiredSuggestionControl', () => {
    const retired = {
        groupingMode: 'smart',
        limitationType: 'pr',
        maxSuggestions: 3,
        severityLimits: { low: 0, medium: 0, high: 2, critical: 0 },
    };

    it('removes the four retired keys and keeps the live ones', () => {
        const result = withoutRetiredSuggestionControl({
            runOnDraft: true,
            suggestionControl: {
                ...retired,
                severityLevelFilter: 'high',
                applyFiltersToKodyRules: true,
            },
        });

        expect(result).toEqual({
            runOnDraft: true,
            suggestionControl: {
                severityLevelFilter: 'high',
                applyFiltersToKodyRules: true,
            },
        });
    });

    it('drops suggestionControl when only retired keys were in it', () => {
        expect(
            withoutRetiredSuggestionControl({
                runOnDraft: false,
                suggestionControl: retired,
            }),
        ).toEqual({ runOnDraft: false });
    });

    it('does not mutate its input', () => {
        const input = {
            suggestionControl: { ...retired, severityLevelFilter: 'low' },
        };
        const snapshot = structuredClone(input);

        withoutRetiredSuggestionControl(input);

        expect(input).toEqual(snapshot);
    });

    it('returns the same object when there is nothing to remove', () => {
        const clean = { suggestionControl: { severityLevelFilter: 'medium' } };
        const empty = { suggestionControl: {} };
        const none = { runOnDraft: true };

        expect(withoutRetiredSuggestionControl(clean)).toBe(clean);
        expect(withoutRetiredSuggestionControl(empty)).toBe(empty);
        expect(withoutRetiredSuggestionControl(none)).toBe(none);
    });

    it.each([undefined, null, 'text', 3, [1, 2]])(
        'passes %p through untouched',
        (value) => {
            expect(withoutRetiredSuggestionControl(value)).toBe(value);
        },
    );
});

describe('hasRetiredSuggestionControl', () => {
    it('tells whether any retired key is stored', () => {
        expect(
            hasRetiredSuggestionControl({
                suggestionControl: { maxSuggestions: 9 },
            }),
        ).toBe(true);
        expect(
            hasRetiredSuggestionControl({
                suggestionControl: { severityLevelFilter: 'low' },
            }),
        ).toBe(false);
        expect(hasRetiredSuggestionControl(undefined)).toBe(false);
    });
});
