import type { FeaturesSnapshot } from '@libs/feature-gate/domain/snapshot.types';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
    }),
}));

const mockedSnapshot: { current: FeaturesSnapshot } = {
    current: emptySnapshot(),
};

jest.mock('@libs/feature-gate/infrastructure/feature-snapshot.loader', () => ({
    loadSnapshot: () => mockedSnapshot.current,
}));

const mockedEnvironment: { API_CLOUD_MODE: boolean } = { API_CLOUD_MODE: true };

jest.mock('@libs/ee/configs/environment/environment', () => ({
    get environment() {
        return mockedEnvironment;
    },
}));

import { FeatureGateService } from '@libs/feature-gate/application/feature-gate.service';
import { FEATURE_KEYS } from '@libs/feature-gate/domain/feature-keys';

const orgCtx = {
    identifier: 'user-1',
    organizationAndTeamData: {
        organizationId: 'org-1',
        teamId: 'team-1',
    },
};

function emptySnapshot(): FeaturesSnapshot {
    return {
        schema_version: 1,
        generated_at: '2026-05-06T00:00:00.000Z',
        source: 'manual',
        features: {},
    };
}

function snapshotWith(
    key: string,
    overrides: Partial<FeaturesSnapshot['features'][string]> = {},
): FeaturesSnapshot {
    return {
        schema_version: 1,
        generated_at: '2026-05-06T00:00:00.000Z',
        source: 'manual',
        features: {
            [key]: {
                name: 'Test feature',
                stage: 'beta',
                ...overrides,
            },
        },
    };
}

function fakePostHog(impl?: (feature: string) => Promise<boolean>): {
    isFeatureEnabled: jest.Mock;
} {
    return {
        isFeatureEnabled: jest.fn(impl ?? (async () => true)),
    };
}

