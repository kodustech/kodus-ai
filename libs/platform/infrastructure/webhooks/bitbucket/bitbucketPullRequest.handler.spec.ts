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

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { IWebhookEventParams } from '@libs/platform/domain/platformIntegrations/interfaces/webhook-event-handler.interface';
import {
    BitbucketPullRequestHandler,
    bitbucketMergeCommitSha,
} from './bitbucketPullRequest.handler';

describe('BitbucketPullRequestHandler deterministic logic', () => {
    let handler: BitbucketPullRequestHandler;

    beforeEach(() => {
        jest.clearAllMocks();
        // The two covered methods use no constructor dependency, so inert
        // stubs are sufficient for direct construction.
        handler = new BitbucketPullRequestHandler(
            {} as any, // webhookContextService
            {} as any, // pullRequestsService
            {} as any, // savePullRequestUseCase
            {} as any, // chatWithKodyFromGitUseCase
            {} as any, // codeManagement
            {} as any, // generateIssuesFromPrClosedUseCase
            {} as any, // eventEmitter
            {} as any, // enqueueCodeReviewJobUseCase
            {} as any, // enqueueImplementationCheckUseCase
            {} as any, // outboxRepository
            {} as any, // enqueueAstGraphUpdateOnMergedUseCase (optional)
        );
    });

    describe('canHandle', () => {
        const SUPPORTED_EVENTS = [
            // cloud events
            'pullrequest:created',
            'pullrequest:updated',
            'pullrequest:fulfilled',
            'pullrequest:rejected',
            'pullrequest:comment_created',
            // data center events
            'pr:opened',
            'pr:modified',
            'pr:reviewer:updated',
            'pr:comment:added',
            'pr:merged',
            'pr:declined',
        ];

        it.each(SUPPORTED_EVENTS)(
            'returns true for BITBUCKET event "%s"',
            (event) => {
                const params = {
                    platformType: PlatformType.BITBUCKET,
                    event,
                } as unknown as IWebhookEventParams;

                expect(handler.canHandle(params)).toBe(true);
            },
        );

        it('returns false when platformType is not BITBUCKET but the event is supported', () => {
            const params = {
                platformType: PlatformType.GITHUB,
                event: 'pullrequest:created',
            } as unknown as IWebhookEventParams;

            // Kills the && -> || mutant: a supported event alone must not pass.
            expect(handler.canHandle(params)).toBe(false);
        });

        it('returns false for a BITBUCKET event that is not in the supported list', () => {
            const params = {
                platformType: PlatformType.BITBUCKET,
                event: 'pullrequest:approved',
            } as unknown as IWebhookEventParams;

            expect(handler.canHandle(params)).toBe(false);
        });

        it('returns false for an empty event string on BITBUCKET', () => {
            const params = {
                platformType: PlatformType.BITBUCKET,
                event: '',
            } as unknown as IWebhookEventParams;

            expect(handler.canHandle(params)).toBe(false);
        });

        it('returns false when both platform and event are wrong', () => {
            const params = {
                platformType: PlatformType.GITLAB,
                event: 'merge_request',
            } as unknown as IWebhookEventParams;

            expect(handler.canHandle(params)).toBe(false);
        });

        it('does not treat a GitHub-style pull_request event as supported on BITBUCKET', () => {
            const params = {
                platformType: PlatformType.BITBUCKET,
                event: 'pull_request',
            } as unknown as IWebhookEventParams;

            expect(handler.canHandle(params)).toBe(false);
        });
    });

    describe('isBitbucketPullRequestEvent', () => {
        const call = (event: any): boolean =>
            (handler as any).isBitbucketPullRequestEvent(event);

        it('returns true for a complete Cloud event (pullrequest + actor + repository)', () => {
            const event = {
                pullrequest: { id: 1 },
                actor: { uuid: 'u' },
                repository: { uuid: 'r' },
            };

            expect(call(event)).toBe(true);
        });

        it('returns false for a Cloud event missing the repository', () => {
            const event = {
                pullrequest: { id: 1 },
                actor: { uuid: 'u' },
                // repository undefined
            };

            expect(call(event)).toBe(false);
        });

        it('returns false for a Cloud event missing the pullrequest', () => {
            const event = {
                actor: { uuid: 'u' },
                repository: { uuid: 'r' },
            };

            expect(call(event)).toBe(false);
        });

        it('returns false for a Cloud event missing the actor', () => {
            const event = {
                pullrequest: { id: 1 },
                repository: { uuid: 'r' },
            };

            expect(call(event)).toBe(false);
        });

        it('returns true for a Data Center event without a repository', () => {
            const event = {
                isDataCenterEvent: true,
                pullrequest: { id: 1 },
                actor: { uuid: 'u' },
                // repository intentionally absent - not required for DC
            };

            // Kills mutants that drop the isDataCenterEvent guard on the
            // repository requirement.
            expect(call(event)).toBe(true);
        });

        it('returns false for a Data Center event missing the pullrequest', () => {
            const event = {
                isDataCenterEvent: true,
                actor: { uuid: 'u' },
            };

            expect(call(event)).toBe(false);
        });

        it('returns false for a Data Center event missing the actor', () => {
            const event = {
                isDataCenterEvent: true,
                pullrequest: { id: 1 },
            };

            expect(call(event)).toBe(false);
        });

        it('requires repository when isDataCenterEvent is truthy but not strictly true', () => {
            const event = {
                isDataCenterEvent: 'true', // string, not boolean true
                pullrequest: { id: 1 },
                actor: { uuid: 'u' },
                // repository absent -> must be treated as a Cloud event -> false
            };

            // Kills the === true -> == true / truthiness mutants.
            expect(call(event)).toBe(false);
        });

        it('returns false for null input', () => {
            expect(call(null)).toBe(false);
        });

        it('returns false for undefined input', () => {
            expect(call(undefined)).toBe(false);
        });

        it('returns false for an empty object', () => {
            expect(call({})).toBe(false);
        });

        it('accepts a Cloud event even when repository is falsy-but-defined only if truly defined', () => {
            // repository defined (empty object) counts as present.
            const event = {
                pullrequest: { id: 1 },
                actor: { uuid: 'u' },
                repository: {},
            };

            expect(call(event)).toBe(true);
        });
    });
    // getCommitsForPullRequestForCodeReview returns null when Bitbucket fails
    // the call for a non-transient reason; reading `.length` on it logged a
    // misleading TypeError on every such webhook (87/day). A refused
    // credential throws instead.
    describe('shouldTriggerCodeReview on pullrequest:updated', () => {
        const buildHandler = (commits: unknown) => {
            const codeManagement = {
                getCommitsForPullRequestForCodeReview:
                    commits instanceof Error
                        ? jest.fn().mockRejectedValue(commits)
                        : jest.fn().mockResolvedValue(commits),
            };
            const h = new BitbucketPullRequestHandler(
                {
                    getContext: jest.fn().mockResolvedValue({
                        organizationAndTeamData: {
                            organizationId: 'org-1',
                            teamId: 'team-1',
                        },
                    }),
                } as any,
                {
                    findByNumberAndRepositoryName: jest.fn().mockResolvedValue({
                        isDraft: false,
                        commits: [{ sha: 'stored-sha' }],
                    }),
                } as any,
                {} as any,
                {} as any,
                codeManagement as any,
                {} as any,
                {} as any,
                {} as any,
                {} as any,
                {} as any,
            );
            return h as any;
        };

        const params = {
            event: 'pullrequest:updated',
            platformType: PlatformType.BITBUCKET,
            payload: {
                pullrequest: { id: 7, state: 'OPEN', draft: false },
                actor: { uuid: '{actor}' },
                repository: { uuid: '{repo-1}', name: 'repo' },
            },
        } as unknown as IWebhookEventParams;

        it('does not throw when the commit fetch returned null and still reviews the open PR', async () => {
            const h = buildHandler(null);

            await expect(h.shouldTriggerCodeReview(params)).resolves.toBe(true);
            expect(h.logger.error).not.toHaveBeenCalled();
        });

        it('still reviews the open PR when Bitbucket refuses the credential, logging a warning with the organization', async () => {
            const refusal = Object.assign(new Error('Unauthorized'), {
                name: 'HTTPError',
                status: 401,
                request: {},
            });
            const h = buildHandler(refusal);

            await expect(h.shouldTriggerCodeReview(params)).resolves.toBe(true);
            expect(h.logger.error).not.toHaveBeenCalled();
            expect(h.logger.warn).toHaveBeenCalledWith({
                message: 'Error checking PR commits: Unauthorized',
                context: 'BitbucketPullRequestHandler',
                serviceName: 'BitbucketPullRequestHandler',
                metadata: {
                    organizationAndTeamData: {
                        organizationId: 'org-1',
                        teamId: 'team-1',
                    },
                    prId: 7,
                    event: 'pullrequest:updated',
                    reason: 'code_host_credential_rejected',
                    status: 401,
                },
                error: refusal,
            });
        });

        it('skips the review when the head commit was already analyzed', async () => {
            const h = buildHandler([{ sha: 'stored-sha' }]);

            await expect(h.shouldTriggerCodeReview(params)).resolves.toBe(
                false,
            );
        });
    });
});

