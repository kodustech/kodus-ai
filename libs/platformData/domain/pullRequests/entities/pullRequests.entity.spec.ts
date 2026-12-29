import { PullRequestsEntity } from './pullRequests.entity';

describe('PullRequestsEntity', () => {
    it('keeps whether the last review ran in heavy mode', () => {
        // The PR list reads the Heavy badge off the entity.
        const heavy = PullRequestsEntity.create({ heavy: true } as any);
        const balanced = PullRequestsEntity.create({ heavy: false } as any);

        expect(heavy.heavy).toBe(true);
        expect(heavy.toObject().heavy).toBe(true);
        expect(heavy.toJson().heavy).toBe(true);
        expect(balanced.heavy).toBe(false);
        expect(PullRequestsEntity.create({} as any).heavy).toBeUndefined();
    });

    it('reads a document saved with only some fields as empty lists', () => {
        // The repository returns the entity of a projected document: the
        // fields it did not ask for are absent.
        const partial = PullRequestsEntity.create({ uuid: 'pr-1' } as any);

        expect(partial.files).toEqual([]);
        expect(partial.prLevelSuggestions).toEqual([]);
        expect(partial.reviewers).toEqual([]);
        expect(partial.assignees).toEqual([]);
        expect(partial.commits).toEqual([]);
        // Nothing is invented on the way back to the store.
        expect(partial.toObject().files).toBeUndefined();
    });
});
