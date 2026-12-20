import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import { z } from 'zod';
import { expired, reviewBy } from '../domain/accepted-risk';
import { isBroadKey, normalizeMarkKey } from '../domain/repository-checks';
import type { ScanRepositoryKey } from '../infrastructure/security-scan.repository';

type Entry = {
    organizationId: string;
    repository: ScanRepositoryKey;
    key: string;
    reason: string;
    by?: string;
    at: Date;
    /** When the team decides again; past it, the check is back in the list. */
    until?: Date;
};
export type AcceptedRisk = {
    key: string;
    reason: string;
    by?: string;
    at: string;
    until?: string;
    expired?: boolean;
};
export { isBroadKey };
const MAX_PER_REPOSITORY = 500;

/**
 * Repository checks (secrets, agent files, containers, Terraform, images) a
 * team decided not to act on, per repository, with why, who and until when.
 * Kept apart from the scans, so every later scan keeps the decision until its
 * review date passes.
 */
@Injectable()
export class AcceptedRisks {
    constructor(@InjectConnection() private readonly connection: Connection) {}
    private get entries() {
        return this.connection.collection<Entry>('deep_scan_accepted_risks');
    }
    private index?: Promise<unknown>;
    private filter(organizationId: string, repository: ScanRepositoryKey) {
        if (!organizationId) throw new BadRequestException();
        return {
            organizationId,
            'repository.platform': repository.platform,
            'repository.host': repository.host,
            'repository.id': repository.id,
        };
    }

    async list(
        organizationId: string,
        repository: ScanRepositoryKey,
    ): Promise<AcceptedRisk[]> {
        const found = await this.entries
            .find(this.filter(organizationId, repository))
            .sort({ at: -1 })
            .limit(MAX_PER_REPOSITORY)
            .toArray();
        return found.map(({ key, reason, by, at, until }) => ({
            key,
            reason,
            ...(by ? { by } : {}),
            at: at.toISOString(),
            ...(until
                ? { until: until.toISOString(), expired: expired(until) }
                : {}),
        }));
    }

    /**
     * The keys still accepted: their review date has not passed. A broad
     * mark (a whole rule, made before places were tracked) mutes nothing.
     */
    async activeKeys(organizationId: string, repository: ScanRepositoryKey) {
        return new Set(
            (await this.list(organizationId, repository))
                .filter((r) => !r.expired && !isBroadKey(r.key))
                // An image mark on docker.io/x is one on x.
                .map((r) => normalizeMarkKey(r.key)),
        );
    }

    /** Broad marks: shown with their reason until the team accepts places. */
    async needsReview(organizationId: string, repository: ScanRepositoryKey) {
        return (await this.list(organizationId, repository)).filter((r) =>
            isBroadKey(r.key),
        );
    }

    async decide(
        organizationId: string,
        repository: ScanRepositoryKey,
        input: unknown,
        by: string | undefined,
    ) {
        const parsed = z
            .object({
                key: z.string().trim().min(1).max(400),
                reason: z.string().trim().max(300).optional(),
                until: z.string().max(10).optional(),
                undo: z.literal(true).optional(),
            })
            .strict()
            .safeParse(input);
        if (!parsed.success)
            throw new BadRequestException('Choose the check to accept.');
        const { key, reason, undo } = parsed.data;
        const filter = this.filter(organizationId, repository);
        if (undo) {
            await this.entries.deleteOne({ ...filter, key });
            return { accepted: false };
        }
        if (!reason)
            throw new BadRequestException('Say why this check is accepted.');
        // A risk is accepted for a while, never for good.
        const until = reviewBy(parsed.data.until ?? '');
        if (!until)
            throw new BadRequestException(
                'Choose a review date within the next year.',
            );
        this.index ??= this.entries
            .createIndex(
                {
                    'organizationId': 1,
                    'repository.platform': 1,
                    'repository.host': 1,
                    'repository.id': 1,
                    'key': 1,
                },
                { unique: true },
            )
            .catch(() => (this.index = undefined));
        await this.index;
        const exists = await this.entries.countDocuments({ ...filter, key });
        if (
            !exists &&
            (await this.entries.countDocuments(filter)) >= MAX_PER_REPOSITORY
        )
            throw new BadRequestException(
                'Too many accepted checks on this repository: undo older ones first.',
            );
        await this.entries.updateOne(
            { ...filter, key },
            {
                $set: {
                    organizationId,
                    repository: {
                        platform: repository.platform,
                        host: repository.host,
                        id: repository.id,
                    },
                    key,
                    reason,
                    at: new Date(),
                    until,
                    ...(by ? { by: by.slice(0, 200) } : {}),
                },
                ...(by ? {} : { $unset: { by: '' } }),
            },
            { upsert: true },
        );
        return { accepted: true };
    }
}
