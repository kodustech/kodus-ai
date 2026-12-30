import { MigrationInterface, QueryRunner } from 'typeorm';

import {
    mongoMigrationClient,
    mongoMigrationsSkipped,
} from '../../mongo/mongo-migration-client';
import { ensureReleaseIndexes } from '../../mongo/release-indexes/ensure-release-indexes';
import { RELEASE_INDEX } from '../../mongo/release-indexes/release-index-definitions';

export class ScanFixIndexesMongo2026121800000001 implements MigrationInterface {
    name = 'ScanFixIndexesMongo2026121800000001';
    transaction = false;

    public async up(_queryRunner: QueryRunner): Promise<void> {
        if (mongoMigrationsSkipped()) {
            console.log(
                '[ScanFixIndexesMongo] skipped (SKIP_MONGO_MIGRATIONS=true)',
            );
            return;
        }
        const { db, close } = await mongoMigrationClient();
        try {
            await ensureReleaseIndexes(db, (m) => console.log(m), [
                RELEASE_INDEX.fixIssuesByRepo,
                RELEASE_INDEX.fixMonitorsByRepo,
                RELEASE_INDEX.scanFixDue,
                RELEASE_INDEX.scanFixExpiry,
            ]);
        } finally {
            await close();
        }
    }

    public async down(_queryRunner: QueryRunner): Promise<void> {
        // The schemas still declare these indexes.
    }
}
