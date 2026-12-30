import { Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import type {
    DecisionAction,
    DecisionActor,
    DecisionCategory,
    DecisionEntry,
} from '../domain/decision-state';
import type { ScanRepositoryKey } from '../infrastructure/security-scan.repository';

export type DecisionSubject = {
    kind: 'check' | 'cloud' | 'issue';
    key: string;
    connectionId?: string;
};
export type DecisionInput = {
    organizationId: string;
    repository?: ScanRepositoryKey;
    subject: DecisionSubject;
    action: DecisionAction;
    category?: DecisionCategory;
    reason?: string;
    until?: Date;
    previousUntil?: Date;
    by: DecisionActor;
    at?: Date;
    /** The cloud account the decision was about, so it reads after the connection is gone. */
    accountLabel?: string;
};
type Stored = Omit<DecisionInput, 'at'> & {
    subjectKey: string;
    seq: number;
    at: Date;
};
export type DecisionFilter = {
    organizationId: string;
    repository?: ScanRepositoryKey;
    kind?: DecisionSubject['kind'];
    connectionId?: string;
    subjectKey?: string;
    subjectKeys?: string[];
};

/** The one key a subject has in the log. */
export function subjectKeyOf(
    subject: DecisionSubject,
    repository?: ScanRepositoryKey,
): string {
    if (subject.kind === 'issue') return `issue:${subject.key}`;
    if (subject.kind === 'cloud')
        return `cloud:${subject.connectionId ?? ''}:${subject.key}`;
    return `check:${repository?.platform}:${repository?.host}:${repository?.id}:${subject.key}`;
}

const MAX_ENTRIES = 5000;
const RETRIES = 5;

/**
 * Every decision about a check, a cloud issue or a code finding, one entry
 * after another. It only adds and reads: nothing here updates or removes an
 * entry, so what was decided, by whom and when stays as it was written.
 */
@Injectable()
export class DecisionLog {
    constructor(@InjectConnection() private readonly connection: Connection) {}
    private get entries() {
        return this.connection.collection<Stored>('deep_scan_decisions');
    }
    private ready?: Promise<unknown>;
    private async prepare() {
        this.ready ??= this.entries
            .createIndex(
                { organizationId: 1, subjectKey: 1, seq: 1 },
                { unique: true },
            )
            .catch(() => (this.ready = undefined));
        await this.ready;
    }
    private async latest(organizationId: string, subjectKey: string) {
        const [last] = await this.entries
            .find({ organizationId, subjectKey })
            .sort({ seq: -1 })
            .limit(1)
            .toArray();
        return last?.seq ?? 0;
    }

    /**
     * Adds an entry as the next of its subject. One that loses a race for its
     * number takes the next. With `after`, it is added only as the entry that
     * follows that number, once: a second writer gets nothing back.
     */
    async insert(
        input: DecisionInput,
        options: { after?: number } = {},
    ): Promise<{ seq: number } | undefined> {
        await this.prepare();
        const subjectKey = subjectKeyOf(input.subject, input.repository);
        let seq =
            options.after !== undefined
                ? options.after + 1
                : (await this.latest(input.organizationId, subjectKey)) + 1;
        for (let attempt = 0; attempt < RETRIES; attempt++) {
            try {
                await this.entries.insertOne({
                    ...input,
                    at: input.at ?? new Date(),
                    subjectKey,
                    seq,
                });
                return { seq };
            } catch (error) {
                if ((error as { code?: number })?.code !== 11000) throw error;
                if (options.after !== undefined) return undefined;
                seq = Math.max(
                    (await this.latest(input.organizationId, subjectKey)) + 1,
                    seq + 1,
                );
            }
        }
        throw new Error('A decision kept racing with another one');
    }

    /** Entries of a subject, or of every subject of a repository or connection, oldest first. */
    async find(filter: DecisionFilter) {
        const found = await this.entries
            .find({
                organizationId: filter.organizationId,
                ...(filter.repository
                    ? {
                          'repository.platform': filter.repository.platform,
                          'repository.host': filter.repository.host,
                          'repository.id': filter.repository.id,
                      }
                    : {}),
                ...(filter.kind ? { 'subject.kind': filter.kind } : {}),
                ...(filter.connectionId
                    ? { 'subject.connectionId': filter.connectionId }
                    : {}),
                ...(filter.subjectKey ? { subjectKey: filter.subjectKey } : {}),
                ...(filter.subjectKeys
                    ? { subjectKey: { $in: filter.subjectKeys } }
                    : {}),
            })
            .sort({ subjectKey: 1, seq: 1 })
            .limit(MAX_ENTRIES)
            .toArray();
        return found.map((e) => ({
            ...e,
            entry: {
                seq: e.seq,
                action: e.action,
                ...(e.category ? { category: e.category } : {}),
                ...(e.reason ? { reason: e.reason } : {}),
                ...(e.until ? { until: e.until } : {}),
                ...(e.previousUntil ? { previousUntil: e.previousUntil } : {}),
                by: e.by,
                at: e.at,
            } satisfies DecisionEntry,
        }));
    }
}
