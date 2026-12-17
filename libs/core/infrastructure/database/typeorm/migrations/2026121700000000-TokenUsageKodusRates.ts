import { MigrationInterface } from 'typeorm';
import {
    mongoMigrationClient,
    mongoMigrationsSkipped,
} from '../../mongo/mongo-migration-client';
import { ensureTokenUsageIndexes } from '../../mongo/token-usage/ensure-indexes';

/** Keep the spend and Costs reads covered when grouping by serving quote. */
export class TokenUsageKodusRates2026121700000000 implements MigrationInterface {
    transaction = false;

    async up(): Promise<void> {
        if (mongoMigrationsSkipped()) return;
        const { db, close } = await mongoMigrationClient();
        try {
            await ensureTokenUsageIndexes(db, (message) =>
                console.log(message),
            );
        } finally {
            await close();
        }
    }

    async down(): Promise<void> {
        // The wider indexes still cover the old queries.
    }
}
