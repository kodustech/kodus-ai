import { scanFixEvent } from './scan-fix-event';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { ScanFixJob } from '@libs/platformData/infrastructure/adapters/repositories/schemas/scan-fix-job.model';
import { createLogger } from '@libs/core/log/logger';
import {
    getMappedPlatform,
    githubWebhookSource,
    gitlabWebhookSource,
    webhookConfigsOfInstance,
} from '@libs/common/utils/webhooks';
import { IntegrationConfigKey, PlatformType } from '@libs/core/domain/enums';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { with429Retry } from '@libs/core/infrastructure/http/rate-limit-retry';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import {
    integrationRefusesDelivery,
    WebhookSignature,
} from '@libs/common/utils/webhooks/webhookSignature';
import { stripCurlyBracesFromUUIDs } from '@libs/platform/domain/platformIntegrations/types/webhooks/webhooks-bitbucket.type';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { codeHostCredentialRefusal } from '@libs/platform/infrastructure/adapters/services/code-host-credential-refusal';
import {
    IPullRequestsService,
    PULL_REQUESTS_SERVICE_TOKEN,
} from '@libs/platformData/domain/pullRequests/contracts/pullRequests.service.contracts';
import { IPullRequests } from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';
import { Inject, Injectable } from '@nestjs/common';

@Injectable()
export class SavePullRequestUseCase {
    private readonly logger = createLogger(SavePullRequestUseCase.name);

    constructor(
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,

        @Inject(PULL_REQUESTS_SERVICE_TOKEN)
        private readonly pullRequestsService: IPullRequestsService,

        private readonly codeManagement: CodeManagementService,
        @InjectModel(ScanFixJob.name)
        private readonly fixes?: Model<ScanFixJob>,
    ) {}

