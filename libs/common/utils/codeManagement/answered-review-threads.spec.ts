import { answeredReviewThreads } from './answered-review-threads';
import { formatBitbucketPromptReply } from './bitbucket-suggestion-comment';

const ids = (answered: Map<string, unknown>) => [...answered.keys()];

describe('answeredReviewThreads', () => {
    it('keeps the threads with a reply, as strings', () => {
        expect(
            ids(
                answeredReviewThreads([
                    { rootIds: [10], replies: [{ body: 'why?' }] },
                    { rootIds: [11], replies: [] },
                ]),
            ),
        ).toEqual(['10']);
    });

    it('lists every id the root is saved under, skipping empty ones', () => {
        expect(
            ids(
                answeredReviewThreads([
                    { rootIds: [7, 'abc', null, undefined, ''], replies: [{}] },
                ]),
            ),
        ).toEqual(['7', 'abc']);
    });

    it("does not count Kody's Bitbucket prompt reply as an answer", () => {
        const prompt = { body: formatBitbucketPromptReply('fix it') };

        expect(
            ids(
                answeredReviewThreads([
                    { rootIds: [1], replies: [prompt] },
                    { rootIds: [2], replies: [prompt, { body: 'done' }] },
                ]),
            ),
        ).toEqual(['2']);
    });

    it('names who replied, leaving out Kody and replies with no author', () => {
        const answered = answeredReviewThreads([
            {
                rootIds: [1, 'disc-1'],
                replies: [
                    { body: 'intentional', author: { id: 7, handle: 'ana' } },
                    {
                        body: 'Understood.\n\n<!-- kody-codereview -->',
                        author: { id: 99, handle: 'kody' },
                    },
                    { body: 'agreed' },
                    { body: 'me too', author: { id: 8 } },
                ],
            },
        ]);
        expect(answered.get('1')).toEqual([
            { id: 7, handle: 'ana' },
            { id: 8 },
        ]);
        expect(answered.get('disc-1')).toBe(answered.get('1'));
    });

    it('still marks a thread only Kody answered, with nobody to judge', () => {
        const answered = answeredReviewThreads([
            {
                rootIds: [3],
                replies: [
                    {
                        body: 'Answer. <!-- kody-codereview -->',
                        author: { id: 99 },
                    },
                ],
            },
        ]);
        expect(answered.get('3')).toEqual([]);
    });
});
