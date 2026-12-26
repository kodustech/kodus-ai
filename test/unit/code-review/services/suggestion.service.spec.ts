import { LLM_ANALYSIS_SERVICE_TOKEN } from '@/code-review/infrastructure/adapters/services/llmAnalysis.service';
import { SuggestionService } from '@/code-review/infrastructure/adapters/services/suggestion.service';
import { CommentResult } from '@/core/infrastructure/config/types/general/codeReview.type';
import { CodeManagementService } from '@/platform/infrastructure/adapters/services/codeManagement.service';
import { PULL_REQUESTS_SERVICE_TOKEN } from '@/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import { DeliveryStatus } from '@/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import { ImplementationStatus } from '@/platformData/domain/pullRequests/enums/implementationStatus.enum';
import { PriorityStatus } from '@/platformData/domain/pullRequests/enums/priorityStatus.enum';
import { CacheService } from '@libs/core/cache/cache.service';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { PermissionValidationService } from '@libs/ee/shared/services/permissionValidation.service';
import { LLM_TASK } from '@libs/llm/byok-config';
import { Test, TestingModule } from '@nestjs/testing';

describe('SuggestionService', () => {
    let service: SuggestionService;

    const mockAIAnalysisService = {
        checkSuggestionImplementation: jest.fn(),
        severityAnalysisAssignment: jest.fn(),
        filterSuggestionsSafeGuard: jest.fn(),
    };

    const mockPullRequestService = {
        updateSuggestion: jest.fn(),
        updateSuggestionsOfPullRequest: jest.fn(),
        findByNumberAndRepositoryName: jest.fn(),
    };

    const mockCodeManagementService = {
        getPullRequestReviewThreads: jest.fn(),
        getPullRequestReviewComments: jest.fn(),
        getAllCommentsInPullRequest: jest.fn(),
        markReviewCommentAsResolved: jest.fn(),
    };

    const mockOrganizationAndTeamData = {
        organizationId: 'org-123',
        teamId: 'team-456',
    };

    // getFromCache returns undefined (cache miss) so the review-thread path
    // still exercises the real provider call the tests assert on.
    const mockCacheService = {
        getFromCache: jest.fn(),
        addToCache: jest.fn(),
    };

    const mockPermissionValidationService = {
        resolveTaskSlot: jest.fn().mockResolvedValue(undefined),
    };

    beforeEach(async () => {
        const module: TestingModule = await Test.createTestingModule({
            providers: [
                SuggestionService,
                {
                    provide: LLM_ANALYSIS_SERVICE_TOKEN,
                    useValue: mockAIAnalysisService,
                },
                {
                    provide: PULL_REQUESTS_SERVICE_TOKEN,
                    useValue: mockPullRequestService,
                },
                {
                    provide: CodeManagementService,
                    useValue: mockCodeManagementService,
                },
                {
                    provide: CacheService,
                    useValue: mockCacheService,
                },
                {
                    provide: PermissionValidationService,
                    useValue: mockPermissionValidationService,
                },
            ],
        }).compile();

        service = module.get<SuggestionService>(SuggestionService);
        jest.clearAllMocks();
    });

    describe('filterSuggestionsCodeDiff', () => {
        it('should filter suggestions that match modified lines', () => {
            // The format expected by extractLinesFromDiffHunk is: "NUMBER +content" or "NUMBER -content"
            const patchWithLinesStr = `@@ -10,5 +10,10 @@
__new hunk__
10 +function test() {
11 +    const x = 1;
12 +    const y = 2;
13 +    const z = 3;
14 +}`;

            const suggestions = [
                { id: '1', relevantLinesStart: 10, relevantLinesEnd: 12 }, // within range 10-14
                { id: '2', relevantLinesStart: 50, relevantLinesEnd: 55 }, // outside range
                { id: '3', relevantLinesStart: 8, relevantLinesEnd: 11 }, // partially within
            ];

            const result = service.filterSuggestionsCodeDiff(
                patchWithLinesStr,
                suggestions as any,
            );

            // Suggestions 1 and 3 overlap with the modified range (10-14)
            expect(result.length).toBe(2);
            expect(result.find((s) => s.id === '1')).toBeDefined();
            expect(result.find((s) => s.id === '3')).toBeDefined();
            expect(result.find((s) => s.id === '2')).toBeUndefined();
        });

        it('should return empty array for no matching suggestions', () => {
            const patchWithLinesStr = `@@ -1,5 +1,5 @@
1: const a = 1;`;

            const suggestions = [
                { id: '1', relevantLinesStart: 100, relevantLinesEnd: 105 },
            ];

            const result = service.filterSuggestionsCodeDiff(
                patchWithLinesStr,
                suggestions as any,
            );

            expect(result).toHaveLength(0);
        });

        it('should handle undefined suggestions', () => {
            const patchWithLinesStr = `@@ -1,5 +1,5 @@`;

            const result = service.filterSuggestionsCodeDiff(
                patchWithLinesStr,
                undefined as any,
            );

            expect(result).toBeUndefined();
        });
    });

    describe('checkImplementedSuggestions', () => {
        // A BYOK org's code goes only to the model it configured: the check runs
        // on the org's code review slot, never on a model of its own.
        it("resolves the org's BYOK slot for LLM_TASK.codeReview and forwards it to the model call", async () => {
            const byokConfig = {
                provider: 'openai',
                model: 'gpt-4o',
            } as any;
            mockPermissionValidationService.resolveTaskSlot.mockResolvedValueOnce(
                byokConfig,
            );
            mockAIAnalysisService.checkSuggestionImplementation = jest
                .fn()
                .mockResolvedValue({ verdicts: [], unmeasured: [] });

            await service.checkImplementedSuggestions({
                organizationAndTeamData: mockOrganizationAndTeamData as any,
                prNumber: 42,
                changedFiles: [{ filename: 'test.ts', patch: '@@ -1 +1 @@' }],
                savedSuggestions: [
                    {
                        id: 'sug-1',
                        relevantFile: 'test.ts',
                        deliveryStatus: 'sent',
                        implementationStatus: 'not_implemented',
                    } as any,
                ],
            });

            expect(
                mockPermissionValidationService.resolveTaskSlot,
            ).toHaveBeenCalledWith(
                mockOrganizationAndTeamData,
                LLM_TASK.codeReview,
            );
            expect(
                mockAIAnalysisService.checkSuggestionImplementation,
            ).toHaveBeenCalledWith(
                expect.objectContaining({ byokConfig, prNumber: 42 }),
            );
        });
    });

    describe('extractRepriorizedSuggestions', () => {
        it('should extract repriorized suggestions from comment results', () => {
            const suggestion1 = {
                id: 's1',
                priorityStatus: PriorityStatus.REPRIORIZED,
                label: 'security',
            };
            const suggestion2 = {
                id: 's2',
                priorityStatus: PriorityStatus.PRIORITIZED,
                label: 'code_style',
            };

            const commentResults: CommentResult[] = [
                {
                    comment: { suggestion: suggestion1 } as any,
                    deliveryStatus: DeliveryStatus.SENT,
                    codeReviewFeedbackData: {
                        commentId: 123,
                        pullRequestReviewId: 456,
                        suggestionId: 's1',
                    },
                },
                {
                    comment: { suggestion: suggestion2 } as any,
                    deliveryStatus: DeliveryStatus.SENT,
                    codeReviewFeedbackData: {
                        commentId: 789,
                        pullRequestReviewId: 456,
                        suggestionId: 's2',
                    },
                },
            ];

            const discardedSuggestions = [
                {
                    id: 's1',
                    priorityStatus: PriorityStatus.DISCARDED_BY_QUANTITY,
                    label: 'security',
                },
                {
                    id: 's3',
                    priorityStatus: PriorityStatus.DISCARDED_BY_SEVERITY,
                    label: 'maintainability',
                },
            ];

            const result = service.extractRepriorizedSuggestions(
                commentResults,
                discardedSuggestions,
            );

            expect(result.repriorizedSuggestions).toHaveLength(1);
            expect(result.repriorizedSuggestions[0].id).toBe('s1');
            expect(result.repriorizedSuggestions[0].deliveryStatus).toBe(
                DeliveryStatus.SENT,
            );
            expect(result.repriorizedSuggestions[0].implementationStatus).toBe(
                ImplementationStatus.NOT_IMPLEMENTED,
            );
            expect(result.repriorizedSuggestions[0].comment).toEqual({
                id: 123,
                pullRequestReviewId: 456,
            });

            expect(result.filteredDiscardedSuggestions).toHaveLength(1);
            expect(result.filteredDiscardedSuggestions[0].id).toBe('s3');
        });

        it('should return empty repriorized array when no repriorized suggestions exist', () => {
            const suggestion1 = {
                id: 's1',
                priorityStatus: PriorityStatus.PRIORITIZED,
            };

            const commentResults: CommentResult[] = [
                {
                    comment: { suggestion: suggestion1 } as any,
                    deliveryStatus: DeliveryStatus.SENT,
                    codeReviewFeedbackData: {
                        commentId: 123,
                        pullRequestReviewId: 456,
                        suggestionId: 's1',
                    },
                },
            ];

            const discardedSuggestions = [
                {
                    id: 's2',
                    priorityStatus: PriorityStatus.DISCARDED_BY_QUANTITY,
                },
            ];

            const result = service.extractRepriorizedSuggestions(
                commentResults,
                discardedSuggestions,
            );

            expect(result.repriorizedSuggestions).toHaveLength(0);
            expect(result.filteredDiscardedSuggestions).toHaveLength(1);
        });

        it('should not extract repriorized suggestions that failed to send', () => {
            const suggestion1 = {
                id: 's1',
                priorityStatus: PriorityStatus.REPRIORIZED,
            };

            const commentResults: CommentResult[] = [
                {
                    comment: { suggestion: suggestion1 } as any,
                    deliveryStatus: DeliveryStatus.FAILED,
                },
            ];

            const discardedSuggestions = [
                {
                    id: 's1',
                    priorityStatus: PriorityStatus.DISCARDED_BY_QUANTITY,
                },
            ];

            const result = service.extractRepriorizedSuggestions(
                commentResults,
                discardedSuggestions,
            );

            expect(result.repriorizedSuggestions).toHaveLength(0);
            expect(result.filteredDiscardedSuggestions).toHaveLength(1);
        });

        it('should handle empty comment results', () => {
            const discardedSuggestions = [
                {
                    id: 's1',
                    priorityStatus: PriorityStatus.DISCARDED_BY_QUANTITY,
                },
            ];

            const result = service.extractRepriorizedSuggestions(
                [],
                discardedSuggestions,
            );

            expect(result.repriorizedSuggestions).toHaveLength(0);
            expect(result.filteredDiscardedSuggestions).toHaveLength(1);
        });

        it('should handle empty discarded suggestions', () => {
            const suggestion1 = {
                id: 's1',
                priorityStatus: PriorityStatus.REPRIORIZED,
            };

            const commentResults: CommentResult[] = [
                {
                    comment: { suggestion: suggestion1 } as any,
                    deliveryStatus: DeliveryStatus.SENT,
                    codeReviewFeedbackData: {
                        commentId: 123,
                        pullRequestReviewId: 456,
                        suggestionId: 's1',
                    },
                },
            ];

            const result = service.extractRepriorizedSuggestions(
                commentResults,
                [],
            );

            expect(result.repriorizedSuggestions).toHaveLength(1);
            expect(result.filteredDiscardedSuggestions).toHaveLength(0);
        });

        it('should preserve existing comment data when extracting repriorized suggestions', () => {
            const suggestion1 = {
                id: 's1',
                priorityStatus: PriorityStatus.REPRIORIZED,
                comment: { existingField: 'value' },
            };

            const commentResults: CommentResult[] = [
                {
                    comment: { suggestion: suggestion1 } as any,
                    deliveryStatus: DeliveryStatus.SENT,
                    codeReviewFeedbackData: {
                        commentId: 123,
                        pullRequestReviewId: 456,
                        suggestionId: 's1',
                    },
                },
            ];

            const result = service.extractRepriorizedSuggestions(
                commentResults,
                [],
            );

            expect(result.repriorizedSuggestions[0].comment).toEqual({
                existingField: 'value',
                id: 123,
                pullRequestReviewId: 456,
            });
        });

        it('should handle repriorized suggestion without codeReviewFeedbackData', () => {
            const suggestion1 = {
                id: 's1',
                priorityStatus: PriorityStatus.REPRIORIZED,
                comment: { originalId: 999 },
            };

            const commentResults: CommentResult[] = [
                {
                    comment: { suggestion: suggestion1 } as any,
                    deliveryStatus: DeliveryStatus.SENT,
                    // No codeReviewFeedbackData
                },
            ];

            const result = service.extractRepriorizedSuggestions(
                commentResults,
                [],
            );

            expect(result.repriorizedSuggestions).toHaveLength(1);
            expect(result.repriorizedSuggestions[0].comment).toEqual({
                originalId: 999,
            });
        });

        it('should filter out multiple repriorized suggestions from discarded', () => {
            const suggestion1 = {
                id: 's1',
                priorityStatus: PriorityStatus.REPRIORIZED,
            };
            const suggestion2 = {
                id: 's2',
                priorityStatus: PriorityStatus.REPRIORIZED,
            };

            const commentResults: CommentResult[] = [
                {
                    comment: { suggestion: suggestion1 } as any,
                    deliveryStatus: DeliveryStatus.SENT,
                    codeReviewFeedbackData: {
                        commentId: 1,
                        pullRequestReviewId: 1,
                        suggestionId: 's1',
                    },
                },
                {
                    comment: { suggestion: suggestion2 } as any,
                    deliveryStatus: DeliveryStatus.SENT,
                    codeReviewFeedbackData: {
                        commentId: 2,
                        pullRequestReviewId: 1,
                        suggestionId: 's2',
                    },
                },
            ];

            const discardedSuggestions = [
                {
                    id: 's1',
                    priorityStatus: PriorityStatus.DISCARDED_BY_QUANTITY,
                },
                {
                    id: 's2',
                    priorityStatus: PriorityStatus.DISCARDED_BY_QUANTITY,
                },
                {
                    id: 's3',
                    priorityStatus: PriorityStatus.DISCARDED_BY_SEVERITY,
                },
            ];

            const result = service.extractRepriorizedSuggestions(
                commentResults,
                discardedSuggestions,
            );

            expect(result.repriorizedSuggestions).toHaveLength(2);
            expect(result.filteredDiscardedSuggestions).toHaveLength(1);
            expect(result.filteredDiscardedSuggestions[0].id).toBe('s3');
        });
    });

    describe('resolveImplementedSuggestionsOnPlatform', () => {
        it('should NOT call markReviewCommentAsResolved for already resolved comments', async () => {
            const mockPr = {
                number: 42,
                files: [
                    {
                        suggestions: [
                            {
                                comment: { id: 100 },
                                implementationStatus:
                                    ImplementationStatus.IMPLEMENTED,
                                deliveryStatus: DeliveryStatus.SENT,
                            },
                            {
                                comment: { id: 200 },
                                implementationStatus:
                                    ImplementationStatus.IMPLEMENTED,
                                deliveryStatus: DeliveryStatus.SENT,
                            },
                        ],
                    },
                ],
            };

            mockPullRequestService.findByNumberAndRepositoryName.mockResolvedValue(
                mockPr,
            );

            // Comment 100 is already resolved, comment 200 is not
            mockCodeManagementService.getAllCommentsInPullRequest.mockResolvedValue(
                [
                    {
                        id: 100,
                        threadId: 't-100',
                        body: 'suggestion 1',
                        resolved: true,
                    },
                    {
                        id: 200,
                        threadId: 't-200',
                        body: 'suggestion 2',
                        resolved: false,
                    },
                ],
            );

            mockCodeManagementService.markReviewCommentAsResolved.mockResolvedValue(
                undefined,
            );

            await service.resolveImplementedSuggestionsOnPlatform({
                organizationAndTeamData: mockOrganizationAndTeamData as any,
                repository: { id: 'repo-1', name: 'test-repo' },
                prNumber: 42,
                platformType: PlatformType.GITLAB,
            });

            // Should only resolve the unresolved comment (id: 200)
            expect(
                mockCodeManagementService.markReviewCommentAsResolved,
            ).toHaveBeenCalledTimes(1);
            expect(
                mockCodeManagementService.markReviewCommentAsResolved,
            ).toHaveBeenCalledWith(
                expect.objectContaining({
                    commentId: 't-200',
                }),
            );
        });

        it('should skip markReviewCommentAsResolved for Forgejo comments without thread ids', async () => {
            const mockPr = {
                number: 42,
                files: [
                    {
                        suggestions: [
                            {
                                comment: { id: 200 },
                                implementationStatus:
                                    ImplementationStatus.IMPLEMENTED,
                                deliveryStatus: DeliveryStatus.SENT,
                            },
                        ],
                    },
                ],
            };

            mockPullRequestService.findByNumberAndRepositoryName.mockResolvedValue(
                mockPr,
            );

            mockCodeManagementService.getPullRequestReviewComments.mockResolvedValue(
                [
                    {
                        id: 200,
                        body: 'suggestion 2',
                        isResolved: false,
                    },
                ],
            );

            await service.resolveImplementedSuggestionsOnPlatform({
                organizationAndTeamData: mockOrganizationAndTeamData as any,
                repository: { id: 'repo-1', name: 'test-repo' },
                prNumber: 42,
                platformType: PlatformType.FORGEJO,
            });

            expect(
                mockCodeManagementService.markReviewCommentAsResolved,
            ).not.toHaveBeenCalled();
        });
    });

    describe('filterActiveReviewSuggestions', () => {
        it('should only keep active GitHub review thread suggestions from the current iteration', async () => {
            const suggestions = [
                {
                    id: 'old-suggestion',
                    comment: { id: 101, pullRequestReviewId: 1001 },
                },
                {
                    id: 'current-suggestion',
                    comment: { id: 202, pullRequestReviewId: 1002 },
                },
            ];

            mockCodeManagementService.getPullRequestReviewThreads.mockResolvedValue(
                [
                    {
                        fullDatabaseId: '101',
                        threadId: 'thread-1',
                        body: 'old',
                        isResolved: true,
                        isOutdated: true,
                    },
                    {
                        fullDatabaseId: '202',
                        threadId: 'thread-2',
                        body: 'current',
                        isResolved: false,
                        isOutdated: false,
                    },
                ],
            );

            const result = await service.filterActiveReviewSuggestions({
                organizationAndTeamData: mockOrganizationAndTeamData as any,
                repository: { id: 'repo-1', name: 'test-repo' },
                prNumber: 42,
                platformType: PlatformType.GITHUB,
                suggestions,
            });

            expect(result).toEqual([suggestions[1]]);
            expect(
                mockCodeManagementService.getPullRequestReviewThreads,
            ).toHaveBeenCalledWith(
                {
                    organizationAndTeamData: mockOrganizationAndTeamData,
                    repository: { id: 'repo-1', name: 'test-repo' },
                    prNumber: 42,
                },
                PlatformType.GITHUB,
            );
        });
    });
});
