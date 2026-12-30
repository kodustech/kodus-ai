import { MigrationInterface, QueryRunner } from 'typeorm';

import {
    mongoMigrationClient,
    mongoMigrationsSkipped,
} from '../../mongo/mongo-migration-client';
import { ensureReleaseIndexes } from '../../mongo/release-indexes/ensure-release-indexes';
import { RELEASE_INDEX } from '../../mongo/release-indexes/release-index-definitions';

export class OpenIssuesByFileMongo2026121800000002 implements MigrationInterface {
    name = 'OpenIssuesByFileMongo2026121800000002';
    transaction = false;

    public async up(_queryRunner: QueryRunner): Promise<void> {
        if (mongoMigrationsSkipped()) {
            console.log(
                '[OpenIssuesByFileMongo] skipped (SKIP_MONGO_MIGRATIONS=true)',
            );
            return;
        }
        const { db, close } = await mongoMigrationClient();
        try {
            await ensureReleaseIndexes(db, (m) => console.log(m), [
                RELEASE_INDEX.openIssuesByFile,
            ]);
        } finally {
            await close();
        }
    }

    public async down(_queryRunner: QueryRunner): Promise<void> {
        // The schemas still declare these indexes.
    }
}
