import { Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';

import { createLogger } from '@libs/core/log/logger';
import {
    ErasedUser,
    IUserDataScrubber,
} from '@libs/data-deletion/domain/contracts/user-data-scrubber.contract';

import { DELETED_USER_LABEL } from '@libs/data-deletion/domain/deleted-user-label';
import { escapeRegex } from '@libs/data-deletion/domain/escape-regex';

/**
 * The erased user's traces in Mongo. Records that belong to the user go;
 * records the organization keeps (its audit log, its scans) stay, without
 * the user's email: the event still says what happened, and the user id
 * left on it no longer resolves to anyone.
 */
/** Every string inside `value` with `pattern` replaced; other values kept. */
function replaceDeep(value: unknown, pattern: RegExp, label: string): unknown {
    if (typeof value === 'string') {
        return value.replace(pattern, label);
    }
    if (Array.isArray(value)) {
        return value.map((item) => replaceDeep(item, pattern, label));
    }
    if (value && typeof value === 'object' && !(value instanceof Date)) {
        return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [
                key,
                replaceDeep(item, pattern, label),
            ]),
        );
    }
    return value;
}

@Injectable()
export class MongoUserScrubber implements IUserDataScrubber {
    private readonly logger = createLogger(MongoUserScrubber.name);

    constructor(@InjectConnection() private readonly connection: Connection) {}

    async scrubUser({
        userId,
        email,
        organizationId,
    }: ErasedUser): Promise<void> {
        const operations: Array<[string, () => Promise<unknown>]> = [
            [
                'ruleLikes',
                () =>
                    this.connection
                        .collection('ruleLikes')
                        .deleteMany({ userId }),
            ],
            [
                'codeReviewSettingsLog',
                () =>
                    this.connection
                        .collection('codeReviewSettingsLog')
                        .updateMany(
                            { organizationId, 'userInfo.userId': userId },
                            {
                                $set: {
                                    'userInfo.userEmail': DELETED_USER_LABEL,
                                },
                            },
                        ),
            ],
            [
                'codeReviewSettingsLog (text)',
                () => this.rewriteAuditText(organizationId, email),
            ],
            [
                'security_scans',
                () =>
                    this.connection
                        .collection('security_scans')
                        .updateMany(
                            { organizationId, 'requestedBy.userId': userId },
                            { $unset: { 'requestedBy.email': '' } },
                        ),
            ],
            [
                'security_scan_schedules',
                () =>
                    this.connection
                        .collection('security_scan_schedules')
                        .updateMany(
                            { organizationId, 'createdBy.userId': userId },
                            { $unset: { 'createdBy.email': '' } },
                        ),
            ],
        ];

        const results = await Promise.allSettled(
            operations.map(([, run]) => run()),
        );
        const failures = results
            .map((result, i) => ({ result, collection: operations[i][0] }))
            .filter(({ result }) => result.status === 'rejected');

        if (failures.length) {
            this.logger.error({
                message: 'User scrub failed in Mongo',
                context: MongoUserScrubber.name,
                metadata: {
                    userId,
                    organizationId,
                    collections: failures.map((f) => f.collection),
                },
            });
            throw (failures[0].result as PromiseRejectedResult).reason;
        }
    }

    /**
     * Audit entries about the user ("changed role of x@y") keep their
     * event, with the email replaced wherever it appears in them.
     */
    private async rewriteAuditText(
        organizationId: string,
        email: string,
    ): Promise<void> {
        const pattern = escapeRegex(email);
        const logs = this.connection.collection('codeReviewSettingsLog');
        const entries = logs.find(
            {
                organizationId,
                'changedData.description': { $regex: pattern, $options: 'i' },
            },
            { projection: { changedData: 1 } },
        );
        for await (const entry of entries) {
            await logs.updateOne(
                { _id: entry._id },
                {
                    $set: {
                        changedData: replaceDeep(
                            entry.changedData,
                            new RegExp(pattern, 'gi'),
                            DELETED_USER_LABEL,
                        ),
                    },
                },
            );
        }
    }
}
