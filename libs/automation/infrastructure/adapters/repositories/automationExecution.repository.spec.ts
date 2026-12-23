import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { AutomationExecutionEntity } from '@libs/automation/domain/automationExecution/entities/automation-execution.entity';

import { AutomationExecutionRepository } from './automationExecution.repository';

const makeRepository = () => {
    const subQuery = {
        select: jest.fn().mockReturnThis(),
        from: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getQuery: jest.fn().mockReturnValue('(SELECT 1)'),
    };
    const queryBuilder = {
        subQuery: jest.fn().mockReturnValue(subQuery),
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        addGroupBy: jest.fn().mockReturnThis(),
        setParameters: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(null),
        getMany: jest.fn().mockResolvedValue([]),
        getRawMany: jest.fn().mockResolvedValue([]),
        getExists: jest.fn().mockResolvedValue(false),
    };
    const typeormRepository = {
        createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
        find: jest.fn().mockResolvedValue([]),
    };
    const repository = new AutomationExecutionRepository(
        typeormRepository as any,
    );
    return { repository, queryBuilder, subQuery, typeormRepository };
};

describe('AutomationExecutionRepository.findLatestExecutionByFilters', () => {
    it('matches any of the values when a filter is a list', async () => {
        const { repository, queryBuilder } = makeRepository();

        await repository.findLatestExecutionByFilters({
            status: ['success', 'partial_error'],
        });

        expect(queryBuilder.andWhere).toHaveBeenCalledWith(
            'automation_execution.status IN (:...status)',
            { status: ['success', 'partial_error'] },
        );
    });

    it('keeps equality for a single value and for an entity reference', async () => {
        const { repository, queryBuilder } = makeRepository();

        await repository.findLatestExecutionByFilters({
            status: 'success',
            teamAutomation: { uuid: 'team-automation-1' },
        });

        expect(queryBuilder.andWhere).toHaveBeenCalledWith(
            'automation_execution.status = :status',
            { status: 'success' },
        );
        expect(queryBuilder.andWhere).toHaveBeenCalledWith(
            'automation_execution.teamAutomation = :teamAutomation',
            { teamAutomation: 'team-automation-1' },
        );
    });

    it('returns the most recent match as an entity', async () => {
        const { repository, queryBuilder } = makeRepository();
        queryBuilder.getOne.mockResolvedValueOnce({
            uuid: 'execution-newest',
            createdAt: new Date('2025-06-11T10:00:00Z'),
            status: AutomationStatus.SUCCESS,
        });

        const result = await repository.findLatestExecutionByFilters({
            status: AutomationStatus.SUCCESS,
        });

        expect(queryBuilder.orderBy).toHaveBeenCalledWith(
            'automation_execution.createdAt',
            'DESC',
        );
        expect(result).toBeInstanceOf(AutomationExecutionEntity);
        expect(result.uuid).toBe('execution-newest');
    });
});

describe('AutomationExecutionRepository.find', () => {
    it('passes compound filters through and loads the execution relations', async () => {
        const { repository, typeormRepository } = makeRepository();
        const filter = {
            teamAutomation: { uuid: 'team-automation-1' },
            pullRequestNumber: 123,
            repositoryId: 'repo-1',
            status: AutomationStatus.IN_PROGRESS,
        };

        await repository.find(filter as any);

        expect(typeormRepository.find).toHaveBeenCalledWith(
            expect.objectContaining({
                where: filter,
                relations: {
                    teamAutomation: true,
                    codeReviewExecutions: true,
                },
            }),
        );
    });

    it('joins the team and its organization only when the filter reaches them', async () => {
        const { repository, typeormRepository } = makeRepository();

        await repository.find({
            teamAutomation: { team: { uuid: 'team-1' } },
        } as any);
        await repository.find({
            teamAutomation: {
                team: { organization: { uuid: 'org-1' } },
            },
        } as any);

        expect(typeormRepository.find.mock.calls[0][0].relations).toEqual({
            teamAutomation: { team: true },
            codeReviewExecutions: true,
        });
        expect(typeormRepository.find.mock.calls[1][0].relations).toEqual({
            teamAutomation: { team: { organization: true } },
            codeReviewExecutions: true,
        });
    });
});

