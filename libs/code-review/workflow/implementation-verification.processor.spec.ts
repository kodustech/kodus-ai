import { ImplementationVerificationProcessor } from './implementation-verification.processor';
import { WorkflowType } from '@libs/core/workflow/domain/enums/workflow-type.enum';
import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';
import { ErrorClassification } from '@libs/core/workflow/domain/enums/error-classification.enum';
import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { AutomationType } from '@libs/automation/domain/automation/enum/automation-type';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import { ImplementationStatus } from '@libs/platformData/domain/pullRequests/enums/implementationStatus.enum';

const sentSuggestion = (id: string, relevantFile = 'app/a.rb') => ({
    id,
    relevantFile,
    deliveryStatus: DeliveryStatus.SENT,
    implementationStatus: ImplementationStatus.NOT_IMPLEMENTED,
});

describe('ImplementationVerificationProcessor', () => {
    let processor: ImplementationVerificationProcessor;
    let jobRepository: { findOne: jest.Mock; update: jest.Mock };
    let pullRequestsService: { findOne: jest.Mock };
    let pullRequestManagerService: {
        getPullRequestDetails: jest.Mock;
        getChangedFiles: jest.Mock;
        getFilePatchesBetweenCommits: jest.Mock;
    };
    let automationExecutionService: { findLatestExecutionByFilters: jest.Mock };
    let suggestionService: {
        checkImplementedSuggestions: jest.Mock;
        resolveImplementedSuggestionsOnPlatform: jest.Mock;
    };
    let eventEmitter: { emit: jest.Mock };
    let byokGate: { tryEnter: jest.Mock; deferJob: jest.Mock };

    const job = {
        id: 'job-1',
        workflowType: WorkflowType.CHECK_SUGGESTION_IMPLEMENTATION,
        payload: {
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            repository: { id: 'repo-1', name: 'repo-name' },
            pullRequestNumber: 42,
            commitSha: 'reviewed-sha',
            trigger: 'review_completed',
            platformType: 'GITHUB',
        },
    };

    beforeEach(() => {
        jobRepository = {
            findOne: jest.fn().mockResolvedValue(job),
            update: jest.fn().mockResolvedValue(undefined),
        };
        pullRequestsService = {
            findOne: jest.fn().mockResolvedValue({
                uuid: 'pr-doc-1',
                files: [{ suggestions: [sentSuggestion('s-1')] }],
            }),
        };
        pullRequestManagerService = {
            getPullRequestDetails: jest
                .fn()
                .mockResolvedValue({ head: { sha: 'fix-sha' } }),
            getChangedFiles: jest
                .fn()
                .mockResolvedValue([
                    { filename: 'app/a.rb', patch: '@@ -1 +1 @@' },
                ]),
            // A platform with no read at an exact commit.
            getFilePatchesBetweenCommits: jest
                .fn()
                .mockResolvedValue(undefined),
        };
        automationExecutionService = {
            findLatestExecutionByFilters: jest.fn().mockResolvedValue({
                dataExecution: {
                    lastAnalyzedCommit: { sha: 'reviewed-sha' },
                    reviewedBaseBranch: 'develop',
                    reviewedBaseSha: 'base-at-review',
                },
            }),
        };
        suggestionService = {
            checkImplementedSuggestions: jest.fn().mockResolvedValue({
                checked: 1,
                decided: 0,
                persisted: [],
                unmeasured: [],
            }),
            resolveImplementedSuggestionsOnPlatform: jest
                .fn()
                .mockResolvedValue(undefined),
        };

        eventEmitter = { emit: jest.fn() };

        byokGate = {
            tryEnter: jest.fn().mockResolvedValue({ kind: 'unlimited' }),
            deferJob: jest.fn().mockResolvedValue(undefined),
        };

        processor = new ImplementationVerificationProcessor(
            suggestionService as any,
            jobRepository as any,
            pullRequestsService as any,
            pullRequestManagerService as any,
            automationExecutionService as any,
            {
                find: jest.fn().mockResolvedValue([
                    {
                        uuid: 'team-automation-1',
                        automation: {
                            automationType:
                                AutomationType.AUTOMATION_CODE_REVIEW,
                        },
                    },
                ]),
            } as any,
            eventEmitter as any,
            byokGate as any,
        );
    });

    const completedWith = (result: unknown) =>
        expect(jobRepository.update).toHaveBeenCalledWith('job-1', {
            status: JobStatus.COMPLETED,
            completedAt: expect.any(Date),
            metadata: { result },
        });

    const savedSuggestions = (...suggestions: unknown[]) =>
        pullRequestsService.findOne.mockResolvedValue({
            files: [{ suggestions }],
        });

    // A review that ends PARTIAL_ERROR still posted its suggestions; its
    // reviewed commit is where the diff has to start (#2182).
    it('diffs from the last review that posted, SUCCESS or PARTIAL_ERROR', async () => {
        await processor.process('job-1');

        expect(
            automationExecutionService.findLatestExecutionByFilters,
        ).toHaveBeenCalledWith({
            pullRequestNumber: 42,
            repositoryId: 'repo-1',
            status: [AutomationStatus.SUCCESS, AutomationStatus.PARTIAL_ERROR],
            teamAutomation: { uuid: 'team-automation-1' },
        });
        expect(pullRequestManagerService.getChangedFiles).toHaveBeenCalledWith(
            job.payload.organizationAndTeamData,
            expect.anything(),
            expect.anything(),
            [],
            { sha: 'reviewed-sha' },
            { branch: 'develop', sha: 'base-at-review' },
            {
                onDiffSource: expect.any(Function),
                onRemovedFiles: expect.any(Function),
                includeAllCompareHunks: true,
            },
        );
    });

    it("reads the job organization's PR, and only its suggestions", async () => {
        await processor.process('job-1');

        const [filter, projection] = pullRequestsService.findOne.mock.calls[0];
        expect(filter).toMatchObject({
            'number': 42,
            'repository.id': 'repo-1',
            'organizationId': 'org-1',
        });
        expect(projection).toEqual({ 'files.suggestions': 1 });
    });

    it('tells the check which PR document holds the suggestions', async () => {
        await processor.process('job-1');

        expect(
            suggestionService.checkImplementedSuggestions.mock.calls[0][0]
                .pullRequestId,
        ).toBe('pr-doc-1');
    });

    it('tells the check which files the push deleted', async () => {
        pullRequestManagerService.getChangedFiles.mockImplementation(
            async (...args: any[]) => {
                args[6].onRemovedFiles(['app/b.rb']);
                return [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@' }];
            },
        );

        await processor.process('job-1');

        expect(
            suggestionService.checkImplementedSuggestions.mock.calls[0][0]
                .removedFiles,
        ).toEqual(['app/b.rb']);
    });

    it('tells the check which diff it got, and records what it decided in the job', async () => {
        pullRequestManagerService.getChangedFiles.mockImplementation(
            async (...args: any[]) => {
                args[6].onDiffSource('full');
                return [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@' }];
            },
        );
        suggestionService.checkImplementedSuggestions.mockResolvedValue({
            checked: 3,
            decided: 1,
            persisted: [],
            unmeasured: [
                { id: 's-2', reason: 'diff_unavailable' },
                { id: 's-3', reason: 'diff_unavailable' },
            ],
        });

        await processor.process('job-1');

        expect(
            suggestionService.checkImplementedSuggestions.mock.calls[0][0]
                .diffSource,
        ).toBe('full');
        completedWith({
            checkedCount: 3,
            decided: 1,
            raised: 0,
            unmeasured: { diff_unavailable: 2 },
            diffSource: 'full',
            readAtCommits: 0,
        });
    });

    it('validates against the new patch, resolves on the platform, completes and broadcasts', async () => {
        suggestionService.checkImplementedSuggestions.mockResolvedValue({
            checked: 1,
            decided: 1,
            persisted: [
                {
                    id: 's-1',
                    implementationStatus: ImplementationStatus.IMPLEMENTED,
                },
            ],
            unmeasured: [],
        });

        await processor.process('job-1');

        expect(
            suggestionService.checkImplementedSuggestions,
        ).toHaveBeenCalledWith({
            organizationAndTeamData: job.payload.organizationAndTeamData,
            prNumber: 42,
            changedFiles: [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@' }],
            savedSuggestions: [expect.objectContaining({ id: 's-1' })],
            diffSource: undefined,
            removedFiles: [],
            pullRequestId: 'pr-doc-1',
        });
        expect(
            suggestionService.resolveImplementedSuggestionsOnPlatform,
        ).toHaveBeenCalledWith({
            organizationAndTeamData: job.payload.organizationAndTeamData,
            repository: { id: 'repo-1', name: 'repo-name' },
            prNumber: 42,
            platformType: 'GITHUB',
        });
        expect(
            pullRequestManagerService.getPullRequestDetails,
        ).toHaveBeenCalledWith(
            job.payload.organizationAndTeamData,
            { name: 'repo-name', id: 'repo-1' },
            42,
        );
        completedWith({
            checkedCount: 1,
            decided: 1,
            raised: 1,
            unmeasured: {},
            diffSource: undefined,
            readAtCommits: 0,
        });
        // Tells the dashboard's "Needs attention" card to refetch.
        expect(eventEmitter.emit).toHaveBeenCalledWith(
            'pr-execution.updated',
            expect.objectContaining({
                organizationId: 'org-1',
                status: 'success',
            }),
        );
    });

    it('checks PARTIALLY_IMPLEMENTED suggestions and does not broadcast when nothing was persisted', async () => {
        savedSuggestions({
            ...sentSuggestion('partial'),
            implementationStatus: ImplementationStatus.PARTIALLY_IMPLEMENTED,
        });

        await processor.process('job-1');

        expect(
            suggestionService.checkImplementedSuggestions.mock.calls[0][0]
                .savedSuggestions,
        ).toEqual([expect.objectContaining({ id: 'partial' })]);
        expect(eventEmitter.emit).not.toHaveBeenCalled();
        // The count of checked suggestions, not of implemented ones.
        completedWith({
            checkedCount: 1,
            decided: 0,
            raised: 0,
            unmeasured: {},
            diffSource: undefined,
            readAtCommits: 0,
        });
    });

    it('still checks when the team has no code review automation', async () => {
        (processor as any).teamAutomationService.find.mockResolvedValue(null);

        await processor.process('job-1');

        completedWith({
            checkedCount: 1,
            decided: 0,
            raised: 0,
            unmeasured: {},
            diffSource: undefined,
            readAtCommits: 0,
        });
    });

    describe('when the diff cannot say what changed in a suggestion\'s file (#2964)', () => {
        const fullDiff = () =>
            pullRequestManagerService.getChangedFiles.mockImplementation(
                async (...args: any[]) => {
                    args[6].onDiffSource('full');
                    return [
                        { filename: 'app/a.rb', patch: '@@ whole PR @@' },
                        { filename: 'app/merged-from-base.rb', patch: '@@' },
                    ];
                },
            );

        it('reads the anchor files at the reviewed commit and at the head, and checks that diff', async () => {
            fullDiff();
            savedSuggestions(sentSuggestion('s-1'), sentSuggestion('s-2', 'app/b.rb'));
            pullRequestManagerService.getFilePatchesBetweenCommits.mockResolvedValue({
                files: [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@\n-a\n+b' }],
                removed: ['app/b.rb'],
                unreadable: [],
            });

            await processor.process('job-1');

            expect(
                pullRequestManagerService.getFilePatchesBetweenCommits,
            ).toHaveBeenCalledWith({
                organizationAndTeamData: job.payload.organizationAndTeamData,
                repository: { id: 'repo-1', name: 'repo-name', fullName: undefined },
                filenames: ['app/a.rb', 'app/b.rb'],
                fromSha: 'reviewed-sha',
                toSha: 'fix-sha',
            });
            const args = suggestionService.checkImplementedSuggestions.mock.calls[0][0];
            expect(args.diffSource).toBe('contents');
            expect(args.changedFiles).toEqual([
                { filename: 'app/a.rb', patch: '@@ -1 +1 @@\n-a\n+b' },
            ]);
            expect(args.removedFiles).toEqual(['app/b.rb']);
            expect(jobRepository.update.mock.calls.at(-1)[1].metadata.result).toMatchObject({
                diffSource: 'contents',
                readAtCommits: 2,
            });
        });

        it('hands a file it could not read to the check without a patch', async () => {
            fullDiff();
            savedSuggestions(sentSuggestion('s-1'), sentSuggestion('s-2', 'app/b.rb'));
            pullRequestManagerService.getFilePatchesBetweenCommits.mockResolvedValue({
                files: [{ filename: 'app/a.rb', patch: '@@ -1 +1 @@\n-a\n+b' }],
                removed: [],
                unreadable: ['app/b.rb'],
            });

            await processor.process('job-1');

            const args = suggestionService.checkImplementedSuggestions.mock.calls[0][0];
            expect(args.diffSource).toBe('contents');
            expect(args.changedFiles).toEqual([
                { filename: 'app/a.rb', patch: '@@ -1 +1 @@\n-a\n+b' },
                { filename: 'app/b.rb', patch: undefined },
            ]);
        });

        it('keeps the whole-PR diff when the platform cannot read a file at a commit', async () => {
            fullDiff();

            await processor.process('job-1');

            expect(
                suggestionService.checkImplementedSuggestions.mock.calls[0][0].diffSource,
            ).toBe('full');
        });

        it('fills in only the patch the provider left out of an incremental diff', async () => {
            savedSuggestions(sentSuggestion('s-1'), sentSuggestion('s-2', 'app/big.json'));
            pullRequestManagerService.getChangedFiles.mockImplementation(
                async (...args: any[]) => {
                    args[6].onDiffSource('incremental');
                    return [
                        { filename: 'app/a.rb', patch: '@@ -1 +1 @@' },
                        { filename: 'app/big.json' },
                    ];
                },
            );
            pullRequestManagerService.getFilePatchesBetweenCommits.mockResolvedValue({
                files: [{ filename: 'app/big.json', patch: '@@ -9 +9 @@\n-x\n+y' }],
                removed: [],
                unreadable: [],
            });

            await processor.process('job-1');

            expect(
                pullRequestManagerService.getFilePatchesBetweenCommits.mock.calls[0][0].filenames,
            ).toEqual(['app/big.json']);
            const args = suggestionService.checkImplementedSuggestions.mock.calls[0][0];
            expect(args.diffSource).toBe('incremental');
            expect(args.changedFiles).toEqual([
                { filename: 'app/a.rb', patch: '@@ -1 +1 @@' },
                { filename: 'app/big.json', patch: '@@ -9 +9 @@\n-x\n+y' },
            ]);
        });

        it('reads nothing when the head is the reviewed commit', async () => {
            fullDiff();
            pullRequestManagerService.getPullRequestDetails.mockResolvedValue({
                head: { sha: 'reviewed-sha' },
            });

            await processor.process('job-1');

            expect(
                pullRequestManagerService.getFilePatchesBetweenCommits,
            ).not.toHaveBeenCalled();
        });
    });

    it.each([
        {
            source: 'pull_request (webhook payload)',
            embedded: {
                pull_request: {
                    number: 99,
                    title: 'Test PR',
                    repository: { project: { id: 'project-xyz' } },
                },
            },
            projectId: 'project-xyz',
        },
        {
            source: 'resource (Azure DevOps)',
            embedded: {
                resource: {
                    pullRequestId: 42,
                    title: 'Azure PR',
                    repository: { project: { id: 'azure-project-id' } },
                },
            },
            projectId: 'azure-project-id',
        },
    ])(
        'uses the PR from the $source instead of fetching it',
        async ({ embedded, projectId }) => {
            jobRepository.findOne.mockResolvedValue({
                ...job,
                payload: { ...job.payload, payload: embedded },
            });

            await processor.process('job-1');

            expect(
                pullRequestManagerService.getPullRequestDetails,
            ).not.toHaveBeenCalled();
            const [, repositoryArg, platformPrArg] =
                pullRequestManagerService.getChangedFiles.mock.calls[0];
            expect(repositoryArg.project).toEqual({ id: projectId });
            // Overwritten by payload.pullRequestNumber.
            expect(platformPrArg.number).toBe(42);
        },
    );

    it('throws when the job does not exist', async () => {
        jobRepository.findOne.mockResolvedValue(null);

        await expect(processor.process('missing')).rejects.toThrow(
            'Job missing not found',
        );
    });

    it('rejects a job of another workflow type', async () => {
        jobRepository.findOne.mockResolvedValue({
            ...job,
            workflowType: 'AUTOMATION_EXECUTION',
        });

        await expect(processor.process('job-1')).rejects.toThrow(
            'Invalid workflow type AUTOMATION_EXECUTION',
        );
    });

    it('completes with PR_NOT_FOUND when the PR is not in the database', async () => {
        pullRequestsService.findOne.mockResolvedValue(null);

        await processor.process('job-1');

        completedWith({ reason: 'PR_NOT_FOUND' });
        expect(
            suggestionService.checkImplementedSuggestions,
        ).not.toHaveBeenCalled();
    });

    it.each([
        {
            scenario: 'already implemented',
            over: { implementationStatus: ImplementationStatus.IMPLEMENTED },
        },
        {
            scenario: 'not delivered',
            over: { deliveryStatus: DeliveryStatus.FAILED },
        },
    ])(
        'completes with NO_SUGGESTIONS when the only suggestion is $scenario',
        async ({ over }) => {
            savedSuggestions({ ...sentSuggestion('s-1'), ...over });

            await processor.process('job-1');

            completedWith({ reason: 'NO_SUGGESTIONS' });
            expect(
                suggestionService.checkImplementedSuggestions,
            ).not.toHaveBeenCalled();
        },
    );

    it.each([
        { scenario: 'no files', pr: { files: null } },
        {
            scenario: 'a file with no suggestions',
            pr: { files: [{ suggestions: null }] },
        },
    ])(
        'completes with NO_SUGGESTIONS for a saved PR with $scenario',
        async ({ pr }) => {
            pullRequestsService.findOne.mockResolvedValue(pr);

            await processor.process('job-1');

            completedWith({ reason: 'NO_SUGGESTIONS' });
        },
    );

    // No commit touched a suggested file since the review: the check ends
    // before any LLM call.
    it('completes with the reason the check skipped, without resolving threads', async () => {
        suggestionService.checkImplementedSuggestions.mockResolvedValue({
            skipped: 'NO_RELEVANT_CHANGES',
            checked: 1,
            decided: 0,
            persisted: [],
            unmeasured: [],
        });

        await processor.process('job-1');

        completedWith({ reason: 'NO_RELEVANT_CHANGES' });
        expect(
            suggestionService.resolveImplementedSuggestionsOnPlatform,
        ).not.toHaveBeenCalled();
    });

    // getPullRequestDetails returns null when the provider can't serve the PR
    // (deleted, dead credentials); `platformPr.number = …` then threw
    // "Cannot set properties of null" and the job failed.
    it('completes with PLATFORM_PR_NOT_FOUND when the provider returns no PR', async () => {
        pullRequestManagerService.getPullRequestDetails.mockResolvedValue(null);
        const warn = jest
            .spyOn((processor as any).logger, 'warn')
            .mockImplementation(() => undefined);

        await processor.process('job-1');

        completedWith({ reason: 'PLATFORM_PR_NOT_FOUND' });
        expect(
            pullRequestManagerService.getChangedFiles,
        ).not.toHaveBeenCalled();
        // The skipped check stays traceable per org/PR.
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    prNumber: 42,
                    repositoryId: 'repo-1',
                }),
            }),
        );
    });

    it('marks the job failed and rethrows when validation throws', async () => {
        suggestionService.checkImplementedSuggestions.mockRejectedValue(
            new Error('Test error during validation'),
        );

        await expect(processor.process('job-1')).rejects.toThrow(
            'Test error during validation',
        );
        expect(jobRepository.update).toHaveBeenCalledWith('job-1', {
            status: JobStatus.FAILED,
            errorClassification: ErrorClassification.PERMANENT,
            lastError: 'Test error during validation',
            failedAt: expect.any(Date),
        });
    });

    // Several sequential platform calls, any of which can stall on a
    // retry-after; without the race the worker slot stayed held past the
    // router timeout.
    describe('AbortSignal', () => {
        it('unblocks when the signal fires mid-work', async () => {
            pullRequestsService.findOne.mockImplementation(
                () => new Promise(() => {}),
            );
            const controller = new AbortController();
            const work = processor.process('job-1', controller.signal);

            await new Promise((r) => setTimeout(r, 20));
            expect(pullRequestsService.findOne).toHaveBeenCalledTimes(1);

            controller.abort();

            await expect(work).rejects.toThrow('aborted');
        });

        it('does not start when the signal is already aborted', async () => {
            const controller = new AbortController();
            controller.abort();

            await expect(
                processor.process('job-1', controller.signal),
            ).rejects.toThrow(/aborted before start/);
            expect(pullRequestsService.findOne).not.toHaveBeenCalled();
        });
    });

    // #2234/F1: the implementation check admits through the BYOK
    // concurrency gate like every other BYOK-origination job.
    describe('BYOK concurrency gate', () => {
        it('defers the job when no slot is free, without doing the check', async () => {
            byokGate.tryEnter.mockResolvedValue({
                kind: 'deferred',
                delayMs: 15_000,
                deferredCount: 1,
            });

            await processor.process('job-1');

            expect(byokGate.deferJob).toHaveBeenCalledTimes(1);
            expect(
                suggestionService.checkImplementedSuggestions,
            ).not.toHaveBeenCalled();
            expect(jobRepository.update).not.toHaveBeenCalled();
        });

        it('fails the job when the gate exhausts, without doing the check', async () => {
            byokGate.tryEnter.mockResolvedValue({
                kind: 'exhausted',
                deferredCount: 11,
            });

            await processor.process('job-1');

            expect(
                suggestionService.checkImplementedSuggestions,
            ).not.toHaveBeenCalled();
            expect(jobRepository.update).toHaveBeenCalledWith('job-1', {
                status: JobStatus.FAILED,
                errorClassification: ErrorClassification.PERMANENT,
                lastError: expect.stringContaining('No BYOK concurrency slot'),
                failedAt: expect.any(Date),
            });
        });

        it('releases the slot when the check completes', async () => {
            const release = jest.fn().mockResolvedValue(undefined);
            byokGate.tryEnter.mockResolvedValue({
                kind: 'acquired',
                lock: { release, isReleased: () => false },
            });

            await processor.process('job-1');

            expect(release).toHaveBeenCalledTimes(1);
        });
    });
});
