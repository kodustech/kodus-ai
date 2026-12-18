import { createLogger } from '@libs/core/log/logger';
import type {
    CreateCheckRunParams,
    FindCheckRunParams,
    GetCheckRunParams,
    IChecksAdapter,
    UpdateCheckRunParams,
} from '@libs/core/infrastructure/pipeline/interfaces/checks-adapter.interface';
import {
    CheckConclusion,
    CheckStatus,
    KODY_CHECK_RUN_NAME,
    UnknownCheckConclusionError,
} from '@libs/core/infrastructure/pipeline/interfaces/checks-adapter.interface';
import { Injectable } from '@nestjs/common';
import {
    type CommitStatus,
    repoCreateStatus,
    repoGetCombinedStatusByRef,
} from '@llamaduck/forgejo-ts';
import type { Client } from '@llamaduck/forgejo-ts/client';
import { ForgejoService } from '../forgejo.service';

/** One read of the review's status on a commit. */
interface StatusRead {
    client: Client;
    repository: GetCheckRunParams['repository'];
    sha: string;
    context: string;
    checkRunId: GetCheckRunParams['checkRunId'];
}

/**
 * Forgejo commit status states per the Forgejo API.
 * Unlike GitHub's Checks API, Forgejo uses the simpler commit status model:
 * POST a new status with the same `context` on the same SHA to "update".
 *
 * GitHub Checks API comparison:
 * - `name` → `context`: the code review keeps its historical label; any
 *   other check (the Kody Runtime) posts under its own name, so the two
 *   never replace each other's state on the same SHA.
 * - `output.title` / `output.summary` → `description`
 * - `status: in_progress/completed` → `state: pending/success`
 * - `conclusion: success/failure` → `state: success/failure`
 * - `conclusion: neutral/skipped` → `state: success` (a `warning` fails a required check)
 */
const COMMIT_STATUS_CONTEXT = 'Kodus Code Review';

const CHECK_ID_PREFIX = 'sha:';

// Forgejo's default MAX_RESPONSE_ITEMS; a larger limit is capped to it.
const STATUS_READ_PAGE_SIZE = 50;
// 1000 contexts on one commit. Past that the read answers "cannot tell".
const STATUS_READ_MAX_PAGES = 20;
// Per read, so one commit cannot hold the watchdog pass past its lock.
const STATUS_READ_BUDGET_MS = 30_000;
// Forgejo's states other than `pending`; any other reads as "cannot tell".
const FINAL_STATUS_STATES = new Set<string | undefined>([
    'success',
    'failure',
    'error',
    'warning',
    'skipped',
]);

/** The commit status context a check name posts under. */
const contextOf = (name: string | undefined): string =>
    !name || name === KODY_CHECK_RUN_NAME ? COMMIT_STATUS_CONTEXT : name;

/**
 * The id handed back for a status: `sha:<sha>` for the code review (the
 * format stored before contexts were encoded), `sha:<sha>:<context>` for any
 * other check, so an update, which carries no name, posts under the same
 * context the create used.
 */
const checkIdOf = (sha: string, context: string): string =>
    context === COMMIT_STATUS_CONTEXT
        ? `${CHECK_ID_PREFIX}${sha}`
        : `${CHECK_ID_PREFIX}${sha}:${context}`;

// A completed status takes its state from the conclusion only: there is no
// default state for "completed", so a missing conclusion cannot read as green.
const statusStateMap: Record<
    Exclude<CheckStatus, CheckStatus.COMPLETED>,
    string
> = {
    [CheckStatus.QUEUED]: 'pending',
    [CheckStatus.IN_PROGRESS]: 'pending',
};

const conclusionStateMap: Record<CheckConclusion, string> = {
    [CheckConclusion.SUCCESS]: 'success',
    [CheckConclusion.FAILURE]: 'failure',
    // Forgejo's `warning` fails a required status. GitHub's `neutral` does
    // not, so a partial review is posted as `success` and the description
    // still says the review completed with warnings.
    [CheckConclusion.NEUTRAL]: 'success',
    // A required status must pass for Forgejo to allow the merge.
    // The commit status description still explains the skip.
    [CheckConclusion.SKIPPED]: 'success',
    [CheckConclusion.ACTION_REQUIRED]: 'failure',
    [CheckConclusion.CANCELLED]: 'error',
    [CheckConclusion.TIMED_OUT]: 'error',
};

