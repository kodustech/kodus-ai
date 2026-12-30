import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import { z } from 'zod';
import { reviewBy } from '../domain/accepted-risk';
import {
    actorOf,
    deriveState,
    historyView,
    mergeHistory,
    nextAction,
    riskView,
    type DecisionActor,
    type DecisionEntry,
    type EntryView,
} from '../domain/decision-state';
import { DecisionLog, subjectKeyOf } from './decision-log';
import { isBroadKey, normalizeMarkKey } from '../domain/repository-checks';
import type { ScanRepositoryKey } from '../infrastructure/security-scan.repository';

/** The older store: one document per check, never written by new code. */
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
    /** How many entries its history has (older marks have one). */
    history?: number;
};
export { isBroadKey };
const MAX_PER_REPOSITORY = 500;

/**
 * Repository checks (secrets, agent files, containers, Terraform, images) a
 * team decided not to act on, per repository, with why, who and until when.
 * Kept apart from the scans, so every later scan keeps the decision until its
 * review date passes. Each decision is an entry of the decision log: accepting
 * again renews, undoing revokes, nothing is overwritten or deleted. A mark
 * stored before the log existed reads as the first entry of its check.
 */
@Injectable()
export class AcceptedRisks {
    private readonly log: DecisionLog;
    constructor(
        @InjectConnection() private readonly connection: Connection,
        @Optional() decisions?: DecisionLog,
    ) {
        this.log = decisions ?? new DecisionLog(connection);
    }
    private get entries() {
        return this.connection.collection<Entry>('deep_scan_accepted_risks');
    }
    private filter(organizationId: string, repository: ScanRepositoryKey) {
        if (!organizationId) throw new BadRequestException();
        return {
            organizationId,
            'repository.platform': repository.platform,
            'repository.host': repository.host,
            'repository.id': repository.id,
        };
    }

    /** Every decided check of a repository: its entries, oldest first. */
    private async histories(
        organizationId: string,
        repository: ScanRepositoryKey,
    ) {
        const [legacy, logged] = await Promise.all([
            this.entries
                .find(this.filter(organizationId, repository))
                .sort({ at: -1 })
                .limit(MAX_PER_REPOSITORY)
                .toArray(),
            this.log.find({ organizationId, repository, kind: 'check' }),
        ]);
        const byKey = new Map<
            string,
            { legacy?: Entry; log: DecisionEntry[] }
        >();
        for (const doc of legacy) byKey.set(doc.key, { legacy: doc, log: [] });
        for (const row of logged) {
            const slot = byKey.get(row.subject.key) ?? { log: [] };
            slot.log.push(row.entry);
            byKey.set(row.subject.key, slot);
        }
        const out = new Map<string, DecisionEntry[]>();
        for (const [key, slot] of byKey)
            out.set(key, mergeHistory(slot.legacy, slot.log));
        return out;
    }

    async list(
        organizationId: string,
        repository: ScanRepositoryKey,
    ): Promise<AcceptedRisk[]> {
        const all = await this.histories(organizationId, repository);
        const views: AcceptedRisk[] = [];
        for (const [key, history] of all) {
            const view = riskView(key, history);
            if (!view) continue;
            views.push(view);
            const state = deriveState(history);
            // The date passed: written once, so the history says it. Readers
            // never depend on it, the date alone decides.
            if (state.expired && state.last && state.last.action !== 'expired')
                await this.log
                    .insert(
                        {
                            organizationId,
                            repository,
                            subject: { kind: 'check', key },
                            action: 'expired',
                            previousUntil: state.last.until,
                            by: 'system',
                            at: state.last.until ?? new Date(),
                        },
                        { after: state.last.seq },
                    )
                    .catch(() => undefined);
        }
        return views
            .sort((a, b) => b.at.localeCompare(a.at))
            .slice(0, MAX_PER_REPOSITORY);
    }

    /** What happened to one check, newest first (at most 50 entries). */
    async history(
        organizationId: string,
        repository: ScanRepositoryKey,
        key: unknown,
    ): Promise<EntryView[]> {
        if (typeof key !== 'string' || !key.trim() || key.length > 400)
            throw new BadRequestException('Choose the check to accept.');
        return historyView(
            await this.historyOf(organizationId, repository, key.trim()),
        ).slice(0, 50);
    }

    private async historyOf(
        organizationId: string,
        repository: ScanRepositoryKey,
        key: string,
    ) {
        const [legacy, logged] = await Promise.all([
            this.entries.findOne({
                ...this.filter(organizationId, repository),
                key,
            }),
            this.log.find({
                organizationId,
                subjectKey: subjectKeyOf({ kind: 'check', key }, repository),
            }),
        ]);
        return mergeHistory(
            legacy ?? undefined,
            logged.map((r) => r.entry),
        );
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
        by:
            | DecisionActor
            | { userId?: string; email?: string }
            | string
            | undefined,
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
        const actor = by === 'system' ? 'system' : actorOf(by);
        const history = await this.historyOf(organizationId, repository, key);
        const state = deriveState(history);
        if (undo) {
            if (!reason)
                throw new BadRequestException(
                    'Say why this is no longer accepted.',
                );
            // Already revoked, or never decided: nothing more to record.
            if (state.last && state.last.action !== 'revoked')
                await this.log.insert({
                    organizationId,
                    repository,
                    subject: { kind: 'check', key },
                    action: 'revoked',
                    reason,
                    by: actor,
                });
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
        if (
            // One accepted now already has its place; any other takes a new one.
            !state.active &&
            // Only what is accepted now: an undone or expired one frees its place.
            [...(await this.histories(organizationId, repository))].filter(
                ([k, h]) => {
                    const view = riskView(k, h);
                    return view && !view.expired;
                },
            ).length >= MAX_PER_REPOSITORY
        )
            throw new BadRequestException(
                'Too many accepted checks on this repository: undo older ones first.',
            );
        const action = nextAction(state);
        await this.log.insert({
            organizationId,
            repository,
            subject: { kind: 'check', key },
            action,
            reason,
            until,
            ...(action === 'renewed' && state.last?.until
                ? { previousUntil: state.last.until }
                : {}),
            by: actor,
        });
        return { accepted: true };
    }
}
