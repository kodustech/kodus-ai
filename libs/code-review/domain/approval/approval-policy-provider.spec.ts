import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import {
    approvalPolicyProviderError,
    riskCriteriaProviderError,
} from './approval-policy-provider';

const policy = { id: 'team', name: 'Team', enabled: false };
it.each([PlatformType.GITHUB, PlatformType.GITLAB, PlatformType.AZURE_REPOS])(
    'accepts native teams on %s',
    (provider) => {
        expect(
            approvalPolicyProviderError(
                [{ ...policy, authorTeams: ['backend'] }],
                provider,
            ),
        ).toBeUndefined();
    },
);
it.each([PlatformType.BITBUCKET, PlatformType.FORGEJO])(
    'rejects unsupported team selectors on %s, including disabled policies',
    (provider) => {
        expect(
            approvalPolicyProviderError(
                [{ ...policy, authorTeams: ['backend'] }],
                provider,
            ),
        ).toContain('team conditions are unavailable');
    },
);
it.each([PlatformType.BITBUCKET, PlatformType.AZURE_REPOS])(
    'rejects unsupported PR label selectors on %s',
    (provider) => {
        expect(
            approvalPolicyProviderError(
                [{ ...policy, labels: ['ready'] }],
                provider,
            ),
        ).toContain('label conditions are unavailable');
    },
);
it('allows usernames and file conditions on hosts without teams', () => {
    expect(
        approvalPolicyProviderError(
            [{ ...policy, authors: ['build-bot'], includedFiles: ['docs/**'] }],
            PlatformType.FORGEJO,
        ),
    ).toBeUndefined();
});
it('rejects provider-dependent selectors when the host cannot be verified', () => {
    expect(
        approvalPolicyProviderError(
            [{ ...policy, authorTeams: ['backend'] }],
            undefined,
        ),
    ).toContain('Connect a code provider');
});

describe('riskCriteriaProviderError', () => {
    const rule = {
        id: 'payments',
        name: 'Payments',
        enabled: true,
        instructions: 'Check charge changes.',
    };
    it.each([
        PlatformType.GITHUB,
        PlatformType.GITLAB,
        PlatformType.AZURE_REPOS,
    ])('accepts included and excluded teams on %s', (provider) => {
        expect(
            riskCriteriaProviderError(
                [
                    { ...rule, authorTeams: ['backend'] },
                    {
                        id: 'kodus-ci-build',
                        enabled: true,
                        excludedAuthorTeams: ['ops'],
                    },
                ],
                provider,
            ),
        ).toBeUndefined();
    });
    it.each([
        [PlatformType.BITBUCKET, { authorTeams: ['backend'] }],
        [PlatformType.FORGEJO, { excludedAuthorTeams: ['backend'] }],
    ])(
        'rejects team conditions on %s, even on a disabled rule',
        (provider, scope) => {
            expect(
                riskCriteriaProviderError(
                    [{ ...rule, enabled: false, ...scope }],
                    provider,
                ),
            ).toBe(
                'Author team conditions are unavailable on this provider. Use provider usernames instead.',
            );
        },
    );
    it('allows usernames on every host and needs no host for them', () => {
        for (const provider of [...Object.values(PlatformType), undefined])
            expect(
                riskCriteriaProviderError(
                    [{ ...rule, authors: ['alice'], excludedAuthors: ['bot'] }],
                    provider as PlatformType | undefined,
                ),
            ).toBeUndefined();
    });
    it('rejects team conditions when the host cannot be verified', () => {
        expect(
            riskCriteriaProviderError(
                [{ ...rule, authorTeams: ['backend'] }],
                null,
            ),
        ).toBe('Connect a code provider before adding team conditions.');
    });
});
