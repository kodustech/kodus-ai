import type { IOutboxMessageRepository } from '@libs/core/workflow/domain/contracts/outbox-message.repository.contract';
import {
    MissingConfigurationEnvironment,
    type AccountRecord,
    type BindingCollection,
    type BindingOwner,
    type ConfigurationTransaction,
    type EnvironmentConfigurationStore,
    type VariableRecord,
} from '../domain/environment-configuration';
import type { Sql, TransactionalSql } from './typeorm-sql';

const common = ['id', 'version', 'updatedBy', 'updatedAt', 'secretRef', 'secretVersion'];
const fields = {
    variables: [...common, 'name', 'kind', 'scope', 'plainValue'],
    accounts: [
        ...common,
        'role',
        'method',
        'loginUrl',
        'email',
        'header',
        'scheme',
        'service',
        'variableId',
        'emailEnv',
        'passwordEnv',
        'tokenEnv',
        'loginCommand',
        'emailSecretRef',
    ],
};
const tables = { variables: 'runtime_environment_variables', accounts: 'runtime_environment_auth_accounts' };
const column = (key: string) => key.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
const where = 'organization_id = $1 AND environment_id = $2';

async function read(sql: Sql, ids: string[]) {
    async function rows(collection: BindingCollection) {
        const projection = fields[collection].map((key) => column(key) + ' AS "' + key + '"').join(', ');
        const result = await sql.query(
            'SELECT ' +
                projection +
                ' FROM ' +
                tables[collection] +
                ' WHERE ' +
                where +
                ' ORDER BY ' +
                (collection === 'variables' ? 'name' : 'role'),
            ids,
        );
        return result.rows;
    }
    const revision = await sql.query(
        'SELECT configuration_setup_revision FROM runtime_environments WHERE organization_id = $1 AND uuid = $2',
        ids,
    );
    return {
        setupRevision: revision.rows[0]?.configuration_setup_revision as string | undefined,
        variables: (await rows('variables')) as VariableRecord[],
        accounts: (await rows('accounts')) as AccountRecord[],
    };
}

export class TypeOrmEnvironmentConfigurationStore implements EnvironmentConfigurationStore {
    constructor(
        private readonly sql: TransactionalSql,
        private readonly outbox: Pick<IOutboxMessageRepository, 'create'>,
    ) {}
    list(owner: BindingOwner, serving?: { revision?: string }) {
        return this.sql.transaction(async (tx) => {
            const ids = [owner.organizationId, owner.environmentId];
            await tx.query('SELECT uuid FROM runtime_environments WHERE organization_id=$1 AND uuid=$2 FOR SHARE', ids);
            const bindings = await read(tx, ids);
            if (!serving || !bindings.setupRevision || serving.revision === bindings.setupRevision) return bindings;
            const revisions = await tx.query(
                `SELECT previous_suite_overrides FROM runtime_environment_configuration_revisions
                WHERE organization_id=$1 AND environment_id=$2 AND sequence > COALESCE(
                    (SELECT sequence FROM runtime_environment_configuration_revisions WHERE revision=$3 AND organization_id=$1 AND environment_id=$2), 0)
                ORDER BY sequence DESC`,
                [...ids, serving.revision ?? null],
            );
            return {
                ...bindings,
                previousSuiteOverrides: Object.assign({}, ...revisions.rows.map((r) => r.previous_suite_overrides)),
            };
        });
    }
    change<T>(owner: BindingOwner, fn: (tx: ConfigurationTransaction) => Promise<T>): Promise<T> {
        const ids = [owner.organizationId, owner.environmentId];
        return this.sql.transaction(async (tx) => {
            await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
                'runtime-bindings:' + owner.organizationId,
            ]);
            const locked = await tx.query(
                'SELECT uuid FROM runtime_environments WHERE organization_id = $1 AND uuid = $2 FOR UPDATE',
                ids,
            );
            if (!locked.rows.length) throw new MissingConfigurationEnvironment();
            const shared = await tx.query('SELECT name FROM runtime_secrets WHERE organization_id = $1', [
                owner.organizationId,
            ]);
            return fn({
                bindings: await read(tx, ids),
                sharedNames: shared.rows.map((r) => r.name),
                async save(collection, row) {
                    const keys = fields[collection];
                    const cols = keys.map(column);
                    const values = keys.map((key) => row[key as keyof typeof row]);
                    const update = cols
                        .filter((c) => c !== 'id')
                        .map((c) => c + ' = excluded.' + c)
                        .join(', ');
                    await tx.query(
                        'INSERT INTO ' +
                            tables[collection] +
                            ' (organization_id, environment_id, ' +
                            cols.join(', ') +
                            ') VALUES (' +
                            [...ids, ...values].map((_, i) => '$' + (i + 1)).join(', ') +
                            ') ON CONFLICT (id) DO UPDATE SET ' +
                            update +
                            ' WHERE ' +
                            tables[collection] +
                            '.organization_id = $1 AND ' +
                            tables[collection] +
                            '.environment_id = $2',
                        [...ids, ...values],
                    );
                },
                async remove(collection, id) {
                    await tx.query('DELETE FROM ' + tables[collection] + ' WHERE ' + where + ' AND id = $3', [
                        ...ids,
                        id,
                    ]);
                },
                queueSetup: async (message, at, revision, previousSuiteOverrides) => {
                    if (!tx.manager) throw new Error('Configuration setup requires a product transaction');
                    await tx.query(
                        'INSERT INTO runtime_environment_configuration_revisions (organization_id,environment_id,revision,previous_suite_overrides) VALUES ($1,$2,$3,$4)',
                        [...ids, revision, JSON.stringify(previousSuiteOverrides)],
                    );
                    await this.outbox.create(message, tx.manager);
                    await tx.query(
                        "UPDATE runtime_environments SET configuration_setup_revision=$3, state='setup_requested', setup_requested_at=$4 WHERE organization_id=$1 AND uuid=$2",
                        [...ids, revision, at],
                    );
                },
                async audit(id, version, action, actor) {
                    await tx.query(
                        'INSERT INTO runtime_environment_configuration_audit (organization_id, environment_id, binding_id, version, action, actor) VALUES ($1,$2,$3,$4,$5,$6)',
                        [...ids, id, version, action, actor],
                    );
                },
            });
        });
    }
}