    public async execute(params: {
        payload: any;
        platformType: PlatformType;
        event: string;
        /**
         * The workspace the handler's webhook context resolved. When given,
         * the PR is saved there, so it lands with the team that reviews it.
         */
        organizationAndTeamData?: OrganizationAndTeamData;
        /** The delivery's signature, judged when the integration is looked up here. */
        signature?: WebhookSignature | null;
    }): Promise<IPullRequests | null> {
        const { payload, platformType, event } = params;

        if (this.isValidPullRequestAction({ payload, platformType })) {
            const sanitizedPayload =
                platformType === PlatformType.BITBUCKET
                    ? stripCurlyBracesFromUUIDs(payload)
                    : payload;

            const mappedPlatform = getMappedPlatform(platformType);
            if (!mappedPlatform) {
                return;
            }

            const pullRequest = mappedPlatform.mapPullRequest({
                payload: sanitizedPayload,
            });
            if (
                !pullRequest &&
                !pullRequest?.number &&
                !pullRequest?.repository &&
                !pullRequest?.user
            ) {
                return;
            }

            const repository = mappedPlatform.mapRepository({
                payload: sanitizedPayload,
            });
            if (!repository && !repository?.id && !repository?.name) {
                return;
            }

            let organizationAndTeamData: OrganizationAndTeamData | null =
                params.organizationAndTeamData ?? null;

            try {
                if (!organizationAndTeamData) {
                    const foundConfigs =
                        await this.integrationConfigService.findIntegrationConfigWithTeams(
                            IntegrationConfigKey.REPOSITORIES,
                            repository.id,
                            platformType,
                        );
                    // GitLab, Forgejo and GitHub Enterprise Server repository
                    // ids are per instance: keep the integrations of the
                    // instance that sent the webhook. The first config found
                    // used to take a project of another server with that id.
                    const instanceSource =
                        platformType === PlatformType.GITLAB
                            ? gitlabWebhookSource(sanitizedPayload)
                            : platformType === PlatformType.GITHUB
                              ? githubWebhookSource(sanitizedPayload)
                              : undefined;
                    const configs = webhookConfigsOfInstance(
                        platformType,
                        foundConfigs,
                        instanceSource
                            ? {
                                  ...instanceSource,
                                  repositoryId: repository.id,
                              }
                            : {
                                  host: repository.url,
                                  repositoryId: repository.id,
                                  repositoryFullName: repository.fullName,
                              },
                    );

                    // Without a resolved context the handler's check did not
                    // run here: an integration that refuses the delivery
                    // must not have its pull request written from it.
                    const accepting = (configs ?? []).filter(
                        (config) =>
                            !integrationRefusesDelivery({
                                platformType,
                                repositoryId: String(repository.id),
                                authDetails:
                                    config?.integration?.authIntegration
                                        ?.authDetails,
                                signature: params.signature,
                            }),
                    );
                    if (configs?.length && !accepting.length) {
                        this.logger.warn({
                            message:
                                'Pull request not saved: the delivery signature does not verify',
                            context: SavePullRequestUseCase.name,
                            metadata: {
                                platformType,
                                repositoryId: repository?.id,
                                pullRequestNumber: pullRequest?.number,
                            },
                        });
                        return null;
                    }

                    if (!configs || !configs.length) {
                        this.logger.warn({
                            message: `No repository configuration found for repository ${repository?.name}`,
                            context: SavePullRequestUseCase.name,
                            metadata: {
                                repositoryName: repository?.name,
                                pullRequestNumber: pullRequest?.number,
                            },
                        });

                        return null;
                    }

                    const organizationAndTeamDataList: OrganizationAndTeamData[] =
                        accepting.map((config) => ({
                            organizationId: config.team.organization.uuid,
                            teamId: config.team.uuid,
                        }));

                    organizationAndTeamData =
                        organizationAndTeamDataList[0] ?? null;
                }

                const relevantUsers = mappedPlatform.mapUsers({
                    payload: sanitizedPayload,
                });

                let resolvedUsers = relevantUsers;

                // GitLab webhook's top-level `user` is the actor (pusher /
                // commenter), not the MR author. Replace it with the real
                // author so the persisted PR record reflects who opened it.
                if (platformType === PlatformType.GITLAB) {
                    const author =
                        await this.codeManagement.resolveMrAuthorFromWebhookPayload(
                            {
                                payload: sanitizedPayload,
                                organizationAndTeamData,
                            },
                            PlatformType.GITLAB,
                        );
                    if (author) {
                        this.logger.log({
                            message:
                                'GitLab webhook actor replaced by resolved MR author',
                            context: SavePullRequestUseCase.name,
                            metadata: {
                                organizationAndTeamData,
                                mrIid: pullRequest?.number,
                                webhookActorId: sanitizedPayload?.user?.id,
                                resolvedAuthorId: author?.id,
                            },
                        });
                        resolvedUsers = {
                            ...(relevantUsers ?? {}),
                            user: author,
                        } as any;
                    }
                }

                const pullRequestWithUserData: any = {
                    ...pullRequest,
                    ...resolvedUsers,
                };

                // Files and commits come from the Git API only when they can
                // have changed (opened, synchronize, ready_for_review), or
                // when the PR was saved without them. Any other event keeps
                // the stored ones untouched.
                const shouldFetchFromApi =
                    this.shouldFetchFilesAndCommits(payload, platformType) ||
                    (await this.savedWithoutFiles({
                        prNumber: pullRequestWithUserData.number,
                        repository,
                        organizationAndTeamData,
                        platformType,
                        event,
                    }));

                let changedFiles: any[] = [];
                let pullRequestCommits: any[] = [];
                // A refused credential still saves the PR, without files and
                // commits: its run is listed on Reviews only with a record,
                // marked so that its next event reads them.
                let filesUnchanged = !shouldFetchFromApi;
                let filesPending = false;

                if (shouldFetchFromApi) {
                    try {
                        ({ changedFiles, pullRequestCommits } =
                            await this.fetchFilesAndCommits({
                                organizationAndTeamData,
                                platformType,
                                repository,
                                prNumber: pullRequestWithUserData.number,
                            }));
                    } catch (error) {
                        const refusal = codeHostCredentialRefusal(error);
                        if (!refusal) {
                            throw error;
                        }
                        this.logger.warn({
                            message:
                                'Code host refused the credential; saving the pull request without files and commits',
                            context: SavePullRequestUseCase.name,
                            metadata: {
                                status: refusal.status,
                                repository: repository?.name,
                                repositoryId: repository?.id,
                                pullRequest: pullRequestWithUserData?.number,
                                organizationAndTeamData,
                                platformType,
                                event,
                            },
                        });
                        changedFiles = [];
                        pullRequestCommits = [];
                        filesUnchanged = true;
                        filesPending = true;
                    }
                }

                try {
                    const result =
                        await this.pullRequestsService.aggregateAndSaveDataStructure(
                            pullRequestWithUserData,
                            repository,
                            changedFiles,
                            [],
                            [],
                            platformType,
                            organizationAndTeamData,
                            pullRequestCommits,
                            undefined,
                            // Closed, assigned, labeled...: the files and
                            // commits are the stored ones. Re-saving them from
                            // the stored copy rewrote every file of the PR on
                            // every such event.
                            {
                                filesUnchanged,
                                ...(filesPending && { filesPending: true }),
                                ...(this.isReopen(payload) && {
                                    reopened: true,
                                }),
                            },
                        );

                    if (this.fixes) {
                        const job = scanFixEvent(
                            sanitizedPayload,
                            platformType,
                            organizationAndTeamData,
                            String(repository.id ?? ''),
                            Number(pullRequest.number),
                        );
                        if (job) {
                            const { _id, ...data } = job;
                            // A late open or duplicate delivery must not supersede a merge.
                            try {
                                const queue = (upsert: boolean) =>
                                    this.fixes!.updateOne(
                                        {
                                            _id,
                                            state: { $ne: 'merged' },
                                            ...(job.state === 'merged'
                                                ? {}
                                                : job.state === 'closed'
                                                  ? {
                                                        eventAt: {
                                                            $lte: job.eventAt,
                                                        },
                                                    }
                                                  : {
                                                        eventAt: {
                                                            $lt: job.eventAt,
                                                        },
                                                    }),
                                        },
                                        {
                                            $set: data,
                                            $unset: { claim: 1, cursor: 1 },
                                        },
                                        { upsert },
                                    );
                                await queue(true).catch((error) => {
                                    if (error?.code !== 11000) throw error;
                                    // The row exists: a newer event stays, or
                                    // two arrived at once and this one lost
                                    // the insert. The filter tells which.
                                    return queue(false);
                                });
                            } catch {
                                this.logger.warn({
                                    context: SavePullRequestUseCase.name,
                                    message:
                                        'Could not queue scan fix verification',
                                });
                            }
                        }
                    }
                    return result;
                } catch (error) {
                    this.logger.error({
                        message: `Failed to aggregate and save pull request data for PR#${pullRequestWithUserData?.number}`,
                        context: SavePullRequestUseCase.name,
                        error,
                        metadata: {
                            repository: repository?.name,
                            pullRequest: pullRequestWithUserData?.number,
                            organizationAndTeamData,
                            platformType,
                            event,
                        },
                    });
                    return null;
                }
            } catch (error) {
                this.logger.error({
                    message: `Failed to save pull request data for PR#${pullRequest?.number}`,
                    context: SavePullRequestUseCase.name,
                    error,
                    metadata: {
                        repository: repository?.name,
                        pullRequest: pullRequest?.number,
                        organizationAndTeamData,
                        platformType,
                        event,
                    },
                });
            }
        }
    }