describe('AutomationExecutionRepository.findByPeriodAndTeamAutomationId', () => {
    const start = new Date('2026-03-01T00:00:00.000Z');
    const end = new Date('2026-03-08T00:00:00.000Z');

    it('uses IN for a list of statuses and equality for a single one', async () => {
        const list = makeRepository();
        await list.repository.findByPeriodAndTeamAutomationId(
            start,
            end,
            'team-automation-1',
            [AutomationStatus.SUCCESS, AutomationStatus.IN_PROGRESS],
        );
        expect(list.queryBuilder.andWhere).toHaveBeenCalledWith(
            'automation_execution.status IN (:...statuses)',
            {
                statuses: [
                    AutomationStatus.SUCCESS,
                    AutomationStatus.IN_PROGRESS,
                ],
            },
        );

        const single = makeRepository();
        await single.repository.findByPeriodAndTeamAutomationId(
            start,
            end,
            'team-automation-1',
            AutomationStatus.SUCCESS,
        );
        expect(single.queryBuilder.andWhere).toHaveBeenCalledWith(
            'automation_execution.status = :status',
            { status: AutomationStatus.SUCCESS },
        );
    });
});

describe('AutomationExecutionRepository.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId', () => {
    it('excludes in-progress pairs, drops invalid refs and marks only scope-decided PRs as zero-comment candidates', async () => {
        const { repository, queryBuilder, subQuery } = makeRepository();
        queryBuilder.getRawMany.mockResolvedValue([
            {
                repositoryId: 'repo-1',
                pullRequestNumber: '7',
                mayAllowNoComments: true,
                kodyApproved: true,
            },
            {
                repositoryId: 'repo-1',
                pullRequestNumber: 8,
                mayAllowNoComments: null,
                kodyApproved: null,
            },
            { repositoryId: '', pullRequestNumber: '56' },
            { repositoryId: 'repo-c', pullRequestNumber: 'NaN' },
        ]);

        await expect(
            repository.findEligiblePullRequestRefsForApprovalByPeriodAndTeamAutomationId(
                new Date('2026-10-01'),
                new Date('2026-10-08'),
                'team-automation-1',
            ),
        ).resolves.toEqual([
            {
                repositoryId: 'repo-1',
                pullRequestNumber: 7,
                mayAllowNoComments: true,
                kodyApproved: true,
            },
            {
                repositoryId: 'repo-1',
                pullRequestNumber: 8,
                mayAllowNoComments: false,
                kodyApproved: false,
            },
        ]);

        // The in-progress exclusion is not bounded by the period.
        expect(subQuery.where).toHaveBeenCalledWith(
            'in_progress.team_automation_id = :teamAutomationId',
        );
        expect(subQuery.where).not.toHaveBeenCalledWith(
            expect.stringContaining('createdAt BETWEEN'),
        );
        expect(queryBuilder.andWhere).toHaveBeenCalledWith(
            expect.stringContaining('NOT EXISTS'),
        );
        expect(queryBuilder.addSelect).toHaveBeenCalledWith(
            expect.stringContaining("'approvalDecision'->>'kind'"),
            'mayAllowNoComments',
        );
        // #3101: any run in the window whose approval was Kody's own.
        expect(queryBuilder.addSelect).toHaveBeenCalledWith(
            `BOOL_OR(("success"."dataExecution"->'kodyApproved') IS NOT NULL OR ("success"."dataExecution"->'approvalDecision'->>'kind') = 'approve' OR ("success"."dataExecution"->'approvalDecision'->>'alreadyApproved') = 'true' OR ("success"."dataExecution"->'approvalRecheck'->>'kind') = 'approve' OR ("success"."dataExecution"->'approvalRecheck'->'lastApproved') IS NOT NULL)`,
            'kodyApproved',
        );
        expect(queryBuilder.setParameters).toHaveBeenCalledWith(
            expect.objectContaining({
                teamAutomationId: 'team-automation-1',
                reviewStatuses: [
                    AutomationStatus.SUCCESS,
                    AutomationStatus.PARTIAL_ERROR,
                ],
                inProgressStatus: AutomationStatus.IN_PROGRESS,
                allowNoCommentKinds: ['approve', 'hold', 'out-of-scope'],
            }),
        );
        expect(queryBuilder.andWhere).toHaveBeenCalledWith(
            'success.status IN (:...reviewStatuses)',
        );
    });
});