describe('FeatureGateService', () => {
    afterEach(() => {
        delete process.env.BETA_FEATURES;
        delete process.env.ALPHA_FEATURES;
        mockedSnapshot.current = emptySnapshot();
        mockedEnvironment.API_CLOUD_MODE = true;
        jest.resetModules();
    });

    describe('cloud', () => {
        beforeEach(() => {
            mockedEnvironment.API_CLOUD_MODE = true;
        });

        it('enables beta by release track without consulting PostHog', async () => {
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.conditionalPrApproval,
                {
                    stage: 'beta',
                    audience: ['cloud', 'self-hosted'],
                },
            );
            const posthog = fakePostHog(async () => false);
            const svc = new FeatureGateService(posthog as never);

            const result = await svc.isEnabled(
                FEATURE_KEYS.conditionalPrApproval,
                orgCtx,
            );

            expect(result).toBe(true);
            expect(posthog.isFeatureEnabled).not.toHaveBeenCalled();
        });

        it.each([
            ['alpha', true],
            ['beta', false],
            ['stable', false],
            [undefined, false],
        ] as const)(
            'Ultra review is decided by the release track alone, with no PostHog flag: track %s → %s',
            async (releaseTrack, enabled) => {
                mockedSnapshot.current = snapshotWith(
                    FEATURE_KEYS.ultraReview,
                    {
                        stage: 'alpha',
                        audience: ['cloud', 'self-hosted'],
                    },
                );
                const posthog = fakePostHog(async () => false);
                const svc = new FeatureGateService(posthog as never);

                await expect(
                    svc.isEnabled(FEATURE_KEYS.ultraReview, {
                        ...orgCtx,
                        releaseTrack,
                    }),
                ).resolves.toBe(enabled);
                expect(posthog.isFeatureEnabled).not.toHaveBeenCalled();
            },
        );

        it('returns false for GA when PostHog says no', async () => {
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                {
                    stage: 'general-availability',
                },
            );
            const posthog = fakePostHog(async () => false);
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, orgCtx),
            ).resolves.toBe(false);
        });

        it('falls back to snapshot stage when PostHog throws (GA stays on)', async () => {
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                {
                    stage: 'general-availability',
                },
            );
            const posthog = fakePostHog(async () => {
                throw new Error('posthog down');
            });
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, orgCtx),
            ).resolves.toBe(true);
        });

        it('keeps beta enabled when PostHog is unavailable', async () => {
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.conditionalPrApproval,
                {
                    stage: 'beta',
                },
            );
            const posthog = fakePostHog(async () => {
                throw new Error('posthog down');
            });
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.conditionalPrApproval, orgCtx),
            ).resolves.toBe(true);
            expect(posthog.isFeatureEnabled).not.toHaveBeenCalled();
        });

        it('returns true (legacy compat) when the feature is missing from the snapshot', async () => {
            mockedSnapshot.current = emptySnapshot();
            const posthog = fakePostHog();
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, orgCtx),
            ).resolves.toBe(true);
        });

        it('forwards a single group key to PostHog (rollout boundary)', async () => {
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                {
                    stage: 'alpha',
                },
            );
            const posthog = fakePostHog(async () => true);
            const svc = new FeatureGateService(posthog as never);

            await svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, {
                ...orgCtx,
                releaseTrack: 'alpha',
                groups: { repository: 'repo-9' },
            });

            expect(posthog.isFeatureEnabled).toHaveBeenCalledWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                orgCtx.identifier,
                orgCtx.organizationAndTeamData,
                { groups: { repository: 'repo-9' } },
            );
        });

        it('forwards multiple group keys together (one id per type)', async () => {
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                {
                    stage: 'alpha',
                },
            );
            const posthog = fakePostHog(async () => true);
            const svc = new FeatureGateService(posthog as never);

            await svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, {
                ...orgCtx,
                releaseTrack: 'alpha',
                groups: {
                    repository: 'repo-9',
                    directory: 'dir-42',
                },
            });

            expect(posthog.isFeatureEnabled).toHaveBeenCalledWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                orgCtx.identifier,
                orgCtx.organizationAndTeamData,
                {
                    groups: {
                        repository: 'repo-9',
                        directory: 'dir-42',
                    },
                },
            );
        });

        it('blocks stable-track orgs from beta features (track gate before flag)', async () => {
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.conditionalPrApproval,
                {
                    stage: 'beta',
                },
            );
            const posthog = fakePostHog(async () => true);
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.conditionalPrApproval, {
                    ...orgCtx,
                    releaseTrack: 'stable',
                }),
            ).resolves.toBe(false);
            expect(posthog.isFeatureEnabled).not.toHaveBeenCalled();
        });

        it('lets alpha-track orgs see beta features', async () => {
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                {
                    stage: 'beta',
                },
            );
            const posthog = fakePostHog(async () => true);
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, {
                    ...orgCtx,
                    releaseTrack: 'alpha',
                }),
            ).resolves.toBe(true);
        });

        it('alpha-track orgs see alpha features', async () => {
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                {
                    stage: 'alpha',
                },
            );
            const posthog = fakePostHog(async () => true);
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, {
                    ...orgCtx,
                    releaseTrack: 'alpha',
                }),
            ).resolves.toBe(true);
            expect(posthog.isFeatureEnabled).toHaveBeenCalled();
        });

        it('beta-track orgs are blocked from alpha features', async () => {
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                {
                    stage: 'alpha',
                },
            );
            const posthog = fakePostHog(async () => true);
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, {
                    ...orgCtx,
                    releaseTrack: 'beta',
                }),
            ).resolves.toBe(false);
            expect(posthog.isFeatureEnabled).not.toHaveBeenCalled();
        });

        it('alpha track still respects PostHog flag denial (operational tuning)', async () => {
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                {
                    stage: 'alpha',
                },
            );
            const posthog = fakePostHog(async () => false);
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, {
                    ...orgCtx,
                    releaseTrack: 'alpha',
                }),
            ).resolves.toBe(false);
        });

        it('GA features ignore the track gate and always pass to PostHog', async () => {
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                {
                    stage: 'general-availability',
                },
            );
            const posthog = fakePostHog(async () => true);
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, {
                    ...orgCtx,
                    releaseTrack: 'stable',
                }),
            ).resolves.toBe(true);
        });

        it('blocks features whose audience excludes cloud', async () => {
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                {
                    stage: 'general-availability',
                    audience: ['self-hosted'],
                },
            );
            const posthog = fakePostHog(async () => true);
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, orgCtx),
            ).resolves.toBe(false);
        });
    });

    describe('self-hosted', () => {
        beforeEach(() => {
            mockedEnvironment.API_CLOUD_MODE = false;
        });

        it('returns true for general-availability features without env flags', async () => {
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                {
                    stage: 'general-availability',
                    audience: ['cloud', 'self-hosted'],
                },
            );
            const posthog = fakePostHog();
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, orgCtx),
            ).resolves.toBe(true);
            expect(posthog.isFeatureEnabled).not.toHaveBeenCalled();
        });

        it('returns true for beta features when BETA_FEATURES=true', async () => {
            process.env.BETA_FEATURES = 'true';
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                {
                    stage: 'beta',
                    audience: ['cloud', 'self-hosted'],
                },
            );
            const posthog = fakePostHog();
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, orgCtx),
            ).resolves.toBe(true);
        });

        it('returns false for beta features when BETA_FEATURES is unset', async () => {
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.conditionalPrApproval,
                {
                    stage: 'beta',
                    audience: ['cloud', 'self-hosted'],
                },
            );
            const posthog = fakePostHog();
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.conditionalPrApproval, orgCtx),
            ).resolves.toBe(false);
        });

        it('keeps a non-release-track beta behind BETA_FEATURES', async () => {
            // #2425: only the release-track beta (conditional approval) was
            // ever meant to be decided elsewhere. Every other beta read
            // `true` here, so it came on for every self-hosted install with
            // the env unset.
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                {
                    stage: 'beta',
                    audience: ['cloud', 'self-hosted'],
                },
            );
            const posthog = fakePostHog();
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, orgCtx),
            ).resolves.toBe(false);
            expect(posthog.isFeatureEnabled).not.toHaveBeenCalled();
        });

        it('applies a BETA_FEATURES flip made after construction', async () => {
            // The web mirror reads the env on every call and its spec pins
            // that. A value captured in the constructor answered `false` for
            // this process while the resolver answered `true`.
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                {
                    stage: 'beta',
                    audience: ['cloud', 'self-hosted'],
                },
            );
            const svc = new FeatureGateService(fakePostHog() as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, orgCtx),
            ).resolves.toBe(false);

            process.env.BETA_FEATURES = 'true';

            await expect(
                svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, orgCtx),
            ).resolves.toBe(true);
        });

        it('reads the same BETA_FEATURES encodings as the web mirror', async () => {
            // Same value table as the resolver spec: `1` because check-gate
            // always took it, `0` because accepting `1` makes the symmetric
            // case look supported.
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                {
                    stage: 'beta',
                    audience: ['cloud', 'self-hosted'],
                },
            );
            const svc = new FeatureGateService(fakePostHog() as never);

            for (const [value, expected] of [
                // `undefined` is the case #2193 broke: before #2425 a
                // non-release-track beta was enabled with the env unset, so
                // this row alone fails on the pre-fix revision.
                [undefined, false],
                ['true', true],
                ['1', true],
                ['0', false],
                ['false', false],
            ] as const) {
                if (value === undefined) delete process.env.BETA_FEATURES;
                else process.env.BETA_FEATURES = value;

                await expect(
                    svc.isEnabled(
                        FEATURE_KEYS.githubEnterpriseServerPat,
                        orgCtx,
                    ),
                ).resolves.toBe(expected);
            }
        });

        it('returns false for alpha features even with BETA_FEATURES=true', async () => {
            process.env.BETA_FEATURES = 'true';
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                {
                    stage: 'alpha',
                    audience: ['cloud', 'self-hosted'],
                },
            );
            const posthog = fakePostHog();
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, orgCtx),
            ).resolves.toBe(false);
        });

        it('returns true for alpha features when ALPHA_FEATURES=true, without PostHog', async () => {
            process.env.ALPHA_FEATURES = 'true';
            mockedSnapshot.current = snapshotWith(FEATURE_KEYS.ultraReview, {
                stage: 'alpha',
                audience: ['cloud', 'self-hosted'],
            });
            const posthog = fakePostHog();
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.ultraReview, orgCtx),
            ).resolves.toBe(true);
            expect(posthog.isFeatureEnabled).not.toHaveBeenCalled();
        });

        it('turns the betas on with ALPHA_FEATURES alone, like the cloud alpha track', async () => {
            process.env.ALPHA_FEATURES = 'true';
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                {
                    stage: 'beta',
                    audience: ['cloud', 'self-hosted'],
                },
            );
            const svc = new FeatureGateService(fakePostHog() as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, orgCtx),
            ).resolves.toBe(true);
        });

        it('keeps a cloud-only alpha off even with ALPHA_FEATURES=true', async () => {
            process.env.ALPHA_FEATURES = 'true';
            mockedSnapshot.current = snapshotWith(FEATURE_KEYS.kodusProvider, {
                stage: 'alpha',
                audience: ['cloud'],
            });
            const svc = new FeatureGateService(fakePostHog() as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.kodusProvider, orgCtx),
            ).resolves.toBe(false);
        });

        it('returns false when audience excludes self-hosted', async () => {
            mockedSnapshot.current = snapshotWith(
                FEATURE_KEYS.githubEnterpriseServerPat,
                {
                    stage: 'general-availability',
                    audience: ['cloud'],
                },
            );
            const posthog = fakePostHog();
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, orgCtx),
            ).resolves.toBe(false);
        });

        it('returns true (legacy compat) when feature is missing from snapshot', async () => {
            mockedSnapshot.current = emptySnapshot();
            const posthog = fakePostHog();
            const svc = new FeatureGateService(posthog as never);

            await expect(
                svc.isEnabled(FEATURE_KEYS.githubEnterpriseServerPat, orgCtx),
            ).resolves.toBe(true);
        });
    });
});