describe('bitbucketMergeCommitSha', () => {
    it('reads the merge commit, not the pre-merge target tip, on Data Center', () => {
        expect(
            bitbucketMergeCommitSha({
                isDataCenterEvent: true,
                pullrequest: {
                    toRef: { latestCommit: 'target-tip' },
                    properties: { mergeCommit: { id: 'merge-commit' } },
                },
            }),
        ).toBe('merge-commit');
    });

    it('reads merge_commit.hash on Cloud', () => {
        expect(
            bitbucketMergeCommitSha({
                pullrequest: { merge_commit: { hash: 'cloud-merge' } },
            }),
        ).toBe('cloud-merge');
    });
});

describe('BitbucketPullRequestHandler on a Data Center merge', () => {
    it('forwards the merge commit, not the pre-merge target tip, to the graph update', async () => {
        const execute = jest.fn().mockResolvedValue(undefined);
        const handler = new BitbucketPullRequestHandler(
            {
                getContext: async () => ({
                    organizationAndTeamData: {
                        organizationId: 'org',
                        teamId: 'team',
                    },
                }),
            } as any,
            {} as any,
            { execute: async () => ({ status: 'closed' }) } as any,
            {} as any,
            {
                getDefaultBranch: async () => 'main',
                getFilesByPullRequestId: async () => [],
            } as any,
            { execute: jest.fn() } as any,
            { emit: jest.fn() } as any,
            {} as any,
            {} as any,
            { create: async () => undefined } as any,
            { execute } as any,
        );
        jest.spyOn(handler as any, 'shouldTriggerCodeReview').mockResolvedValue(
            false,
        );

        await handler.execute({
            event: 'pr:merged',
            platformType: PlatformType.BITBUCKET,
            payload: {
                isDataCenterEvent: true,
                eventKey: 'pr:merged',
                actor: { name: 'dev' },
                pullrequest: {
                    id: 7,
                    state: 'MERGED',
                    properties: { mergeCommit: { id: 'merge-commit' } },
                    toRef: {
                        id: 'refs/heads/main',
                        displayId: 'main',
                        latestCommit: 'target-tip',
                        repository: {
                            id: 42,
                            name: 'repo',
                            slug: 'repo',
                            project: { key: 'P' },
                        },
                    },
                    fromRef: {
                        id: 'refs/heads/feature',
                        displayId: 'feature',
                        latestCommit: 'feature-tip',
                        repository: {
                            id: 42,
                            name: 'repo',
                            slug: 'repo',
                            project: { key: 'P' },
                        },
                    },
                },
            },
        } as any);
        await new Promise((resolve) => setImmediate(resolve));

        expect(execute).toHaveBeenCalledTimes(1);
        expect(execute.mock.calls[0][0].newSha).toBe('merge-commit');
    });
});
