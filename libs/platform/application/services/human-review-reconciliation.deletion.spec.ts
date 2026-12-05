import { HumanReviewReconciliationService } from './human-review-reconciliation.service';

const target = (organizationId: string) => ({
    organizationAndTeamData: { organizationId, teamId: 'team-1' },
    repository: { id: '17', name: 'sample', fullName: 'acme/sample' },
    prNumber: 9,
    providerHost: 'github.com',
});

function make(guard?: { isDeleting: jest.Mock }) {
    const db = {
        query: jest.fn().mockResolvedValue([
            { key: 'gone', target: target('org-gone') },
            { key: 'live', target: target('org-live') },
        ]),
    };
    const service = new HumanReviewReconciliationService(
        db as any,
        {} as any,
        {} as any,
        {} as any,
    );
    if (guard) (service as any).deletionGuard = guard;
    const reconcile = jest
        .spyOn(service as any, 'reconcile')
        .mockResolvedValue(undefined);
    return { service, reconcile };
}

describe('HumanReviewReconciliationService.retryDue and deleting organizations', () => {
    it('skips the pull requests of an organization being deleted', async () => {
        const { service, reconcile } = make({
            isDeleting: jest.fn(async (id: string) => id === 'org-gone'),
        });

        await service.retryDue();

        expect(reconcile).toHaveBeenCalledTimes(1);
        expect(reconcile).toHaveBeenCalledWith('live', target('org-live'));
    });

    it('reconciles every due pull request when no guard is wired', async () => {
        const { service, reconcile } = make();

        await service.retryDue();

        expect(reconcile.mock.calls.map(([key]) => key)).toEqual([
            'gone',
            'live',
        ]);
    });
});