@Injectable()
export class ForgejoChecksService implements IChecksAdapter {
    private readonly logger = createLogger(ForgejoChecksService.name);

    constructor(private readonly forgejoService: ForgejoService) {}

    // Forgejo commit statuses are keyed by (sha, context): posting with the
    // same context replaces the previous state, so there is no run to reuse.
    async findCheckRun(params: FindCheckRunParams): Promise<string | null> {
        return null;
    }

    async createCheckRun(params: CreateCheckRunParams): Promise<string | null> {
        const {
            organizationAndTeamData,
            repository,
            headSha,
            output,
            status,
            name,
        } = params;
        const context = contextOf(name);

        try {
            const authDetail = await this.forgejoService.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetail) {
                this.logger.warn({
                    message:
                        'Skipping Forgejo commit status creation — no auth details',
                    context: ForgejoChecksService.name,
                    metadata: { repository: repository.name, headSha },
                });
                return null;
            }

            const client = this.forgejoService.createForgejoClient(authDetail);

            const state = this.resolveState(status);

            await repoCreateStatus({
                client,
                path: {
                    owner: repository.owner,
                    repo: repository.name,
                    sha: headSha,
                },
                body: {
                    state,
                    context,
                    description:
                        output?.title || output?.summary || 'Starting...',
                    target_url: this.buildTargetUrl(
                        authDetail.host,
                        repository.owner,
                        repository.name,
                        headSha,
                    ),
                },
            });

            this.logger.log({
                message: 'Created Forgejo commit status',
                context: ForgejoChecksService.name,
                metadata: {
                    repository: repository.name,
                    headSha,
                    state,
                    context,
                },
            });

            return checkIdOf(headSha, context);
        } catch (error) {
            this.logger.error({
                message: 'Failed to create Forgejo commit status',
                context: ForgejoChecksService.name,
                error,
                metadata: { repository: repository.name, headSha },
            });
            return null;
        }
    }

    // The latest status under the check's context, from every PR on the
    // commit. The combined status is paged newest first, and the review's
    // status is posted when it starts, so CI contexts posted after it push
    // it past the first page.
    async isCheckRunOpen(params: GetCheckRunParams): Promise<boolean | null> {
        const { organizationAndTeamData, repository, checkRunId } = params;

        const target = this.resolveTarget(params);
        if (!target) {
            return null;
        }

        try {
            const authDetail = await this.forgejoService.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetail) {
                return null;
            }

            const client = this.forgejoService.createForgejoClient(authDetail);
            const read = {
                client,
                repository,
                sha: target.sha,
                context: target.context,
                checkRunId,
            };
            const startedAt = Date.now();
            let statusesRead = 0;

            // Ends on an empty page, not a short one: a server with a lower
            // MAX_RESPONSE_ITEMS returns short pages before the last.
            for (let page = 1; page <= STATUS_READ_MAX_PAGES; page++) {
                if (
                    page > 1 &&
                    Date.now() - startedAt > STATUS_READ_BUDGET_MS
                ) {
                    this.logger.warn({
                        message:
                            'Reading the Forgejo commit statuses ran out of time',
                        context: ForgejoChecksService.name,
                        metadata: {
                            checkRunId,
                            repository: repository.name,
                            pagesRead: page - 1,
                            statusesRead,
                            budgetMs: STATUS_READ_BUDGET_MS,
                        },
                    });
                    return null;
                }

                const statuses = await this.readStatusPage(read, page);
                if (statuses === undefined) {
                    return null;
                }

                const status = statuses.find(
                    (entry) => entry.context === target.context,
                );
                if (status) {
                    return this.isOpenState(status, read);
                }

                if (!statuses.length) {
                    return page === 1 ? false : this.recheckFirstPage(read);
                }
                statusesRead += statuses.length;
            }

            this.logger.warn({
                message:
                    'Forgejo commit status not found within the pages read',
                context: ForgejoChecksService.name,
                metadata: {
                    checkRunId,
                    repository: repository.name,
                    pagesRead: STATUS_READ_MAX_PAGES,
                    statusesRead,
                },
            });
            return null;
        } catch (error) {
            this.logger.warn({
                message: 'Failed to read the Forgejo commit status',
                context: ForgejoChecksService.name,
                error,
                metadata: { checkRunId, repository: repository.name },
            });
            return null;
        }
    }

    async updateCheckRun(params: UpdateCheckRunParams): Promise<boolean> {
        const {
            organizationAndTeamData,
            repository,
            status,
            conclusion,
            output,
        } = params;

        // Validated before any call: an unknown conclusion is the caller's
        // error, not a failed update (ADR-052).
        const state = this.resolveState(status, conclusion);

        const target = this.resolveTarget(params);
        if (!target) {
            this.logger.warn({
                message:
                    'Cannot update Forgejo commit status — head SHA unavailable',
                context: ForgejoChecksService.name,
                metadata: {
                    checkRunId: params.checkRunId,
                    repository: repository.name,
                },
            });
            return false;
        }

        try {
            const authDetail = await this.forgejoService.getAuthDetails(
                organizationAndTeamData,
            );
            if (!authDetail) {
                this.logger.warn({
                    message:
                        'Skipping Forgejo commit status update — no auth details',
                    context: ForgejoChecksService.name,
                    metadata: { repository: repository.name },
                });
                return false;
            }

            const client = this.forgejoService.createForgejoClient(authDetail);

            const description = this.resolveDescription(
                status,
                conclusion,
                output,
            );

            await repoCreateStatus({
                client,
                throwOnError: true,
                path: {
                    owner: repository.owner,
                    repo: repository.name,
                    sha: target.sha,
                },
                body: {
                    state,
                    context: target.context,
                    description,
                    target_url: this.buildTargetUrl(
                        authDetail.host,
                        repository.owner,
                        repository.name,
                        target.sha,
                    ),
                },
            });

            this.logger.log({
                message: 'Updated Forgejo commit status',
                context: ForgejoChecksService.name,
                metadata: {
                    checkRunId: params.checkRunId,
                    repository: repository.name,
                    state,
                    description,
                },
            });

            return true;
        } catch (error) {
            this.logger.error({
                message: 'Failed to update Forgejo commit status',
                context: ForgejoChecksService.name,
                error,
                metadata: {
                    checkRunId: params.checkRunId,
                    repository: repository.name,
                },
            });
            return false;
        }
    }

    private resolveState(
        status?: CheckStatus,
        conclusion?: CheckConclusion,
    ): string {
        if (status === CheckStatus.COMPLETED || conclusion != null) {
            if (
                typeof conclusion !== 'string' ||
                !Object.prototype.hasOwnProperty.call(
                    conclusionStateMap,
                    conclusion,
                )
            ) {
                throw new UnknownCheckConclusionError(conclusion);
            }
            return conclusionStateMap[conclusion];
        }
        if (status) {
            return statusStateMap[status] ?? 'pending';
        }
        return 'pending';
    }

    /**
     * Resolve the human-readable description shown in the Forgejo CI section.
     * Mimics GitHub's check run output titles per stage.
     */
    private resolveDescription(
        status?: CheckStatus,
        conclusion?: CheckConclusion,
        output?: UpdateCheckRunParams['output'],
    ): string {
        if (output?.title) return output.title;

        if (status === CheckStatus.COMPLETED) {
            switch (conclusion) {
                case CheckConclusion.SUCCESS:
                    return 'Code Review Complete';
                case CheckConclusion.FAILURE:
                    return 'Code Review Failed';
                case CheckConclusion.NEUTRAL:
                    return 'Code Review Completed with Warnings';
                case CheckConclusion.SKIPPED:
                    return 'Code Review Skipped';
                case CheckConclusion.ACTION_REQUIRED:
                    return 'Code Review Needs Action';
                case CheckConclusion.CANCELLED:
                    return 'Code Review Cancelled';
                case CheckConclusion.TIMED_OUT:
                    return 'Code Review Timed Out';
            }
        }

        if (status === CheckStatus.IN_PROGRESS) {
            return output?.summary || 'Code Review In Progress';
        }

        return 'Code Review In Progress';
    }

    // Statuses are never deleted, so the context can only leave the pages
    // already read by being re-posted, which moves it to page 1.
    private async recheckFirstPage(read: StatusRead): Promise<boolean | null> {
        const statuses = await this.readStatusPage(read, 1);
        if (statuses === undefined) {
            return null;
        }
        const status = statuses.find((entry) => entry.context === read.context);
        return status ? this.isOpenState(status, read) : false;
    }

    private async readStatusPage(
        read: StatusRead,
        page: number,
    ): Promise<CommitStatus[] | undefined> {
        const { data } = await repoGetCombinedStatusByRef({
            client: read.client,
            throwOnError: true,
            path: {
                owner: read.repository.owner,
                repo: read.repository.name,
                ref: read.sha,
            },
            query: { page, limit: STATUS_READ_PAGE_SIZE },
        });

        const statuses = this.pageStatuses(data);
        if (statuses === undefined) {
            this.logger.warn({
                message: 'Unreadable Forgejo combined status page',
                context: ForgejoChecksService.name,
                metadata: {
                    checkRunId: read.checkRunId,
                    repository: read.repository.name,
                    page,
                },
            });
        }
        return statuses;
    }

    private isOpenState(
        status: CommitStatus,
        read: StatusRead,
    ): boolean | null {
        if (status.status === statusStateMap[CheckStatus.IN_PROGRESS]) {
            return true;
        }
        if (FINAL_STATUS_STATES.has(status.status)) {
            return false;
        }
        this.logger.warn({
            message: 'Unknown Forgejo commit status state',
            context: ForgejoChecksService.name,
            metadata: {
                checkRunId: read.checkRunId,
                repository: read.repository.name,
                state: status.status ?? null,
            },
        });
        return null;
    }

    /**
     * The statuses on one combined status page, or undefined when the body is
     * not a combined status. A page past the end is an empty combined status:
     * `statuses` is null on Forgejo 17 and an empty list on later versions.
     */
    private pageStatuses(data: unknown): CommitStatus[] | undefined {
        if (typeof data !== 'object' || data === null) {
            return undefined;
        }
        const { statuses } = data as { statuses?: unknown };
        if (statuses === null) {
            return [];
        }
        return Array.isArray(statuses)
            ? (statuses as CommitStatus[])
            : undefined;
    }

    /**
     * Recover the head SHA and the context from the checkRunId this adapter
     * handed back (see checkIdOf). Forgejo commit status IDs are numeric and
     * not needed for updates: an update reposts by SHA and context. A name on
     * the update wins over the one encoded in the id.
     */
    private resolveTarget(
        params: Pick<UpdateCheckRunParams, 'checkRunId' | 'name'>,
    ): { sha: string; context: string } | null {
        const { checkRunId } = params;
        if (
            typeof checkRunId !== 'string' ||
            !checkRunId.startsWith(CHECK_ID_PREFIX)
        ) {
            return null;
        }
        const rest = checkRunId.slice(CHECK_ID_PREFIX.length);
        const split = rest.indexOf(':');
        const sha = split === -1 ? rest : rest.slice(0, split);
        if (!sha) return null;
        const encoded = split === -1 ? undefined : rest.slice(split + 1);
        return { sha, context: contextOf(params.name ?? encoded) };
    }

    /**
     * Build the "Details" link URL for the Forgejo commit status.
     * Points to the commit page on the Forgejo instance, which is always
     * available and shows the status + any associated PRs.
     */
    private buildTargetUrl(
        host: string,
        owner: string,
        repo: string,
        sha: string,
    ): string {
        const baseUrl = host.replace(/\/$/, '');
        return `${baseUrl}/${owner}/${repo}/commit/${sha}`;
    }
}
