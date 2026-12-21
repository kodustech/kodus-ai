import { IssuesRepository } from './issues.repository';

describe('IssuesRepository.findByFilters', () => {
    it('returns an empty list when no issue matches', async () => {
        const issuesModel = {
            find: jest.fn(() => ({ exec: jest.fn(async () => []) })),
        };
        const repository = new IssuesRepository(issuesModel as any);

        await expect(
            repository.findByFilters({ organizationId: 'org-1' }),
        ).resolves.toEqual([]);
    });
});

describe('IssuesRepository.find', () => {
    it('lists what became of a deep scan finding: resolution, last commit, fix and decision', async () => {
        const doc = {
            uuid: 'i1',
            title: 'Invoices readable by anyone',
            status: 'resolved',
            resolvedAt: '2026-12-15T00:00:00.000Z',
            lastSeenCommitSha: 'aaaaaaa',
            lastMissedScanId: 'scan-2',
            verifiedFixes: [{ number: 4, url: 'https://git.example/pr/4' }],
            dismissal: undefined,
        };
        const select = jest.fn(() => ({ exec: jest.fn(async () => [doc]) }));
        const issuesModel = { find: jest.fn(() => ({ select })) };
        const repository = new IssuesRepository(issuesModel as any);

        const [issue] = await repository.find('org-1');

        expect(select).toHaveBeenCalledWith(
            expect.objectContaining({
                'resolvedAt': 1,
                'lastSeenCommitSha': 1,
                'lastMissedScanId': 1,
                'duplicateOf': 1,
                'verifiedFixes.number': 1,
                'verifiedFixes.url': 1,
                'dismissal': 1,
            }),
        );
        expect(issue).toMatchObject({
            lastMissedScanId: 'scan-2',
            lastSeenCommitSha: 'aaaaaaa',
            resolvedAt: '2026-12-15T00:00:00.000Z',
        });
    });
});
