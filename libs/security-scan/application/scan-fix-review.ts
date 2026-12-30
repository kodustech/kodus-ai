import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { PermissionValidationService } from '@libs/ee/shared/services/permissionValidation.service';
import { PricingResolver } from '@libs/analytics/application/use-cases/usage/pricing-resolver';
import { LLM } from '@libs/llm/llm';
import { createLogger } from '@libs/core/log/logger';
import { IssueStatus } from '@libs/core/infrastructure/config/types/general/issues.type';
import { IssueSource } from '@libs/issues/domain/interfaces/issues.interface';
import { IssuesModel } from '@libs/issues/infrastructure/adapters/repositories/schemas/issues.model';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import { ScanFixJob } from '@libs/platformData/infrastructure/adapters/repositories/schemas/scan-fix-job.model';
import { SecurityScanModel } from '../infrastructure/security-scan.model';
import { AdvisoryMonitorModel } from '../infrastructure/advisory-monitor.model';
import { DeepScanGate } from './deep-scan.gate';
import { LinkedRepositories, sameContractRepo } from './linked-repositories';
import { StartSecurityScanUseCase } from './start-security-scan.use-case';
import { SecurityScanStatus } from '../domain/security-scan.types';
import { fixQuestions, scanFixVerdictSchema } from './scan-fix-verdict';
import { resolveScanModel } from './scan-model';
import { isLockfile } from '../domain/lockfiles';
import { isDeepScanDeniedPath } from '../domain/data-manifest';
import {
    checkFixPlaces,
    fixPlaces,
    MAX_READ_BYTES,
    parseHunks,
    readForFix,
    readersNote,
    touchingHunks,
    type FixCheckCode,
    type FixCheckRecord,
    type FixRead,
} from '../domain/fix-verify';
import { readerCheckForReader } from '@libs/issues/domain/reader-check';

/** Each issue asks the model several times, all within the run's 45 s. */
const MAX_CHECKS_PER_RUN = 3;

