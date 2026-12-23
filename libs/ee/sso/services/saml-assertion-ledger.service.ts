import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { SamlAssertionUse } from '../utils/saml-assertion-use';

/**
 * Records each SAML assertion an organization signed in with, so the same
 * assertion signs in once. Kept in Postgres, so every API instance sees the
 * same record.
 */
@Injectable()
export class SamlAssertionLedgerService {
    constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

    /** True the first time the assertion is presented for the organization; false every time after. */
    async useOnce(
        organizationId: string,
        use: SamlAssertionUse,
    ): Promise<boolean> {
        const inserted: unknown[] = await this.dataSource.query(
            `INSERT INTO "sso_consumed_assertion" ("organization_id", "assertion_id", "expires_at")
             VALUES ($1, $2, $3)
             ON CONFLICT ("organization_id", "assertion_id") DO NOTHING
             RETURNING 1`,
            [organizationId, use.assertionId, use.keepUntil],
        );

        // The organization's records past their end are no longer needed; they go here.
        await this.dataSource.query(
            `DELETE FROM "sso_consumed_assertion" WHERE "organization_id" = $1 AND "expires_at" < now()`,
            [organizationId],
        );

        return inserted.length > 0;
    }
}
