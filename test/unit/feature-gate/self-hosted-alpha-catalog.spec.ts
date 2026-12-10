import { evaluateCatalogGate } from '@libs/feature-gate/domain/decision';
import { FEATURE_KEYS } from '@libs/feature-gate/domain/feature-keys';
import { FEATURES_SNAPSHOT } from '@libs/feature-gate/infrastructure/features-snapshot.generated';

// The real catalog, not a mock: the self-hosted audience of these entries is
// what opens them on an install, so dropping it must fail a test.
describe('the alphas ALPHA_FEATURES opens on self-hosted (real catalog)', () => {
    const selfHosted = (key: string, selfHostedAlphaEnabled: boolean) =>
        evaluateCatalogGate({
            entry: FEATURES_SNAPSHOT.features[key],
            audience: 'self-hosted',
            selfHostedAlphaEnabled,
        });

    it.each([FEATURE_KEYS.deepScan, FEATURE_KEYS.ultraReview])(
        '%s passes with ALPHA_FEATURES=true and is denied without it',
        (key) => {
            expect(FEATURES_SNAPSHOT.features[key].stage).toBe('alpha');
            expect(selfHosted(key, true)).toBe('pass');
            expect(selfHosted(key, false)).toBe('deny');
        },
    );

    it.each([FEATURE_KEYS.kodusProvider, FEATURE_KEYS.kodusTraceReviewContext])(
        '%s stays closed on self-hosted even with ALPHA_FEATURES=true',
        (key) => {
            expect(selfHosted(key, true)).toBe('deny');
        },
    );
});
