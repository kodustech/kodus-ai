import { Inject, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';

import type { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import type { ConnectionRepositoryHint } from '@libs/integrations/domain/integrations/contracts/integration.service.contracts';
import {
    IOutboxMessageRepository,
    OUTBOX_MESSAGE_REPOSITORY_TOKEN,
} from '@libs/core/workflow/domain/contracts/outbox-message.repository.contract';
import { RUNTIME_RUN_TARGET_STORE_TOKEN, runTargetOf, type PublishEnvironmentRef, type RunTarget, type RunTargetStore } from '@libs/runtime-publish/domain/run-target';
import { randomUUID } from 'crypto';

import {
    RuntimeEventName,
    RuntimeRunCancelRequestedSchema,
    RuntimeRunRequestedSchema,
    runtimeRunOutboxMessage,
    type RuntimeRunCancelRequested,
    type RuntimeRunRequested,
} from '@libs/runtime/run';

import { publishSlotOf } from './publish-slot';
import { RUNTIME_PRODUCT_ENVIRONMENT_STORE, type ProductEnvironmentStore } from '../domain/ports';

export const RUNTIME_PLATFORM_RESOLVER = Symbol.for('RuntimeApi.PlatformResolver');

/**
 * The code-management platform of an org and team (CodeManagementService.findTypeIntegration: a failed lookup throws, so the event is retried instead of skipped). Give the repository
 * whenever there is one: a team with two Git connections resolves to none by org and team alone (`connection_ambiguous`).
 */
export interface RuntimePlatformResolver {
    findTypeIntegration(input: { organizationId: string; teamId: string }, repository?: ConnectionRepositoryHint): Promise<PlatformType | null>;
}

/** The connection hint of a Run's or a target's repository. */
export function repositoryHintOf(repository: { id: string; name?: string; fullName?: string }): ConnectionRepositoryHint {
    return { id: repository.id, ...(repository.name ? { name: repository.name } : {}), ...(repository.fullName ? { fullName: repository.fullName } : {}) };
}

export { runTargetOf };

/**
 * No Git connection serves the Run's repository: no team connection, or several and none names the repository. A retry
 * meets the same connections, so the PR trigger answers it instead of retrying; still a 503 to an HTTP caller.
 */
export class NoGitConnectionForRunException extends ServiceUnavailableException {
    constructor() {
        super('No Git connection of the organization serves this repository to publish the Run on');
    }
}

/**
 * The one way the product enqueues a Run (the PR trigger, a Run asked on a
 * PR, "Run again", a simulation): the publish target goes to the product's
 * `runtime_run_targets` first, then the outbox row; a simulation stores no
 * target. The publisher takes the target only from that record
 * (ADR-052), so a Run without one publishes nothing.
 */
@Injectable()
export class RuntimeRunEnqueuer {
    constructor(
        @Inject(RUNTIME_RUN_TARGET_STORE_TOKEN)
        private readonly targets: RunTargetStore,
        @Inject(OUTBOX_MESSAGE_REPOSITORY_TOKEN)
        private readonly outbox: Pick<IOutboxMessageRepository, 'create' | 'createBatch'>,
        @Inject(RUNTIME_PLATFORM_RESOLVER)
        private readonly platforms: RuntimePlatformResolver,
        // Without it (the older tests) every Run publishes under its repository's slot, as before several environments.
        @Optional() @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE)
        private readonly environments?: Pick<ProductEnvironmentStore, 'get' | 'listByRepository'>,
    ) {}

    /** The comment and check slot of the Run's environment, when it shares its primary repository (publish-slot.ts). */
    private async publishEnvironmentOf(request: RuntimeRunRequested): Promise<PublishEnvironmentRef | undefined> {
        if (!this.environments?.listByRepository) return undefined;
        const env = await this.environments.get(request.organizationId, request.environment.environmentId);
        return env ? publishSlotOf(this.environments, env, request.repository.id) : undefined;
    }

    /**
     * The platform of the Git connection that serves this repository. Throws NoGitConnectionForRunException when none
     * does (a retry meets the same connections), and the lookup's own error when it failed (a retry may succeed).
     */
    async platformOf(orgTeam: { organizationId: string; teamId: string }, repository: { id: string; name?: string; fullName?: string }): Promise<PlatformType> {
        const platform = await this.platforms.findTypeIntegration(orgTeam, repositoryHintOf(repository));
        if (!platform) throw new NoGitConnectionForRunException();
        return platform;
    }

    async enqueue(request: RuntimeRunRequested): Promise<void> {
        const parsed = RuntimeRunRequestedSchema.parse(request);
        const platform = await this.platformOf({ organizationId: parsed.organizationId, teamId: parsed.teamId }, parsed.repository);
        await this.targets.record(runTargetOf(parsed, platform, await this.publishEnvironmentOf(parsed)));
        await this.outbox.create(runtimeRunOutboxMessage(parsed, RuntimeEventName.RunRequested, parsed.runId));
    }

    /**
     * A simulation (trigger `simulate`): the outbox row only. Without a stored
     * target the publisher refuses anything the Run asks to post.
     */
    async enqueueSimulation(request: RuntimeRunRequested): Promise<void> {
        const parsed = RuntimeRunRequestedSchema.parse(request);
        if (parsed.trigger !== 'simulate') throw new Error('enqueueSimulation takes only simulate Runs');
        await this.outbox.create(runtimeRunOutboxMessage(parsed, RuntimeEventName.RunRequested, parsed.runId));
    }

    /** §7: a bounded simulation batch is enqueued atomically, without any publication target. */
    async enqueueSimulations(requests: RuntimeRunRequested[]): Promise<void> {
        if (!Array.isArray(requests) || requests.length < 1 || requests.length > 5) throw new Error('a simulation batch requires one to five Runs');
        const parsed = requests.map((request) => RuntimeRunRequestedSchema.parse(request));
        const first = parsed[0];
        if (parsed.some((request) => request.trigger !== 'simulate'
            || request.organizationId !== first.organizationId
            || request.teamId !== first.teamId
            || request.repository.id !== first.repository.id
            || request.environment.environmentId !== first.environment.environmentId)
            || new Set(parsed.map((request) => request.pullRequest.number)).size !== parsed.length
            || new Set(parsed.map((request) => request.runId)).size !== parsed.length) {
            throw new Error('a simulation batch requires unique Runs of one environment');
        }
        await this.outbox.createBatch(parsed.map((request) => runtimeRunOutboxMessage(request, RuntimeEventName.RunRequested, request.runId)));
    }

    /**
     * Asks the Runtime to cancel the live Runs of a PR: closed, or a new head
     * (`superseded` keeps the Runs of `headSha` and cancels every other one).
     */
    async cancel(request: RuntimeRunCancelRequested): Promise<void> {
        const parsed = RuntimeRunCancelRequestedSchema.parse(request);
        await this.outbox.create(runtimeRunOutboxMessage(parsed, RuntimeEventName.RunCancelRequested, randomUUID()));
    }

    /** The target the product stored for a Run it enqueued, or null. */
    storedTarget(runId: string): Promise<RunTarget | null> {
        return this.targets.get(runId);
    }
}
