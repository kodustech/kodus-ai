/**
 * SuggestionService — pure logic: the rank score, the review-option filter,
 * which threads get resolved, and how comment results become PR-level
 * suggestions. Built with inert deps and driven directly.
 */

import { SuggestionService } from './suggestion.service';
import { SeverityLevel } from '@libs/common/utils/enums/severityLevel.enum';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';

const svc = () =>
    new SuggestionService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
    ) as any;

describe('SuggestionService — pure logic', () => {
    describe('normalizeLabel', () => {
        it('lowercases and turns whitespace runs into single underscores', () => {
            expect(svc().normalizeLabel('Potential   Error')).toBe(
                'potential_error',
            );
        });
        it('returns an empty string for a nullish label', () => {
            expect(svc().normalizeLabel(null)).toBe('');
            expect(svc().normalizeLabel(undefined)).toBe('');
        });
    });

    describe('filterCodeSuggestionsByReviewOptions', () => {
        it('keeps only suggestions whose normalized label is enabled (=== true) in config', () => {
            const config = { security: true, code_style: false };
            const out = svc().filterCodeSuggestionsByReviewOptions(config, {
                codeSuggestions: [
                    { id: '1', label: 'Security' }, // enabled (normalized)
                    { id: '2', label: 'Code Style' }, // disabled
                    { id: '3', label: 'Maintainability' }, // absent → not true
                ],
            });
            expect(out.codeSuggestions.map((s: any) => s.id)).toEqual(['1']);
        });
    });

    describe('calculateSuggestionRankScore', () => {
        it('adds the category weight and the severity modifier', async () => {
            // security(50) + high(30) = 80
            await expect(
                svc().calculateSuggestionRankScore({
                    label: 'security',
                    severity: SeverityLevel.HIGH,
                }),
            ).resolves.toBe(80);
        });

        it('treats an unknown label or severity as a zero contribution', async () => {
            // unknown label(0) + critical(50) = 50
            await expect(
                svc().calculateSuggestionRankScore({
                    label: 'not_a_category',
                    severity: SeverityLevel.CRITICAL,
                }),
            ).resolves.toBe(50);
            // kody_rules(100) + unknown severity(0) = 100
            await expect(
                svc().calculateSuggestionRankScore({
                    label: 'kody_rules',
                    severity: 'weird' as any,
                }),
            ).resolves.toBe(100);
        });
    });
});

describe('SuggestionService — which threads get resolved', () => {
    // Only a suggestion fully implemented closes its thread: a partial still
    // leaves the developer something to do, and an unreadable status says
    // nothing about what they did.
    it('resolves the threads of delivered suggestions marked implemented, and only those', () => {
        const suggestion = (id: number, implementationStatus: unknown) => ({
            comment: { id },
            deliveryStatus: DeliveryStatus.SENT,
            implementationStatus,
        });
        const pr = {
            files: [
                {
                    suggestions: [
                        suggestion(1, 'implemented'),
                        suggestion(2, 'partially_implemented'),
                        suggestion(3, 'not_implemented'),
                        suggestion(4, 'IMPLEMENTED'),
                        suggestion(5, null),
                        suggestion(6, 'The suggestion was applied.'),
                        {
                            ...suggestion(7, 'implemented'),
                            deliveryStatus: DeliveryStatus.NOT_SENT,
                        },
                    ],
                },
            ],
        };

        expect(svc().getImplementedSuggestionsCommentIds(pr)).toEqual([1]);
    });
});

