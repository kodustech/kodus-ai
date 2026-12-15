import {
    BadRequestException,
    ConflictException,
    NotFoundException,
    Inject,
    Injectable,
} from '@nestjs/common';
import { eligibleTitle } from '@libs/runtime/suite/quarantine';
import { discoverFlowsFromTree } from '@libs/runtime/suite/flow-discovery';
import { suiteOfRecipeAt } from '../suite-recipe';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { Action } from '@libs/identity/domain/permissions/enums/permissions.enum';
import { AuthorizationService } from '@libs/identity/infrastructure/adapters/services/permissions/authorization.service';
import {
    OUTBOX_MESSAGE_REPOSITORY_TOKEN,
    type IOutboxMessageRepository,
} from '@libs/core/workflow/domain/contracts/outbox-message.repository.contract';
import {
    CatalogMutationSchema,
    RuntimeCommandName,
    runtimeCommandOutboxMessage,
} from '@libs/runtime/contracts/runtime-commands';
import { sha256, uuidV5From } from '@libs/runtime/contracts/derive-id';
import {
    RUNTIME_GIT_PORT,
    RUNTIME_ENVIRONMENT_SETUP_READER,
    type RuntimeGitPort,
    type RuntimeEnvironmentSetupReader,
    RUNTIME_PRODUCT_ENVIRONMENT_STORE,
    type ProductEnvironmentStore,
} from '../../domain/ports';
import { PgSuiteFlowsStore } from '../../infrastructure/pg-suite-flows.store';
import {
    RuntimeEnvironmentMembers,
    environmentRepositoryIds,
} from '../environment-members.service';
import type { RuntimeAuthorization } from '../run-access.service';
import { environmentFor } from './suite.use-cases';

