import { OrganizationDeletionGuard } from './organization-deletion.guard';

function make(rows: Record<string, boolean>) {
    const dataSource = {
        query: jest.fn(async (_sql: string, [ids]: [string[]]) =>
            ids
                .filter((id) => rows[id])
                .map((organizationId) => ({
                    organizationId,
                })),
        ),
    };
    return {
        dataSource,
        guard: new OrganizationDeletionGuard(dataSource as any),
    };
}

describe('OrganizationDeletionGuard', () => {
    afterEach(() => jest.useRealTimers());

    it('says whether an organization is being or has been deleted', async () => {
        const { guard } = make({ 'org-deleting': true });

        await expect(guard.isDeleting('org-deleting')).resolves.toBe(true);
        await expect(guard.isDeleting('org-live')).resolves.toBe(false);
    });

    it('never treats a missing organization id as deleting', async () => {
        const { guard, dataSource } = make({});

        await expect(guard.isDeleting(undefined)).resolves.toBe(false);
        expect(dataSource.query).not.toHaveBeenCalled();
    });

    it('caches answers briefly, then asks again', async () => {
        jest.useFakeTimers();
        const { guard, dataSource } = make({});

        await guard.isDeleting('org-1');
        await guard.isDeleting('org-1');
        expect(dataSource.query).toHaveBeenCalledTimes(1);

        jest.advanceTimersByTime(31_000);
        await guard.isDeleting('org-1');
        expect(dataSource.query).toHaveBeenCalledTimes(2);
    });

    it('filters a batch of organizations to the live ones in one query', async () => {
        const { guard, dataSource } = make({ b: true });

        await expect(guard.liveOnly(['a', 'b', 'c'])).resolves.toEqual([
            'a',
            'c',
        ]);
        expect(dataSource.query).toHaveBeenCalledTimes(1);
    });

    it('lets work through when the lookup fails: a deletion is backstopped by the runner', async () => {
        const { guard, dataSource } = make({});
        dataSource.query.mockRejectedValueOnce(new Error('db down'));

        await expect(guard.isDeleting('org-1')).resolves.toBe(false);
    });
});
