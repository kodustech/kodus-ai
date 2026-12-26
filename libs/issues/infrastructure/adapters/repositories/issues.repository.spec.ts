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

        expect(issuesModel.find.mock.calls).toEqual([
            [{ organizationId: 'org-1' }],
        ]);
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

describe('IssuesRepository.findNewScanFindingOwners', () => {
    it('reads the open findings first reported since the scan started, with owner and readiness', async () => {
        const exec = jest.fn(async () => [
            {
                uuid: 'i1',
                filePath: 'src/a.ts',
                vulnerabilityClass: 'authz',
                startLine: 3,
                owner: { gitId: '', username: 'alice', email: 'a@x.io' },
                evidence: { verified: true },
            },
        ]);
        const limit = jest.fn(() => ({ lean: () => ({ exec }) }));
        const find = jest.fn(() => ({ limit }));
        const repository = new IssuesRepository({ find } as any);

        const rows = await repository.findNewScanFindingOwners({
            organizationId: 'org',
            repositoryPlatform: 'github' as any,
            repositoryHost: 'github.com',
            repositoryId: '1',
            since: '2026-12-15T10:00:00.000Z',
        });

        const [filter, projection] = find.mock.calls[0] as unknown[] as [
            Record<string, unknown>,
            Record<string, unknown>,
        ];
        expect(filter).toEqual({
            'organizationId': 'org',
            'repository.platform': 'github',
            'repository.host': 'github.com',
            'repository.id': '1',
            'source': 'security_scan',
            'status': 'open',
            // Issues carry schema timestamps: a string would match nothing.
            'createdAt': { $gte: new Date('2026-12-15T10:00:00.000Z') },
            'duplicateOf': { $exists: false },
        });
        expect(projection).toEqual({
            'uuid': 1,
            'filePath': 1,
            'vulnerabilityClass': 1,
            'startLine': 1,
            'owner': 1,
            'evidence.verified': 1,
            'evidence.reproduction.executed': 1,
            'evidence.reproduction.reproduced': 1,
            'evidence.assumption': 1,
        });
        expect(limit).toHaveBeenCalledWith(500);
        expect(rows).toEqual([
            expect.objectContaining({
                uuid: 'i1',
                owner: expect.objectContaining({ email: 'a@x.io' }),
            }),
        ]);
    });
});
