import {
    RuntimeCommandName,
    RuntimeSuiteCatalogChangedSchema,
} from '@libs/runtime/contracts/runtime-commands';
import { sha256, uuidV5From } from '@libs/runtime/contracts/derive-id';
import type { PgSuiteQuarantine } from '../suite/pg-suite-quarantine';
import type { CommandHandler } from './command-handlers';

export class SuiteCatalogChangedHandler implements CommandHandler {
    readonly event = RuntimeCommandName.SuiteCatalogChanged;
    constructor(private readonly store: PgSuiteQuarantine) {}
    async handle(body: Record<string, unknown>) {
        const parsed = RuntimeSuiteCatalogChangedSchema.safeParse(body);
        if (!parsed.success)
            return {
                invalid: 'Invalid catalog command',
                detail: parsed.error.message,
            };
        const c = parsed.data,
            m = c.mutation;
        try {
            switch (m.kind) {
                case 'sync':
                    await this.store.syncCatalog({...c, repositoryId: m.repositoryId}, m);
                    break;
                case 'create':
                    await this.store.createFlow(
                        c,
                        m.name,
                        m.description,
                        uuidV5From(
                            sha256(
                                JSON.stringify([
                                    c.organizationId,
                                    c.environmentId,
                                    c.requestId,
                                ]),
                            ),
                        ),
                    );
                    break;
                case 'update':
                    if (
                        !(await this.store.updateFlow(
                            c,
                            m.flowId,
                            m.expectedVersion,
                            m.name,
                            m.description,
                        ))
                    )
                        return {
                            invalid: 'Stale catalog change',
                            detail: 'Flow version conflict',
                        };
                    break;
                case 'delete':
                    if (
                        !(await this.store.deleteFlow(
                            c,
                            m.flowId,
                            m.expectedVersion,
                        ))
                    )
                        return {
                            invalid: 'Stale catalog change',
                            detail: 'Flow version conflict',
                        };
                    break;
                case 'members':
                    await this.store.setFlowSpecs(
                        c,
                        m.flowId,
                        m.expectedVersion,
                        m.specs,
                    );
                    break;
                case 'toggle':
                    await this.store.toggle(
                        { ...c, repositoryId: m.repositoryId },
                        m.spec,
                        c.requestId,
                        {
                            state: m.state,
                            reason: m.reason,
                            expectedVersion: m.expectedVersion,
                            actor: c.actor,
                        },
                    );
                    break;
                case 'toggleTest':
                    await this.store.toggleTest(
                        { ...c, repositoryId: m.repositoryId },
                        m.spec,
                        m.title,
                        c.requestId,
                        {
                            state: m.state,
                            reason: m.reason,
                            expectedVersion: m.expectedVersion,
                            actor: c.actor,
                            ...(m.signature ? { signature: m.signature } : {}),
                        },
                    );
                    break;
                case 'testPolicy':
                    await this.store.setTestPolicy(
                        { ...c, repositoryId: m.repositoryId },
                        m.spec,
                        m.title,
                        c.requestId,
                        {
                            policy: m.policy,
                            reason: m.reason,
                            expectedVersion: m.expectedVersion,
                            actor: c.actor,
                        },
                    );
                    break;
                case 'quarantinePolicy':
                    await this.store.setPolicy(c, c.requestId, {
                        autoEntry: m.autoEntry,
                        recoveryTarget: m.recoveryTarget,
                        entryFlakyCount: m.entryFlakyCount,
                        expectedVersion: m.expectedVersion,
                        actor: c.actor,
                        reason: m.reason,
                    });
                    break;
            }
        } catch (error) {
            if (
                error instanceof Error &&
                [
                    'Flow version conflict',
                    'Quarantine version conflict',
                    'Known failure signature required',
                ].includes(error.message)
            )
                return {
                    invalid: 'Stale catalog change',
                    detail: error.message,
                };
            throw error;
        }
    }
}
