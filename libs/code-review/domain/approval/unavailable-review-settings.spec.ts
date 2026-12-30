import { unavailableReviewSettings } from './unavailable-review-settings';

describe('unavailableReviewSettings', () => {
    it('drops the review settings and says why', () => {
        expect(
            unavailableReviewSettings(
                { approvalLabels: ['ready'], ignorePaths: ['dist/**'] },
                'Risk or approval settings are invalid',
            ),
        ).toEqual({
            ignorePaths: ['dist/**'],
            reviewSettingsError: 'Risk or approval settings are invalid',
        });
    });

    it.each([[{ users: ['42'] }], [{ teams: ['leads'] }], [{ users: 'ana' }]])(
        'marks a dropped list of who can dismiss findings (%j) as unreadable',
        (findingDismissal) => {
            const safe = unavailableReviewSettings(
                { findingDismissal } as object,
                'invalid',
            );
            expect(safe).toEqual({
                reviewSettingsError: 'invalid',
                findingDismissalUnreadable: true,
            });
        },
    );

    it.each([[undefined], [{ users: [], teams: [] }], [{}]])(
        'leaves no mark when the source listed nobody (%j)',
        (findingDismissal) => {
            const safe = unavailableReviewSettings(
                findingDismissal === undefined ? {} : { findingDismissal },
                'invalid',
            );
            expect(safe).toEqual({ reviewSettingsError: 'invalid' });
        },
    );
});