    /**
     * Whether the stored PR was saved while the code host refused the
     * credential, so this event reads its files and commits. A mark that
     * can't be read saves as before.
     */
    private async savedWithoutFiles(params: {
        prNumber: number;
        repository: { id: string; name: string };
        organizationAndTeamData: OrganizationAndTeamData;
        platformType: PlatformType;
        event: string;
    }): Promise<boolean> {
        const { prNumber, repository, organizationAndTeamData } = params;
        const metadata = {
            pullRequest: prNumber,
            repository: repository?.name,
            repositoryId: repository?.id,
            organizationAndTeamData,
            platformType: params.platformType,
            event: params.event,
        };
        try {
            const pending = await this.pullRequestsService.hasPendingFiles(
                prNumber,
                repository,
                organizationAndTeamData,
            );
            if (pending) {
                this.logger.log({
                    message:
                        'Reading the files of a pull request saved without them',
                    context: SavePullRequestUseCase.name,
                    metadata,
                });
            }
            return pending;
        } catch (error) {
            this.logger.warn({
                message:
                    'Could not read whether a pull request was saved without its files',
                context: SavePullRequestUseCase.name,
                error,
                metadata,
            });
            return false;
        }
    }

    private async fetchFilesAndCommits(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        platformType: PlatformType;
        repository: { id: string; name: string };
        prNumber: number;
    }): Promise<{ changedFiles: any[]; pullRequestCommits: any[] }> {
        const { organizationAndTeamData, platformType, repository, prNumber } =
            params;
        // Sequential + per-call 429 retry. Previously this was a Promise.all
        // of two parallel provider calls, which on gitlab webhook bursts
        // (post-2026-04-29 d51ece1a2) was pinning the @gitbeaker retry budget
        // — both calls would race the same per-endpoint rate limit and 429 in
        // lockstep, causing webhook handler 500s and the review pipeline never
        // starting. Sequential cuts in-flight calls from 2→1; with429Retry
        // honours Retry-After and recovers from transient bursts. The extra
        // ~300ms of wall time per webhook is below the human noise floor.
        const changedFiles = await with429Retry(
            () =>
                this.codeManagement.getFilesByPullRequestId(
                    { organizationAndTeamData, prNumber, repository },
                    platformType,
                ),
            { label: `saveSync:getFiles PR#${prNumber}` },
        );
        const pullRequestCommits = await with429Retry(
            () =>
                this.codeManagement.getCommitsForPullRequestForCodeReview({
                    organizationAndTeamData,
                    repository: { id: repository.id, name: repository.name },
                    prNumber,
                }),
            { label: `saveSync:getCommits PR#${prNumber}` },
        );
        return { changedFiles, pullRequestCommits };
    }

    private isValidPullRequestAction(params: {
        payload: any;
        platformType: PlatformType;
    }): boolean {
        const { payload, platformType } = params;

        const validActions = [
            'opened',
            'closed',
            'synchronize',
            'synchronized',
            'review_requested',
            'review_request_removed',
            'assigned',
            'unassigned',
            'active',
            'completed',
            'abandoned',
            'ready_for_review',
            'reopened',
        ] as const;
        const validObjectActions = [
            'open',
            'close',
            'merge',
            'update',
            'reopen',
        ] as const;

        // bitbucket was already validated by the webhook type
        return (
            validActions.includes(payload?.action) ||
            validObjectActions.includes(payload?.object_attributes?.action) ||
            validActions.includes(payload?.resource?.status) ||
            validActions.includes(payload?.resource?.pullRequest?.status) ||
            platformType === PlatformType.BITBUCKET
        );
    }

    /** GitHub and Forgejo send `reopened`; GitLab `reopen`. */
    private isReopen(payload: any): boolean {
        return (
            payload?.action === 'reopened' ||
            payload?.object_attributes?.action === 'reopen'
        );
    }

    /**
     * Determines if we need to fetch files and commits from the Git API.
     * Only fetch for events that actually change the PR content:
     * - opened: new PR, need all data
     * - synchronize: new commits pushed, need updated data
     * - ready_for_review: draft converted to ready, may need fresh data
     * - open (GitLab): new MR
     * - update with new commits (GitLab): new commits pushed
     *
     * For other events (closed, reopened, assigned, etc.), we can use cached data
     * from the database since the files/commits haven't changed.
     */
    private shouldFetchFilesAndCommits(
        payload: any,
        platformType: PlatformType,
    ): boolean {
        // GitHub actions that require fresh data
        const githubFetchActions = [
            'opened',
            'synchronize',
            'synchronized',
            'ready_for_review',
        ];
        if (githubFetchActions.includes(payload?.action)) {
            return true;
        }

        // GitLab: open or update with new commits
        const gitlabAction = payload?.object_attributes?.action;
        if (gitlabAction === 'open') {
            return true;
        }
        if (gitlabAction === 'update') {
            // Check if it's a commit update (oldrev differs from last_commit)
            const lastCommitId = payload?.object_attributes?.last_commit?.id;
            const oldRev = payload?.object_attributes?.oldrev;
            if (lastCommitId && oldRev && lastCommitId !== oldRev) {
                return true;
            }
        }

        // Azure DevOps: active status means new/updated PR
        if (
            payload?.resource?.status === 'active' ||
            payload?.resource?.pullRequest?.status === 'active'
        ) {
            return true;
        }

        // Bitbucket: check for push events or new PRs
        if (platformType === PlatformType.BITBUCKET) {
            // For Bitbucket, we need to be more conservative
            // Fetch if it looks like a new PR or has new commits
            const isPullRequestCreated =
                payload?.pullrequest?.state === 'OPEN' &&
                !payload?.previous?.state;
            const hasNewCommits = payload?.push?.changes?.length > 0;
            if (isPullRequestCreated || hasNewCommits) {
                return true;
            }
            // For other Bitbucket events, still fetch to be safe
            // (Bitbucket webhook structure varies)
            return true;
        }

        // For all other events (closed, merged, reopened, assigned, etc.)
        // we don't need to fetch files/commits - they haven't changed
        return false;
    }
}
