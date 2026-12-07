/**
 * One-shot backfill of the `kodyRuleAutoPauses` history from what the rules
 * still carry: the current pause (`autoPause`, still open) and the last
 * resumed one (`lastAutoPause`). A rule paused 3+ times keeps only its last
 * two, and hard-deleted rules are gone; nothing else holds their ids.
 *
 * The resume of `lastAutoPause` comes from the settings log, which keeps
 * every status change with who made it; the rule's own `resumedAt` is only
 * its latest resume, moved by any later manual pause and resume.
 *
 * Idempotent: every record is an upsert on (organizationId, ruleId,
 * pausedAt) that only inserts, so a record the cron already wrote is kept.
 *
 * Dependency-free (only the `mongodb` driver): the migration build compiles
 * it in isolation. See mongo-migration-client.
 */
import { AnyBulkWriteOperation, Db, Document } from 'mongodb';

type StoredPause = {
    state?: string;
    pausedAt?: unknown;
    windowStart?: unknown;
    windowEnd?: unknown;
    triggers?: number;
    implemented?: number;
    rate?: number;
    thumbsUp?: number;
    thumbsDown?: number;
    lastEvaluatedAt?: unknown;
    lastFiredAt?: unknown;
};

type StoredRule = {
    uuid?: string;
    title?: string;
    repositoryId?: string;
    directoryId?: string | null;
    origin?: string | null;
    resumedAt?: unknown;
    autoPause?: StoredPause | null;
    lastAutoPause?: StoredPause | null;
};

export type BackfilledAutoPauseRecord = {
    organizationId: string;
    ruleId: string;
    ruleTitle: string;
    repositoryId: string;
    directoryId: string | null;
    origin: string | null;
    state: string;
    pausedAt: Date;
    windowStart: Date;
    windowEnd: Date;
    triggers: number;
    implemented: number;
    rate: number;
    thumbsUp: number;
    thumbsDown: number;
    lastEvaluatedAt?: Date | null;
    lastFiredAt?: Date | null;
    resumedAt: Date | null;
    resumedBy: ResumedBy | null;
};

type ResumedBy = { userId: string; userEmail: string };

/** A logged change of a rule to active, by rule id, oldest first. */
export type LoggedResumes = Map<
    string,
    Array<{ at: Date; by: ResumedBy | null }>
>;

const PAUSE_STATES = new Set(['ignored', 'noisy', 'unused']);

const toDate = (value: unknown): Date | null => {
    if (!(value instanceof Date) && typeof value !== 'string') return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
};

function toRecord(
    organizationId: string,
    rule: StoredRule,
    pause: StoredPause,
    resume: { at: Date; by: ResumedBy | null } | null,
): BackfilledAutoPauseRecord | null {
    const pausedAt = toDate(pause.pausedAt);
    if (!rule.uuid || !pausedAt || !PAUSE_STATES.has(pause.state ?? '')) {
        return null;
    }
    return {
        organizationId,
        ruleId: rule.uuid,
        ruleTitle: rule.title ?? '',
        repositoryId: rule.repositoryId || 'global',
        directoryId: rule.directoryId || null,
        origin: rule.origin ?? null,
        state: pause.state,
        pausedAt,
        windowStart: toDate(pause.windowStart) ?? pausedAt,
        windowEnd: toDate(pause.windowEnd) ?? pausedAt,
        triggers: pause.triggers ?? 0,
        implemented: pause.implemented ?? 0,
        rate: pause.rate ?? 0,
        thumbsUp: pause.thumbsUp ?? 0,
        thumbsDown: pause.thumbsDown ?? 0,
        ...(pause.lastEvaluatedAt !== undefined
            ? { lastEvaluatedAt: toDate(pause.lastEvaluatedAt) }
            : {}),
        ...(pause.lastFiredAt !== undefined
            ? { lastFiredAt: toDate(pause.lastFiredAt) }
            : {}),
        resumedAt: resume?.at ?? null,
        resumedBy: resume?.by ?? null,
    };
}

/** The history records one organization's rules still allow to rebuild. */
export function autoPauseRecordsFromRules(
    organizationId: string,
    rules: StoredRule[],
    loggedResumes: LoggedResumes = new Map(),
): BackfilledAutoPauseRecord[] {
    const records: BackfilledAutoPauseRecord[] = [];
    for (const rule of rules ?? []) {
        const current = rule.autoPause
            ? toRecord(organizationId, rule, rule.autoPause, null)
            : null;
        if (current) records.push(current);

        if (!rule.lastAutoPause) continue;
        // A resume closed the last pause only if it falls after it and
        // before any current one.
        const lastPausedAt = toDate(rule.lastAutoPause.pausedAt);
        const closes = (at: Date | null): at is Date =>
            !!at &&
            !!lastPausedAt &&
            at > lastPausedAt &&
            (!current || at < current.pausedAt);
        const resumedAt = toDate(rule.resumedAt);
        const closedBy =
            (rule.uuid
                ? loggedResumes.get(rule.uuid)?.find(({ at }) => closes(at))
                : undefined) ??
            (closes(resumedAt) ? { at: resumedAt, by: null } : null);
        const previous = toRecord(
            organizationId,
            rule,
            rule.lastAutoPause,
            closedBy,
        );
        if (
            previous &&
            previous.pausedAt.getTime() !== current?.pausedAt.getTime()
        ) {
            records.push(previous);
        }
    }
    return records;
}

