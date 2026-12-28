import {
    isAlphaFeaturesEnabled,
    isBetaFeaturesEnabled,
} from '@libs/feature-gate/domain/decision';

// #2425: the flag had two encodings in two places - the adapters took only
// `true`, the operator-facing checker also took `1` - so an install with
// BETA_FEATURES=1 read `pass` from the report and got every beta denied by the
// API. One parser, one answer.
describe('isBetaFeaturesEnabled', () => {
    it.each(['true', 'TRUE', 'True', ' true ', '\ttrue\n', '1', ' 1 '])(
        'counts %p as enabled',
        (value) => {
            expect(isBetaFeaturesEnabled(value)).toBe(true);
        },
    );

    it.each([
        undefined,
        null,
        '',
        '   ',
        'false',
        'FALSE',
        '0',
        'yes',
        'on',
        'tru',
    ])('counts %p as disabled', (value) => {
        expect(isBetaFeaturesEnabled(value as string | null | undefined)).toBe(
            false,
        );
    });
});

// ALPHA_FEATURES goes through the same parser, so the report and both
// adapters read it the same way BETA_FEATURES is read.
describe('isAlphaFeaturesEnabled', () => {
    it.each(['true', ' TRUE ', '1'])('counts %p as enabled', (value) => {
        expect(isAlphaFeaturesEnabled(value)).toBe(true);
    });

    it.each([undefined, '', 'false', '0', 'yes'])(
        'counts %p as disabled',
        (value) => {
            expect(isAlphaFeaturesEnabled(value)).toBe(false);
        },
    );
});
