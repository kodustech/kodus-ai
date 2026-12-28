import { IssueStatus } from '@libs/core/infrastructure/config/types/general/issues.type';
import { LabelType } from '@libs/common/utils/codeManagement/labels';
import { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';

import { KodyIssuesTools } from './kodyIssues.tools';

describe('KodyIssuesTools organization scope', () => {
    const issues = [
        { uuid: 'own-issue', organizationId: 'org-1' },
        { uuid: 'foreign-issue', organizationId: 'victim-org' },
        {
            uuid: 'scan-issue',
            organizationId: 'org-1',
            source: 'security_scan',
        },
        {
            uuid: 'dismissed-scan-issue',
            organizationId: 'org-1',
            source: 'security_scan',
            status: IssueStatus.DISMISSED,
        },
    ];
    const issuesService = {
        // Real repository: lookup by Mongo _id, no organization filter.
        findById: jest.fn(
            async (id: string) =>
                issues.find((issue) => issue.uuid === id) ?? null,
        ),
        findOne: jest.fn(async () => {
            throw new Error('findOne({ uuid }) never matches an issue');
        }),
        updateStatus: jest.fn(async (uuid: string) => ({ uuid })),
        updateLabel: jest.fn(async (uuid: string) => ({ uuid })),
    };
    const tools = new KodyIssuesTools(issuesService as any, {} as any);

    // organizationId is what McpToolAuthorizer injects from the credential.
    const calls = {
        status: (issueId: string, organizationId?: string) =>
            tools.updateKodyIssueStatus().execute({
                issueId,
                organizationId,
                status: IssueStatus.RESOLVED,
            }),
        category: (issueId: string, organizationId?: string) =>
            tools.updateKodyIssueCategory().execute({
                issueId,
                organizationId,
                label: Object.values(LabelType)[0],
            }),
        dismiss: (issueId: string, organizationId?: string) =>
            tools.deleteKodyIssue().execute({ issueId, organizationId }),
        details: (issueId: string, organizationId?: string) =>
            tools.getKodyIssueDetails().execute({ issueId, organizationId }),
    };

    beforeEach(() => jest.clearAllMocks());

    it('leaves the dismissal of a deep scan finding to the app', async () => {
        const dismissed: any = await tools.updateKodyIssueStatus().execute({
            issueId: 'scan-issue',
            organizationId: 'org-1',
            status: IssueStatus.DISMISSED,
        });
        const closed: any = await calls.dismiss('scan-issue', 'org-1');
        const reopened: any = await tools.updateKodyIssueStatus().execute({
            issueId: 'dismissed-scan-issue',
            organizationId: 'org-1',
            status: IssueStatus.OPEN,
        });
        expect(dismissed.structuredContent.success).toBe(false);
        expect(reopened.structuredContent.success).toBe(false);
        expect(closed.structuredContent.success).toBe(false);
        expect(issuesService.updateStatus).not.toHaveBeenCalled();
    });

    it.each(Object.keys(calls))(
        '%s does not touch an issue of another organization',
        async (name) => {
            const result: any = await calls[name]('foreign-issue', 'org-1');
            expect(result.structuredContent.success).toBe(false);
            expect(result.structuredContent.data ?? null).toBeNull();
            expect(issuesService.updateStatus).not.toHaveBeenCalled();
            expect(issuesService.updateLabel).not.toHaveBeenCalled();
        },
    );

    it.each(Object.keys(calls))(
        '%s fails closed without an organization',
        async (name) => {
            const result: any = await calls[name]('own-issue');
            expect(result.structuredContent.success).toBe(false);
            expect(issuesService.updateStatus).not.toHaveBeenCalled();
            expect(issuesService.updateLabel).not.toHaveBeenCalled();
        },
    );

    it.each(Object.keys(calls))(
        '%s still works on an issue of the caller organization',
        async (name) => {
            const result: any = await calls[name]('own-issue', 'org-1');
            expect(result.structuredContent.success).toBe(true);
        },
    );
});

describe('KodyIssuesTools listKodyIssues', () => {
    const issuesService = { findByFilters: jest.fn(async () => []) };
    const tools = new KodyIssuesTools(issuesService as any, {} as any);

    beforeEach(() => jest.clearAllMocks());

    it('filters by the stored field repository.name, not repositoryName', async () => {
        await tools.listKodyIssues().execute({
            organizationId: 'org-1',
            repositoryName: 'kodus-ai',
        });

        expect(issuesService.findByFilters).toHaveBeenCalledWith({
            'organizationId': 'org-1',
            'repository.name': 'kodus-ai',
        });
    });

    it("lists only a deep scan's open findings when asked", async () => {
        await tools.listKodyIssues().execute({
            organizationId: 'org-1',
            source: 'security_scan',
            status: 'open',
        } as any);

        expect(issuesService.findByFilters).toHaveBeenCalledWith({
            organizationId: 'org-1',
            source: 'security_scan',
            status: 'open',
        });
    });

    it('omits the repository filter when no repositoryName is given', async () => {
        await tools.listKodyIssues().execute({ organizationId: 'org-1' });

        expect(issuesService.findByFilters).toHaveBeenCalledWith({
            organizationId: 'org-1',
        });
    });

    it('drops the teamId a team key pins onto the call', async () => {
        // McpToolAuthorizer fills teamId in from a team key, and no issue
        // document stores that field, so forwarding it matched nothing (#2388).
        await tools.listKodyIssues().execute({
            organizationId: 'org-1',
            teamId: 'team-7',
        } as any);

        expect(issuesService.findByFilters).toHaveBeenCalledWith({
            organizationId: 'org-1',
        });
    });

    it('keeps the declared filters next to a pinned teamId', async () => {
        await tools.listKodyIssues().execute({
            organizationId: 'org-1',
            teamId: 'team-7',
            repositoryName: 'kodus-ai',
            severity: SeverityLevel.CRITICAL,
            label: LabelType.BUG,
        } as any);

        expect(issuesService.findByFilters).toHaveBeenCalledWith({
            'organizationId': 'org-1',
            'severity': SeverityLevel.CRITICAL,
            'label': LabelType.BUG,
            'repository.name': 'kodus-ai',
        });
    });
});

describe('KodyIssuesTools deep scan readiness', () => {
    const report =
        'Orders of any customer are returned to whoever asks.\n\n**Fix**\nRotate the signing key and delete it from the history with git filter-repo.\n\nCWE-639 · found at 0123456789ab';
    const base = {
        organizationId: 'org-1',
        source: 'security_scan',
        status: 'open',
        severity: 'high',
        title: 'Order lookup skips the owner check',
        description: report,
        filePath: 'src/orders.ts',
        startLine: 12,
        endLine: 14,
        vulnerabilityClass: 'authz',
        cwe: 'CWE-639',
        occurrences: [
            {
                fingerprint: 'f2',
                title: 'Invoice lookup skips the owner check',
                filePath: 'src/invoices.ts',
                startLine: 3,
                endLine: 3,
            },
        ],
    };
    const blocked = {
        ...base,
        uuid: 'blocked',
        evidence: {
            attackPath: [
                { file: 'src/orders.ts', line: 12, note: 'id from the URL' },
            ],
            verified: false,
        },
    };
    const assumes = {
        ...base,
        uuid: 'assumes',
        evidence: {
            attackPath: [],
            verified: true,
            assumption: 'The route is public.',
        },
    };
    const proven = {
        ...base,
        uuid: 'proven',
        evidence: {
            attackPath: [],
            reproduction: { executed: true, reproduced: true },
        },
    };
    const provenAt = {
        commitSha: 'c1',
        files: [{ path: 'src/orders.ts', blob: 'b1' }],
    };
    const outdated = {
        ...base,
        uuid: 'outdated',
        evidence: {
            attackPath: [],
            reproduction: { executed: true, reproduced: true },
            provenAt,
            seenAt: {
                commitSha: 'c2',
                files: [{ path: 'src/orders.ts', blob: 'b2' }],
            },
        },
    };
    const review = {
        uuid: 'review',
        organizationId: 'org-1',
        source: 'code_review',
        title: 'Null check missing',
        description:
            'It crashes on empty input.\n\n**Fix**\nDelete the cache and rotate the key.',
        filePath: 'src/a.ts',
    };
    const all = [blocked, assumes, proven, outdated, review];
    const issuesService = {
        findById: jest.fn(
            async (id: string) => all.find((i) => i.uuid === id) ?? null,
        ),
        findByFilters: jest.fn(async () => all),
        updateStatus: jest.fn(
            async (id: string) => all.find((i) => i.uuid === id) ?? null,
        ),
        updateLabel: jest.fn(
            async (id: string) => all.find((i) => i.uuid === id) ?? null,
        ),
    };
    const tools = new KodyIssuesTools(issuesService as any, {} as any);
    const details = async (issueId: string) =>
        (
            (await tools.getKodyIssueDetails().execute({
                issueId,
                organizationId: 'org-1',
            })) as any
        ).structuredContent.data;

    const leaked = (out: unknown) =>
        [
            'Order lookup skips',
            'Orders of any customer',
            'Rotate the signing key',
            'id from the URL',
            'Invoice lookup',
            'CWE-639',
        ].filter((text) => JSON.stringify(out).includes(text));

    it('gives a blocked finding only its place and open question, on every tool that returns it', async () => {
        const one = await details('blocked');
        const list = (
            (await tools
                .listKodyIssues()
                .execute({ organizationId: 'org-1' })) as any
        ).structuredContent.data;
        const status = (
            (await tools.updateKodyIssueStatus().execute({
                issueId: 'blocked',
                organizationId: 'org-1',
                status: IssueStatus.RESOLVED,
            })) as any
        ).structuredContent.data;
        const category = (
            (await tools.updateKodyIssueCategory().execute({
                issueId: 'blocked',
                organizationId: 'org-1',
                label: Object.values(LabelType)[0],
            })) as any
        ).structuredContent.data;
        for (const out of [one, list[0], status, category]) {
            expect(leaked(out)).toEqual([]);
            expect(out.readiness.tier).toBe('blocked');
            expect(out.title).toContain(
                'Open question: at src/orders.ts:12, can someone read or change data, or run actions, they should not (authorization)?',
            );
            expect(out).toMatchObject({
                uuid: 'blocked',
                filePath: 'src/orders.ts',
                startLine: 12,
            });
        }
    });

    it('turns a fix that cannot be undone into the check-first step unless the finding is proven', async () => {
        const held = await details('assumes');
        expect(held.readiness).toEqual({
            tier: 'assumes',
            assumption: 'The route is public.',
        });
        expect(held.title).toBe(base.title);
        expect(held.description).not.toContain('Rotate the signing key');
        expect(held.description).toContain(
            'Check first that this holds: The route is public.',
        );
        expect(held.description).toContain('CWE-639 · found at 0123456789ab');

        const sure = await details('proven');
        expect(sure.readiness).toEqual({ tier: 'proven' });
        expect(sure.description).toContain('Rotate the signing key');
    });

    it('asks to check again a finding proven on code that has changed since', async () => {
        const out = await details('outdated');
        expect(out.readiness).toEqual({
            tier: 'recheck',
            recheck:
                'This was proven on an older version of src/orders.ts. The code has changed since, so the proof may no longer hold: check again that the problem is still there before acting on it.',
        });
        expect(out.title).toBe(base.title);
        expect(out.description).not.toContain('Rotate the signing key');
        expect(out.description).toContain(
            'Check first: the proof is from an older version of the code at src/orders.ts:12.',
        );
    });

    it('returns a code review issue as it is', async () => {
        expect(await details('review')).toEqual(review);
        const list = (
            (await tools
                .listKodyIssues()
                .execute({ organizationId: 'org-1' })) as any
        ).structuredContent.data;
        expect(list.at(-1)).toEqual(review);
    });
});