/**
 * Every logged change of these rules from another status to active, after
 * the earliest of their resumed auto-pauses.
 */
async function readLoggedResumes(
    db: Db,
    organizationId: string,
    rules: StoredRule[],
): Promise<LoggedResumes> {
    const resumed = rules.filter(
        (rule) => rule.uuid && toDate(rule.lastAutoPause?.pausedAt),
    );
    const resumes: LoggedResumes = new Map();
    if (!resumed.length) return resumes;

    const since = new Date(
        Math.min(
            ...resumed.map((rule) =>
                toDate(rule.lastAutoPause?.pausedAt)!.getTime(),
            ),
        ),
    );
    const ruleIds = resumed.map((rule) => rule.uuid!);
    const entries = await db
        .collection('codeReviewSettingsLog')
        .find(
            {
                organizationId,
                'createdAt': { $gt: since },
                'changedData.currentValue.uuid': { $in: ruleIds },
            },
            {
                projection: {
                    'createdAt': 1,
                    'userInfo': 1,
                    'changedData.previousValue.uuid': 1,
                    'changedData.previousValue.status': 1,
                    'changedData.currentValue.uuid': 1,
                    'changedData.currentValue.status': 1,
                },
                sort: { createdAt: 1 },
            },
        )
        .toArray();

    const wanted = new Set(ruleIds);
    for (const entry of entries) {
        const at = toDate(entry.createdAt);
        if (!at) continue;
        const by =
            entry.userInfo?.userId && entry.userInfo?.userEmail
                ? {
                      userId: String(entry.userInfo.userId),
                      userEmail: String(entry.userInfo.userEmail),
                  }
                : null;
        for (const change of entry.changedData ?? []) {
            const uuid = change?.currentValue?.uuid;
            const from = change?.previousValue?.status;
            if (
                !wanted.has(uuid) ||
                change.currentValue.status !== 'active' ||
                !from ||
                from === 'active'
            ) {
                continue;
            }
            const list = resumes.get(uuid) ?? [];
            list.push({ at, by });
            resumes.set(uuid, list);
        }
    }
    return resumes;
}

export type BackfillAutoPausesResult = {
    organizations: number;
    records: number;
    inserted: number;
};

export async function backfillKodyRuleAutoPauses(
    db: Db,
    opts: { log: (message: string) => void; dryRun?: boolean },
): Promise<BackfillAutoPausesResult> {
    const result: BackfillAutoPausesResult = {
        organizations: 0,
        records: 0,
        inserted: 0,
    };
    const history = db.collection('kodyRuleAutoPauses');
    const cursor = db.collection('kodyRules').find(
        {
            $or: [
                { 'rules.autoPause.pausedAt': { $exists: true } },
                { 'rules.lastAutoPause.pausedAt': { $exists: true } },
            ],
        },
        {
            projection: {
                'organizationId': 1,
                'rules.uuid': 1,
                'rules.title': 1,
                'rules.repositoryId': 1,
                'rules.directoryId': 1,
                'rules.origin': 1,
                'rules.resumedAt': 1,
                'rules.autoPause': 1,
                'rules.lastAutoPause': 1,
            },
        },
    );

    for await (const doc of cursor) {
        const organizationId = String(doc.organizationId);
        const rules = (doc.rules ?? []) as StoredRule[];
        const records = autoPauseRecordsFromRules(
            organizationId,
            rules,
            await readLoggedResumes(db, organizationId, rules),
        );
        if (!records.length) continue;
        result.organizations++;
        result.records += records.length;
        if (opts.dryRun) continue;

        const now = new Date();
        const operations: AnyBulkWriteOperation<Document>[] = records.map(
            (record) => ({
                updateOne: {
                    filter: {
                        organizationId: record.organizationId,
                        ruleId: record.ruleId,
                        pausedAt: record.pausedAt,
                    },
                    update: {
                        $setOnInsert: {
                            ...record,
                            createdAt: now,
                            updatedAt: now,
                        },
                    },
                    upsert: true,
                },
            }),
        );
        const written = await history.bulkWrite(operations, {
            ordered: false,
        });
        result.inserted += written.upsertedCount;
    }

    opts.log(
        `[backfill-kody-rule-auto-pauses]${opts.dryRun ? ' [DRY RUN]' : ''} ` +
            `${result.organizations} organization(s), ${result.records} record(s), ` +
            `${result.inserted} inserted.`,
    );
    return result;
}
