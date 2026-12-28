import {
    compatibleTemperaturePolicy,
    planStructuredCall,
    NON_REASONING_TRAITS,
    resolveCompatibleReasoningTraits,
    type ModelReasoningTraits,
    type StructuredCallPlan,
} from './reasoning-traits';

const traits = (
    o: Partial<ModelReasoningTraits> = {},
): ModelReasoningTraits => ({
    ...NON_REASONING_TRAITS,
    ...o,
});

describe('planStructuredCall — the whole structured decision, pure', () => {
    it('response_format modes are always fine (no forced tool_choice sent)', () => {
        for (const mode of ['json_schema', 'json_object'] as const) {
            expect(
                planStructuredCall(
                    mode,
                    traits({
                        thinksByDefault: true,
                        forcedToolChoiceRejectsThinking: true,
                    }),
                ),
            ).toBe<StructuredCallPlan>('as-is');
        }
    });

    it("tool-use + provider that can't force tool_choice (GLM) → reroute-json", () => {
        expect(
            planStructuredCall(
                'none',
                traits({ supportsForcedToolChoice: false }),
            ),
        ).toBe<StructuredCallPlan>('reroute-json');
    });

    it('tool-use + forced tool_choice does NOT reject thinking (DeepSeek) → as-is', () => {
        expect(
            planStructuredCall(
                'none',
                traits({
                    thinksByDefault: true,
                    forcedToolChoiceRejectsThinking: false,
                }),
            ),
        ).toBe<StructuredCallPlan>('as-is');
    });

    it('tool-use + rejects thinking + CAN disable (Kimi k2.6, Claude-5) → suppress-thinking', () => {
        expect(
            planStructuredCall(
                'none',
                traits({
                    thinksByDefault: true,
                    forcedToolChoiceRejectsThinking: true,
                    canDisableThinking: true,
                }),
            ),
        ).toBe<StructuredCallPlan>('suppress-thinking');
    });

    it('tool-use + rejects thinking + CANNOT disable (k2.7-code, k3, Fable) → reroute-json', () => {
        expect(
            planStructuredCall(
                'none',
                traits({
                    thinksByDefault: true,
                    forcedToolChoiceRejectsThinking: true,
                    canDisableThinking: false,
                }),
            ),
        ).toBe<StructuredCallPlan>('reroute-json');
    });

    it('a non-reasoning provider (default traits) is always as-is', () => {
        expect(planStructuredCall('none', NON_REASONING_TRAITS)).toBe('as-is');
        expect(planStructuredCall('json_schema', NON_REASONING_TRAITS)).toBe(
            'as-is',
        );
    });

    it('undefined structuredOutput is treated as tool-use (the conservative branch)', () => {
        expect(
            planStructuredCall(
                undefined,
                traits({
                    forcedToolChoiceRejectsThinking: true,
                    canDisableThinking: false,
                }),
            ),
        ).toBe<StructuredCallPlan>('reroute-json');
    });

    // The load-bearing INVARIANT: no configuration can leave an always-thinking,
    // forced-tool_choice model on a path that 400s. It must always reroute.
    it('INVARIANT: always-thinking + forced tool_choice never resolves to as-is/suppress', () => {
        const alwaysThinking = traits({
            thinksByDefault: true,
            canDisableThinking: false,
            supportsForcedToolChoice: true,
            forcedToolChoiceRejectsThinking: true,
        });
        expect(planStructuredCall('none', alwaysThinking)).toBe('reroute-json');
    });
});

// #2795 review: platform.minimax.io documents temperature as having no effect
// on MiniMax-M3 and M3.1-Flash ("always use 1"); for the endpoint as a whole
// it is "Fixed at 1; any value passed has no effect" (#2893, MiniMax-M4).
describe('MiniMax M3 line temperature', () => {
    it.each([
        'MiniMax-M3',
        'MiniMax-M3.1-Flash',
        'minimax-m3.1-flash-preview',
        'MiniMax-M4',
    ])('says %s has no temperature to set, in every mode', (model) => {
        expect(
            resolveCompatibleReasoningTraits(model).temperatureNotModifiable,
        ).toBe(true);
        for (const effort of [undefined, 'none', 'high'] as const) {
            expect(compatibleTemperaturePolicy(model, effort)).toEqual({
                kind: 'unsupported',
            });
        }
    });

    // #2036: only the 3.1 line always reasons and takes adaptive effort.
    it('gives the 3.1 line adaptive effort and plain M3 none', () => {
        for (const model of [
            'MiniMax-M3.1-Flash',
            'minimax_m3.2',
            'MiniMax-M4',
        ]) {
            expect(resolveCompatibleReasoningTraits(model)).toMatchObject({
                alwaysReasons: true,
                adaptiveEffort: true,
                thinksByDefault: false,
                canDisableThinking: false,
                supportsForcedToolChoice: true,
                forcedToolChoiceRejectsThinking: true,
            });
        }
        const m3 = resolveCompatibleReasoningTraits('MiniMax-M3');
        expect(m3.alwaysReasons).toBeUndefined();
        expect(m3.adaptiveEffort).toBeUndefined();
        expect(m3.canDisableThinking).toBe(false);
        expect(
            resolveCompatibleReasoningTraits('MiniMax-M30')
                .temperatureNotModifiable,
        ).toBe(true);
        expect(
            resolveCompatibleReasoningTraits('minimaxm3.1').adaptiveEffort,
        ).toBe(true);
        expect(
            resolveCompatibleReasoningTraits('MiniMax-M3x1').adaptiveEffort,
        ).toBeUndefined();
        expect(
            resolveCompatibleReasoningTraits('MiniMax-M3.0').adaptiveEffort,
        ).toBeUndefined();
        expect(
            resolveCompatibleReasoningTraits('MiniMax-Text-01')
                .temperatureNotModifiable,
        ).toBeFalsy();
    });

    it('keeps the M2 temperature free: no MiniMax page says it for M2', () => {
        expect(
            resolveCompatibleReasoningTraits('MiniMax-M2.5')
                .temperatureNotModifiable,
        ).toBeFalsy();
    });
});