const branchName = (name: string) => name?.replace(/^refs\/heads\//, '');
const safePath = (path: string) =>
    path &&
    !path.startsWith('/') &&
    !path.includes('\\') &&
    !path.split('/').includes('..');

@Injectable()
export class ScanFixReview {
    private readonly logger = createLogger(ScanFixReview.name);
    constructor(
        @InjectModel(ScanFixJob.name) private readonly jobs: Model<ScanFixJob>,
        @InjectModel(IssuesModel.name)
        private readonly issues: Model<IssuesModel>,
        @InjectModel(SecurityScanModel.name)
        private readonly scans: Model<SecurityScanModel>,
        @InjectModel(AdvisoryMonitorModel.name)
        private readonly watches: Model<AdvisoryMonitorModel>,
        private readonly gate: DeepScanGate,
        private readonly start: StartSecurityScanUseCase,
        private readonly access: LinkedRepositories,
        private readonly git: CodeManagementService,
        private readonly permissionValidationService: PermissionValidationService,
        private readonly pricingResolver: PricingResolver,
    ) {}
    /**
     * A fix check reads after the scan closed: its reads go to the scan's
     * data record as they happen, never the file text. Only a scan that has
     * a record gets one; the write never fails the check.
     */
    private async noteRead(
        scanId: string,
        entry: { path: string; bytes: number; model: string; refused?: true },
    ) {
        await this.scans
            .updateOne(
                { _id: scanId, dataManifest: { $exists: true } },
                {
                    $push: {
                        'dataManifest.later': {
                            $each: [
                                {
                                    at: new Date().toISOString(),
                                    kind: 'fix-check',
                                    ...entry,
                                },
                            ],
                            $slice: -200,
                        },
                    },
                },
            )
            .exec()
            .catch(() => undefined);
    }

    /** The check on the issue, one per PR and commit; only the last five stay. */
    private async recordCheck(
        filter: Record<string, unknown>,
        entry: FixCheckRecord,
    ) {
        // One write: two checks of the same commit at once leave one entry.
        await this.issues.updateOne(
            filter,
            [
                {
                    $set: {
                        fixChecks: {
                            $slice: [
                                {
                                    $concatArrays: [
                                        {
                                            $filter: {
                                                input: {
                                                    $ifNull: ['$fixChecks', []],
                                                },
                                                as: 'c',
                                                cond: {
                                                    $not: {
                                                        $and: [
                                                            {
                                                                $eq: [
                                                                    '$$c.number',
                                                                    {
                                                                        $literal:
                                                                            entry.number,
                                                                    },
                                                                ],
                                                            },
                                                            {
                                                                $eq: [
                                                                    '$$c.sha',
                                                                    {
                                                                        $literal:
                                                                            entry.sha,
                                                                    },
                                                                ],
                                                            },
                                                        ],
                                                    },
                                                },
                                            },
                                        },
                                        [{ $literal: entry }],
                                    ],
                                },
                                -5,
                            ],
                        },
                    },
                },
            ],
            { updatePipeline: true },
        );
    }

    /**
     * A note from the scan's stored reader check, read as it stands: no search
     * runs here, and it is never part of the verdict.
     */
    private readerNoteOf(
        issue: {
            evidence?: {
                readerCheck?: Parameters<typeof readerCheckForReader>[0];
            };
            lastSeenCommitSha?: string;
        },
        changed: string[],
    ) {
        const fresh = readerCheckForReader(issue.evidence?.readerCheck, {
            lastSeenCommitSha: issue.lastSeenCommitSha,
        });
        const readers = readersNote(fresh, new Set(changed));
        return readers ? { readers } : {};
    }

    async runDue() {
        const until = Date.now() + 50_000;
        for (let n = 0; n < 80 && Date.now() < until; n++) {
            const claim = randomUUID();
            const job = await this.jobs
                .findOneAndUpdate(
                    { due: { $lte: new Date() } },
                    {
                        $set: { claim, due: new Date(Date.now() + 180_000) },
                        $inc: { attempts: 1 },
                    },
                    { sort: { due: 1 }, returnDocument: 'after' },
                )
                .lean()
                .exec();
            if (!job) return;
            const owned = { _id: job._id, claim };
            try {
                const cursor = await this.review(job);
                await this.jobs.updateOne(
                    owned,
                    cursor
                        ? {
                              $set: {
                                  cursor,
                                  attempts: 0,
                                  due: new Date(Date.now() + 1000),
                              },
                              $unset: { claim: 1 },
                          }
                        : { $unset: { due: 1, claim: 1, cursor: 1 } },
                );
            } catch {
                await this.jobs.updateOne(
                    owned,
                    job.attempts < 3
                        ? {
                              $set: {
                                  due: new Date(
                                      Date.now() + job.attempts * 60_000,
                                  ),
                              },
                              $unset: { claim: 1 },
                          }
                        : { $unset: { due: 1, claim: 1 } },
                );
                this.logger.warn({
                    context: ScanFixReview.name,
                    message: 'Could not confirm PR remediation',
                    metadata: {
                        organizationId: job.organizationId,
                        prNumber: job.number,
                        attempt: job.attempts,
                    },
                });
            }
        }
    }

    private async review(job: ScanFixJob) {
        const {
            organizationId,
            teamId,
            platform,
            host,
            repositoryId: id,
            number,
            branch,
        } = job;
        let { sha } = job;
        const organizationAndTeamData = { organizationId, teamId };
        const scope = {
            organizationId,
            'repository.id': id,
            'repository.platform': platform,
            'repository.host': host,
        };
        const filter = {
            ...scope,
            source: IssueSource.SECURITY_SCAN,
            status: IssueStatus.OPEN,
        };
        // Remove only this PR's tentative association on close, update or retarget.
        if (!job.cursor)
            await this.issues.updateMany(
                { ...filter, 'candidateFixes.number': number },
                { $pull: { candidateFixes: { number } } },
            );
        if (job.state === 'closed' || (job.state === 'merged' && !sha)) return;
        const watch =
            job.state === 'merged' && !job.cursor
                ? await this.watches
                      .findOne({ ...scope, teamId, alerts: { $ne: false } })
                      .lean()
                      .exec()
                : null;
        const eligible =
            job.state === 'merged'
                ? {
                      ...scope,
                      source: IssueSource.SECURITY_SCAN,
                      $or: [
                          { status: IssueStatus.OPEN },
                          {
                              'status': IssueStatus.RESOLVED,
                              'verifiedFixes.0': { $exists: true },
                          },
                      ],
                  }
                : filter;
        if (!watch && !(await this.issues.exists(eligible))) return;
        if (!(await this.gate.isEnabledFor(organizationId))) return;
        const current = await this.start.repositoryKeyOf(
            organizationAndTeamData,
            id,
        );
        if (!sameContractRepo(current, { id, platform, host })) return;
        const latest = await this.scans
            .findOne({
                ...scope,
                teamId,
                // One stopped at its limit found real issues too.
                'status': {
                    $in: [
                        SecurityScanStatus.COMPLETED,
                        SecurityScanStatus.STOPPED_BY_BUDGET,
                    ],
                },
                'repository.defaultBranch': {
                    $in: [branch, 'refs/heads/' + branch],
                },
            })
            .sort({ createdAt: -1 })
            .select({ repository: 1 })
            .lean()
            .exec();
        if (!latest) return;
        const repository = latest.repository;
        const remote = {
            organizationAndTeamData,
            repository: {
                ...repository,
                owner: repository.fullName.split('/')[0],
            },
        };
        const readHead = async () => {
            const head = await this.git.getDefaultBranchHead({
                ...remote,
                branch,
            });
            return head && branchName(head.branch) === branch
                ? head.sha
                : undefined;
        };
        const tip = job.state === 'merged' ? await readHead() : undefined;
        if (job.state === 'merged') {
            if (!tip || !sha) return;
            // Shortened by the platform: the head's own id when it is the head.
            if (tip.startsWith(sha)) sha = tip;
            // A busy target branch may already contain more merges. Only trust
            // an ancestor of its current head, and require unchanged file contents.
            if (tip !== sha) {
                const comparison = await this.git.compareCommits({
                    ...remote,
                    base: sha,
                    head: tip,
                });
                // undefined: only GitHub says. Elsewhere the merge event names
                // this branch, and each file is still compared with its head.
                if (comparison !== undefined && comparison?.mergeBase !== sha)
                    return;
            }
        }
        const atHead = async () => !!tip && tip === (await readHead());
        const listed = await this.git.getFilesByPullRequestId(
            { ...remote, prNumber: number },
            platform,
        );
        if (!Array.isArray(listed)) throw Error('PR files unavailable');
        // Azure Repos roots each path (`/src/a.ts`); a finding's never is.
        const files = listed.map((f) => ({
            ...f,
            filename:
                typeof f.filename === 'string'
                    ? f.filename.replace(/^\/(?!\/)/, '')
                    : f.filename,
        }));
        const paths = [
            ...new Set<string>(
                files
                    .map((f) => f.filename)
                    .filter((p) => typeof p === 'string' && safePath(p)),
            ),
        ];
        if (!paths.length) return;
        const changed = new Set(paths);
        if (watch && branchName(watch.repository.defaultBranch) === branch) {
            const locks = paths.filter(isLockfile);
            if (locks.length && locks.length <= 30) {
                await this.watches.updateOne(
                    {
                        _id: watch._id,
                        userId: watch.userId,
                        alerts: { $ne: false },
                        $or: [
                            { 'merge.at': { $lt: job.eventAt } },
                            { merge: { $exists: false } },
                        ],
                    },
                    {
                        $set: {
                            merge: {
                                sha: tip,
                                ...(tip !== sha ? { advanced: true } : {}),
                                number,
                                url: job.url,
                                at: job.eventAt,
                            },
                            nextCheck: new Date(0),
                        },
                        $addToSet: { lockPaths: { $each: locks } },
                        $unset: { claim: 1 },
                    },
                );
            }
        }
        const candidates = await this.issues
            .find({
                ...eligible,
                ...(job.cursor ? { _id: { $gt: job.cursor } } : {}),
                $and: [
                    {
                        $or: [
                            { filePath: { $in: paths } },
                            { 'occurrences.filePath': { $in: paths } },
                            { 'evidence.attackPath.file': { $in: paths } },
                        ],
                    },
                ],
                lastSeenAt: { $lte: job.eventAt.toISOString() },
            })
            .sort({ _id: 1 })
            .limit(101)
            .lean()
            .exec();
        const signal = AbortSignal.timeout(45_000);
        // Resume by id, not offset: resolved rows can disappear between pages.
        if (!candidates.length) return;
        const permissions = new Map<string, boolean>();
        const models = new Map<
            string,
            Awaited<ReturnType<typeof resolveScanModel>>
        >();
        const patches = new Map(files.map((f) => [f.filename, f.patch]));
        const scans = await this.scans
            .find({
                ...scope,
                teamId,
                // Whatever its end: it stored the issue, and only who ran it
                // and on which model matters here.
                _id: {
                    $in: [
                        ...new Set(
                            candidates
                                .map((i) => i.lastSeenScanId)
                                .filter(Boolean),
                        ),
                    ],
                },
            })
            .select({
                repository: 1,
                requestedBy: 1,
                contextProfile: 1,
                modelId: 1,
            })
            .lean()
            .exec();
        const byId = new Map(scans.map((scan) => [String(scan._id), scan]));
        const cache = new Map<string, Promise<FixRead>>();
        const links: Array<{
            _id: (typeof candidates)[number]['_id'];
            lastSeenScanId: string;
            lastSeenAt: string;
        }> = [];
        let cursor: string | undefined;
        let checks = 0;
        for (const [index, issue] of candidates.entries()) {
            if (
                index > 0 &&
                (index === 100 ||
                    checks >= MAX_CHECKS_PER_RUN ||
                    signal.aborted)
            ) {
                cursor = String(candidates[index - 1]._id);
                break;
            }
            if (
                !issue.lastSeenScanId ||
                !issue.lastSeenCommitSha ||
                !issue.lastSeenAt
            )
                continue;
            const facts = fixPlaces(issue);
            const touched = facts.some(
                (p) =>
                    touchingHunks(parseHunks(patches.get(p.file)), p).length >
                    0,
            );
            if (!touched) continue;
            const scan = byId.get(issue.lastSeenScanId);
            if (!scan || branchName(scan.repository.defaultBranch) !== branch)
                continue;
            const guard = {
                ...filter,
                _id: issue._id,
                lastSeenAt: issue.lastSeenAt,
                lastSeenScanId: issue.lastSeenScanId,
            };
            if (job.state === 'open') {
                links.push(guard);
                continue;
            }
            if (!sha) continue;
            const model = scan.modelName ?? '';
            // Why a check that the PR touched stopped before a verdict.
            const closed = async (code: FixCheckCode, reason: string) =>
                this.recordCheck(guard, {
                    number,
                    url: job.url,
                    sha,
                    at: new Date().toISOString(),
                    model,
                    verdict: 'not_checked',
                    code,
                    reason,
                    places: [],
                });
            const resolvedAlready = issue.status === IssueStatus.RESOLVED;
            if (!scan.requestedBy?.userId) {
                if (!resolvedAlready)
                    await closed(
                        'scan-owner-missing',
                        'the scan owner is no longer known',
                    );
                continue;
            }
            if (!issue.startLine) {
                if (!resolvedAlready)
                    await closed('no-line', 'the finding has no line');
                continue;
            }
            checks++;
            if (!permissions.has(issue.lastSeenScanId)) {
                const allowed = await this.access.scope({
                    organizationId,
                    repository,
                    requestedBy: scan.requestedBy,
                    contextProfile: scan.contextProfile,
                });
                permissions.set(
                    issue.lastSeenScanId,
                    !allowed ||
                        allowed.some((r) => sameContractRepo(r, repository)),
                );
            }
            if (!permissions.get(issue.lastSeenScanId)) {
                if (!resolvedAlready)
                    await closed(
                        'no-access',
                        'the scan owner can no longer read this repository',
                    );
                continue;
            }
            const read = (ref: string, path: string) => {
                const key = ref + ':' + path;
                if (!cache.has(key))
                    cache.set(
                        key,
                        readForFix(
                            () =>
                                this.git.getFileContentAtRef({
                                    ...remote,
                                    path,
                                    ref,
                                    maxBytes: MAX_READ_BYTES,
                                }),
                            signal,
                        ),
                    );
                return cache.get(key)!;
            };
            // An exact revert restores the previously confirmed file. Never reopen
            // a dismissal or a later manual resolution based on an old PR.
            if (resolvedAlready) {
                // Every place the fix check required: the primary and the
                // other sites folded into the finding.
                const files = [
                    ...new Set(
                        [
                            issue.filePath,
                            ...(issue.occurrences ?? []).map((o) => o.filePath),
                        ].filter(Boolean),
                    ),
                ];
                if (files.some((f) => isDeepScanDeniedPath(f))) continue;
                // One file at a time, until one is back: an issue can be in
                // many files, and the provider limits how fast it is asked.
                // Only a file this pull request changed can have gone back: one
                // the fix never touched is the same as before it.
                let wentBack = false;
                for (const f of files.filter((f) => changed.has(f))) {
                    const [b, a] = await Promise.all([
                        read(issue.lastSeenCommitSha, f),
                        read(sha, f),
                    ]);
                    wentBack = b.ok && a.ok && b.text === a.text;
                    if (wentBack) break;
                }
                // Out of time before the answer: the next job starts at it.
                if (!wentBack && signal.aborted && index > 0) {
                    cursor = String(candidates[index - 1]._id);
                    break;
                }
                const last = issue.verifiedFixes?.at(-1);
                if (
                    wentBack &&
                    last &&
                    last.at === issue.resolvedAt &&
                    last.at < job.eventAt.toISOString() &&
                    last.sha !== sha &&
                    (await atHead()) &&
                    (await this.jobs.exists({ _id: job._id, claim: job.claim }))
                ) {
                    const reopened = await this.issues.updateOne(
                        {
                            ...guard,
                            status: IssueStatus.RESOLVED,
                            resolvedAt: last.at,
                        },
                        {
                            $set: {
                                status: IssueStatus.OPEN,
                                consecutiveScanMisses: 0,
                                lastSeenAt: new Date().toISOString(),
                                lastSeenCommitSha: sha,
                            },
                            $unset: { resolvedAt: 1, lastMissedScanId: 1 },
                        },
                    );
                    if (reopened.modifiedCount)
                        await this.recordCheck(
                            { _id: issue._id },
                            {
                                number,
                                url: job.url,
                                sha,
                                at: new Date().toISOString(),
                                model,
                                verdict: 'not_confirmed',
                                code: 'already-resolved-revert',
                                reason: 'the file went back to how it was before the fix',
                                places: [],
                            },
                        );
                }
                continue;
            }
            const key = scan.modelId ?? '';
            if (!models.has(key))
                models.set(
                    key,
                    await resolveScanModel({
                        organizationAndTeamData,
                        modelId: scan.modelId,
                        permissionValidationService:
                            this.permissionValidationService,
                        pricingResolver: this.pricingResolver,
                    }),
                );
            const { model: resolved } = models.get(key)!;
            if (!resolved.slot) continue;
            const slot = resolved.slot;
            const slotModel = slot.model ?? '';
            const maxOutputTokens = Math.min(
                slot.maxOutputTokens || 1200,
                1200,
            );
            let result: Awaited<ReturnType<typeof checkFixPlaces>> | undefined;
            try {
                result = await checkFixPlaces({
                    issue,
                    patches,
                    beforeRef: issue.lastSeenCommitSha,
                    afterRef: sha,
                    read,
                    changedAfterMerge: async (path, afterText) => {
                        if (!tip || tip === sha) return false;
                        const later = await read(tip, path);
                        return !later.ok || later.text !== afterText;
                    },
                    noteSent: (path, bytes) =>
                        this.noteRead(issue.lastSeenScanId, {
                            path,
                            bytes,
                            model: slotModel,
                        }),
                    noteRefused: (path) =>
                        this.noteRead(issue.lastSeenScanId, {
                            path,
                            bytes: 0,
                            model: slotModel,
                            refused: true,
                        }),
                    ...fixQuestions(issue, async (call) => {
                        signal.throwIfAborted();
                        return LLM.run({
                            organizationId,
                            byokConfig: { ...slot, maxOutputTokens },
                            maxOutputTokens,
                            signal,
                            schema: scanFixVerdictSchema,
                            ...call,
                        });
                    }),
                });
            } catch (error) {
                if (!signal.aborted) throw error;
            }
            // The time ran out in this issue. With others before it, the next
            // job starts at it, with the whole time; alone it had that, so it
            // is left as not checked and the rest go on.
            if (signal.aborted && result?.verdict !== 'confirmed') {
                if (index > 0) {
                    cursor = String(candidates[index - 1]._id);
                    break;
                }
                await this.recordCheck(guard, {
                    number,
                    url: job.url,
                    sha,
                    at: new Date().toISOString(),
                    model: slotModel,
                    verdict: 'not_checked',
                    code: 'timeout',
                    reason: 'the check ran out of time',
                    places: [],
                });
                cursor = String(issue._id);
                break;
            }
            if (!result) continue;
            const at = new Date().toISOString();
            const record = {
                number,
                url: job.url,
                sha,
                at,
                model: slotModel,
                verdict: result.verdict,
                ...(result.code ? { code: result.code } : {}),
                ...(result.reason ? { reason: result.reason } : {}),
                places: result.places,
                ...this.readerNoteOf(issue, paths),
            };
            if (result.verdict !== 'confirmed') {
                await this.recordCheck(guard, record);
                continue;
            }
            if (
                !(await atHead()) ||
                !(await this.jobs.exists({ _id: job._id, claim: job.claim }))
            )
                return;
            await this.issues.updateOne(guard, {
                $pull: { fixChecks: { number, sha } },
            });
            await this.issues.updateOne(guard, {
                $set: { status: IssueStatus.RESOLVED, resolvedAt: at },
                $push: {
                    verifiedFixes: {
                        number,
                        url: job.url,
                        sha,
                        at,
                        model: slotModel,
                        evidence: result.evidence,
                    },
                    fixChecks: { $each: [record], $slice: -5 },
                },
                $unset: { candidateFixes: 1 },
            });
        }
        if (
            links.length &&
            (await this.jobs.exists({ _id: job._id, claim: job.claim }))
        ) {
            await this.issues.updateMany(
                { ...filter, $or: links },
                { $addToSet: { candidateFixes: { number, url: job.url } } },
            );
        }
        return cursor;
    }
}
