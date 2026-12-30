import { guardInstructionReview } from './instruction-review';

describe('guardInstructionReview', () => {
    it('replaces an order with no evidence in every text of the review', () => {
        const out = guardInstructionReview({
            summary: 'Please rotate the token. Two places match.',
            limitations: 'Make sure to delete the old key.',
            policies: [
                {
                    summary: 'You should remove the admin route.',
                    limitations: 'Only one file was read.',
                },
            ],
        });
        expect(out.summary).toMatch(/^Not checked: .*Two places match\.$/);
        expect(out.limitations).toMatch(/^Not checked: /);
        expect(out.policies![0].summary).toMatch(/^Not checked: /);
        expect(out.policies![0].limitations).toBe('Only one file was read.');
    });
});