describe('AutomationExecutionRepository.findEligiblePullRequestRefForApproval', () => {
    it('reads one PR with no period, under the same review and in-progress rules', async () => {
        const { repository, queryBuilder, subQuery } = makeRepository();
        queryBuilder.getRawMany.mockResolvedValue([
            {
                repositoryId: 'repo-1',
                pullRequestNumber: '7',
                mayAllowNoComments: true,
                kodyApproved: true,
            },
        ]);

        await expect(
            repository.findEligiblePullRequestRefForApproval(
                'team-automation-1',
                'repo-1',
                7,
            ),
        ).resolves.toEqual({
            repositoryId: 'repo-1',
            pullRequestNumber: 7,
            mayAllowNoComments: true,
            kodyApproved: true,
        });

        expect(queryBuilder.select.mock.calls).toEqual([
            ['"success"."repositoryId"', 'repositoryId'],
        ]);
        expect(queryBuilder.addSelect.mock.calls).toEqual([
            ['"success"."pullRequestNumber"', 'pullRequestNumber'],
            [
                `BOOL_OR(("success"."dataExecution"->'approvalDecision'->>'kind') IN (:...allowNoCommentKinds))`,
                'mayAllowNoComments',
            ],
            [
                `BOOL_OR(("success"."dataExecution"->'kodyApproved') IS NOT NULL OR ("success"."dataExecution"->'approvalDecision'->>'kind') = 'approve' OR ("success"."dataExecution"->'approvalDecision'->>'alreadyApproved') = 'true' OR ("success"."dataExecution"->'approvalRecheck'->>'kind') = 'approve' OR ("success"."dataExecution"->'approvalRecheck'->'lastApproved') IS NOT NULL)`,
                'kodyApproved',
            ],
        ]);

        expect(queryBuilder.where.mock.calls).toEqual([
            ['success.team_automation_id = :teamAutomationId'],
        ]);
        expect(queryBuilder.andWhere.mock.calls).toEqual([
            ['success.status IN (:...reviewStatuses)'],
            ['"success"."repositoryId" IS NOT NULL'],
            ['"success"."pullRequestNumber" IS NOT NULL'],
            ['"success"."repositoryId" = :repositoryId'],
            ['"success"."pullRequestNumber" = :pullRequestNumber'],
            ['NOT EXISTS ((SELECT 1))'],
        ]);
        expect(subQuery.select).toHaveBeenCalledWith('1');
        expect(subQuery.where.mock.calls).toEqual([
            ['in_progress.team_automation_id = :teamAutomationId'],
        ]);
        expect(subQuery.andWhere.mock.calls).toEqual([
            ['in_progress.status = :inProgressStatus'],
            ['"in_progress"."repositoryId" IS NOT NULL'],
            ['"in_progress"."pullRequestNumber" IS NOT NULL'],
            ['"in_progress"."repositoryId" = "success"."repositoryId"'],
            [
                '"in_progress"."pullRequestNumber" = "success"."pullRequestNumber"',
            ],
        ]);
        expect(queryBuilder.groupBy).toHaveBeenCalledWith(
            '"success"."repositoryId"',
        );
        expect(queryBuilder.addGroupBy).toHaveBeenCalledWith(
            '"success"."pullRequestNumber"',
        );
        expect(queryBuilder.setParameters).toHaveBeenCalledTimes(1);
        expect(queryBuilder.setParameters).toHaveBeenCalledWith({
            repositoryId: 'repo-1',
            pullRequestNumber: 7,
            teamAutomationId: 'team-automation-1',
            reviewStatuses: [
                AutomationStatus.SUCCESS,
                AutomationStatus.PARTIAL_ERROR,
            ],
            inProgressStatus: AutomationStatus.IN_PROGRESS,
            allowNoCommentKinds: ['approve', 'hold', 'out-of-scope'],
        });
    });

    it('answers null when the query finds no eligible PR', async () => {
        const { repository } = makeRepository();

        await expect(
            repository.findEligiblePullRequestRefForApproval(
                'team-automation-1',
                'repo-1',
                7,
            ),
        ).resolves.toBeNull();
    });
});

describe('AutomationExecutionRepository.hasPullRequestExecutionWithDataKey', () => {
    const params = {
        teamAutomationId: 'ta-1',
        repositoryId: 'repo-1',
        pullRequestNumber: 42,
        key: 'licenseNoticePostedAt',
    };

    it('looks for the key on any execution of that PR', async () => {
        const { repository, queryBuilder } = makeRepository();

        await repository.hasPullRequestExecutionWithDataKey(params);

        expect(queryBuilder.where).toHaveBeenCalledWith(
            'automation_execution.team_automation_id = :teamAutomationId',
            { teamAutomationId: 'ta-1' },
        );
        expect(queryBuilder.andWhere).toHaveBeenCalledWith(
            'automation_execution.repositoryId = :repositoryId',
            { repositoryId: 'repo-1' },
        );
        expect(queryBuilder.andWhere).toHaveBeenCalledWith(
            'automation_execution.pullRequestNumber = :pullRequestNumber',
            { pullRequestNumber: 42 },
        );
        expect(queryBuilder.andWhere).toHaveBeenCalledWith(
            '"automation_execution"."dataExecution"->>:key IS NOT NULL',
            { key: 'licenseNoticePostedAt' },
        );
        expect(queryBuilder.getExists).toHaveBeenCalled();
    });
});

