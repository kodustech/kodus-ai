import { MigrationInterface, QueryRunner } from 'typeorm';

import { backfillKodyRuleAutoPauses } from '../../mongo/kody-rules/backfill-auto-pause-history';
import {
    mongoMigrationClient,
    mongoMigrationsSkipped,
} from '../../mongo/mongo-migration-client';
import { ensureReleaseIndexes } from '../../mongo/release-indexes/ensure-release-indexes';
import { RELEASE_INDEX } from '../../mongo/release-indexes/release-index-definitions';

/**
 * MongoDB migration: the Kody Rules auto-pause history. Builds its indexes
 * (same contract as ReleaseIndexesMongo2026112100000000: a refused build is
 * logged and skipped, never thrown), then backfills it from the pauses the
 * rules still carry. The unique index goes first: the backfill upserts on it.
 */
export class KodyRuleAutoPausesMongo2026120400000000
    implements MigrationInterface
{
    name = 'KodyRuleAutoPausesMongo2026120400000000';
    transaction = false;

    public async up(_queryRunner: QueryRunner): Promise<void> {
        if (mongoMigrationsSkipped()) {
            console.log(
                '[KodyRuleAutoPausesMongo] skipped (SKIP_MONGO_MIGRATIONS=true)',
            );
            return;
        }
        const { db, close } = await mongoMigrationClient();
        try {
            await ensureReleaseIndexes(
                db,
                (m) => console.log(m),
                [
                    RELEASE_INDEX.oneAutoPauseRecordPerPause,
                    RELEASE_INDEX.autoPauseHistoryByOrganization,
                ],
            );
            await backfillKodyRuleAutoPauses(db, {
                log: (m) => console.log(m),
            });
        } finally {
            await close();
        }
    }

    public async down(_queryRunner: QueryRunner): Promise<void> {
        // The history is kept: the cron and resumes keep writing it.
    }
}