@Injectable()
export class SuiteCatalogUseCases {
    constructor(
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE)
        private readonly environments: Pick<ProductEnvironmentStore, 'get'>,
        @Inject(AuthorizationService)
        private readonly auth: RuntimeAuthorization,
        private readonly members: RuntimeEnvironmentMembers,
        private readonly reader: PgSuiteFlowsStore,
        @Inject(OUTBOX_MESSAGE_REPOSITORY_TOKEN)
        private readonly outbox: Pick<IOutboxMessageRepository, 'create'>,
        @Inject(RUNTIME_GIT_PORT) private readonly git: RuntimeGitPort,
        @Inject(RUNTIME_ENVIRONMENT_SETUP_READER)
        private readonly setups: RuntimeEnvironmentSetupReader,
    ) {}
    async sync(user: Partial<IUser>, id: string) {
        const env = await environmentFor(
            this.environments,
            this.auth,
            this.members,
            user,
            id,
            Action.Manage,
        );
        const head = await this.git.getDefaultBranchHead(env);
        if (head.status !== 'ok')
            throw new BadRequestException('Default branch unavailable');
        const tree = await this.git.listFilesAtCommit?.({
            ...env,
            sha: head.sha,
        });
        if (!Array.isArray(tree))
            throw new BadRequestException('Repository tree unavailable');
        const setup = await this.setups.get(env.organizationId, id);
        const suite = await suiteOfRecipeAt(this.git, env, head.sha, setup);
        const catalog = discoverFlowsFromTree(tree, suite);
        const mutation = CatalogMutationSchema.safeParse({
            kind: 'sync',
            repositoryId: env.repositoryId,
            sha: head.sha,
            ...catalog,
        });
        if (!mutation.success || !user.uuid)
            throw new BadRequestException('Discovered catalog exceeds the supported limits');
        const request = await this.enqueue(user.uuid, env.organizationId, id, randomUUID(), mutation.data);
        return {
            ...request,
            discoveredSpecs: catalog.specs.length,
            discoveredFlows: catalog.flows.length,
        };
    }
    async list(
        user: Partial<IUser>,
        id: string,
        kind: 'flows' | 'specs' | 'events' | 'runs' | 'policy',
        query: Record<string, unknown>,
    ) {
        const env = await environmentFor(
            this.environments,
            this.auth,
            this.members,
            user,
            id,
            Action.Read,
        );
        const page = z
            .object({
                offset: z.coerce.number().int().min(0).default(0),
                limit: z.coerce.number().int().min(1).max(100).default(50),
            })
            .safeParse(query);
        if (!page.success)
            throw new BadRequestException('Invalid catalog page');
        const { limit, offset } = page.data;
        if (kind === 'policy')
            return this.reader.quarantinePolicy(env.organizationId, id);
        if (kind === 'events') {
            if (
                typeof query.repositoryId !== 'string' ||
                typeof query.spec !== 'string' ||
                !query.spec
            )
                throw new BadRequestException('Repository and spec required');
            return this.reader.events(
                env.organizationId,
                id,
                query.repositoryId,
                query.spec,
                limit,
                offset,
            );
        }
        if (kind === 'flows') {
            const [flows, summary] = await Promise.all([
                this.reader.flows(env.organizationId, id, limit, offset),
                this.reader.summary(env.organizationId, id),
            ]);
            return { ...flows, summary };
        }
        if (kind === 'runs') {
            const mode =
                typeof query.mode === 'string' &&
                ['baseline', 'ci', 'shadow'].includes(query.mode)
                    ? query.mode
                    : undefined;
            return this.reader.runs(env.organizationId, id, limit, offset, mode);
        }
        return this.reader[kind](env.organizationId, id, limit, offset);
    }
    async change(
        user: Partial<IUser>,
        id: string,
        kind: string,
        body: Record<string, unknown>,
        flowId?: string,
    ) {
        const env = await environmentFor(
            this.environments,
            this.auth,
            this.members,
            user,
            id,
            Action.Manage,
        );
        const { requestId = randomUUID(), version, ...fields } = body;
        const parsed = CatalogMutationSchema.safeParse({
            ...fields,
            ...(version !== undefined ? { expectedVersion: version } : {}),
            ...(flowId ? { flowId } : {}),
            kind,
        });
        if (
            !parsed.success ||
            !z.uuid().safeParse(requestId).success ||
            typeof requestId !== 'string' ||
            !user.uuid
        )
            throw new BadRequestException('Invalid catalog change');
        const m = parsed.data;
        if (m.kind === 'toggleTest' && m.state === 'quarantined' && !eligibleTitle(m.title))
            throw new BadRequestException('Quarantine requires a test title, not a hook');
        const repositories =
            m.kind === 'members'
                ? m.specs.map((s) => s.repositoryId)
                : m.kind === 'toggle' ||
                    m.kind === 'toggleTest' ||
                    m.kind === 'testPolicy'
                  ? [m.repositoryId]
                  : [];
        const allowed = new Set(
            await environmentRepositoryIds(this.members, env),
        );
        if (repositories.some((repo) => !allowed.has(repo)))
            throw new BadRequestException(
                'Repository does not belong to this environment',
            );
        if ('flowId' in m) {
            const current = await this.reader.flowVersion(
                env.organizationId,
                id,
                m.flowId,
            );
            if (current === null) throw new NotFoundException('Flow not found');
            if (current !== m.expectedVersion)
                throw new ConflictException('Flow version conflict');
        }
        if (m.kind === 'toggle') {
            const current = await this.reader.specVersion(
                env.organizationId,
                id,
                m.repositoryId,
                m.spec,
                requestId,
            );
            if (current.replayed) return { state: 'requested', requestId };
            if (current.version !== m.expectedVersion)
                throw new ConflictException('Quarantine version conflict');
        }
        if (m.kind === 'toggleTest' || m.kind === 'testPolicy') {
            const current = await this.reader.testVersion(
                env.organizationId,
                id,
                m.repositoryId,
                m.spec,
                m.title,
                requestId,
                m.kind === 'toggleTest' ? 'manual' : 'policy',
            );
            if (current.replayed) return { state: 'requested', requestId };
            if (current.version !== m.expectedVersion)
                throw new ConflictException('Quarantine version conflict');
        }
        if (m.kind === 'quarantinePolicy') {
            const current = await this.reader.quarantinePolicy(
                env.organizationId,
                id,
                requestId,
            );
            if (current.replayed) return { state: 'requested', requestId };
            if (current.version !== m.expectedVersion)
                throw new ConflictException('Quarantine version conflict');
        }
        return this.enqueue(user.uuid, env.organizationId, id, requestId, m);
    }

    private async enqueue(
        actor: string,
        organizationId: string,
        id: string,
        requestId: string,
        mutation: z.infer<typeof CatalogMutationSchema>,
    ) {
        await this.outbox.create(
            runtimeCommandOutboxMessage(
                RuntimeCommandName.SuiteCatalogChanged,
                {
                    actor,
                    organizationId,
                    environmentId: id,
                    requestId,
                    mutation,
                },
                uuidV5From(
                    sha256(JSON.stringify([organizationId, id, requestId])),
                ),
            ),
        );
        return { state: 'requested', requestId };
    }
}