describe('CLI history count', () => {
    it.each([
        [0, 0, 0, 0],
        [0, 1, 1, 0],
        [2, 1, 3, 0],
        [0, 2, 3, 1],
        [4, 0, 3, 1],
        [2, 2, 6, 1],
    ])(
        'offset %i with %i rows gives %i using %i counts',
        async (skip, rows, total, counts) => {
            const { repository, queryBuilder } = makeRepository();
            const getRawOne = jest
                .fn()
                .mockResolvedValue({ cnt: String(total) });
            const page = {
                ...queryBuilder,
                addOrderBy: jest.fn().mockReturnThis(),
                limit: jest.fn().mockReturnThis(),
                offset: jest.fn().mockReturnThis(),
            };
            const leftJoin = jest.fn().mockReturnThis();
            const clone = jest.fn().mockReturnValue(page);
            Object.assign(queryBuilder, {
                leftJoin,
                clone,
                getRawOne,
            });
            queryBuilder.getMany.mockResolvedValue(
                Array.from({ length: rows }, (_, i) => ({ uuid: String(i) })),
            );
            const result =
                await repository.findCliReviewExecutionsByOrganization({
                    organizationAndTeamData: {
                        organizationId: 'org',
                        teamId: 'team',
                    },
                    repositoryId: 'repo',
                    userEmail: 'user@example.com',
                    since: new Date(0),
                    skip,
                    take: 2,
                });
            expect(result.total).toBe(total);
            expect(result.data).toHaveLength(rows);
            expect(getRawOne).toHaveBeenCalledTimes(counts);
            expect(leftJoin.mock.calls).toEqual([
                ['automation_execution.teamAutomation', 'teamAutomation'],
                ['teamAutomation.team', 'team'],
                ['team.organization', 'organization'],
            ]);
            expect(queryBuilder.where.mock.calls).toEqual([
                ['automation_execution.origin = :origin', { origin: 'cli' }],
            ]);
            expect(
                queryBuilder.andWhere.mock.calls.map(([sql, params]) => [
                    sql.replace(/\s+/g, ' '),
                    params,
                ]),
            ).toEqual([
                [
                    `(organization.uuid = :organizationId OR "automation_execution"."dataExecution"->'organizationAndTeamData'->>'organizationId' = :organizationId::text)`,
                    { organizationId: 'org' },
                ],
                [
                    `(team.uuid = :teamId OR "automation_execution"."dataExecution"->'organizationAndTeamData'->>'teamId' = :teamId::text)`,
                    { teamId: 'team' },
                ],
                [
                    'automation_execution.repositoryId = :repositoryId',
                    { repositoryId: 'repo' },
                ],
                [
                    `"automation_execution"."dataExecution"->>'userEmail' = :userEmail`,
                    { userEmail: 'user@example.com' },
                ],
                [
                    'automation_execution.createdAt >= :since',
                    { since: new Date(0) },
                ],
            ]);
            expect(queryBuilder.select.mock.calls).toEqual([
                [
                    [
                        'automation_execution.uuid',
                        'automation_execution.createdAt',
                        'automation_execution.updatedAt',
                        'automation_execution.status',
                        'automation_execution.errorMessage',
                        'automation_execution.origin',
                        'automation_execution.repositoryId',
                        'automation_execution.dataExecution',
                        'teamAutomation.uuid',
                        'team.uuid',
                        'team.name',
                    ],
                ],
                ...(counts ? [['COUNT(*)', 'cnt']] : []),
            ]);
            expect(clone).toHaveBeenCalledTimes(1);
            expect(
                queryBuilder.andWhere.mock.invocationCallOrder.at(-1),
            ).toBeLessThan(clone.mock.invocationCallOrder[0]);
            expect(page.orderBy.mock.calls).toEqual([
                ['automation_execution.createdAt', 'DESC'],
            ]);
            expect(page.addOrderBy.mock.calls).toEqual([
                ['automation_execution.uuid', 'ASC'],
            ]);
            expect(page.offset.mock.calls).toEqual([[skip]]);
            expect(page.limit.mock.calls).toEqual([[2]]);
            expect(page.getMany).toHaveBeenCalledTimes(1);
        },
    );
});
