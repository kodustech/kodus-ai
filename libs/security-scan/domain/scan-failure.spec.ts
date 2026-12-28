import { scanProviderStoppedMessage } from './scan-failure';

describe('scanProviderStoppedMessage', () => {
    it('points an invalid configuration at the configuration', () => {
        expect(scanProviderStoppedMessage({ category: 'CONFIG_INVALID' })).toBe(
            'The model configuration for this key is invalid; check it in your BYOK settings. The scan stopped instead of spending the budget on areas it could not read. Findings so far are kept; run it again once the provider answers.',
        );
    });

    it('says the provider kept failing only for the streak stop', () => {
        expect(
            scanProviderStoppedMessage({ category: 'TRANSIENT', status: 503 }),
        ).toBe(
            'The model provider failed every request for several areas in a row. (HTTP 503) The scan stopped instead of spending the budget on areas it could not read. Findings so far are kept; run it again once the provider answers.',
        );
    });
});
