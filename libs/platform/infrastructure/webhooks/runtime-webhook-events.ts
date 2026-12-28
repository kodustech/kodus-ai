import { randomUUID } from 'crypto';

import { COMMIT_ID_PATTERN } from '@libs/common/utils/commit-id';
import type { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import type { IOutboxMessageRepository } from '@libs/core/workflow/domain/contracts/outbox-message.repository.contract';
import { createLogger } from '@libs/core/log/logger';
import type { WebhookContextService } from '@libs/platform/application/services/webhook-context.service';
import {
    runtimePushOutboxMessage,
    runtimeTriggerOutboxMessage,
    RuntimePullRequestObservedSchema,
    type RuntimeDefaultBranchPushObserved,
    type RuntimePullRequestObserved,
} from '@libs/runtime/run/run-messages';
import type { RuntimePullRequestGate } from '@libs/runtime-publish/domain/pull-request-observation-gate';
import { traceparentFor } from '@libs/runtime/telemetry/runtime-telemetry';

/**
 * What every Git platform's webhook handler writes for the Kody Runtime, in
 * the platform's own words already translated: the handler maps its payload
 * (GitHub `pull_request`, GitLab `merge_request`, Azure `git.pullrequest.*`,
 * Bitbucket `pullrequest:*`, Forgejo `pull_request`) to these fields, and this
 * writes the outbox row, only for a repository in a Runtime environment (the
 * gate). It only says what happened: the trigger reads the head, the diff and
 * the commenter's permission back from the Git API before it decides. A
 * failure here is logged and never blocks the review.
 */
export type RuntimePullRequestEvent = RuntimePullRequestObserved['event'];

export interface RuntimePullRequestFacts {
    organizationAndTeamData: { organizationId?: string; teamId?: string };
    /** The platform's repository id, as the team's repository listing holds it. */
    repository: { id: string; name?: string; fullName?: string };
    prNumber: number;
    event: RuntimePullRequestEvent;
    headSha?: string;
    draft?: boolean;
    labels?: string[];
    author?: { login?: string; isBot: boolean };
    /** For `comment`: who wrote `@kody runtime`. */
    commenter?: { id?: string; login?: string };
    /** For `comment`: the platform's comment id, a positive integer. */
    commentId?: unknown;
    flows?: true;
    /** For `comment`: the environments `@kody proof <names>` named, lower case. */
    environments?: string[];
    correlationId?: string;
}

export interface RuntimeDefaultBranchPushFacts {
    /** False for a named configuration branch. Never admits a generic member push. */
    defaultBranch?: boolean;
    platform: PlatformType;
    repository: { id: string; name: string; fullName?: string };
    branch: string;
    headSha: string;
    correlationId?: string;
    /** The handler's webhook disambiguator (host, project), when the platform needs one. */
    source: Parameters<WebhookContextService['getContext']>[2];
}

const EVENTS: ReadonlySet<RuntimePullRequestEvent> = new Set(['opened', 'reopened', 'ready_for_review', 'synchronize', 'approved', 'closed', 'comment']);

export class RuntimeWebhookEvents {
    private readonly logger = createLogger('RuntimeWebhookEvents');

    constructor(
        private readonly deps: {
            /** Provided only where Kody Runtime is on; without it nothing is written. */
            gate?: RuntimePullRequestGate;
            outbox: Pick<IOutboxMessageRepository, 'create'>;
            context: Pick<WebhookContextService, 'getContext'> & Partial<Pick<WebhookContextService, 'getRuntimePushContext'>>;
            platform: PlatformType;
        },
    ) {}

    get enabled(): boolean {
        return !!this.deps.gate;
    }

    /**
     * The org and team of a repository whose `@kody runtime` belongs to the
     * Runtime: the Runtime is on and the repository is in a Runtime
     * environment. A gate that cannot answer counts as in: the command is not
     * handed to the chat, and the record step logs the miss.
     */
    async commandContext(
        repositoryId: string,
        source: Parameters<WebhookContextService['getContext']>[2],
    ): Promise<{ organizationId: string; teamId?: string } | undefined> {
        if (!this.deps.gate || !repositoryId) return undefined;
        const ctx = await this.deps.context.getContext(
            this.deps.platform,
            repositoryId,
            source,
        );
        const organizationId = ctx?.organizationAndTeamData?.organizationId;
        if (!organizationId) return undefined;
        const inRuntime = await this.deps.gate
            .shouldRecord({ organizationId, repositoryId })
            .catch(() => true);
        return inRuntime
            ? { organizationId, teamId: ctx.organizationAndTeamData.teamId }
            : undefined;
    }

    async recordPullRequestEvent(
        input: RuntimePullRequestFacts,
    ): Promise<void> {
        const { organizationId, teamId } = input.organizationAndTeamData ?? {};
        if (
            !this.deps.gate ||
            !EVENTS.has(input.event) ||
            !organizationId ||
            !teamId ||
            !input.repository.name ||
            !input.prNumber
        )
            return;
        try {
            if (
                !(await this.deps.gate.shouldRecord({
                    organizationId,
                    repositoryId: input.repository.id,
                }))
            )
                return;
            const payload: RuntimePullRequestObserved = {
                organizationId,
                teamId,
                repository: {
                    id: input.repository.id,
                    name: input.repository.name,
                    ...(input.repository.fullName
                        ? { fullName: input.repository.fullName }
                        : {}),
                },
                prNumber: Number(input.prNumber),
                event: input.event,
                ...(this.isHead(input, input.headSha)
                    ? { headSha: input.headSha }
                    : {}),
                ...(typeof input.draft === 'boolean'
                    ? { draft: input.draft }
                    : {}),
                labels: (input.labels ?? [])
                    .filter(
                        (n): n is string =>
                            typeof n === 'string' && n.length <= 256,
                    )
                    .slice(0, 100),
                ...(input.author
                    ? {
                          author: {
                              ...(input.author.login
                                  ? { login: input.author.login }
                                  : {}),
                              isBot: input.author.isBot,
                          },
                      }
                    : {}),
                ...(input.commenter ? { commenter: input.commenter } : {}),
                // The comment id lets the trigger read the comment (and its author) back from the Git API.
                ...(acceptsCommentId && isCommentId(input.commentId)
                    ? { commentId: String(input.commentId) }
                    : {}),
                ...(input.flows && input.event === 'comment'
                    ? { flows: true }
                    : {}),
                ...(input.environments?.length && input.event === 'comment'
                    ? { environments: input.environments }
                    : {}),
                observedAt: new Date().toISOString(),
                // The webhook has no live span (the product exports none); its correlation id names the trace.
                ...(input.correlationId
                    ? { traceparent: traceparentFor(input.correlationId) }
                    : {}),
            } as RuntimePullRequestObserved;
            await this.deps.outbox.create(
                runtimeTriggerOutboxMessage(payload, randomUUID()),
            );
        } catch (error) {
            this.logger.error({
                message:
                    'Failed to record the pull request event for Kody Runtime',
                context: RuntimeWebhookEvents.name,
                error,
                metadata: {
                    platform: this.deps.platform,
                    prNumber: input.prNumber,
                    repositoryId: input.repository.id,
                    event: input.event,
                },
            });
        }
    }

    /**
     * Whether the webhook's head is a full commit id. An abbreviated one is dropped quietly (Bitbucket Cloud sends 12
     * characters and the trigger reads the head back); one as long as a full id but of no known shape is dropped and said.
     */
    private isHead(
        event: { repository: { id: string }; prNumber?: number },
        headSha: unknown,
    ): headSha is string {
        if (typeof headSha === 'string' && COMMIT_ID_PATTERN.test(headSha))
            return true;
        if (typeof headSha === 'string' && headSha.length >= 40) {
            this.logger.warn({
                message:
                    'Webhook head is not a full commit id; dropped for Kody Runtime',
                context: RuntimeWebhookEvents.name,
                metadata: {
                    platform: this.deps.platform,
                    repositoryId: event.repository.id,
                    prNumber: event.prNumber,
                    headLength: headSha.length,
                },
            });
        }
        return false;
    }

    /**
     * A push to a branch the handler says is the default one (R6). Only a
     * first filter: the Runtime reads the default branch and its head back
     * from the Git API before it sets the environment up again.
     */
    async recordDefaultBranchPush(
        input: RuntimeDefaultBranchPushFacts,
    ): Promise<void> {
        if (
            !this.deps.gate ||
            !input.repository.id ||
            !input.repository.name ||
            !this.isHead(input, input.headSha)
        )
            return;
        try {
            const context = this.deps.context.getRuntimePushContext
                ? await this.deps.context.getRuntimePushContext(input.platform, input.repository.id, input.source)
                : await this.deps.context.getContext(input.platform, input.repository.id, input.source);
            const { organizationId, teamId } = context?.organizationAndTeamData ?? {};
            if (!organizationId || !teamId) return;
            const ref = { organizationId, repositoryId: input.repository.id };
            const allowed = this.deps.gate.shouldRecordPush
                ? await this.deps.gate.shouldRecordPush({ ...ref, branch: input.branch, defaultBranch: input.defaultBranch !== false })
                : input.defaultBranch !== false && await this.deps.gate.shouldRecord(ref);
            if (!allowed) return;
            const payload: RuntimeDefaultBranchPushObserved = {
                integrationId: context.organizationAndTeamData.integrationId,
                organizationId,
                teamId,
                repository: {
                    id: input.repository.id,
                    name: input.repository.name,
                    ...(input.repository.fullName
                        ? { fullName: input.repository.fullName }
                        : {}),
                },
                branch: input.branch,
                headSha: input.headSha,
                observedAt: new Date().toISOString(),
                ...(input.correlationId
                    ? { traceparent: traceparentFor(input.correlationId) }
                    : {}),
            };
            await this.deps.outbox.create(
                runtimePushOutboxMessage(payload, randomUUID()),
            );
        } catch (error) {
            this.logger.error({
                message:
                    'Failed to record the default branch push for Kody Runtime',
                context: RuntimeWebhookEvents.name,
                error,
                metadata: {
                    platform: this.deps.platform,
                    repositoryId: input.repository.id,
                },
            });
        }
    }
}

const acceptsCommentId = 'commentId' in RuntimePullRequestObservedSchema.shape;
const isCommentId = (value: unknown) =>
    (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) ||
    (typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value));
