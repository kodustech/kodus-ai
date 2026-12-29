import { HumanReviewReconciliationService } from '@libs/platform/application/services/human-review-reconciliation.service';
import { EnqueueImplementationCheckUseCase } from '@libs/code-review/application/use-cases/enqueue-implementation-check.use-case';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { PullRequestReviewState } from '@libs/platform/domain/platformIntegrations/types/codeManagement/pullRequests.type';
import { EnqueueCodeReviewJobUseCase } from '@libs/core/workflow/application/use-cases/enqueue-code-review-job.use-case';
import { OUTBOX_MESSAGE_REPOSITORY_TOKEN } from '@libs/core/workflow/domain/contracts/outbox-message.repository.contract';
import { RUNTIME_PULL_REQUEST_GATE_TOKEN } from '@libs/runtime-publish/domain/pull-request-observation-gate';
import { APPROVAL_RECHECK_TOKEN } from '@libs/code-review/domain/approval/approval-recheck.contract';
import { GenerateIssuesFromPrClosedUseCase } from '@libs/issues/application/use-cases/generate-issues-from-pr-closed.use-case';
import { WebhookContextService } from '@libs/platform/application/services/webhook-context.service';
import { ChatWithKodyFromGitUseCase } from '@libs/platform/application/use-cases/codeManagement/chatWithKodyFromGit.use-case';
import {
    SANDBOX_INVALIDATE_ROUTING_KEY,
    SandboxInvalidatePayload,
} from '@libs/sandbox/domain/events/sandbox-invalidate.event';
import { SavePullRequestUseCase } from '@libs/platformData/application/use-cases/pullRequests/save.use-case';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { CodeManagementService } from '../../adapters/services/codeManagement.service';
import { SyncAllRepositoriesUseCase } from '@libs/platform/application/use-cases/codeManagement/sync-all-repositories.use-case';
import { GitHubPullRequestHandler } from './githubPullRequest.handler';
import { CarryReviewCheckToMergeQueueUseCase } from '@libs/platform/application/use-cases/codeManagement/carry-review-check-to-merge-queue.use-case';