describe('SuggestionService — resolve implemented suggestions on GitLab', () => {
    const pr = {
        number: 7,
        files: [
            {
                suggestions: [
                    {
                        comment: { id: 101 },
                        deliveryStatus: DeliveryStatus.SENT,
                        implementationStatus: 'implemented',
                    },
                ],
            },
        ],
    };
    const organizationAndTeamData = {
        organizationId: 'org-1',
        teamId: 'team-1',
    };
    const repository = { id: 'repo-1', name: 'group/repo' };

    const makeService = (notes: unknown) => {
        const codeManagementService = {
            getAllCommentsInPullRequest: jest.fn().mockResolvedValue(notes),
            getPullRequestReviewComments: jest.fn().mockResolvedValue([]),
            markReviewCommentAsResolved: jest.fn().mockResolvedValue(undefined),
        };
        const service = new SuggestionService(
            {} as any,
            {
                findByNumberAndRepositoryName: jest.fn().mockResolvedValue(pr),
            } as any,
            codeManagementService as any,
            {} as any,
            {} as any,
        );
        return { service, codeManagementService };
    };

    it('finds Kody own GitLab discussion through all notes and resolves its discussion', async () => {
        const { service, codeManagementService } = makeService([
            {
                id: 101,
                threadId: 'disc-1',
                body: 'Kody finding with a marker-like phrase',
                resolved: false,
                resolvable: true,
                author: { id: 1, name: 'Kody', username: 'kody' },
            },
            {
                id: 102,
                threadId: 'disc-1',
                body: 'reply',
                resolved: false,
            },
        ]);

        await service.resolveImplementedSuggestionsOnPlatform({
            organizationAndTeamData,
            repository,
            prNumber: 7,
            platformType: PlatformType.GITLAB,
        });

        expect(
            codeManagementService.getAllCommentsInPullRequest,
        ).toHaveBeenCalledWith({
            organizationAndTeamData,
            repository: { id: repository.id, name: repository.name },
            prNumber: 7,
        });
        expect(
            codeManagementService.getPullRequestReviewComments,
        ).not.toHaveBeenCalled();
        expect(
            codeManagementService.markReviewCommentAsResolved,
        ).toHaveBeenCalledWith({
            organizationAndTeamData,
            repository,
            prNumber: 7,
            commentId: 'disc-1',
        });
    });

    it('does not resolve anything when the GitLab notes could not be read', async () => {
        const { service, codeManagementService } = makeService(null);
        const warn = jest.fn();
        (service as any).logger.warn = warn;

        await service.resolveImplementedSuggestionsOnPlatform({
            organizationAndTeamData,
            repository,
            prNumber: 7,
            platformType: PlatformType.GITLAB,
        });

        expect(
            codeManagementService.markReviewCommentAsResolved,
        ).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({
                message: expect.stringContaining(
                    'Could not read the GitLab comments',
                ),
            }),
        );
    });

    it('leaves an already resolved GitLab discussion alone', async () => {
        const { service, codeManagementService } = makeService([
            {
                id: 101,
                threadId: 'disc-1',
                body: 'Kody finding',
                resolved: true,
                resolvable: true,
            },
        ]);

        await service.resolveImplementedSuggestionsOnPlatform({
            organizationAndTeamData,
            repository,
            prNumber: 7,
            platformType: PlatformType.GITLAB,
        });

        expect(
            codeManagementService.markReviewCommentAsResolved,
        ).not.toHaveBeenCalled();
    });
});

describe('SuggestionService — transformCommentResultsToPrLevelSuggestions', () => {
    it('persists the full explanation alongside the short body', () => {
        const [saved] = svc().transformCommentResultsToPrLevelSuggestions([
            {
                comment: {
                    type: 'pr_level',
                    suggestion: {
                        id: 's-1',
                        suggestionContent: 'Short body.',
                        fullExplanation:
                            'The whole explanation, every sentence of it.',
                        oneSentenceSummary: 'Title',
                        label: 'kody_rules',
                        severity: 'high',
                    },
                },
                deliveryStatus: DeliveryStatus.SENT,
                codeReviewFeedbackData: {
                    commentId: 10,
                    pullRequestReviewId: null,
                },
            },
        ]);

        expect(saved.suggestionContent).toBe('Short body.');
        expect(saved.fullExplanation).toBe(
            'The whole explanation, every sentence of it.',
        );
    });

    it("keeps the custom agent of a single-comment agent's findings", () => {
        const agent = { id: 'ledger', name: 'Ledger', color: '#304FFE' };
        const [saved] = svc().transformCommentResultsToPrLevelSuggestions([
            {
                comment: {
                    type: 'pr_level',
                    suggestion: {
                        id: 's-2',
                        suggestionContent: 'Body.',
                        oneSentenceSummary: 'Title',
                        label: 'custom_agent',
                        severity: 'high',
                        customAgent: agent,
                    },
                },
                deliveryStatus: DeliveryStatus.SENT,
                codeReviewFeedbackData: {
                    commentId: 11,
                    pullRequestReviewId: null,
                },
            },
        ]);

        expect(saved.customAgent).toEqual(agent);
    });

    // QA M14 on #2420: the next round's repeat check matches on the file and
    // the claim before formatting, so both are saved.
    it('keeps the file and the pre-format claim of a line-less rule finding', () => {
        const [saved] = svc().transformCommentResultsToPrLevelSuggestions([
            {
                comment: {
                    type: 'pr_level',
                    suggestion: {
                        id: 's-3',
                        relevantFile: 'src/CheckinReport.cs',
                        repeatClaim: 'Lacks the qa2420_ prefix.',
                        repeatClaims: [
                            {
                                file: 'src/CheckinReport.cs',
                                claim: 'Lacks the qa2420_ prefix.',
                            },
                            { file: 'src/Other.cs', claim: 'Other lacks it.' },
                        ],
                        suggestionContent:
                            '`src/CheckinReport.cs` — Rewritten.',
                        oneSentenceSummary: 'Title',
                        label: 'kody_rules',
                        severity: 'high',
                    },
                },
                deliveryStatus: DeliveryStatus.SENT,
                codeReviewFeedbackData: {
                    commentId: 12,
                    pullRequestReviewId: null,
                },
            },
        ]);

        expect(saved).toMatchObject({
            relevantFile: 'src/CheckinReport.cs',
            repeatClaim: 'Lacks the qa2420_ prefix.',
            repeatClaims: [
                {
                    file: 'src/CheckinReport.cs',
                    claim: 'Lacks the qa2420_ prefix.',
                },
                { file: 'src/Other.cs', claim: 'Other lacks it.' },
            ],
        });
    });
});
