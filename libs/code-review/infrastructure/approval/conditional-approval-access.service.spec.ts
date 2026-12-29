import { SubscriptionStatus } from '@libs/ee/license/interfaces/license.interface';
import { OrganizationService } from '@libs/organization/infrastructure/adapters/services/organization.service';
import { evaluateCatalogGate } from '@libs/feature-gate/domain/decision';
import { loadSnapshot } from '@libs/feature-gate/infrastructure/feature-snapshot.loader';
import { ConditionalApprovalAccessService } from './conditional-approval-access.service';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({ warn: jest.fn() }),
}));

const org = { organizationId: 'org-1', teamId: 'team-1' };
const featureGate = { isEnabled: jest.fn().mockResolvedValue(true) };
const organizationService = {
    getReleaseTrack: jest.fn().mockResolvedValue('beta'),
};
const licenseService = {
    validateOrganizationLicense: jest.fn().mockResolvedValue({
        valid: true,
        planType: 'teams_managed',
        subscriptionStatus: SubscriptionStatus.ACTIVE,
    }),
};
const access = new ConditionalApprovalAccessService(
    featureGate as any,
    organizationService as any,
    licenseService as any,
);
beforeEach(() => {
    jest.clearAllMocks();
    featureGate.isEnabled.mockResolvedValue(true);
    organizationService.getReleaseTrack.mockResolvedValue('beta');
    licenseService.validateOrganizationLicense.mockResolvedValue({
        valid: true,
        planType: 'teams_managed',
        subscriptionStatus: SubscriptionStatus.ACTIVE,
    });
});

it('allows a flagged Teams organization', async () => {
    expect(await access.isEnabled(org)).toBe(true);
    expect(featureGate.isEnabled).toHaveBeenCalledWith(
        'conditional-pr-approval',
        expect.objectContaining({
            identifier: org.organizationId,
            releaseTrack: 'beta',
        }),
    );
});

it.each([
    ['free', 'free_byok', SubscriptionStatus.ACTIVE],
    ['canceled Teams', 'teams_managed', SubscriptionStatus.CANCELED],
])(
    'denies %s after the beta check',
    async (_name, planType, subscriptionStatus) => {
        licenseService.validateOrganizationLicense.mockResolvedValueOnce({
            valid: true,
            planType,
            subscriptionStatus,
        });
        expect(await access.isEnabled(org)).toBe(false);
        expect(featureGate.isEnabled).toHaveBeenCalledTimes(1);
    },
);

it('allows a Teams trial', async () => {
    licenseService.validateOrganizationLicense.mockResolvedValueOnce({
        valid: true,
        planType: 'teams_managed',
        subscriptionStatus: SubscriptionStatus.TRIAL,
    });
    expect(await access.isEnabled(org)).toBe(true);
});

it('fails closed when the flag or license lookup fails', async () => {
    featureGate.isEnabled.mockResolvedValueOnce(false);
    expect(await access.isEnabled(org)).toBe(false);
    expect(licenseService.validateOrganizationLicense).not.toHaveBeenCalled();
    licenseService.validateOrganizationLicense.mockRejectedValueOnce(
        new Error('unavailable'),
    );
    expect(await access.isEnabled(org)).toBe(false);
});

it.each([
    [
        'the license lookup rejects',
        () =>
            licenseService.validateOrganizationLicense.mockRejectedValueOnce(
                new Error('unavailable'),
            ),
        'unavailable',
    ],
    [
        'billing does not answer',
        () =>
            licenseService.validateOrganizationLicense.mockResolvedValueOnce({
                valid: false,
                unavailable: true,
            }),
        'The license service did not answer.',
    ],
])(
    'reports the failure to a caller that asks for it when %s',
    async (_name, arrange, message) => {
        arrange();
        expect(await access.isEnabled(org)).toBe(false);
        arrange();
        await expect(
            access.isEnabled(org, { throwOnLookupFailure: true }),
        ).rejects.toEqual(new Error(message));
    },
);

it.each([undefined, { organizationId: 'org-1' }, { teamId: 'team-1' }])(
    'reports a lookup without an organization or team (%j) as a failure',
    async (incomplete) => {
        expect(await access.isEnabled(incomplete as any)).toBe(false);
        await expect(
            access.isEnabled(incomplete as any, { throwOnLookupFailure: true }),
        ).rejects.toEqual(new Error('No organization or team to look up.'));
    },
);

// getReleaseTrack answers the default track when its read fails. If that ever
// denied this beta, a database error would read as no access.
it('is allowed by the track a failed read answers', async () => {
    const track = await new OrganizationService({
        findOne: jest.fn().mockRejectedValue(new Error('db down')),
    } as any).getReleaseTrack('org-1');

    expect(
        evaluateCatalogGate({
            entry: loadSnapshot().features['conditional-pr-approval'],
            audience: 'cloud',
            track,
        }),
    ).toBe('pass');
});

it('answers a confirmed lack of access without failing', async () => {
    licenseService.validateOrganizationLicense.mockResolvedValueOnce({
        valid: false,
    });
    expect(await access.isEnabled(org, { throwOnLookupFailure: true })).toBe(
        false,
    );
});