describe('GitHubPullRequestHandler', () => {
    let handler: GitHubPullRequestHandler;
    let webhookContextService: { getContext: jest.Mock };
    let savePullRequestUseCase: { execute: jest.Mock };
    let codeManagementService: {
        getCommitsForPullRequestForCodeReview: jest.Mock;
        getPullRequest: jest.Mock;
        isOwnAccount: jest.Mock;
        hasCurrentApproval: jest.Mock;
        getReviewStatusByPullRequest: jest.Mock;
    };
    let generateIssuesFromPrClosedUseCase: { execute: jest.Mock };
    let enqueueCodeReviewJobUseCase: { execute: jest.Mock };
    let enqueueImplementationCheckUseCase: { execute: jest.Mock };
    let outboxRepository: { create: jest.Mock };
    let runtimeGate: { shouldRecord: jest.Mock };
    let chatWithKodyFromGitUseCase: { execute: jest.Mock };
    let carryReviewCheckToMergeQueueUseCase: { execute: jest.Mock };
    let syncAllRepositoriesUseCase: { syncInstallation: jest.Mock };
    let approvalRecheck: { recheck: jest.Mock };

    const organizationAndTeamData = {
        organizationId: 'org-1',
        teamId: 'team-1',
    };

    function makeGitHubPullRequestWebhookPayload(action: string) {
        return {
            action,
            before: 'old-head-sha',
            after: 'new-head-sha',
            pull_request: {
                number: 42,
                html_url: 'https://github.com/org/test-repo/pull/42',
                merged: false,
                head: {
                    sha: 'new-head-sha',
                },
                base: {
                    ref: 'main',
                },
            },
            repository: {
                id: 12345,
                name: 'test-repo',
                full_name: 'org/test-repo',
            },
        };
    }

    const refreshHumanReviewLabel = jest.fn();
    beforeEach(async () => {
        refreshHumanReviewLabel.mockClear();
        webhookContextService = {
            getContext: jest.fn().mockResolvedValue({
                organizationAndTeamData,
                teamAutomationId: 'ta-1',
            }),
        };
        savePullRequestUseCase = {
            execute: jest.fn().mockResolvedValue(undefined),
        };
        codeManagementService = {
            getCommitsForPullRequestForCodeReview: jest
                .fn()
                .mockResolvedValue([]),
            getPullRequest: jest.fn().mockResolvedValue({
                number: 42,
                head: { ref: 'feature', sha: 'new-head-sha' },
                base: { ref: 'main', sha: 'base-sha' },
            }),
            isOwnAccount: jest.fn().mockResolvedValue(false),
            hasCurrentApproval: jest.fn(),
            getReviewStatusByPullRequest: jest.fn().mockResolvedValue(null),
        };
        generateIssuesFromPrClosedUseCase = {
            execute: jest.fn(),
        };
        enqueueCodeReviewJobUseCase = {
            execute: jest.fn().mockResolvedValue('job-123'),
        };
        enqueueImplementationCheckUseCase = {
            execute: jest.fn().mockResolvedValue(undefined),
        };
        outboxRepository = {
            create: jest.fn().mockResolvedValue(undefined),
        };
        runtimeGate = { shouldRecord: jest.fn().mockResolvedValue(true) };
        chatWithKodyFromGitUseCase = { execute: jest.fn() };
        carryReviewCheckToMergeQueueUseCase = {
            execute: jest.fn().mockResolvedValue({ carried: true }),
        };
        syncAllRepositoriesUseCase = {
            syncInstallation: jest.fn().mockResolvedValue(undefined),
        };
        approvalRecheck = {
            recheck: jest.fn().mockResolvedValue({ outcome: 'approved' }),
        };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                GitHubPullRequestHandler,
                {
                    provide: HumanReviewReconciliationService,
                    useValue: { refresh: refreshHumanReviewLabel },
                },
                {
                    provide: SavePullRequestUseCase,
                    useValue: savePullRequestUseCase,
                },
                {
                    provide: WebhookContextService,
                    useValue: webhookContextService,
                },
                {
                    provide: ChatWithKodyFromGitUseCase,
                    useValue: chatWithKodyFromGitUseCase,
                },
                {
                    provide: CodeManagementService,
                    useValue: codeManagementService,
                },
                {
                    provide: GenerateIssuesFromPrClosedUseCase,
                    useValue: generateIssuesFromPrClosedUseCase,
                },
                {
                    provide: EventEmitter2,
                    useValue: { emit: jest.fn() },
                },
                {
                    provide: EnqueueCodeReviewJobUseCase,
                    useValue: enqueueCodeReviewJobUseCase,
                },
                {
                    provide: EnqueueImplementationCheckUseCase,
                    useValue: enqueueImplementationCheckUseCase,
                },
                {
                    provide: OUTBOX_MESSAGE_REPOSITORY_TOKEN,
                    useValue: outboxRepository,
                },
                {
                    provide: RUNTIME_PULL_REQUEST_GATE_TOKEN,
                    useValue: runtimeGate,
                },
                {
                    provide: CarryReviewCheckToMergeQueueUseCase,
                    useValue: carryReviewCheckToMergeQueueUseCase,
                },
                {
                    provide: SyncAllRepositoriesUseCase,
                    useValue: syncAllRepositoriesUseCase,
                },
                {
                    provide: APPROVAL_RECHECK_TOKEN,
                    useValue: approvalRecheck,
                },
            ],
        }).compile();

        handler = module.get<GitHubPullRequestHandler>(
            GitHubPullRequestHandler,
        );
    });

    it('keeps the repository owner on the calls a synchronize makes', async () => {
        codeManagementService.getCommitsForPullRequestForCodeReview.mockResolvedValue(
            [{ sha: 'new-head-sha' }],
        );

        await handler.execute({
            event: 'pull_request',
            platformType: PlatformType.GITHUB,
            payload: makeGitHubPullRequestWebhookPayload('synchronize'),
        } as any);

        expect(refreshHumanReviewLabel).toHaveBeenCalledWith(
            {
                prNumber: 42,
                teamAutomationId: 'ta-1',
                organizationAndTeamData,
                providerHost: 'github.com',
                repository: {
                    id: '12345',
                    name: 'test-repo',
                    fullName: 'org/test-repo',
                },
            },
            false,
            true,
        );
        expect(
            refreshHumanReviewLabel.mock.invocationCallOrder[0],
        ).toBeLessThan(
            enqueueCodeReviewJobUseCase.execute.mock.invocationCallOrder[0],
        );
        // GitHub addresses a repository by its own owner; without the full
        // name a token integration falls back to its recorded account.
        const withOwner = expect.objectContaining({
            repository: expect.objectContaining({ fullName: 'org/test-repo' }),
        });
        expect(
            codeManagementService.getCommitsForPullRequestForCodeReview,
        ).toHaveBeenCalledWith(withOwner);
        expect(enqueueImplementationCheckUseCase.execute).toHaveBeenCalledWith(
            withOwner,
        );
    });

    it('writes force_pushed invalidation when synchronize removes previous head from PR commits', async () => {
        codeManagementService.getCommitsForPullRequestForCodeReview.mockResolvedValue(
            [{ sha: 'new-head-sha' }],
        );

        await handler.execute({
            event: 'pull_request',
            platformType: PlatformType.GITHUB,
            payload: makeGitHubPullRequestWebhookPayload('synchronize'),
        } as any);

        expect(outboxRepository.create).toHaveBeenCalledWith(
            expect.objectContaining({
                routingKey: SANDBOX_INVALIDATE_ROUTING_KEY,
                payload: expect.objectContaining<SandboxInvalidatePayload>({
                    prKey: 'org-1:12345:42',
                    reason: 'force_pushed',
                }),
            }),
        );
    });

    it('does not write force_pushed invalidation when old head is still in PR commits', async () => {
        codeManagementService.getCommitsForPullRequestForCodeReview.mockResolvedValue(
            [{ sha: 'old-head-sha' }, { sha: 'new-head-sha' }],
        );

        await handler.execute({
            event: 'pull_request',
            platformType: PlatformType.GITHUB,
            payload: makeGitHubPullRequestWebhookPayload('synchronize'),
        } as any);

        expect(outboxRepository.create).not.toHaveBeenCalledWith(
            expect.objectContaining({
                payload: expect.objectContaining({
                    reason: 'force_pushed',
                }),
            }),
        );
    });

    it('does not write force_pushed invalidation when payload.before is missing', async () => {
        const payload = makeGitHubPullRequestWebhookPayload('synchronize');
        delete payload.before;

        await handler.execute({
            event: 'pull_request',
            platformType: PlatformType.GITHUB,
            payload,
        } as any);

        expect(outboxRepository.create).not.toHaveBeenCalledWith(
            expect.objectContaining({
                payload: expect.objectContaining({
                    reason: 'force_pushed',
                }),
            }),
        );
    });

    it('preserves existing closed to pr_closed invalidation behavior', async () => {
        await handler.execute({
            event: 'pull_request',
            platformType: PlatformType.GITHUB,
            payload: makeGitHubPullRequestWebhookPayload('closed'),
        } as any);

        expect(generateIssuesFromPrClosedUseCase.execute).toHaveBeenCalled();
        expect(outboxRepository.create).toHaveBeenCalledWith(
            expect.objectContaining({
                routingKey: SANDBOX_INVALIDATE_ROUTING_KEY,
                payload: expect.objectContaining<SandboxInvalidatePayload>({
                    prKey: 'org-1:12345:42',
                    reason: 'pr_closed',
                }),
            }),
        );
    });

    describe('`@kody -v <agent>` comments', () => {
        const comment = (body: string) => ({
            event: 'issue_comment',
            platformType: PlatformType.GITHUB,
            payload: {
                action: 'created',
                issue: { number: 42, pull_request: {} },
                comment: { id: 777, body },
                repository: {
                    id: 12345,
                    name: 'test-repo',
                    full_name: 'org/test-repo',
                },
                sender: { id: 1 },
            },
        });

        it('runs a review of only that custom agent', async () => {
            await handler.execute(comment('@kody -v ledger-rules') as any);

            expect(enqueueCodeReviewJobUseCase.execute).toHaveBeenCalledWith(
                expect.objectContaining({
                    codeManagementPayload: expect.objectContaining({
                        origin: 'command',
                        onlyCustomAgent: 'ledger-rules',
                        triggerCommentId: '777',
                    }),
                }),
            );
        });

        it('leaves `@kody -v business-logic` to the business validation', async () => {
            await handler
                .execute(comment('@kody -v business-logic') as any)
                .catch(() => undefined);

            expect(enqueueCodeReviewJobUseCase.execute).not.toHaveBeenCalled();
        });

        it('hands a quote reply that mentions Kody after the quote to the chat', async () => {
            const chat = { execute: jest.fn() };
            (handler as any).chatWithKodyFromGitUseCase = chat;

            await handler.execute(
                comment(
                    '> Only teachers can download the export\n\n@kody this is done in the guard',
                ) as any,
            );

            expect(chat.execute).toHaveBeenCalledTimes(1);
            expect(enqueueCodeReviewJobUseCase.execute).not.toHaveBeenCalled();
        });

        it('sets no agent on a plain review command', async () => {
            await handler.execute(comment('@kody start-review') as any);

            const [{ codeManagementPayload }] =
                enqueueCodeReviewJobUseCase.execute.mock.calls[0];
            expect(codeManagementPayload.onlyCustomAgent).toBeUndefined();
        });

        it('carries whether the author of a --ultra command can write', async () => {
            const stranger = comment('@kody start-review --ultra');
            (stranger.payload.comment as any).author_association = 'NONE';
            (stranger.payload.sender as any).login = 'someone';
            await handler.execute(stranger as any);

            const [{ codeManagementPayload }] =
                enqueueCodeReviewJobUseCase.execute.mock.calls[0];
            expect(codeManagementPayload.requestedReviewMode).toBe('ultra');
            expect(codeManagementPayload.requestedReviewModeAccess).toBe(
                'none',
            );
        });

        it('reads no access for a command that needs none', async () => {
            await handler.execute(comment('@kody start-review') as any);

            const [{ codeManagementPayload }] =
                enqueueCodeReviewJobUseCase.execute.mock.calls[0];
            expect(
                codeManagementPayload.requestedReviewModeAccess,
            ).toBeUndefined();
        });

        it('reads the commented pull request from the repository owner', async () => {
            await handler.execute(comment('@kody start-review') as any);

            expect(codeManagementService.getPullRequest).toHaveBeenCalledWith(
                expect.objectContaining({
                    repository: expect.objectContaining({
                        fullName: 'org/test-repo',
                    }),
                }),
            );
        });
    });
    describe('Kody Runtime push to the default branch (R6)', () => {
        const SHA = 'a'.repeat(40);
        const pushRows = () =>
            outboxRepository.create.mock.calls
                .map(([row]) => row)
                .filter(
                    (row) =>
                        row?.payload?.event_name ===
                        'runtime.default_branch_push.observed',
                );
        const params = (
            patch: Record<string, unknown> = {},
            repository: Record<string, unknown> = {},
        ) => ({
            platformType: PlatformType.GITHUB,
            event: 'push',
            correlationId: 'corr-1',
            payload: {
                ref: 'refs/heads/main',
                after: SHA,
                repository: {
                    id: 12345,
                    name: 'test-repo',
                    full_name: 'org/test-repo',
                    default_branch: 'main',
                    fork: false,
                    ...repository,
                },
                ...patch,
            },
        });

        it('takes a push to the default branch', () => {
            expect(handler.canHandle(params() as any)).toBe(true);
        });

        it('records the push for the Runtime in the outbox, with the branch and the commit', async () => {
            await handler.execute(params() as any);
            const [row] = pushRows();
            expect(row.payload.payload).toMatchObject({
                organizationId: 'org-1',
                teamId: 'team-1',
                repository: {
                    id: '12345',
                    name: 'test-repo',
                    fullName: 'org/test-repo',
                },
                branch: 'main',
                headSha: SHA,
            });
            expect(
                carryReviewCheckToMergeQueueUseCase.execute,
            ).not.toHaveBeenCalled();
        });

        it.each([
            ['another branch', { ref: 'refs/heads/feature' }, {}],
            ['a tag', { ref: 'refs/tags/main' }, {}],
            ['a deletion', { deleted: true }, {}],
            ['a fork', {}, { fork: true }],
        ])('records nothing for %s', async (_label, payload, repository) => {
            expect(handler.canHandle(params(payload, repository) as any)).toBe(
                false,
            );
            await handler.execute(params(payload, repository) as any);
            expect(pushRows()).toHaveLength(0);
        });

        it('records nothing for a repository that is in no Runtime environment', async () => {
            runtimeGate.shouldRecord.mockResolvedValue(false);
            await handler.execute(params() as any);
            expect(pushRows()).toHaveLength(0);
        });

        it('does not fail the event when the outbox cannot take the row', async () => {
            outboxRepository.create.mockRejectedValue(new Error('down'));
            await expect(
                handler.execute(params() as any),
            ).resolves.toBeUndefined();
        });
    });

    describe('Kody Runtime trigger (PR 2)', () => {
        const runtimeRows = () =>
            outboxRepository.create.mock.calls
                .map(([row]) => row)
                .filter(
                    (row) =>
                        row?.payload?.event_name ===
                        'runtime.pull_request.observed',
                );

        it('records only submitted approvals for this head without starting a code review', async () => {
            const payload: any = makeGitHubPullRequestWebhookPayload('opened');
            const sha = 'a'.repeat(40);
            payload.pull_request.head.sha = sha;
            const input = { event: 'pull_request_review', platformType: PlatformType.GITHUB, payload } as any;
            for (const [action, state, commit_id] of [['dismissed', 'approved', sha], ['submitted', 'commented', sha], ['submitted', 'approved', 'b'.repeat(40)], ['submitted', 'approved', sha]]) {
                payload.action = action;
                payload.review = { state, commit_id, node_id: 'review-id' };
                expect(handler.canHandle(input)).toBe(action === 'submitted' && state === 'approved' && commit_id === sha);
                await handler.execute(input);
            }
            expect(runtimeRows()).toHaveLength(0);
            expect(codeManagementService.hasCurrentApproval).toHaveBeenCalledTimes(1);
            runtimeGate.shouldRecord.mockResolvedValueOnce(false);
            await handler.execute(input);
            expect(codeManagementService.hasCurrentApproval).toHaveBeenCalledTimes(1);
            expect(runtimeRows()).toHaveLength(0);
            codeManagementService.hasCurrentApproval.mockResolvedValue(true);
            await handler.execute(input);
            expect(runtimeRows()).toHaveLength(1);
            expect(runtimeRows()[0].payload.payload).toMatchObject({ event: 'approved', headSha: sha, prNumber: 42 });
            expect(enqueueCodeReviewJobUseCase.execute).not.toHaveBeenCalled();
        });

        it('records each pull request event for the Runtime trigger in the outbox', async () => {
            const payload: any = makeGitHubPullRequestWebhookPayload('opened');
            payload.pull_request.head.sha = 'a'.repeat(40);
            payload.pull_request.draft = false;
            payload.pull_request.labels = [{ name: 'runtime' }];
            payload.pull_request.user = { login: 'dev', type: 'User' };
            await handler.execute({
                event: 'pull_request',
                platformType: PlatformType.GITHUB,
                payload,
            } as any);

            const [row] = runtimeRows();
            expect(row.routingKey).toBe(
                'workflow.jobs.created.RUNTIME_TRIGGER',
            );
            expect(row.payload.payload).toMatchObject({
                organizationId: 'org-1',
                teamId: 'team-1',
                repository: {
                    id: '12345',
                    name: 'test-repo',
                    fullName: 'org/test-repo',
                },
                prNumber: 42,
                event: 'opened',
                headSha: 'a'.repeat(40),
                draft: false,
                labels: ['runtime'],
                author: { login: 'dev', isBot: false },
            });
        });

        const comment = (body: string, action = 'created') => ({
            event: 'issue_comment',
            platformType: PlatformType.GITHUB,
            payload: {
                action,
                issue: { number: 42, pull_request: {} },
                comment: { id: 778, body },
                repository: {
                    id: 12345,
                    name: 'test-repo',
                    full_name: 'org/test-repo',
                },
                sender: { id: 9, login: 'maria', type: 'User' },
            },
        });

        it('`@kody runtime` goes to the Runtime trigger, never to a review or the chat', async () => {
            await handler.execute(comment('@kody runtime') as any);

            expect(enqueueCodeReviewJobUseCase.execute).not.toHaveBeenCalled();
            expect(chatWithKodyFromGitUseCase.execute).not.toHaveBeenCalled();
            const [row] = runtimeRows();
            expect(row.payload.payload).toMatchObject({
                event: 'comment',
                prNumber: 42,
                commenter: { id: '9', login: 'maria' },
            });
        });

        it('writes nothing for a repository without a Runtime environment', async () => {
            runtimeGate.shouldRecord.mockResolvedValue(false);
            const payload: any = makeGitHubPullRequestWebhookPayload('opened');
            await handler.execute({
                event: 'pull_request',
                platformType: PlatformType.GITHUB,
                payload,
            } as any);
            await handler.execute(comment('@kody runtime') as any);

            expect(runtimeGate.shouldRecord).toHaveBeenCalledWith({
                organizationId: 'org-1',
                repositoryId: '12345',
            });
            expect(runtimeRows()).toHaveLength(0);
            expect(enqueueCodeReviewJobUseCase.execute).toHaveBeenCalledTimes(
                1,
            );
        });

        it('writes no Runtime row when the gate is not provided (Runtime off)', async () => {
            const outbox = { create: jest.fn() };
            const handler = new GitHubPullRequestHandler(
                { execute: jest.fn() } as any,
                {
                    getContext: jest.fn().mockResolvedValue({
                        organizationAndTeamData: {
                            organizationId: 'org-1',
                            teamId: 'team-1',
                        },
                    }),
                } as any,
                {} as any,
                {
                    getCommitsForPullRequestForCodeReview: jest
                        .fn()
                        .mockResolvedValue([]),
                } as any,
                { execute: jest.fn() } as any,
                { emit: jest.fn() } as any,
                { execute: jest.fn().mockResolvedValue('job') } as any,
                { execute: jest.fn() } as any,
                outbox as any,
                carryReviewCheckToMergeQueueUseCase as any,
            );
            await handler.execute({
                event: 'pull_request',
                platformType: PlatformType.GITHUB,
                payload: makeGitHubPullRequestWebhookPayload('opened'),
            } as any);

            expect(
                outbox.create.mock.calls.filter(
                    ([row]) =>
                        row?.payload?.event_name ===
                        'runtime.pull_request.observed',
                ),
            ).toHaveLength(0);
        });

        it('on a repository with no Runtime environment, `@kody runtime` stays a chat mention as before the Runtime', async () => {
            runtimeGate.shouldRecord.mockResolvedValue(false);
            await handler.execute(
                comment('@kody runtime what does this do?') as any,
            );

            expect(runtimeRows()).toHaveLength(0);
            expect(chatWithKodyFromGitUseCase.execute).toHaveBeenCalledTimes(1);
        });

        it('with the Runtime off, `@kody runtime` stays a chat mention as before the Runtime', async () => {
            const chat = { execute: jest.fn() };
            const handler = new GitHubPullRequestHandler(
                { execute: jest.fn() } as any,
                {
                    getContext: jest.fn().mockResolvedValue({
                        organizationAndTeamData: {
                            organizationId: 'org-1',
                            teamId: 'team-1',
                        },
                    }),
                } as any,
                chat as any,
                {
                    getCommitsForPullRequestForCodeReview: jest
                        .fn()
                        .mockResolvedValue([]),
                } as any,
                { execute: jest.fn() } as any,
                { emit: jest.fn() } as any,
                { execute: jest.fn().mockResolvedValue('job') } as any,
                { execute: jest.fn() } as any,
                { create: jest.fn() } as any,
                carryReviewCheckToMergeQueueUseCase as any,
            );
            await handler.execute(comment('@kody runtime') as any);

            expect(chat.execute).toHaveBeenCalledTimes(1);
        });

        it('a gate failure never blocks the review', async () => {
            runtimeGate.shouldRecord.mockRejectedValue(new Error('db down'));
            const payload: any = makeGitHubPullRequestWebhookPayload('opened');
            await handler.execute({
                event: 'pull_request',
                platformType: PlatformType.GITHUB,
                payload,
            } as any);

            expect(runtimeRows()).toHaveLength(0);
            expect(enqueueCodeReviewJobUseCase.execute).toHaveBeenCalledTimes(
                1,
            );
        });

        it('an edited `@kody runtime` comment does not ask again', async () => {
            await handler.execute(comment('@kody runtime', 'edited') as any);

            expect(runtimeRows()).toHaveLength(0);
            expect(enqueueCodeReviewJobUseCase.execute).not.toHaveBeenCalled();
        });
    });
    describe('merge queue pushes', () => {
        const queueRef =
            'refs/heads/gh-readonly-queue/main/pr-42-b849a34be3d6e2b91399a6ddca1a4d3ea153839d';
        const pushParams = (payload: Record<string, unknown>) => ({
            platformType: PlatformType.GITHUB,
            event: 'push',
            payload: {
                after: '8abdf355fd81b893471909152d4c95964c449407',
                repository: {
                    id: 12345,
                    name: 'test-repo',
                    full_name: 'org/test-repo',
                },
                ...payload,
            },
        });

        it('accepts a push that creates a merge queue branch', () => {
            expect(
                handler.canHandle(pushParams({ ref: queueRef, created: true })),
            ).toBe(true);
        });

        it.each([
            ['an ordinary branch push', { ref: 'refs/heads/main' }],
            ['a merge queue branch deletion', { ref: queueRef, deleted: true }],
        ])('still ignores %s', (_label, payload) => {
            expect(handler.canHandle(pushParams(payload))).toBe(false);
        });

        it('hands the queue push to the carry use case and starts no review', async () => {
            const params = pushParams({ ref: queueRef, created: true });

            await handler.execute(params);

            expect(
                carryReviewCheckToMergeQueueUseCase.execute,
            ).toHaveBeenCalledWith(params);
            expect(savePullRequestUseCase.execute).not.toHaveBeenCalled();
            expect(enqueueCodeReviewJobUseCase.execute).not.toHaveBeenCalled();
        });
    });

    describe('new repository events', () => {
        it.each([
            ['installation_repositories', 'added'],
            ['repository', 'created'],
        ])(
            'syncs the teams on the installation for %s/%s',
            async (event, action) => {
                const params = {
                    platformType: PlatformType.GITHUB,
                    event,
                    signature: { kind: 'github-app' },
                    payload: { action, installation: { id: 42 } },
                };

                expect(handler.canHandle(params as any)).toBe(true);
                await handler.execute(params as any);

                expect(
                    syncAllRepositoriesUseCase.syncInstallation,
                ).toHaveBeenCalledWith('42');
                expect(savePullRequestUseCase.execute).not.toHaveBeenCalled();
            },
        );

        describe('when signatures are enforced', () => {
            const previous =
                process.env.CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED;

            beforeEach(() => {
                process.env.CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED = 'true';
            });
            afterEach(() => {
                if (previous === undefined) {
                    delete process.env
                        .CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED;
                } else {
                    process.env.CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED =
                        previous;
                }
            });

            it.each([
                ['no signature', undefined],
                ['no signature (null)', null],
                [
                    "a signature that is not the GitHub App's",
                    { kind: 'hmac', digest: 'a'.repeat(64), rawBody: '' },
                ],
            ])('does not sync on %s', async (_name, signature) => {
                for (const [event, action] of [
                    ['installation_repositories', 'added'],
                    ['repository', 'created'],
                ]) {
                    await handler.execute({
                        platformType: PlatformType.GITHUB,
                        event,
                        signature,
                        payload: { action, installation: { id: 42 } },
                    } as any);
                }

                expect(
                    syncAllRepositoriesUseCase.syncInstallation,
                ).not.toHaveBeenCalled();
            });

            it('syncs when the GitHub App signed it', async () => {
                await handler.execute({
                    platformType: PlatformType.GITHUB,
                    event: 'repository',
                    signature: { kind: 'github-app' },
                    payload: { action: 'created', installation: { id: 42 } },
                } as any);

                expect(
                    syncAllRepositoriesUseCase.syncInstallation,
                ).toHaveBeenCalledWith('42');
            });
        });

        it('while not enforced, still syncs an unsigned one', async () => {
            const previous =
                process.env.CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED;
            process.env.CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED = 'false';
            try {
                await handler.execute({
                    platformType: PlatformType.GITHUB,
                    event: 'repository',
                    payload: { action: 'created', installation: { id: 42 } },
                } as any);

                expect(
                    syncAllRepositoriesUseCase.syncInstallation,
                ).toHaveBeenCalledWith('42');
            } finally {
                if (previous === undefined) {
                    delete process.env.CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED;
                } else {
                    process.env.CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED = previous;
                }
            }
        });

        it('ignores a repository event other than creation', () => {
            expect(
                handler.canHandle({
                    platformType: PlatformType.GITHUB,
                    event: 'repository',
                    payload: { action: 'archived', installation: { id: 42 } },
                } as any),
            ).toBe(false);
        });
    });

    it('resolves the context on the Enterprise Server that sent the event', async () => {
        const payload = makeGitHubPullRequestWebhookPayload('closed');
        await handler.execute({
            platformType: PlatformType.GITHUB,
            event: 'pull_request',
            payload: {
                ...payload,
                repository: {
                    ...payload.repository,
                    url: 'https://ghe-b.example/api/v3/repos/org/test-repo',
                    html_url: 'https://ghe-b.example/org/test-repo',
                },
            },
        } as any);

        // GitHub Enterprise Server numbers repositories per server.
        expect(webhookContextService.getContext).toHaveBeenCalledWith(
            PlatformType.GITHUB,
            '12345',
            { host: 'ghe-b.example', repositoryFullName: 'org/test-repo' },
        );
    });

    describe('review re-request', () => {
        const kody = { login: 'kody-ai[bot]', node_id: 'BOT_kody' };
        const reviewRequested = (requested: Record<string, unknown>) => ({
            platformType: PlatformType.GITHUB,
            event: 'pull_request',
            correlationId: 'corr-1',
            payload: {
                ...makeGitHubPullRequestWebhookPayload('review_requested'),
                ...requested,
            },
        });

        beforeEach(() => {
            codeManagementService.isOwnAccount.mockResolvedValue(true);
            codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
                PullRequestReviewState.CHANGES_REQUESTED,
            );
        });

        it('starts a review as a command on a PR Kody already reviewed', async () => {
            const params = reviewRequested({ requested_reviewer: kody });

            expect(handler.canHandle(params as any)).toBe(true);
            await handler.execute(params as any);

            expect(codeManagementService.isOwnAccount).toHaveBeenCalledWith(
                { organizationAndTeamData, account: kody },
                PlatformType.GITHUB,
            );
            expect(
                codeManagementService.getReviewStatusByPullRequest,
            ).toHaveBeenCalledWith({
                organizationAndTeamData,
                // The owner comes from the repository, not the integration
                // account: a token integration can review other owners' repos.
                repository: {
                    id: '12345',
                    name: 'test-repo',
                    fullName: expect.stringMatching(/^[^/]+\/test-repo$/),
                },
                prNumber: 42,
            });
            // Saved as the event it is, with the team the context resolved;
            // only the review job is a command.
            expect(savePullRequestUseCase.execute).toHaveBeenCalledWith({
                ...params,
                organizationAndTeamData,
            });
            expect(enqueueCodeReviewJobUseCase.execute).toHaveBeenCalledTimes(
                1,
            );
            expect(enqueueCodeReviewJobUseCase.execute).toHaveBeenCalledWith({
                codeManagementPayload: {
                    ...params.payload,
                    action: 'synchronize',
                    origin: 'command',
                },
                event: 'pull_request',
                platformType: PlatformType.GITHUB,
                organizationAndTeamData,
                teamAutomationId: 'ta-1',
                correlationId: 'corr-1',
            });
            // A click is not a push: nothing was implemented or force-pushed.
            expect(
                enqueueImplementationCheckUseCase.execute,
            ).not.toHaveBeenCalled();
            expect(outboxRepository.create).not.toHaveBeenCalled();
        });

        // GitHub sends the same event when Kody's account is asked for the
        // first time (CODEOWNERS, a reviewer picked while opening the PR).
        // There the `opened` event decides, with every guard a command skips.
        it.each([PullRequestReviewState.NONE, null])(
            'starts nothing on a PR Kody has not reviewed yet (%s)',
            async (status) => {
                codeManagementService.getReviewStatusByPullRequest.mockResolvedValue(
                    status,
                );

                await handler.execute(
                    reviewRequested({ requested_reviewer: kody }) as any,
                );

                expect(savePullRequestUseCase.execute).not.toHaveBeenCalled();
                expect(
                    enqueueCodeReviewJobUseCase.execute,
                ).not.toHaveBeenCalled();
            },
        );

        it('starts nothing when the reviewer asked is somebody else', async () => {
            codeManagementService.isOwnAccount.mockResolvedValue(false);
            const params = reviewRequested({
                requested_reviewer: { login: 'alice', node_id: 'U_alice' },
            });

            expect(handler.canHandle(params as any)).toBe(true);
            await handler.execute(params as any);

            expect(
                codeManagementService.getReviewStatusByPullRequest,
            ).not.toHaveBeenCalled();
            expect(savePullRequestUseCase.execute).not.toHaveBeenCalled();
            expect(enqueueCodeReviewJobUseCase.execute).not.toHaveBeenCalled();
        });

        it('does not handle a request made to a team', () => {
            expect(
                handler.canHandle(
                    reviewRequested({
                        requested_team: { slug: 'backend' },
                    }) as any,
                ),
            ).toBe(false);
        });

        it('starts nothing on a repository Kody does not review', async () => {
            webhookContextService.getContext.mockResolvedValue(null);

            await handler.execute(
                reviewRequested({ requested_reviewer: kody }) as any,
            );

            expect(codeManagementService.isOwnAccount).not.toHaveBeenCalled();
            expect(enqueueCodeReviewJobUseCase.execute).not.toHaveBeenCalled();
        });

        // A rate limit lifts: the click must survive it.
        it('fails the event, to be retried, when GitHub rate-limits the check of whose request it is', async () => {
            codeManagementService.isOwnAccount.mockRejectedValue(
                Object.assign(new Error('rate limited'), {
                    status: 403,
                    response: { headers: { 'retry-after': '30' } },
                }),
            );

            await expect(
                handler.execute(
                    reviewRequested({ requested_reviewer: kody }) as any,
                ),
            ).rejects.toThrow('GitHub secondary rate limit');
            expect(enqueueCodeReviewJobUseCase.execute).not.toHaveBeenCalled();
        });

        // Nearly every review request is for somebody else: one whose owner
        // cannot be told, and would not be on a retry, is dropped.
        it('drops the event when it cannot tell whose request it is', async () => {
            codeManagementService.isOwnAccount.mockRejectedValue(
                new Error('bad credentials'),
            );

            await expect(
                handler.execute(
                    reviewRequested({ requested_reviewer: kody }) as any,
                ),
            ).resolves.toBeUndefined();
            expect(enqueueCodeReviewJobUseCase.execute).not.toHaveBeenCalled();
        });

        it('fails the event when the review Kody was asked for cannot be queued', async () => {
            const failed = new Error('queue down');
            enqueueCodeReviewJobUseCase.execute.mockRejectedValue(failed);

            await expect(
                handler.execute(
                    reviewRequested({ requested_reviewer: kody }) as any,
                ),
            ).rejects.toBe(failed);
        });
    });

    describe('approval re-check', () => {
        const kody = {
            login: 'kody-ai[bot]',
            node_id: 'BOT_kody',
            type: 'Bot',
        };
        const person = { login: 'alice', node_id: 'U_alice', type: 'User' };
        const repository = {
            id: 12345,
            name: 'test-repo',
            full_name: 'org/test-repo',
        };
        const pullRequest = { number: 42, state: 'open' };

        const threadEvent = (
            action: string,
            extra: Record<string, unknown> = {},
        ) => ({
            platformType: PlatformType.GITHUB,
            event: 'pull_request_review_thread',
            correlationId: 'corr-1',
            payload: {
                action,
                pull_request: pullRequest,
                repository,
                sender: person,
                thread: {
                    node_id: 'PRRT_1',
                    comments: [{ id: 987, node_id: 'PRRC_1' }, { id: 988 }],
                },
                ...extra,
            },
        });

        const labelEvent = (
            action: string,
            extra: Record<string, unknown> = {},
        ) => ({
            platformType: PlatformType.GITHUB,
            event: 'pull_request',
            correlationId: 'corr-1',
            payload: {
                action,
                number: 42,
                pull_request: pullRequest,
                repository,
                sender: person,
                label: { name: 'safe-to-approve' },
                ...extra,
            },
        });

        it('re-checks the PR when one of its threads is resolved', async () => {
            const params = threadEvent('resolved');

            expect(handler.canHandle(params as any)).toBe(true);
            await handler.execute(params as any);

            expect(approvalRecheck.recheck).toHaveBeenCalledWith({
                platformType: PlatformType.GITHUB,
                organizationAndTeamData,
                teamAutomationId: 'ta-1',
                repository: { id: '12345', name: 'test-repo' },
                prNumber: 42,
                // The thread's first comment is the one Kody posted, when
                // the thread is Kody's.
                trigger: { kind: 'thread_resolved', commentId: '987' },
                correlationId: 'corr-1',
            });
        });

        it.each([
            ['a resolved thread', threadEvent('resolved')],
            ['a label change', labelEvent('labeled')],
        ])(
            'hands the signature of %s to the context lookup',
            async (_, params) => {
                const signature = { kind: 'github-app' } as const;

                await handler.execute({ ...params, signature } as any);

                expect(webhookContextService.getContext.mock.calls).toEqual([
                    [
                        PlatformType.GITHUB,
                        '12345',
                        expect.objectContaining({ signature }),
                    ],
                ]);
            },
        );

        it('ignores a thread being unresolved', () => {
            expect(handler.canHandle(threadEvent('unresolved') as any)).toBe(
                false,
            );
        });

        it.each(['labeled', 'unlabeled'])(
            're-checks the PR when a person %s it, without starting a review',
            async (action) => {
                const params = labelEvent(action);

                expect(handler.canHandle(params as any)).toBe(true);
                await handler.execute(params as any);

                expect(
                    codeManagementService.isOwnAccount,
                ).not.toHaveBeenCalled();
                expect(approvalRecheck.recheck).toHaveBeenCalledWith({
                    platformType: PlatformType.GITHUB,
                    organizationAndTeamData,
                    teamAutomationId: 'ta-1',
                    repository: { id: '12345', name: 'test-repo' },
                    prNumber: 42,
                    trigger: { kind: 'labels_changed' },
                    correlationId: 'corr-1',
                });
                expect(savePullRequestUseCase.execute).not.toHaveBeenCalled();
                expect(
                    enqueueCodeReviewJobUseCase.execute,
                ).not.toHaveBeenCalled();
            },
        );

        // A token integration's account can be a person's, or another
        // automation's. A check never changes labels, so re-checking after
        // Kody's own label change cannot loop.
        it('re-checks a label change made by the integration account too', async () => {
            codeManagementService.isOwnAccount.mockResolvedValue(true);

            await handler.execute(
                labelEvent('labeled', { sender: kody }) as any,
            );

            expect(approvalRecheck.recheck).toHaveBeenCalledTimes(1);
            expect(approvalRecheck.recheck).toHaveBeenCalledWith({
                platformType: PlatformType.GITHUB,
                organizationAndTeamData,
                teamAutomationId: 'ta-1',
                repository: { id: '12345', name: 'test-repo' },
                prNumber: 42,
                trigger: { kind: 'labels_changed' },
                correlationId: 'corr-1',
            });
        });

        it.each([
            [
                'a thread',
                threadEvent('resolved', {
                    pull_request: { number: 42, state: 'closed' },
                }),
            ],
            [
                'a label',
                labelEvent('labeled', {
                    pull_request: { number: 42, state: 'closed' },
                }),
            ],
        ])(
            'does not re-check a closed PR when %s changes',
            async (_, params) => {
                await handler.execute(params as any);

                expect(approvalRecheck.recheck).not.toHaveBeenCalled();
            },
        );

        it('does not re-check a repository Kody does not review', async () => {
            webhookContextService.getContext.mockResolvedValue(null);

            await handler.execute(threadEvent('resolved') as any);
            await handler.execute(labelEvent('labeled') as any);

            expect(approvalRecheck.recheck).not.toHaveBeenCalled();
            expect(codeManagementService.isOwnAccount).not.toHaveBeenCalled();
        });

        it('leaves these events to the cron where the re-check is not provided', async () => {
            const module = await Test.createTestingModule({
                providers: [
                    GitHubPullRequestHandler,
                    ...[
                        SavePullRequestUseCase,
                        WebhookContextService,
                        ChatWithKodyFromGitUseCase,
                        CodeManagementService,
                        GenerateIssuesFromPrClosedUseCase,
                        EventEmitter2,
                        EnqueueCodeReviewJobUseCase,
                        EnqueueImplementationCheckUseCase,
                        CarryReviewCheckToMergeQueueUseCase,
                        SyncAllRepositoriesUseCase,
                        HumanReviewReconciliationService,
                    ].map((provide) => ({ provide, useValue: {} })),
                    { provide: OUTBOX_MESSAGE_REPOSITORY_TOKEN, useValue: {} },
                ],
            }).compile();
            const withoutRecheck = module.get(GitHubPullRequestHandler);

            expect(
                withoutRecheck.canHandle(threadEvent('resolved') as any),
            ).toBe(false);
            expect(withoutRecheck.canHandle(labelEvent('labeled') as any)).toBe(
                false,
            );
        });
    });

    it('hands the signature the delivery carried to the context lookup', async () => {
        const signature = { kind: 'github-app' } as const;

        await handler.execute({
            event: 'pull_request',
            platformType: PlatformType.GITHUB,
            payload: makeGitHubPullRequestWebhookPayload('synchronize'),
            signature,
        } as any);

        expect(webhookContextService.getContext).toHaveBeenCalled();
        for (const call of webhookContextService.getContext.mock.calls) {
            expect(call[2]).toEqual(expect.objectContaining({ signature }));
        }
    });
});
