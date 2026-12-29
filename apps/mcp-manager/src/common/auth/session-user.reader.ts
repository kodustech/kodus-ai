import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

export type SessionUser = {
    uuid: string;
    role: string;
    status: string;
    password: string;
    organizationId: string | null;
};

/**
 * Reads, from the account table the API owns, the few columns a dashboard
 * session is checked against. Read-only, and only these columns.
 */
@Injectable()
export class SessionUserReader {
    constructor(
        @InjectDataSource()
        private readonly dataSource: DataSource,
    ) {}

    async findByUuid(uuid: string): Promise<SessionUser | undefined> {
        const rows: SessionUser[] = await this.dataSource.query(
            `SELECT "uuid", "role", "status", "password", "organization_id" AS "organizationId"
               FROM "public"."users"
              WHERE "uuid" = $1
              LIMIT 1`,
            [uuid],
        );
        return rows?.[0];
    }
}
