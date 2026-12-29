import { ConfigService } from '@nestjs/config';
import { PostHog } from 'posthog-node';

import { PostHogProvider } from '@libs/telemetry/infrastructure/providers/posthog.provider';

const mockLogger = {
    log: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
};

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => mockLogger,
}));

jest.mock('posthog-node');

const MockedPostHog = PostHog as jest.MockedClass<typeof PostHog>;

const buildConfig = (overrides: Record<string, string | undefined> = {}) =>
    ({
        get: jest.fn((key: string) => overrides[key]),
    }) as unknown as ConfigService;

describe('PostHogProvider', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    describe('when API_POSTHOG_KEY is missing', () => {
        it('reports isEnabled = false and never constructs the SDK client', () => {
            const provider = new PostHogProvider(buildConfig({}));

            expect(provider.isEnabled).toBe(false);
            expect(MockedPostHog).not.toHaveBeenCalled();
        });

        it('makes capture/identify/groupIdentify pure no-ops (no log, no throw)', () => {
            const provider = new PostHogProvider(buildConfig({}));

            expect(() => {
                provider.capture('user-1', 'event', { foo: 'bar' });
                provider.identify('user-1', { email: 'a@b.com' });
                provider.groupIdentify('organization', 'org-1', { name: 'X' });
            }).not.toThrow();

            expect(mockLogger.warn).not.toHaveBeenCalled();
        });
    });

    describe('when API_POSTHOG_KEY is present', () => {
        let captureSpy: jest.Mock;
        let identifySpy: jest.Mock;
        let groupIdentifySpy: jest.Mock;
        let isFeatureEnabledSpy: jest.Mock;
        const configWithKey = () =>
            buildConfig({ API_POSTHOG_KEY: 'phc_test_key' });

        beforeEach(() => {
            captureSpy = jest.fn();
            identifySpy = jest.fn();
            groupIdentifySpy = jest.fn();
            isFeatureEnabledSpy = jest.fn();
            MockedPostHog.mockImplementation(
                () =>
                    ({
                        capture: captureSpy,
                        identify: identifySpy,
                        groupIdentify: groupIdentifySpy,
                        isFeatureEnabled: isFeatureEnabledSpy,
                    }) as unknown as PostHog,
            );
        });

        it('forwards capture with the exact distinctId/event/properties and prunes undefined groups', () => {
            const provider = new PostHogProvider(configWithKey());

            provider.capture(
                'user-1',
                'user_signed_up',
                { email: 'a@b.com', plan: 'pro' },
                { organization: 'org-1', team: undefined, repository: 'r-1' },
            );

            expect(captureSpy).toHaveBeenCalledTimes(1);
            expect(captureSpy).toHaveBeenCalledWith({
                distinctId: 'user-1',
                event: 'user_signed_up',
                properties: { email: 'a@b.com', plan: 'pro' },
                groups: { organization: 'org-1', repository: 'r-1' },
            });
        });

        it('forwards identify with distinctId and properties', () => {
            const provider = new PostHogProvider(configWithKey());

            provider.identify('user-1', { email: 'a@b.com' });

            expect(identifySpy).toHaveBeenCalledWith({
                distinctId: 'user-1',
                properties: { email: 'a@b.com' },
            });
        });

        it('forwards groupIdentify with type/key/properties', () => {
            const provider = new PostHogProvider(configWithKey());

            provider.groupIdentify('team', 'team-1', {
                name: 'Engineering',
                organizationId: 'org-1',
            });

            expect(groupIdentifySpy).toHaveBeenCalledWith({
                groupType: 'team',
                groupKey: 'team-1',
                properties: { name: 'Engineering', organizationId: 'org-1' },
            });
        });

        describe('isFeatureEnabled', () => {
            const orgData = {
                organizationId: 'org-1',
                teamId: 'team-1',
            };

            it('sends only the organization group when no extra context is supplied', async () => {
                isFeatureEnabledSpy.mockResolvedValue(true);
                const provider = new PostHogProvider(configWithKey());

                const result = await provider.isFeatureEnabled(
                    'agent-review',
                    'user-1',
                    orgData,
                );

                expect(result).toBe(true);
                expect(isFeatureEnabledSpy).toHaveBeenCalledWith(
                    'agent-review',
                    'user-1',
                    { groups: { organization: 'org-1' } },
                );
            });

            it('merges extra groups in alongside the auto-set organization', async () => {
                isFeatureEnabledSpy.mockResolvedValue(true);
                const provider = new PostHogProvider(configWithKey());

                await provider.isFeatureEnabled(
                    'agent-review',
                    'user-1',
                    orgData,
                    {
                        groups: {
                            repository: 'repo-9',
                            directory: 'dir-42',
                        },
                    },
                );

                expect(isFeatureEnabledSpy).toHaveBeenCalledWith(
                    'agent-review',
                    'user-1',
                    {
                        groups: {
                            organization: 'org-1',
                            repository: 'repo-9',
                            directory: 'dir-42',
                        },
                    },
                );
            });

            it('drops undefined string values from the groups bag', async () => {
                isFeatureEnabledSpy.mockResolvedValue(true);
                const provider = new PostHogProvider(configWithKey());

                await provider.isFeatureEnabled(
                    'agent-review',
                    'user-1',
                    orgData,
                    { groups: { repository: undefined } },
                );

                expect(isFeatureEnabledSpy).toHaveBeenCalledWith(
                    'agent-review',
                    'user-1',
                    { groups: { organization: 'org-1' } },
                );
            });

            it('returns false when the SDK throws and swallows the error', async () => {
                isFeatureEnabledSpy.mockRejectedValue(new Error('boom'));
                const provider = new PostHogProvider(configWithKey());

                const result = await provider.isFeatureEnabled(
                    'agent-review',
                    'user-1',
                    orgData,
                );

                expect(result).toBe(false);
                expect(mockLogger.warn).toHaveBeenCalledTimes(1);
                expect(mockLogger.warn.mock.calls[0][0].message).toContain(
                    'PostHog isFeatureEnabled threw',
                );
            });
        });

        // ─── The reason the provider exists at all ──────────────────────
        // If the SDK throws synchronously (e.g. internal queue full,
        // serialization failure), the host flow MUST NOT propagate the
        // error. Each method swallows + logs warn so callers stay safe.
        describe('when the SDK throws synchronously', () => {
            beforeEach(() => {
                captureSpy.mockImplementation(() => {
                    throw new Error('queue exploded');
                });
                identifySpy.mockImplementation(() => {
                    throw new Error('queue exploded');
                });
                groupIdentifySpy.mockImplementation(() => {
                    throw new Error('queue exploded');
                });
            });

            it('swallows capture/identify/groupIdentify errors and logs a warn for each', () => {
                const provider = new PostHogProvider(configWithKey());

                expect(() => {
                    provider.capture('user-1', 'evt', {});
                    provider.identify('user-1', {});
                    provider.groupIdentify('organization', 'org-1', {});
                }).not.toThrow();
                expect(
                    mockLogger.warn.mock.calls.map((c) => c[0].message),
                ).toEqual([
                    expect.stringContaining('PostHog capture threw'),
                    expect.stringContaining('PostHog identify threw'),
                    expect.stringContaining('PostHog groupIdentify threw'),
                ]);
            });
        });
    });
    describe('shutdown', () => {
        it('flushes the queue once with a bounded wait, however often Nest calls the hook', async () => {
            const shutdownSpy = jest.fn().mockResolvedValue(undefined);
            MockedPostHog.mockImplementation(
                () => ({ shutdown: shutdownSpy }) as unknown as PostHog,
            );
            const provider = new PostHogProvider(
                buildConfig({ API_POSTHOG_KEY: 'phc_test_key' }),
            );

            await provider.onApplicationShutdown();
            await provider.onApplicationShutdown();

            expect(shutdownSpy).toHaveBeenCalledTimes(1);
            expect(shutdownSpy).toHaveBeenCalledWith(5_000);
        });

        it('swallows a failing flush so shutdown carries on', async () => {
            MockedPostHog.mockImplementation(
                () =>
                    ({
                        shutdown: jest
                            .fn()
                            .mockRejectedValue(new Error('network down')),
                    }) as unknown as PostHog,
            );
            const provider = new PostHogProvider(
                buildConfig({ API_POSTHOG_KEY: 'phc_test_key' }),
            );

            await expect(provider.onApplicationShutdown()).resolves.toBe(
                undefined,
            );
            expect(mockLogger.warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: expect.stringContaining('PostHog shutdown threw'),
                }),
            );
        });

        it('is a no-op without a key', async () => {
            const provider = new PostHogProvider(buildConfig({}));

            await expect(provider.onApplicationShutdown()).resolves.toBe(
                undefined,
            );
        });
    });

    describe('personal API key (phx_) with the real posthog-node 6 client', () => {
        beforeEach(() => {
            const { PostHog: RealPostHog } = jest.requireActual('posthog-node');
            MockedPostHog.mockImplementation(
                (...args: ConstructorParameters<typeof PostHog>) =>
                    new RealPostHog(...args),
            );
        });

        it('logs which variable is wrong without the key, and flags evaluate false (not the keyless true)', async () => {
            const consoleError = jest
                .spyOn(console, 'error')
                .mockImplementation(() => undefined);
            const key = `phx_${'a'.repeat(40)}`;
            const provider = new PostHogProvider(
                buildConfig({ API_POSTHOG_KEY: key }),
            );

            expect(mockLogger.error).toHaveBeenCalledTimes(1);
            const logged = JSON.stringify(mockLogger.error.mock.calls[0]);
            expect(logged).toContain('API_POSTHOG_KEY');
            expect(logged).not.toContain(key);

            await expect(
                provider.isFeatureEnabled('agent-review', 'user-1', {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                }),
            ).resolves.toBe(false);

            await provider.onApplicationShutdown();
            consoleError.mockRestore();
        });

        it('stays quiet for a project key', async () => {
            const provider = new PostHogProvider(
                buildConfig({ API_POSTHOG_KEY: 'phc_test_key' }),
            );

            expect(mockLogger.error).not.toHaveBeenCalled();
            await provider.onApplicationShutdown();
        });
    });
});
