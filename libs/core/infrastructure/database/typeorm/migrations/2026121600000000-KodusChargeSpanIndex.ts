import { MigrationInterface } from 'typeorm';
import { ensureReleaseIndexes } from '../../mongo/release-indexes/ensure-release-indexes';
import {
    mongoMigrationClient,
    mongoMigrationsSkipped,
} from '../../mongo/mongo-migration-client';

/** The overlap lookup and journal upserts both rely on the unique span ID. */
export class KodusChargeSpanIndex2026121600000000 implements MigrationInterface {
    transaction = false;

    async up(): Promise<void> {
        if (mongoMigrationsSkipped()) return;
        const { db, close } = await mongoMigrationClient();
        try {
            await ensureReleaseIndexes(db, (message) => console.log(message), [
                {
                    collection: 'kodus_credit_charges',
                    key: { spanId: 1 },
                    options: { name: 'spanId_1', unique: true },
                },
            ]);
        } finally {
            await close();
        }
    }

    async down(): Promise<void> {
        // Older versions also require this unique index for idempotent debits.
    }
}
