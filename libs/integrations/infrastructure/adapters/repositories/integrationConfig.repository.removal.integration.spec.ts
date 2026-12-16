import { EntitySchema } from 'typeorm';
import {
    connectTestPostgres,
    disconnectTestPostgres,
    skipPostgresIntegration,
} from '../../../../../test/helpers/postgres-integration';
import { IntegrationConfigRepository } from './integrationConfig.repository';
import type { IntegrationConfigModel } from './schemas/integrationConfig.model';

(skipPostgresIntegration ? it.skip : it)(
    'rejects a stale repository removal without losing the first change',
    async () => {
        const schema = new EntitySchema<IntegrationConfigModel>({
            name: 'removal_check',
            columns: {
                uuid: { type: String, primary: true },
                configKey: { type: String },
                configValue: { type: 'jsonb' },
            },
        });
        const ds = await connectTestPostgres({ entities: [schema] });
        if (!ds) return;
        try {
            await ds.transaction(async (manager) => {
                await manager.query(
                    'CREATE TEMP TABLE removal_check (uuid text PRIMARY KEY,"configKey" text,"configValue" jsonb) ON COMMIT DROP',
                );
                const table = manager.getRepository(schema);
                const repository = new IntegrationConfigRepository(table);
                const rows = Array.from({ length: 5000 }, (_, id) => ({
                    id,
                    name: 'repo-' + id,
                }));
                await manager.query(
                    `INSERT INTO removal_check VALUES ('a','repositories',$1::jsonb)`,
                    [JSON.stringify(rows)],
                );
                expect(
                    await repository.replaceRepositoriesIfUnchanged(
                        'a',
                        rows,
                        rows.slice(1),
                    ),
                ).toBe(true);
                expect(
                    await repository.replaceRepositoriesIfUnchanged(
                        'a',
                        rows,
                        rows.slice(0, -1),
                    ),
                ).toBe(false);
                expect(
                    (await table.findOneBy({ uuid: 'a' }))?.configValue,
                ).toEqual(rows.slice(1));
            });
        } finally {
            await disconnectTestPostgres(ds);
        }
    },
);
