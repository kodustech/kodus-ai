import {
    managedHumanReviewLabelName,
    withoutManagedHumanReviewLabel,
} from './human-review-label-name';

describe('managedHumanReviewLabelName', () => {
    it.each([
        [{}, 'kody-ready-for-human-review'],
        [{ humanReviewLabelName: 'needs-human' }, 'needs-human'],
        // Switching the label off removes it: that is Kody's change too.
        [{ humanReviewLabelEnabled: false, humanReviewLabelName: 'x' }, 'x'],
        [{ humanReviewLabelName: ' padded' }, undefined],
        [{ humanReviewLabelName: 'a'.repeat(51) }, undefined],
        [{ approvalLabels: ['KODY-READY-FOR-HUMAN-REVIEW'] }, undefined],
        [
            {
                humanReviewLabelName: 'needs-human',
                approvalPolicies: [
                    {
                        id: 'p',
                        name: 'p',
                        enabled: false,
                        labels: ['Needs-Human'],
                    },
                ],
            },
            undefined,
        ],
    ] as const)('%j → %s', (config, expected) => {
        expect(managedHumanReviewLabelName(config)).toBe(expected);
    });
});

describe('withoutManagedHumanReviewLabel', () => {
    it('drops the label Kody manages in any case and keeps the others in order', () => {
        expect(
            withoutManagedHumanReviewLabel(
                ['docs', 'Kody-Ready-For-Human-Review', 'ready'],
                {},
            ),
        ).toEqual(['docs', 'ready']);
    });

    it('keeps a label the team uses as an approval condition', () => {
        expect(
            withoutManagedHumanReviewLabel(['kody-ready-for-human-review'], {
                approvalLabels: ['kody-ready-for-human-review'],
            }),
        ).toEqual(['kody-ready-for-human-review']);
    });

    it('leaves an unread label list unread', () => {
        expect(withoutManagedHumanReviewLabel(undefined, {})).toBeUndefined();
    });
});
