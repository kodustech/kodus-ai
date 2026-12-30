jest.mock(
    '@libs/issues/application/use-cases/generate-issues-from-pr-closed.use-case',
    () => ({
        GenerateIssuesFromPrClosedUseCase: class GenerateIssuesFromPrClosedUseCase {},
    }),
);
jest.mock(
    '@libs/platform/application/use-cases/codeManagement/chatWithKodyFromGit.use-case',
    () => ({
        ChatWithKodyFromGitUseCase: class ChatWithKodyFromGitUseCase {},
    }),
);

import { APPROVAL_RECHECK_TOKEN } from '@libs/code-review/domain/approval/approval-recheck.contract';
import { EnqueueImplementationCheckUseCase } from '@libs/code-review/application/use-cases/enqueue-implementation-check.use-case';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { EnqueueCodeReviewJobUseCase } from '@libs/core/workflow/application/use-cases/enqueue-code-review-job.use-case';
import { OUTBOX_MESSAGE_REPOSITORY_TOKEN } from '@libs/core/workflow/domain/contracts/outbox-message.repository.contract';
import { GenerateIssuesFromPrClosedUseCase } from '@libs/issues/application/use-cases/generate-issues-from-pr-closed.use-case';
import { WebhookContextService } from '@libs/platform/application/services/webhook-context.service';
import { ChatWithKodyFromGitUseCase } from '@libs/platform/application/use-cases/codeManagement/chatWithKodyFromGit.use-case';
import { SavePullRequestUseCase } from '@libs/platformData/application/use-cases/pullRequests/save.use-case';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { CodeManagementService } from '../../adapters/services/codeManagement.service';
import { ForgejoPullRequestHandler } from './forgejoPullRequest.handler';

describe('ForgejoPullRequestHandler approval re-check', () => {
    const organizationAndTeamData = {
        organizationId: 'org-1',
        teamId: 'team-1',
    };
    let webhookContextService: { getContext: jest.Mock };
    let savePullRequest: { execute: jest.Mock };
    let enqueueCodeReview: { execute: jest.Mock };
    let approvalRecheck: { recheck: jest.Mock };

    const make = async (withRecheck = true) => {
        const module = await Test.createTestingModule({
            providers: [
                ForgejoPullRequestHandler,
                { provide: SavePullRequestUseCase, useValue: savePullRequest },
                {
                    provide: WebhookContextService,
                    useValue: webhookContextService,
                },
                { provide: ChatWithKodyFromGitUseCase, useValue: {} },
                { provide: CodeManagementService, useValue: {} },
                {
                    provide: GenerateIssuesFromPrClosedUseCase,
                    useValue: { execute: jest.fn() },
                },
                { provide: EventEmitter2, useValue: { emit: jest.fn() } },
                {
                    provide: EnqueueCodeReviewJobUseCase,
                    useValue: enqueueCodeReview,
                },
                {
                    provide: EnqueueImplementationCheckUseCase,
                    useValue: { execute: jest.fn() },
                },
                {
                    provide: OUTBOX_MESSAGE_REPOSITORY_TOKEN,
                    useValue: { create: jest.fn() },
                },
                ...(withRecheck
                    ? [
                          {
                              provide: APPROVAL_RECHECK_TOKEN,
                              useValue: approvalRecheck,
                          },
                      ]
                    : []),
            ],
        }).compile();
        return module.get(ForgejoPullRequestHandler);
    };

    // Forgejo sends label changes as `pull_request` events
    // (X-Forgejo-Event-Type: pull_request_label).
    const labelEvent = (action: string, state = 'open') => ({
        platformType: PlatformType.FORGEJO,
        event: 'pull_request',
        correlationId: 'corr-1',
        payload: {
            action,
            number: 42,
            pull_request: { number: 42, state },
            repository: { id: 12345, name: 'repo', full_name: 'org/repo' },
            sender: { id: 7, login: 'alice' },
        },
    });

    beforeEach(() => {
        webhookContextService = {
            getContext: jest.fn().mockResolvedValue({
                organizationAndTeamData,
                teamAutomationId: 'ta-1',
            }),
        };
        savePullRequest = { execute: jest.fn() };
        enqueueCodeReview = { execute: jest.fn() };
        approvalRecheck = {
            recheck: jest.fn().mockResolvedValue({ outcome: 'approved' }),
        };
    });

    it.each(['label_updated', 'label_cleared'])(
        're-checks the PR on %s, without starting a review',
        async (action) => {
            const handler = await make();
            const params = labelEvent(action);

            expect(handler.canHandle(params as any)).toBe(true);
            await handler.execute(params as any);

            expect(approvalRecheck.recheck).toHaveBeenCalledWith({
                platformType: PlatformType.FORGEJO,
                organizationAndTeamData,
                teamAutomationId: 'ta-1',
                repository: { id: '12345', name: 'org/repo' },
                prNumber: 42,
                trigger: { kind: 'labels_changed' },
                correlationId: 'corr-1',
            });
            expect(savePullRequest.execute).not.toHaveBeenCalled();
            expect(enqueueCodeReview.execute).not.toHaveBeenCalled();
        },
    );

    it('hands the signature the delivery carried to the context lookup', async () => {
        const signature = { kind: 'hmac', digest: 'ab', rawBody: 'e30=' };

        await (
            await make()
        ).execute({ ...labelEvent('label_updated'), signature } as any);

        expect(webhookContextService.getContext.mock.calls).toEqual([
            [
                PlatformType.FORGEJO,
                '12345',
                expect.objectContaining({ signature }),
            ],
        ]);
    });

    it('does not re-check a closed PR', async () => {
        const handler = await make();

        await handler.execute(labelEvent('label_updated', 'closed') as any);

        expect(approvalRecheck.recheck).not.toHaveBeenCalled();
    });

    it('does not re-check a repository Kody does not review', async () => {
        webhookContextService.getContext.mockResolvedValue(null);
        const handler = await make();

        await handler.execute(labelEvent('label_updated') as any);

        expect(approvalRecheck.recheck).not.toHaveBeenCalled();
    });

    it('leaves label changes to the cron where the re-check is not provided', async () => {
        const handler = await make(false);

        expect(handler.canHandle(labelEvent('label_updated') as any)).toBe(
            false,
        );
    });
});
