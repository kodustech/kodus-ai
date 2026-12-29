import { randomUUID } from 'node:crypto';
import {
    BadRequestException,
    ConflictException,
    ForbiddenException,
    Inject,
    Injectable,
    NotFoundException,
    Optional,
    ServiceUnavailableException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import { z } from 'zod';
import { createLogger } from '@libs/core/log/logger';
import {
    cloudConfig,
    cloudModules,
    modulesOf,
    type CloudConnection,
    type CloudConfig,
} from '../domain/cloud-connection';
import { checkProfile } from '../domain/cloud-profile';
import {
    CLOUD_SIGNER_TOKEN,
    CloudSignerUnavailableError,
    type CloudSigner,
} from '../infrastructure/cloud-signer';
import type { ScanRepositoryKey } from '../infrastructure/security-scan.repository';
import { assertion, issuerFor } from './cloud-identity';
import { guidedConfig, onboarding } from './cloud-onboarding';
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
import { checkModules, type ModuleState } from './cloud-modules';
import {
    describeSignIn,
    readAccount,
    readNothing,
    signedWithOf,
    type AccountReport,
} from './cloud-account';
import {
    isRefusedSignIn,
    failureCause,
    isStackIssuer,
    type AccountCause,
    type SignedWith,
} from '../domain/cloud-sign-in';
import { TerraformCode } from './terraform-code';
import { traceToCode } from './terraform-map';

type Scope = { organizationId?: string; teamId?: string };
/** A connection is the team's cloud account; each scan reads what its own repository declares. */
type Binding = {
    organizationId: string;
    teamId: string;
};
/**
 * One connection. Its signing key is in OpenBao (transit key cloud-<id>); the
 * entry holds no key material, and no issuer either (issuerFor derives it).
 */
type Entry = Binding & {
    id: string;
    config: CloudConfig;
    identity?: { signer: 'openbao-transit' };
    verified?: boolean;
    createdAt?: Date;
    verifiedAt?: Date;
    /** What the last test proved, per module. */
    active?: ModuleState;
    /** Modules requested on a verified connection, waiting for the cloud to grant them. */
    pending?: CloudConfig['modules'];
    checkedAt?: Date;
    /** When the last test could not sign in; gone once a test signs in. */
    signInFailedAt?: Date;
    /**
     * The issuer put in the template when it was last handed out. Display
     * only: issuerFor derives the issuer in use, and nothing signs or
     * fetches with this value.
     */
    stackIssuer?: string;
};
/** The last account check of a connection: one document per connection. */
type ReportEntry = Binding & {
    connectionId: string;
    status: 'running' | 'done' | 'failed';
    startedAt: Date;
    /** The read that began last: the only one that writes its end. */
    attempt?: string;
    finishedAt?: Date;
    report?: AccountReport;
    /** Why the last read failed: a closed category, never a message. */
    failure?: {
        cause: AccountCause;
        error?: string;
        region?: string;
        /** Whose side the sign-in broke on. Older records lack it. */
        stage?: 'kodus' | 'aws';
        retried?: true;
        /** The issuer and role the sign-in used, and the closed detail. Older records lack it. */
        signedWith?: SignedWith;
    };
    /** Issues the team decided not to act on, by issue key, with why. */
    ignored?: Ignored[];
};
/** `until`: when the team decides again; past it, the issue is back in the list. */
type Ignored = {
    key: string;
    reason: string;
    by?: string;
    at: Date;
    until?: Date;
};
const MAX_IGNORED = 500;
type LastRead = Pick<ReportEntry, 'status' | 'finishedAt' | 'failure'>;
/**
 * When the newest attempt could not sign in, of the last test and the last
 * scan's read. Undefined when the newest one signed in, or none ran.
 */
export function signInFailure(
    entry: Pick<Entry, 'checkedAt' | 'signInFailedAt'>,
    read?: LastRead,
): Date | undefined {
    const readAt = read?.finishedAt;
    if (readAt && readAt > (entry.checkedAt ?? new Date(0))) {
        if (read.status === 'failed' && isRefusedSignIn(read.failure?.cause))
            return readAt;
        if (read.status === 'done') return undefined;
    }
    return entry.signInFailedAt;
}
/** A read that returned nothing: only its cause, so the last good report stays stored. */
const failed = (cause: AccountCause): AccountReport => ({
    checkedAt: new Date().toISOString(),
    modules: {},
    findings: [],
    failure: { cause },
});
/**
 * What the customer deletes to remove the access: the role name (last
 * segment of its ARN) and the issuer URL. Public values; the issuer is
 * derived now and left out when Kodus's own address is not usable.
 */
export function roleAndIssuer(id: string, config: CloudConfig) {
    let issuer: string | undefined;
    try {
        issuer = issuerFor(id);
    } catch {
        issuer = undefined;
    }
    const roleName =
        config.provider === 'aws'
            ? config.roleArn.split('/').pop() || undefined
            : undefined;
    return {
        ...(roleName && { roleName }),
        ...(issuer && { issuer }),
    };
}
/** Where a connection points, so the screen can name the account it reads. */
function target(config: CloudConfig) {
    if (config.provider === 'aws')
        return (
            'Account ' +
            (/^arn:aws:iam::(\d{12}):/.exec(config.roleArn)?.[1] ?? '?') +
            ' · ' +
            config.region
        );
    if (config.provider === 'gcp')
        return 'Project ' + (config.projectId ?? config.projectNumber);
    return 'Resource group ' + config.resourceGroup;
}
/**
 * A connection nobody verified within a day stops existing: nothing can be
 * done with it, and the sweep removes its entry and its key. An unverified
 * entry without a creation date counts as expired.
 */
export const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const cutoff = (now: number) => new Date(now - PENDING_TTL_MS);
const expiredFilter = (now: number) => ({
    verified: { $ne: true },
    $or: [
        { createdAt: { $lt: cutoff(now) } },
        { createdAt: { $exists: false } },
    ],
});
function expired(entry: Pick<Entry, 'verified' | 'createdAt'>, now: number) {
    if (entry.verified) return false;
    return !(entry.createdAt && entry.createdAt >= cutoff(now));
}
/** Requested modules the cloud has not proven yet. */
function waitingOf(config: CloudConfig, pending: CloudConfig['modules']) {
    const current = modulesOf(config);
    return modulesOf({ modules: pending }).filter(
        (m) => !config.modules || !current.includes(m),
    );
}
function bind(org: Scope): Binding {
    if (!org.organizationId || !org.teamId) throw new ForbiddenException();
    return { organizationId: org.organizationId, teamId: org.teamId };
}
const unavailable = () =>
    new ForbiddenException('Cloud connection unavailable for this team.');
const NO_STORE_MESSAGE =
    'Cloud connections need the secret store (OpenBao) configured for Deep Scan. Ask your administrator to set it up.';
const storeDown = () =>
    new ServiceUnavailableException(
        'The secret store that signs cloud access is unavailable. Try again shortly.',
    );

@Injectable()
export class CloudConnections {
    private readonly logger = createLogger(CloudConnections.name);

    constructor(
        @InjectConnection() private readonly connection: Connection,
        @Inject(CLOUD_SIGNER_TOKEN) private readonly signer: CloudSigner,
        @Optional() private readonly terraform?: TerraformCode,
        @Optional() decisions?: DecisionLog,
    ) {
        this.log = decisions ?? new DecisionLog(connection);
    }
    private readonly log: DecisionLog;
    private get entries() {
        return this.connection.collection<Entry>('deep_scan_cloud_connections');
    }
    private get reports() {
        return this.connection.collection<ReportEntry>(
            'deep_scan_cloud_reports',
        );
    }
    private reportIndex?: Promise<unknown>;
    /**
     * Reads the account of a connection a deep scan uses, with the modules
     * the cloud has proven, traces the findings to the connection's
     * Terraform, and keeps the result as the connection's account check: the
     * Deep scan Cloud tab reads it from there, under the plugin settings
     * permission. A failed read is kept as failed with its cause and returns a
     * report that carries only that cause, so the scan goes on and the last
     * good report stays, unless that report is itself a refused sign-in or an
     * empty read.
     */
    async readAccountForScan(
        org: Scope & { uuid?: string },
        profile: CloudConnection,
        signal?: AbortSignal,
    ): Promise<AccountReport> {
        const binding = bind(org);
        const connection = { ...binding, connectionId: profile.id };
        // Two scans can read one connection at once: only the read that began
        // last writes its end, so an older one never replaces a newer report.
        const attempt = randomUUID();
        const filter = { ...connection, attempt };
        this.reportIndex ??= this.reports
            .createIndex({ connectionId: 1 }, { unique: true })
            .catch(() => (this.reportIndex = undefined));
        await this.reportIndex;
        try {
            const begin = (upsert: boolean) =>
                this.reports.updateOne(
                    connection,
                    {
                        $set: {
                            status: 'running',
                            startedAt: new Date(),
                            attempt,
                        },
                    },
                    { upsert },
                );
            await begin(true).catch((error) => {
                // Another scan began the connection's first read just now.
                if (error?.code !== 11000) throw error;
                return begin(false);
            });
            const report = await readAccount(profile, {
                signal,
                scanId: org.uuid,
            });
            // A cancelled scan read part of the account: the last full read stays.
            if (signal?.aborted) {
                await this.keepLastRead(filter);
                return failed('cancelled');
            }
            // A refused sign-in read nothing: failed, never a finished empty
            // read. The last good report stays, as on the paths above.
            if (report.signIn) {
                await this.reports.updateOne(filter, {
                    $set: {
                        status: 'failed',
                        finishedAt: new Date(),
                        failure: {
                            cause: report.signIn.cause ?? 'unknown',
                            error: report.signIn.error,
                            ...(report.signIn.stage && {
                                stage: report.signIn.stage,
                            }),
                            ...(report.signIn.retried && { retried: true }),
                            ...(report.region && { region: report.region }),
                            ...(report.signedWith && {
                                signedWith: report.signedWith,
                            }),
                        },
                    },
                });
                // A kept report that itself records a refused sign-in, or
                // read nothing, is no good report: it would show beside the
                // failure as if the account had been read.
                await this.reports.updateOne(
                    {
                        ...filter,
                        $or: [
                            { 'report.signIn': { $exists: true } },
                            {
                                '$nor': cloudModules.map((m) => ({
                                    ['report.modules.' + m]: 'read',
                                })),
                                'report.findings': { $size: 0 },
                            },
                        ],
                    },
                    { $unset: { report: '' } },
                );
                return report;
            }
            // No module answered: the last good report stays, as above. With
            // none kept, this one is stored: it says what the cloud refused.
            if (readNothing(report)) {
                const kept = await this.reports.updateOne(
                    {
                        ...filter,
                        $or: cloudModules.map((m) => ({
                            ['report.modules.' + m]: 'read',
                        })),
                    },
                    {
                        $set: {
                            status: 'failed',
                            finishedAt: new Date(),
                            failure: {
                                cause: Object.values(report.modules).every(
                                    (m) => m === 'denied' || m === 'off',
                                )
                                    ? 'all-modules-denied'
                                    : 'read-error',
                                ...(report.region && { region: report.region }),
                            },
                        },
                    },
                );
                if (kept.matchedCount) return report;
            }
            // Code is a bonus: a failed read leaves the findings untraced.
            const code = await this.terraform
                ?.read(binding, profile.iac ?? { kind: 'none' })
                .catch(() => ({ declarations: [], files: 0, partial: true }));
            // Cancelled while the code was read: the same.
            if (signal?.aborted) {
                await this.keepLastRead(filter);
                return failed('cancelled');
            }
            if (code) traceToCode(report, code);
            await this.reports.updateOne(filter, {
                $set: { status: 'done', finishedAt: new Date(), report },
                $unset: { failure: '' },
            });
            return report;
        } catch (error) {
            this.logger.error({
                message: 'deep_scan.cloud_check.failed',
                context: CloudConnections.name,
                error,
                metadata: { connectionId: profile.id },
            });
            const cause = signal?.aborted ? 'cancelled' : failureCause(error);
            await this.reports
                .updateOne(filter, {
                    $set: {
                        status: 'failed',
                        failure: { cause },
                        finishedAt: new Date(),
                    },
                })
                .catch(() => undefined);
            return failed(cause);
        }
    }

    /** Ends a cancelled read: the last good report stays, if there is one. */
    private async keepLastRead(filter: Record<string, unknown>) {
        await this.reports.updateOne(filter, [
            {
                $set: {
                    status: {
                        $cond: [
                            { $ifNull: ['$report', false] },
                            'done',
                            'failed',
                        ],
                    },
                    // A kept good report ends the old failure: the
                    // status says done, so no cause may stay beside it.
                    failure: {
                        $cond: [
                            { $ifNull: ['$report', false] },
                            '$$REMOVE',
                            '$failure',
                        ],
                    },
                },
            },
        ]);
    }

    /** The connection's last account check, or none. */
    async report(org: Scope, id: string) {
        const binding = bind(org);
        await this.lookup(org, id);
        const found = await this.reports.findOne({
            ...binding,
            connectionId: id,
        });
        if (!found || found.startedAt.getTime() === 0)
            return { status: 'none' as const };
        return {
            status: found.status,
            startedAt: found.startedAt.toISOString(),
            ...(found.finishedAt
                ? { finishedAt: found.finishedAt.toISOString() }
                : {}),
            ...(found.report ? { report: found.report } : {}),
            ...(found.failure ? { failure: found.failure } : {}),
            ignored: await this.ignoredOf(org, id, found.ignored ?? []),
        };
    }
    /**
     * The issues of a connection the team decided not to act on: each one's
     * entries in the decision log, with the older marks read as the first.
     */
    private async ignoredOf(org: Scope, id: string, legacy: Ignored[]) {
        const organizationId = bind(org).organizationId;
        const logged = await this.log.find({
            organizationId,
            kind: 'cloud',
            connectionId: id,
        });
        const byKey = new Map<
            string,
            { legacy?: Ignored; log: DecisionEntry[] }
        >();
        for (const doc of legacy) byKey.set(doc.key, { legacy: doc, log: [] });
        for (const row of logged) {
            const slot = byKey.get(row.subject.key) ?? { log: [] };
            slot.log.push(row.entry);
            byKey.set(row.subject.key, slot);
        }
        const views = [];
        for (const [key, slot] of byKey) {
            const history = mergeHistory(slot.legacy, slot.log);
            const view = riskView(key, history);
            if (!view) continue;
            views.push(view);
            const state = deriveState(history);
            // The date passed: written once so the history says it; the
            // date alone decides what is shown.
            if (state.expired && state.last && state.last.action !== 'expired')
                await this.log
                    .insert(
                        {
                            organizationId,
                            subject: { kind: 'cloud', key, connectionId: id },
                            action: 'expired',
                            previousUntil: state.last.until,
                            by: 'system',
                            at: state.last.until ?? new Date(),
                        },
                        { after: state.last.seq },
                    )
                    .catch(() => undefined);
        }
        return views.sort((a, b) => b.at.localeCompare(a.at));
    }
    private async cloudHistory(
        org: Scope,
        id: string,
        key: string,
        legacy: Ignored[],
    ) {
        const organizationId = bind(org).organizationId;
        const logged = await this.log.find({
            organizationId,
            subjectKey: subjectKeyOf({
                kind: 'cloud',
                key,
                connectionId: id,
            }),
        });
        return mergeHistory(
            legacy.find((i) => i.key === key),
            logged.map((r) => r.entry),
        );
    }
    /** What happened to one issue of the connection, newest first (at most 50). */
    async ignoredHistory(
        org: Scope,
        id: string,
        input: unknown,
    ): Promise<EntryView[]> {
        await this.lookup(org, id);
        const parsed = z
            .object({ key: z.string().trim().min(1).max(400) })
            .strict()
            .safeParse(input);
        if (!parsed.success)
            throw new BadRequestException('Choose the issue to ignore.');
        const found = await this.reports.findOne({
            ...bind(org),
            connectionId: id,
        });
        return historyView(
            await this.cloudHistory(
                org,
                id,
                parsed.data.key,
                found?.ignored ?? [],
            ),
        ).slice(0, 50);
    }
    /**
     * Marks an issue of the connection's account check as not acted on, with
     * the reason, or takes the mark back. Each is an entry of the decision
     * log, kept apart from the report, so the next check keeps it and nothing
     * is overwritten.
     */
    async ignore(
        org: Scope,
        id: string,
        input: unknown,
        by:
            | DecisionActor
            | { userId?: string; email?: string }
            | string
            | undefined,
    ) {
        const binding = bind(org);
        const connection = await this.lookup(org, id);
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
            throw new BadRequestException('Choose the issue to ignore.');
        const { key, reason, undo } = parsed.data;
        if (undo && !reason)
            throw new BadRequestException(
                'Say why this is no longer accepted.',
            );
        if (!undo && !reason)
            throw new BadRequestException(
                'Say why this issue is not acted on.',
            );
        const until =
            parsed.data.until === undefined
                ? undefined
                : reviewBy(parsed.data.until);
        if (parsed.data.until !== undefined && !until)
            throw new BadRequestException(
                'Choose a review date within the next year.',
            );
        const actor = by === 'system' ? 'system' : actorOf(by);
        const found = await this.reports.findOne({
            ...binding,
            connectionId: id,
        });
        const history = await this.cloudHistory(
            org,
            id,
            key,
            found?.ignored ?? [],
        );
        const state = deriveState(history);
        const subject = { kind: 'cloud' as const, key, connectionId: id };
        if (undo) {
            // Already revoked, or never decided: nothing more to record.
            if (state.last && state.last.action !== 'revoked')
                await this.log.insert({
                    organizationId: binding.organizationId,
                    subject,
                    action: 'revoked',
                    reason,
                    by: actor,
                    accountLabel: target(connection.config),
                });
            return { ignored: false };
        }
        if (!found)
            throw new BadRequestException(
                'Run a deep scan with Cloud first, or undo older ignored issues.',
            );
        if (
            // One ignored now already has its place; any other takes a new one.
            !state.active &&
            // One past its review date is open again, so it takes no room.
            (await this.ignoredOf(org, id, found.ignored ?? [])).filter(
                (view) => !view.expired,
            ).length >= MAX_IGNORED
        )
            throw new BadRequestException(
                'Run a deep scan with Cloud first, or undo older ignored issues.',
            );
        const action = nextAction(state);
        await this.log.insert({
            organizationId: binding.organizationId,
            subject,
            action,
            reason,
            ...(until ? { until } : {}),
            ...(action === 'renewed' && state.last?.until
                ? { previousUntil: state.last.until }
                : {}),
            by: actor,
            accountLabel: target(connection.config),
        });
        return { ignored: true };
    }
    /** Whether connections can be created here: the screen disables Connect otherwise. */
    get available() {
        return this.signer.configured;
    }
    async list(org: Scope) {
        const binding = bind(org);
        await this.sweepQuietly();
        const now = Date.now();
        const entries = (await this.entries.find(binding).toArray()).filter(
            (entry) => !expired(entry, now),
        );
        const reads = new Map(
            entries.length
                ? (
                      await this.reports
                          .find(
                              {
                                  ...binding,
                                  connectionId: {
                                      $in: entries.map((e) => e.id),
                                  },
                              },
                              {
                                  projection: {
                                      connectionId: 1,
                                      status: 1,
                                      finishedAt: 1,
                                      failure: 1,
                                  },
                              },
                          )
                          .toArray()
                  ).map((r) => [r.connectionId, r] as const)
                : [],
        );
        const failedAt = (entry: Entry) =>
            entry.verified
                ? signInFailure(entry, reads.get(entry.id))
                : undefined;
        return entries.map((entry) => {
            const {
                id,
                config,
                identity,
                verified,
                createdAt,
                verifiedAt,
                active,
                pending,
            } = entry;
            const signInFailedAt = failedAt(entry);
            return {
                ...(signInFailedAt
                    ? { signInFailedAt: signInFailedAt.toISOString() }
                    : {}),
                ...(identity ? { verified: !!verified } : {}),
                id,
                name: config.name,
                provider: config.provider,
                count: config.buckets.length,
                target: target(config),
                ...roleAndIssuer(id, config),
                modules: modulesOf(config),
                ...(active ? { active } : {}),
                ...(pending ? { waiting: waitingOf(config, pending) } : {}),
                iac: config.iac ?? { kind: 'none' },
                ...(identity && !verified && createdAt
                    ? {
                          expiresAt: new Date(
                              createdAt.getTime() + PENDING_TTL_MS,
                          ).toISOString(),
                      }
                    : {}),
                ...(verified && verifiedAt
                    ? { verifiedAt: verifiedAt.toISOString() }
                    : {}),
            };
        });
    }
    async prepare(org: Scope, input: unknown) {
        const binding = bind(org);
        if (!this.signer.configured)
            throw new ServiceUnavailableException(NO_STORE_MESSAGE);
        await this.sweepQuietly();
        const id = 'c_' + randomUUID().replaceAll('-', '');
        let config: CloudConfig;
        try {
            config = guidedConfig(input, id);
            if (new Set(config.buckets).size !== config.buckets.length)
                throw Error();
        } catch {
            throw new BadRequestException(
                'Check the account details and enter distinct storage names.',
            );
        }
        const issuer = issuerFor(id);
        const setup = await onboarding(id, issuer, config);
        await this.signer.create(id).catch(() => {
            throw storeDown();
        });
        try {
            await this.entries.insertOne({
                ...binding,
                id,
                config,
                identity: { signer: 'openbao-transit' },
                stackIssuer: issuer,
                verified: false,
                createdAt: new Date(),
            });
        } catch (e) {
            await this.signer.remove(id).catch(() => undefined);
            throw e;
        }
        return setup;
    }
    /**
     * Changes what an existing connection reads (modules) and where its
     * infrastructure is declared (iac). The account, role and identity stay.
     * On a verified connection, a removed module stops at once, but an added
     * one waits in `pending` until a test proves the cloud grants it: the
     * returned template is the same stack with the requested grants.
     */
    async update(org: Scope, id: string, input: unknown) {
        // A test or another change may land meanwhile: work it out again.
        for (let attempt = 0; attempt < 3; attempt++) {
            const updated = await this.applyUpdate(org, id, input);
            if (updated) return updated;
        }
        throw new ConflictException(
            'This connection changed while it was being saved. Try again.',
        );
    }
    /** Null when the connection changed since it was read. */
    private async applyUpdate(org: Scope, id: string, input: unknown) {
        const entry = await this.lookup(org, id);
        if (!entry.identity) throw unavailable();
        const changes = z
            .object({ modules: z.unknown(), iac: z.unknown() })
            .partial()
            .strict()
            .safeParse(input);
        const parsed =
            changes.success &&
            cloudConfig.safeParse({
                ...entry.config,
                ...Object.fromEntries(
                    Object.entries(changes.data).filter(
                        ([, value]) => value !== undefined,
                    ),
                ),
            });
        if (!parsed || !parsed.success)
            throw new BadRequestException(
                'Check the modules and the Terraform source.',
            );
        const requested = parsed.data;
        // Made before modules: Google Cloud and Azure already grant what posture reads; AWS needs the account listing.
        const current =
            !entry.config.modules && requested.provider !== 'aws'
                ? (['posture'] as const).slice()
                : modulesOf(entry.config);
        const wanted = modulesOf(requested);
        const added = wanted.filter((m) => !current.includes(m));
        const removed = current.filter((m) => !wanted.includes(m));
        // Not deployed yet: the template is the whole change.
        const waits = entry.verified === true && added.length > 0;
        const config: CloudConfig = waits
            ? {
                  ...requested,
                  // What stays proven: the current modules minus the removed ones (none on a connection made before modules).
                  modules: current.length
                      ? (Object.fromEntries(
                            current
                                .filter((m) => wanted.includes(m))
                                .map((m) => [m, true]),
                        ) as CloudConfig['modules'])
                      : entry.config.modules,
              }
            : requested;
        if (!config.modules) delete config.modules;
        const issuer = issuerFor(id);
        const result = await this.entries.updateOne(
            // Only over the state this change was worked out from.
            {
                ...bind(org),
                id,
                config: entry.config,
                verified: entry.verified ?? null,
                pending: entry.pending ?? null,
            } as Record<string, unknown>,
            waits
                ? {
                      $set: {
                          config,
                          pending: requested.modules,
                          stackIssuer: issuer,
                      },
                  }
                : {
                      $set: { config, stackIssuer: issuer },
                      $unset: { pending: '' },
                  },
        );
        if (!result.matchedCount) return null;
        return {
            ...(await onboarding(id, issuer, requested)),
            change: {
                added,
                removed,
                waiting: waits ? added : [],
                deploy: added.length > 0 || removed.length > 0,
            },
        };
    }
    /** Drops a change still waiting for the cloud; the proven modules stay. */
    async discard(org: Scope, id: string) {
        await this.lookup(org, id);
        await this.entries.updateOne(
            { ...bind(org), id },
            { $unset: { pending: '' } },
        );
        return { discarded: true };
    }
    async publicIdentity(id: string) {
        if (!/^c_[a-f0-9]{32}$/.test(id)) throw new NotFoundException();
        const entry = await this.entries.findOne(
            { id },
            { projection: { id: 1, identity: 1, verified: 1, createdAt: 1 } },
        );
        if (!entry?.identity || expired(entry, Date.now()))
            throw new NotFoundException();
        try {
            return {
                issuer: issuerFor(id),
                keys: await this.signer.publicKeys(id),
            };
        } catch (e) {
            if (e instanceof CloudSignerUnavailableError) throw storeDown();
            throw e;
        }
    }
    async disconnect(org: Scope, id: string) {
        const entry = await this.lookup(org, id, { includeExpired: true });
        const named = entry.identity
            ? roleAndIssuer(id, entry.config)
            : { roleName: undefined, issuer: undefined };
        const result = await this.entries.deleteOne({ ...bind(org), id });
        if (!result.deletedCount) throw unavailable();
        await this.reports
            .deleteOne({ ...bind(org), connectionId: id })
            .catch(() => undefined);
        // The entry is gone first, so discovery answers 404 at once; a key the
        // store could not destroy is logged and signs nothing again.
        if (entry.identity)
            await this.signer.remove(id).catch(() =>
                this.logger.error({
                    message: 'deep_scan.cloud_key.not_destroyed',
                    context: CloudConnections.name,
                    metadata: { connectionId: id },
                }),
            );
        return {
            removed: true,
            ...named,
            account: target(entry.config),
            verified: !!entry.verified,
        };
    }
    private async lookup(
        org: Scope,
        id: string,
        { includeExpired = false } = {},
    ) {
        const entry = await this.entries.findOne({ ...bind(org), id });
        if (!entry || (!includeExpired && expired(entry, Date.now())))
            throw unavailable();
        return entry;
    }
    /**
     * Removes connections left unverified past PENDING_TTL_MS, in every
     * organization. The entry goes first, and only while it is still
     * unverified and expired, so a connection verified meanwhile is kept and
     * discovery answers 404 before the key is destroyed.
     */
    async sweep(now = Date.now(), limit = 100) {
        if (!this.signer.configured) return 0;
        const stale = await this.entries
            .find(expiredFilter(now), { projection: { id: 1, identity: 1 } })
            .limit(limit)
            .toArray();
        let removed = 0;
        for (const { id, identity } of stale) {
            const result = await this.entries.deleteOne({
                id,
                ...expiredFilter(now),
            });
            if (!result.deletedCount) continue;
            removed++;
            if (identity)
                await this.signer.remove(id).catch(() =>
                    this.logger.error({
                        message: 'deep_scan.cloud_key.not_destroyed',
                        context: CloudConnections.name,
                        metadata: { connectionId: id, reason: 'expired' },
                    }),
                );
        }
        return removed;
    }
    private async sweepQuietly() {
        await this.sweep().catch((error) =>
            this.logger.error({
                message: 'deep_scan.cloud_connections.sweep_failed',
                context: CloudConnections.name,
                error,
            }),
        );
    }
    private profile(entry: Entry): CloudConnection {
        const { id, config } = entry;
        return {
            ...config,
            id,
            ...(isStackIssuer(entry.stackIssuer) && {
                stackIssuer: entry.stackIssuer,
            }),
            issueAssertion: () => assertion(id, config, this.signer),
        };
    }
    async resolve(org: Scope, id: string) {
        const entry = await this.lookup(org, id);
        if (!entry.identity || !entry.verified)
            throw new ForbiddenException(
                'Verify the cloud connection in Plugins first.',
            );
        return this.profile(entry);
    }
    async setup(org: Scope, id: string) {
        const { config, identity, pending } = await this.lookup(org, id);
        if (!identity) throw unavailable();
        const requested = pending ? { ...config, modules: pending } : config;
        // The template handed out again names the current issuer: record it.
        const issuer = issuerFor(id);
        await this.entries.updateOne(
            { ...bind(org), id },
            { $set: { stackIssuer: issuer } },
        );
        return {
            ...(await onboarding(id, issuer, requested)),
            ...(pending
                ? {
                      change: {
                          added: waitingOf(config, pending),
                          removed: [],
                          waiting: waitingOf(config, pending),
                          deploy: true,
                      },
                  }
                : {}),
        };
    }
    async test(org: Scope, id: string, clientId?: string) {
        const entry = await this.lookup(org, id);
        const { config, identity } = entry;
        // As stored: the client ID of an Azure test is added below.
        const tested = structuredClone(config);
        if (!identity) throw unavailable();
        if (!this.signer.configured)
            throw new ServiceUnavailableException(NO_STORE_MESSAGE);
        if (config.provider === 'azure' && !entry.verified) {
            if (!z.string().uuid().safeParse(clientId).success)
                throw new BadRequestException(
                    'Enter the client ID from the Azure deployment outputs.',
                );
            config.clientId = clientId;
        }
        const pending = entry.verified ? entry.pending : undefined;
        const profile = this.profile(
            pending
                ? { ...entry, config: { ...config, modules: pending } }
                : entry,
        );
        // Posture must hold (every listed name, or the account listing); other modules report on their own.
        const {
            modules,
            observed,
            signInError,
            unanswered = [],
        } = await checkModules(profile, 'test');
        // One that did not answer proves nothing: what is saved for it stays.
        const active = {
            ...modules,
            ...Object.fromEntries(
                unanswered.flatMap((m) =>
                    entry.active?.[m] === undefined
                        ? []
                        : [[m, entry.active[m]]],
                ),
            ),
        };
        // A verified connection keeps working on its current grants while a
        // change waits, but only while the sign-in itself still works.
        const verified = pending
            ? signInError === undefined
            : modules.posture === true;
        const granted =
            !!pending &&
            modulesOf({ modules: pending }).every((m) => modules[m] === true);
        await this.entries.updateOne(
            // Settings saved while the test ran keep their own state.
            {
                ...bind(org),
                id,
                config: tested,
                ...(pending ? { pending } : {}),
            },
            granted
                ? {
                      $set: {
                          'active': modules,
                          'checkedAt': new Date(),
                          'config.modules': pending,
                      },
                      $unset: { pending: '', signInFailedAt: '' },
                  }
                : signInError !== undefined
                  ? // No sign-in, so no module was asked: what the last
                    // sign-in proved stays, and the failure is kept apart.
                    {
                        $set: {
                            checkedAt: new Date(),
                            signInFailedAt: new Date(),
                        },
                    }
                  : {
                        $set: { active, checkedAt: new Date() },
                        $unset: { signInFailedAt: '' },
                    },
        );
        if (!entry.verified && verified) {
            const result = await this.entries.updateOne(
                {
                    ...bind(org),
                    id,
                    verified: false,
                    createdAt: { $gte: cutoff(Date.now()) },
                    // The settings this test proved, not ones saved meanwhile.
                    config: tested,
                },
                {
                    $set: {
                        verified: true,
                        verifiedAt: new Date(),
                        ...(config.provider === 'azure' && {
                            'config.clientId': config.clientId,
                        }),
                    },
                },
            );
            if (!result.matchedCount) throw unavailable();
        }
        // What the sign-in used is public and shown either way; the cause only when it failed.
        const signed =
            profile.provider === 'aws' ? signedWithOf(profile) : undefined;
        const why =
            profile.provider === 'aws' && signInError !== undefined
                ? describeSignIn(signInError)
                : undefined;
        return {
            verified,
            observed,
            total: config.buckets.length,
            modules,
            ...(unanswered.length && { unanswered }),
            ...(why && {
                cause: why.cause,
                ...(why.detail && { detail: why.detail }),
            }),
            ...(signed?.issuer && { issuer: signed.issuer }),
            ...(signed?.stackIssuer && { stackIssuer: signed.stackIssuer }),
            ...(signed && { roleArn: signed.roleArn }),
            ...(pending
                ? {
                      waiting: granted
                          ? []
                          : modulesOf({ modules: pending }).filter(
                                (m) => modules[m] !== true,
                            ),
                  }
                : {}),
        };
    }
}

export async function resolveCloud(
    name: string | undefined,
    org: Scope,
    repo: ScanRepositoryKey,
    user: string | undefined,
    store?: CloudConnections,
): Promise<CloudConnection[]> {
    if (
        name?.startsWith('c_') &&
        /^c_[a-f0-9]{32}(,c_[a-f0-9]{32}){0,2}$/.test(name)
    ) {
        const ids = name.split(',');
        if (!user || !store || new Set(ids).size !== ids.length)
            throw unavailable();
        return Promise.all(ids.map((id) => store.resolve(org, id)));
    }
    const legacy = checkProfile(name, org, repo, user);
    return legacy ? [{ ...legacy, id: 'legacy', provider: 'aws' }] : [];
}
